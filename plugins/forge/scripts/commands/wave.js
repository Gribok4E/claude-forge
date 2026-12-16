'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_FACTS = 12;
const USAGE = 'forgectl wave plan [--milestone Mn] | start | status | merge | abort | authors [--milestone Mn]';
const AUTOMATED = ['e2e', 'integration', 'unit'];
const MAX_FILES = 5;
const SPLIT_FROM = 8;
const MIN_GROUP = 4;
const MAX_AUTHORS = 4;
const EXCLUDE_LINE = '.claude/worktrees/';

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function short(sha) {
  return String(sha || '').slice(0, 7);
}

/** Run a library call; an error whose message is a refusal becomes exit 1. */
async function refusing(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err && typeof err.message === 'string' && err.message.startsWith('refused: ')) throw refusal(1, err.message);
    throw err;
  }
}

function libs() {
  return {
    waveplan: require('../lib/waveplan'),
    wavestore: require('../lib/wavestore'),
    plandoc: require('../lib/plandoc'),
    store: require('../lib/store'),
    git: require('../lib/git'),
  };
}

// #region Input

function milestoneFlag(argv, sub) {
  if (argv.length === 0) return null;
  const { milestoneNumber } = require('../lib/waveplan');
  const n = argv.length === 2 && argv[0] === '--milestone' ? milestoneNumber(argv[1]) : null;
  if (n === null) throw refusal(2, `wave: usage: forgectl wave ${sub} [--milestone Mn]`);
  return n;
}

function noArgs(argv, sub) {
  if (argv.length > 0) throw refusal(2, `wave: usage: forgectl wave ${sub}`);
}

function isSmall(ctx) {
  const control = ctx.feature.control;
  return control.tier === 'S' || control.tier === 'quick' || control.kind === 'quick';
}

function planText(ctx) {
  const { plandoc } = libs();
  try {
    const contract = plandoc.loadContract(ctx, { approved: true });
    const text = require('../lib/approved').text(ctx, contract.gate, `${ctx.feature.docsRel}/${contract.source}`);
    return { contract, tasks: plandoc.parseTasks(text || '') };
  } catch (err) {
    if (err && err.code === 'EPLAN_NOFILE') throw refusal(1, 'refused: no approved plan in this feature: waves start after the plan gate');
    throw err;
  }
}

function isAgentCheckout(checkout) {
  const text = String(checkout || '').replace(/\\/g, '/');
  return text.includes('.claude/worktrees/') || text.startsWith('forge/');
}

/** The state of every task from the ledger: { T: 'new' | 'started' | 'done' }. Done = its commit is on the feature branch, or it is green in the main checkout. */
function taskStates(ctx) {
  const { store, git } = libs();
  const head = git.headSha(ctx.repo.top);
  const states = {};
  const checkout = {};
  const onBranch = (sha) => typeof sha === 'string' && sha !== '' && head !== null && git.isAncestor(ctx.repo.top, sha, head);
  for (const event of store.events(ctx, { type: ['task.started', 'task.green', 'task.committed', 'wave.picked'] })) {
    const id = event.data.task;
    if (typeof id !== 'string') continue;
    if (event.type === 'task.started') {
      checkout[id] = event.data.checkout;
      if (states[id] !== 'done') states[id] = 'started';
    } else if (event.type === 'task.green') {
      const pass = event.data.ok === true || (event.data.ok !== false && event.data.verdict === 'pass');
      if (pass && !isAgentCheckout(checkout[id])) states[id] = 'done';
    } else if (onBranch(event.data.commit)) {
      states[id] = 'done';
    }
  }
  return states;
}

/**
 * The hot files of the stack recipe of the feature: `hotFiles` of recipes/<stack>/quality.json plus the launcher files of the recipe (`launcher.recipeHot`).
 * @remarks The recipe name comes from `quality.recipeName`: `extra.recipe`, else `extra.stack` as a name, else the first stack tag that a recipe lists in `stackTags`, else generic.
 */
function recipeHot(ctx) {
  const quality = require('../lib/quality');
  const name = quality.recipeName(ctx.feature.control, ctx.pluginRoot);
  let own = [];
  try {
    const recipe = quality.recipe(ctx.pluginRoot, name);
    own = Array.isArray(recipe.hotFiles) ? recipe.hotFiles.filter((glob) => typeof glob === 'string' && glob !== '') : [];
  } catch (err) {
    own = [];
  }
  const root = ctx.pluginRoot ? path.join(ctx.pluginRoot, 'recipes') : undefined;
  return [...new Set(own.concat(require('../lib/launcher').recipeHot(name, root)))];
}

function gateOpen(ctx, state, milestone) {
  if (/^m\d+$/.test(String(state.awaited || ''))) return true;
  const gate = ctx.feature.control.gates ? ctx.feature.control.gates['m' + milestone] : null;
  return Boolean(gate && gate.proposed && !gate.approved);
}

function cpuCount() {
  return typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
}

/** Compute the wave plan of a milestone: { plan, tasks, contract, milestone, cpus }. */
function compute(ctx, wanted) {
  const { waveplan, wavestore } = libs();
  const state = ctx.state();
  const milestone = wanted === null ? state.milestone : wanted;
  if (isSmall(ctx)) return { plan: waveplan.planWave({ tier: 'S', milestone, tasks: [] }), milestone, tasks: [], cpus: cpuCount() };
  if (milestone === null || milestone === undefined) throw refusal(1, 'refused: no milestone is open in this feature: waves run in the build phase');
  const { contract, tasks } = planText(ctx);
  const cpus = cpuCount();
  const plan = waveplan.planWave({
    tier: ctx.feature.control.tier, kind: ctx.feature.control.kind, milestone, current: state.milestone, tasks, states: taskStates(ctx),
    coverage: contract.coverage, rules: wavestore.loadRules(ctx), recipeHot: recipeHot(ctx), contractProtected: contract.protected, cpus,
    maxParallel: ctx.config ? ctx.config.maxParallel : null, history: wavestore.history(ctx, milestone), docsRel: ctx.feature.docsRel,
    gateOpen: gateOpen(ctx, state, milestone), openWave: wavestore.openWave(ctx),
  });
  return { plan, tasks, contract, milestone, cpus };
}

function firstOf(found) {
  const { milestoneNumber } = require('../lib/waveplan');
  return found.tasks.find((task) => milestoneNumber(task.milestone) === found.milestone) || null;
}

/** The reason text of a stop code. */
function stopText(ctx, found) {
  const m = 'M' + found.milestone;
  const first = firstOf(found);
  const open = found.plan.stop === 'open-wave' ? require('../lib/wavestore').openWave(ctx) : null;
  const texts = {
    tier: 'waves are off for tier S and quick',
    milestone: `${m} is not the current milestone`,
    contracts: `the contracts task ${first ? first.id : '(none)'} of ${m} is not done yet`,
    'gate-open': `milestone ${m} waits for your approval: no build work now`,
    'open-wave': `wave ${open ? open.id : ''} is still open: run forgectl wave status`,
    'failed-waves': `2 waves failed in ${m}; the rest of ${m} runs in sequence`,
    gain: 'the last 2 waves had a gain under 1.2; the rest of this feature runs in sequence',
    'too-few': 'fewer than 2 independent tasks of size M or L',
  };
  return texts[found.plan.stop] || String(found.plan.stop);
}

// #endregion

// #region Plan

function reasonsOf(plan) {
  const reasons = {};
  for (const item of plan.main.concat(plan.later)) reasons[item.task] = item.reason;
  return reasons;
}

function pairs(list) {
  return list.map((item) => `${item.task} (${item.reason})`).join('  ');
}

/** The printed lines of a plan. */
function planLines(ctx, found) {
  const plan = found.plan;
  const m = 'M' + found.milestone;
  const lines = [];
  if (plan.stop) {
    lines.push(`wave plan ${m}: none (${stopText(ctx, found)})`);
  } else {
    lines.push(`wave plan ${m}: wave of ${plan.wave.length} (width ${plan.width}, ${found.cpus} cores)`);
    for (const card of plan.cards) lines.push(`  ${card.task} ${card.size}  ${card.files.join('  ')}`);
  }
  if (plan.main.length > 0) lines.push('main thread: ' + pairs(plan.main));
  if (plan.later.length > 0) lines.push('next wave: ' + pairs(plan.later));
  lines.push(plan.stop ? 'next: build the tasks in sequence (forgectl guide build)' : 'next: forgectl wave start');
  return lines;
}

function plan(ctx, argv) {
  const found = compute(ctx, milestoneFlag(argv, 'plan'));
  ctx.append('wave.planned', {
    milestone: found.milestone, wave: found.plan.wave, reasons: reasonsOf(found.plan), width: found.plan.width, stop: found.plan.stop,
  });
  ctx.out.lines(planLines(ctx, found));
  return 0;
}

// #endregion

// #region Start

function needMain(ctx) {
  const branch = (ctx.lookup && ctx.lookup.recordBranch) || ctx.branch;
  if (ctx.repo.linked || ctx.branch !== branch) throw refusal(1, `refused: run this in the main checkout on branch ${branch}`);
}

function startRefusal(ctx, found) {
  const stop = found.plan.stop;
  const text = stopText(ctx, found);
  if (stop === 'tier' || stop === 'contracts' || stop === 'gate-open' || stop === 'open-wave') return 'refused: ' + text;
  return 'refused: no wave: ' + text;
}

function codeChanges(ctx) {
  const { git } = libs();
  const docs = ctx.feature.docsRel ? ctx.feature.docsRel.toLowerCase().replace(/\/+$/, '') : null;
  return git.statusPorcelain(ctx.repo.top).map((entry) => entry.path.replace(/\\/g, '/')).filter((rel) => {
    const low = rel.toLowerCase();
    return !low.startsWith('.claude/worktrees') && !(docs !== null && (low === docs || low.startsWith(docs + '/')));
  });
}

/** Add ".claude/worktrees/" to the exclude file of the repository. Returns false when the file cannot be written. */
function ensureExclude(repo) {
  const file = path.join(repo.commonDir, 'info', 'exclude');
  try {
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (text.split(/\r?\n/).some((line) => line.trim() === EXCLUDE_LINE)) return true;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, (text === '' || text.endsWith('\n') ? '' : '\n') + EXCLUDE_LINE + '\n');
    return true;
  } catch (err) {
    return false;
  }
}

/** The printed lines of a started wave. */
function startLines(record) {
  const ids = record.tasks.map((item) => item.task);
  const lines = [`wave ${record.id} started: base ${short(record.base)}, ${ids.length} tasks (${ids.join(' ')})`];
  ids.forEach((id, index) => lines.push(`${index === 0 ? '1. ' : '   '}Run: forgectl brief builder --task ${id}`));
  lines.push(`2. Start the ${ids.length} agents in ONE message, each with its printed prompt, run_in_background false.`);
  lines.push(`3. When ${ids.length === 2 ? 'both' : 'all'} returned: forgectl wave merge`);
  return lines;
}

function start(ctx, argv) {
  noArgs(argv, 'start');
  const { wavestore, git } = libs();
  if (isSmall(ctx)) throw refusal(1, 'refused: waves are off for tier S and quick');
  needMain(ctx);
  const found = compute(ctx, null);
  if (found.plan.stop) throw refusal(1, startRefusal(ctx, found));
  const dirty = codeChanges(ctx);
  if (dirty.length > 0) {
    throw refusal(1, `refused: the main checkout has code changes: commit them first: ${dirty.slice(0, MAX_FILES).join(', ')}`);
  }
  const clash = `forge/${ctx.feature.name}`;
  if (git.git(ctx.repo.top, ['rev-parse', '--verify', '--quiet', `refs/heads/${clash}`]).code === 0) {
    throw refusal(1, `refused: branch ${clash} exists and blocks the branches ${clash}/*: rename it`);
  }
  const excluded = ensureExclude(ctx.repo);
  const record = wavestore.createWave(ctx, found.plan, git.headSha(ctx.repo.top), wavestore.codeTree(ctx));
  ctx.append('wave.started', {
    wave: record.id, milestone: record.milestone, base: record.base, mainTree: record.mainTree, tasks: record.tasks.map((item) => item.task),
  });
  const lines = startLines(record);
  if (!excluded) lines.push('warning: could not write .claude/worktrees/ to the git exclude file. Stage files by path, never with "git add -A".');
  ctx.out.lines(lines);
  return 0;
}

// #endregion

// #region Status

function openOrRefuse(ctx) {
  const record = require('../lib/wavestore').openWave(ctx);
  if (!record) throw refusal(1, 'refused: no open wave in this feature');
  return record;
}

function clock(iso) {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '?';
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
}

function taskLine(item) {
  if (item.state === 'dead') return `  ${item.task} dead   no live agent worktree, ${item.commit ? 'commit ' + short(item.commit) + ' on ' + item.branch : 'no commit'}`;
  if (item.state === 'started') return `  ${item.task} started${item.pid ? '  pid ' + item.pid : ''}${item.branch ? '  ' + item.branch : ''}`;
  return `  ${item.task} ${item.state}  ${item.branch || ''} ${short(item.commit)}`.trimEnd();
}

/** The printed lines of an open wave with live task states. */
function statusLines(record) {
  const lines = [`wave ${record.id} (M${record.milestone}) ${record.state}, base ${short(record.base)}, started ${clock(record.startedAt)}`];
  for (const item of record.tasks) lines.push(taskLine(item));
  const ids = (state) => record.tasks.filter((item) => item.state === state).map((item) => item.task);
  const dead = ids('dead');
  const back = dead.length > 0 ? `   (${dead.join(' ')} ${dead.length === 1 ? 'goes' : 'go'} back to the main thread)` : '';
  if (ids('started').length > 0) lines.push('next: wait for the agents, then run forgectl wave status again');
  else if (ids('ready').length > 0) lines.push('next: forgectl wave merge' + back);
  else lines.push('next: forgectl wave abort' + back);
  return lines;
}

function status(ctx, argv) {
  noArgs(argv, 'status');
  const record = openOrRefuse(ctx);
  ctx.out.lines(statusLines(require('../lib/wavestore').withStates(ctx, record)));
  return 0;
}

// #endregion

// #region Merge and abort

function testText(test) {
  if (!test) return 'not run';
  if (test.status === 'green') return `GREEN${test.total > 0 ? `, ${test.total} passed` : ''}`;
  const names = test.failed.length > 0 ? ` (${test.failed.slice(0, 3).join(', ')})` : '';
  return `RED${test.failed.length > 0 ? ` ${test.failed.length} failed` : ''}${names}  log: ${test.logFile}`;
}

function handBack(result) {
  const lines = [];
  const ids = Object.keys(result.notMerged);
  if (ids.length === 0) return lines;
  lines.push('main thread takes over: ' + ids.map((id) => `${id} (${result.notMerged[id]})`).join('  '));
  for (const item of result.record.tasks) {
    if (item.state === 'merged') continue;
    if (result.why[item.task]) lines.push(`  ${item.task}: ${result.why[item.task]}`);
    if (item.branch && item.commit) lines.push(`  git cherry-pick --no-commit ${short(result.record.base)}..${item.branch}`);
    else lines.push(`  ${item.task}: no commit: build it from the card`);
  }
  return lines;
}

/** The printed lines of a merge result. failedBefore = failed waves of the milestone before this one. */
function mergeLines(ctx, result, failedBefore) {
  const record = result.record;
  const lines = [`wave ${record.id} (M${record.milestone}): ${record.tasks.length} tasks, base ${short(record.base)}`];
  if (result.picked.length > 0) lines.push('  ' + result.picked.map((pick) => `${pick.task} picked ${short(pick.commit)}`).join('   '));
  if (result.firstTest) lines.push('test: ' + testText(result.firstTest));
  for (const round of result.rounds) {
    lines.push(`bisect: first bad = ${round.guilty}`);
    lines.push(`without ${round.guilty}: test ${testText(round.test)}`);
  }
  if (result.merged.length > 0) lines.push(`merged: ${result.merged.join(' ')} -> ${ctx.branch} ${short(result.head)} (fast-forward)`);
  else lines.push('merged: nothing. The feature branch did not move.');
  lines.push(...handBack(result));
  const gain = `gain ${result.gain}x`;
  if (result.state === 'merged') lines.push(`wave ${record.id}: MERGED. ${gain}`);
  else lines.push(`wave ${record.id}: FAILED (${failedBefore + 1} of 2 allowed in M${record.milestone}). ${gain}`);
  const facts = result.firstTest && result.firstTest.status !== 'green' ? result.firstTest.facts || [] : [];
  if (facts.length > 0) lines.push('what failed in the test of the wave:', ...facts.slice(0, MAX_FACTS));
  return lines;
}

async function merge(ctx, argv) {
  noArgs(argv, 'merge');
  const { wavestore } = libs();
  const record = openOrRefuse(ctx);
  const failedBefore = wavestore.history(ctx, record.milestone).failedInMilestone;
  const result = await refusing(() => require('../lib/wavemerge').mergeWave(ctx, record));
  ctx.reload();
  ctx.out.lines(mergeLines(ctx, result, failedBefore));
  return result.state === 'merged' ? 0 : 1;
}

/** The printed lines of an aborted wave. */
function abortLines(result) {
  const lines = [`wave ${result.record.id} aborted: ${result.removed.length} worktree${result.removed.length === 1 ? '' : 's'} removed`];
  if (result.kept.length > 0) lines.push('kept (they hold commits): ' + result.kept.join(', '));
  lines.push('next: forgectl wave plan, or build the tasks in sequence');
  return lines;
}

async function abort(ctx, argv) {
  noArgs(argv, 'abort');
  const record = openOrRefuse(ctx);
  const result = await refusing(() => require('../lib/wavemerge').abortWave(ctx, record));
  ctx.out.lines(abortLines(result));
  return 0;
}

// #endregion

// #region Authors

function ruleOf(ac) {
  const m = /^AC-(\d+)/.exec(ac);
  return m ? 'R-' + m[1] : 'R-000';
}

function byRule(acs) {
  const sets = [];
  for (const ac of acs) {
    const rule = ruleOf(ac.id);
    const set = sets.find((item) => item.rule === rule) || sets[sets.push({ rule, acs: [] }) - 1];
    set.acs.push(ac.id);
  }
  return sets;
}

function twoGroups(m, acs) {
  const sets = byRule(acs);
  const half = Math.max(MIN_GROUP, Math.ceil(acs.length / 2));
  const groups = [{ rules: [], acs: [] }, { rules: [], acs: [] }];
  for (const set of sets) {
    const target = groups[0].acs.length < half && groups[1].acs.length === 0 ? groups[0] : groups[1];
    target.rules.push(set.rule);
    target.acs.push(...set.acs);
  }
  if (groups[0].acs.length < MIN_GROUP || groups[1].acs.length < MIN_GROUP) return null;
  return groups.map((group) => ({ part: `${m} ${group.rules.join(' ')}`, acs: group.acs }));
}

/**
 * Split the acceptance tests of a milestone between test authors: authorGroups({ milestone, coverage, depth }) -> [{ part, acs }].
 * Standard: 1 group, or 2 from 8 AC with an automated level (split by R, at least 4 AC each). Deep: one group per test level, at most 4.
 */
function authorGroups(input) {
  const { milestoneNumber } = require('../lib/waveplan');
  const m = 'M' + input.milestone;
  const map = input.coverage || {};
  const acs = Object.keys(map)
    .filter((id) => /^AC-/.test(id) && milestoneNumber(map[id].milestone) === input.milestone && AUTOMATED.includes(map[id].level))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .map((id) => ({ id, level: map[id].level }));
  if (acs.length === 0) return [];
  if (input.depth === 'deep') {
    return AUTOMATED.map((level) => ({ part: `${m} level:${level}`, acs: acs.filter((ac) => ac.level === level).map((ac) => ac.id) }))
      .filter((group) => group.acs.length > 0).slice(0, MAX_AUTHORS);
  }
  const split = acs.length >= SPLIT_FROM ? twoGroups(m, acs) : null;
  return split || [{ part: m, acs: acs.map((ac) => ac.id) }];
}

/** The printed lines of an author split. */
function authorLines(milestone, groups, base) {
  const m = 'M' + milestone;
  if (groups.length === 0) return [`authors ${m}: none (no AC with an automated level in ${m})`];
  const total = groups.reduce((sum, group) => sum + group.acs.length, 0);
  const lines = [`authors ${m}: ${groups.length} group${groups.length === 1 ? '' : 's'} (${total} AC), base ${short(base)}`];
  groups.forEach((group, index) => lines.push(`${index === 0 ? '1. ' : '   '}Run: forgectl brief test-author --part "${group.part}"`));
  lines.push(groups.length === 1
    ? '2. Start the agent with the printed prompt, run_in_background false.'
    : `2. Start the ${groups.length} agents in ONE message with the printed prompts, run_in_background false.`);
  lines.push(`3. For each returned agent: forgectl task hold ${m} --from <its worktreePath>`);
  return lines;
}

function authors(ctx, argv) {
  const wanted = milestoneFlag(argv, 'authors');
  const { git } = libs();
  if (isSmall(ctx)) throw refusal(1, 'refused: waves are off for tier S and quick');
  const milestone = wanted === null ? ctx.state().milestone : wanted;
  if (milestone === null || milestone === undefined) throw refusal(1, 'refused: no milestone is open in this feature: waves run in the build phase');
  const found = Object.assign(planText(ctx), { milestone });
  const first = firstOf(found);
  if (!first || taskStates(ctx)[first.id] !== 'done') {
    throw refusal(1, `refused: the contracts task ${first ? first.id : '(none)'} of M${milestone} is not done yet`);
  }
  const groups = authorGroups({ milestone, coverage: found.contract.coverage, depth: ctx.feature.control.depth });
  const base = git.headSha(ctx.repo.top);
  ctx.append('wave.authors-planned', { milestone, base, groups });
  ctx.out.lines(authorLines(milestone, groups, base));
  return 0;
}

// #endregion

const SUBS = { plan, start, status, merge, abort, authors };

module.exports = {
  name: 'wave',
  summary: 'Parallel build waves: plan, start, status, merge, abort, and the split of test authors',
  usage: USAGE,
  needs: { feature: true },
  planLines,
  startLines,
  statusLines,
  mergeLines,
  abortLines,
  authorGroups,
  authorLines,
  taskStates,
  recipeHot,
  ensureExclude,
  async run(ctx, argv) {
    const sub = argv[0];
    if (typeof sub !== 'string' || !Object.prototype.hasOwnProperty.call(SUBS, sub)) throw refusal(2, 'wave: usage: ' + USAGE);
    return SUBS[sub](ctx, argv.slice(1));
  },
};
