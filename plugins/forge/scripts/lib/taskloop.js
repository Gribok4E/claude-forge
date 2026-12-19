'use strict';
const fs = require('node:fs');
const path = require('node:path');
const git = require('./git');
const gitdir = require('./gitdir');
const hash = require('./hash');
const jsonfile = require('./jsonfile');
const live = require('./live');
const store = require('./store');
const plandoc = require('./plandoc');
const baselineLib = require('./baseline');
const evidence = require('./evidence');
const failfacts = require('./failfacts');
const runner = require('./runner');
const verdict = require('./verdict');
const { ALWAYS_EXCLUDED, codeInDocs } = require('./treeid');

const TEST_GLOBS = [
  '**/tests/**', '**/test/**', '**/__tests__/**', '**/e2e/**', '**/*Tests/**', '**/*.Tests/**', '**/*Tests.cs',
  '**/*.test.*', '**/*.spec.*', '**/test_*.py',
];
const EVENT_TYPES = [
  'task.started', 'task.red', 'task.green', 'task.committed', 'task.retried', 'acceptance.held', 'test.reopened',
  'rework.started', 'evidence.staled', 'change.assessed',
];
const OPEN_STATES = ['started', 'red', 'green', 'stopped'];
const MANUAL_LEVELS = ['manual', 'nv'];
const MAX_FAILS = 3;
const MAX_REOPEN = 2;
const MAX_EVENT_NAMES = 20;
const MAX_RED_NAMES = 500;
const NAME_CHARS = 120;
const MAX_DEPS = 50;
const MAX_ROWS = 200;
const IMPORT_SPEC = /\brequire\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)|\bfrom\s+['"](\.{1,2}\/[^'"]+)['"]|\bimport\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g;
const IMPORT_EXT = ['', '.js', '.ts', '.mjs', '.cjs', '.jsx', '.tsx', '.mts', '.cts', '/index.js', '/index.ts'];
const STEP = 'task';
const HOLD_TASK = 'task hold';

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function refuse(message) {
  return fail('EREFUSED', message);
}

/** A refusal with lines that forgectl prints next to it: what a person would look up in the log. */
function refuseWith(details, message) {
  return Object.assign(refuse(message), { details });
}

function guarded(name) {
  try {
    return require(name);
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND' && String(err.message).includes(name.replace(/^\.\//, ''))) return null;
    throw err;
  }
}

function needFeature(ctx) {
  if (!ctx || !ctx.feature || !ctx.repo) throw fail('ENOFEATURE', 'no forge feature on this branch');
  return ctx.feature;
}

function short(sha) {
  return String(sha || '').slice(0, 7);
}

function lower(rel) {
  return String(rel).replace(/\\/g, '/').replace(/^\.\//, '').normalize('NFC').toLowerCase();
}

function cut(text, max) {
  const line = String(text).replace(/\s+/g, ' ').trim();
  return line.length > max ? line.slice(0, max - 3) + '...' : line;
}

function listed(items, max) {
  const shown = items.slice(0, max).join(', ');
  return items.length > max ? `${shown}, ... ${items.length - max} more` : shown;
}

function milestoneName(n) {
  return typeof n === 'number' ? `M${n}` : null;
}

// #region Globs

function globRegExp(glob) {
  let text = String(glob).replace(/\\/g, '/').replace(/^\.\//, '');
  if (text.endsWith('/')) text += '**';
  let source = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '*' && text[i + 1] === '*') {
      const slash = text[i + 2] === '/';
      source += slash ? '(?:.*/)?' : '.*';
      i += slash ? 2 : 1;
    } else if (ch === '*') {
      source += '[^/]*';
    } else if (ch === '?') {
      source += '[^/]';
    } else {
      source += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`, 'i');
}

/** True when the repo-relative file matches one of the globs ('**', '*', '?', a trailing '/'; no case). A glob without '/' also matches the file name alone. */
function globMatch(file, globs) {
  const rel = String(file).replace(/\\/g, '/').replace(/^\.\//, '');
  const name = rel.slice(rel.lastIndexOf('/') + 1);
  return (Array.isArray(globs) ? globs : [globs]).some((glob) => {
    if (typeof glob !== 'string' || glob.trim() === '') return false;
    const test = globRegExp(glob.trim());
    return test.test(rel) || (!glob.includes('/') && test.test(name));
  });
}

/**
 * The test-file globs of a card: the entries of its "files" line that match TEST_GLOBS, else TEST_GLOBS.
 * <remarks>Never reads the free text of the "tests" line: a word there could name a production file.</remarks>
 */
function testGlobsOf(card) {
  const files = Array.isArray(card && card.files) ? card.files : [];
  const globs = files.filter((file) => typeof file === 'string' && file.trim() !== '' && globMatch(file.trim(), TEST_GLOBS)).map((file) => file.trim());
  return globs.length > 0 ? globs : TEST_GLOBS;
}

/** The test files of a task among the changed files: the test entries of the card's "files" line, else TEST_GLOBS. */
function testFiles(card, changedFiles) {
  const globs = testGlobsOf(card);
  return (Array.isArray(changedFiles) ? changedFiles : []).filter((file) => globMatch(file, globs));
}

let qualityGlobs = null;

/** True for a file that any test pattern names: the test entries of the card, TEST_GLOBS or testGlobs of rules/quality.json. */
function looksLikeTest(card, file) {
  if (qualityGlobs === null) qualityGlobs = require('./quality').data().testGlobs || [];
  return globMatch(file, testGlobsOf(card)) || globMatch(file, TEST_GLOBS) || globMatch(file, qualityGlobs);
}

function isFile(top, rel) {
  try {
    return fs.statSync(path.join(top, ...rel.split('/'))).isFile();
  } catch (err) {
    return false;
  }
}

/**
 * The local test helpers that test files load (require, import, import()): files inside the repo, not in node_modules, that a test pattern names.
 * @remarks A helper of a frozen test is frozen with it, else an edit of the helper could empty the test. Code under test is never a helper here.
 */
function testDeps(top, card, files) {
  const seen = new Set(files.map(lower));
  const queue = files.slice();
  const out = [];
  while (queue.length > 0 && out.length < MAX_DEPS) {
    const file = queue.shift();
    const text = textOrNull(path.join(top, ...file.split('/')));
    if (text === null) continue;
    for (const m of text.matchAll(IMPORT_SPEC)) {
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(file), m[1] || m[2] || m[3]));
      if (base === '..' || base.startsWith('../')) continue;
      const hit = IMPORT_EXT.map((ext) => base + ext).find((rel) => isFile(top, rel));
      if (!hit || seen.has(lower(hit)) || hit.split('/').includes('node_modules') || !looksLikeTest(card, hit)) continue;
      seen.add(lower(hit));
      out.push(hit);
      queue.push(hit);
    }
  }
  return out.sort();
}

// #endregion

// #region Fold

function newTask() {
  return {
    state: 'todo', enabling: false, milestone: null, checkout: null, head: null, redRun: null, redFailed: [], fails: 0, retries: 0,
    greenTree: null, greenRun: null, commit: null, flaky: [], stale: false, redIds: [], proven: [], unchangedIds: [], rounds: 0, redBefore: [], redVoid: false,
  };
}

/**
 * Freeze the test files of an event.
 * @remarks A red run never takes over a file that another task froze: only task start (held tests) and test.reopened move a file.
 */
function freeze(out, tests, task, kind, replaced) {
  if (!tests || typeof tests !== 'object') return;
  for (const file of Object.keys(tests)) {
    const key = lower(file);
    if (kind === 'task' && out.frozen[key] && out.frozen[key].task !== task) continue;
    const held = kind === 'held' || out.heldPaths.has(key);
    if (held) out.heldPaths.add(key);
    const was = (replaced && replaced[file]) || (out.frozen[key] && out.frozen[key].was) || null;
    out.frozen[key] = { task, sha256: tests[file], kind: held ? 'held' : 'task', path: file };
    if (was) out.frozen[key].was = was;
  }
}

function sameOrRow(id, changed) {
  return changed.some((item) => id === item || id.startsWith(item + '.'));
}

const FOLD = {
  'task.started'(out, t, d, e) {
    Object.assign(t, newTask(), {
      state: 'started', enabling: Boolean(d.enabling), milestone: d.milestone === undefined ? null : d.milestone,
      checkout: d.checkout || '.', head: e.head || null, retries: t.retries, proven: t.proven, rounds: t.rounds,
    });
    freeze(out, d.tests, d.task, 'held', d.replaced);
    delete out.openRework[String(d.milestone)];
    delete out.openRework.finish;
  },
  'task.red'(out, t, d) {
    if (t.state !== 'stopped') t.state = 'red';
    t.redRun = d.run || null;
    t.redVoid = false;
    t.redFailed = Array.isArray(d.failed) ? d.failed : [];
    t.redIds = Array.isArray(d.acs) ? d.acs : [];
    t.unchangedIds = Array.isArray(d.unchanged) ? d.unchanged : [];
    if (t.unchangedIds.length > 0) out.unchanged.push({ task: d.task, milestone: d.milestone === undefined ? t.milestone : d.milestone, ids: t.unchangedIds, decision: d.decision || null });
    freeze(out, d.tests, d.task, 'task');
  },
  'task.green'(out, t, d) {
    if (d.verdict !== 'pass') {
      if (d.refused === true) return;
      t.fails += 1;
      if (t.fails >= MAX_FAILS) t.state = 'stopped';
      return;
    }
    if (d.enabling === true) t.enabling = true;
    Object.assign(t, { state: 'green', greenTree: d.tree || null, greenRun: d.run || null, flaky: Array.isArray(d.flaky) ? d.flaky : [] });
  },
  'task.committed'(out, t, d) {
    Object.assign(t, { state: 'done', commit: d.commit || null, stale: false, proven: [...new Set(t.proven.concat(t.redIds, t.unchangedIds))], rounds: t.rounds + 1, redBefore: [] });
    for (const key of Object.keys(out.frozen)) {
      if (out.frozen[key].task === d.task && out.frozen[key].kind === 'task') delete out.frozen[key];
    }
  },
  'task.retried'(out, t) {
    t.fails = 0;
    t.retries += 1;
    if (t.state === 'stopped') t.state = t.redRun ? 'red' : 'started';
  },
};

/**
 * The task state from ledger events (pure): { tasks: { id: { state, enabling, milestone, checkout, head, redRun, redFailed, fails,
 * retries, greenTree, greenRun, commit, flaky, stale } }, frozen: { lowerPath: { task, sha256, kind, path } }, held: { milestone: files },
 * reopened: [], reworks: { milestone: n }, openRework: { milestone: { count, reason, head } }, touched: [IDs a change named] }.
 * States: todo, started, red, green, done, stopped. `rounds` counts the committed rounds of a task.
 * @remarks A task.green event with `refused: true` (scope or frozen-test refusal) is no failed run. `proven` holds the IDs that had a red record
 * in an earlier committed round of the task or before a test of the open round was reopened, or that a decision marked unchanged
 * (`unchanged`: [{ task, milestone, ids, decision }]);
 * a change that names an ID removes it. `redBefore` holds the red runs of the open round whose test was reopened; a change that hit the red task empties it. A rework is open until a task of its milestone starts. The test files of a red run stay frozen
 * until the task is committed, so a second green checks them too.
 */
function fold(events) {
  const out = { tasks: {}, frozen: {}, held: {}, reopened: [], unchanged: [], reworks: {}, openRework: {}, touched: [], heldPaths: new Set() };
  const taskOf = (id) => {
    if (!out.tasks[id]) out.tasks[id] = newTask();
    return out.tasks[id];
  };
  for (const event of Array.isArray(events) ? events : []) {
    const d = event && event.data && typeof event.data === 'object' ? event.data : {};
    if (FOLD[event.type] && typeof d.task === 'string') {
      FOLD[event.type](out, taskOf(d.task), d, event);
    } else if (event.type === 'acceptance.held') {
      out.held[String(d.milestone)] = Array.isArray(d.files) ? d.files : [];
      out.unchanged = out.unchanged.filter((item) => !(item.task === HOLD_TASK && item.milestone === d.milestone));
      if (Array.isArray(d.unchanged) && d.unchanged.length > 0) out.unchanged.push({ task: HOLD_TASK, milestone: d.milestone, ids: d.unchanged, decision: d.decision || null });
    } else if (event.type === 'test.reopened') {
      const t = out.tasks[d.task];
      const was = out.frozen[lower(d.file || '')];
      delete out.frozen[lower(d.file || '')];
      out.reopened.push({ file: d.file, task: d.task, kind: d.kind || null, reason: d.reason || null, decision: d.decision || null, milestone: t ? t.milestone : null, sha256: was ? was.sha256 : null });
      if (t && t.redRun && !t.redVoid && !t.redBefore.includes(t.redRun)) t.redBefore = t.redBefore.concat(t.redRun);
      if (t && (t.state === 'red' || t.state === 'green')) {
        Object.assign(t, { state: 'started', redRun: null, redFailed: [], greenTree: null, greenRun: null, proven: [...new Set(t.proven.concat(t.redIds, t.unchangedIds))] });
      }
    } else if (event.type === 'rework.started') {
      out.reworks[String(d.milestone)] = (out.reworks[String(d.milestone)] || 0) + 1;
      out.openRework[String(d.milestone)] = { count: out.reworks[String(d.milestone)], reason: d.reason || '', head: event.head || null };
    } else if (event.type === 'change.assessed') {
      const changed = (Array.isArray(d.changed) ? d.changed : []).concat(Array.isArray(d.removed) ? d.removed : []);
      for (const t of Object.values(out.tasks)) for (const key of ['proven', 'redIds', 'unchangedIds']) t[key] = t[key].filter((id) => !sameOrRow(id, changed));
      for (const id of Array.isArray(d.redTasks) ? d.redTasks : []) if (out.tasks[id]) Object.assign(out.tasks[id], { redBefore: [], redVoid: true });
      for (const id of changed.concat(Array.isArray(d.added) ? d.added : [])) if (typeof id === 'string' && !out.touched.includes(id)) out.touched.push(id);
    } else if (event.type === 'evidence.staled') {
      for (const id of Array.isArray(d.tasks) ? d.tasks : []) {
        if (out.tasks[id] && out.tasks[id].state === 'done') Object.assign(out.tasks[id], { state: 'todo', stale: true });
      }
    }
  }
  delete out.heldPaths;
  return out;
}

/** The fold of the ledger of the feature. */
function state(ctx) {
  needFeature(ctx);
  return fold(store.events(ctx, { type: EVENT_TYPES }));
}

/** The id of a checkout in events: '.' for the main checkout, else the path of the linked worktree from the main checkout. */
function checkoutId(repo) {
  if (!repo || !repo.linked || !repo.commonDir) return '.';
  return path.relative(path.dirname(repo.commonDir), repo.top).split(path.sep).join('/') || '.';
}

function checkoutOf(ctx, checkout) {
  if (checkout === undefined || checkout === null) return checkoutId(ctx.repo);
  if (!path.isAbsolute(String(checkout))) return String(checkout).replace(/\\/g, '/');
  const repo = gitdir.findRepo(checkout);
  return repo && store.paths.same(repo.commonDir, ctx.repo.commonDir) ? checkoutId(repo) : null;
}

function openIn(st, checkout) {
  const id = Object.keys(st.tasks).find((key) => OPEN_STATES.includes(st.tasks[key].state) && st.tasks[key].checkout === checkout);
  return id === undefined ? null : Object.assign({ id }, st.tasks[id]);
}

/** The open task of a checkout (started, red, green or stopped), or null. checkout: an id, a folder, or nothing for the checkout of ctx. */
function openTask(ctx, checkout) {
  return openIn(state(ctx), checkoutOf(ctx, checkout));
}

// #endregion

// #region Plan

function isSmall(ctx) {
  return ctx.feature.control.tier === 'S';
}

function planFile(ctx) {
  return isSmall(ctx) ? 'spec.md' : 'plan.md';
}

function fixCards(ctx, list) {
  let text;
  try {
    text = fs.readFileSync(path.join(ctx.feature.docsAbs, plandoc.FIXES), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return [];
    throw err;
  }
  const seen = new Set(list.map((card) => card.id));
  return plandoc.parseTasks(text).map((card) => {
    const twice = seen.has(card.id);
    seen.add(card.id);
    return Object.assign(card, { fixes: true, twice });
  });
}

/**
 * The task cards of the feature, in plan order. Throws ENOPLAN when the document is missing.
 * @remarks Tier S adds the cards of fixes.md (marked fixes: true) after the cards of spec.md.
 */
function cards(ctx) {
  const feature = needFeature(ctx);
  let text;
  try {
    text = fs.readFileSync(path.join(feature.docsAbs, planFile(ctx)), 'utf8');
  } catch (err) {
    throw fail('ENOPLAN', `${feature.docsRel}/${planFile(ctx)} does not exist`);
  }
  const list = plandoc.parseTasks(text);
  return isSmall(ctx) ? list.concat(fixCards(ctx, list)) : list;
}

function cardProblemsOf(card) {
  if (!card.fixes) return card.short ? [] : plandoc.cardProblems(card);
  const out = plandoc.fixCardProblems(card);
  if (card.twice) out.unshift(`${card.id} is used twice: give the card of ${plandoc.FIXES} a new id`);
  return out;
}

/**
 * The refusal text while code is locked, or null. It is the text of the pre-write gate.
 * @remarks A gate that was never approved or proposed (why "none") is left to approvedContract.
 */
function lockProblem(ctx) {
  const lock = store.lockState(ctx);
  if (lock.code !== 'locked' || lock.why === 'none') return null;
  const messages = require('./gate').messages;
  if (lock.why === 'stale') return messages['G-CHANGED']({ file: lock.doc || 'a document', gate: lock.gate });
  if (!lock.gate) return `forge: code is locked (${lock.why}). Run: forgectl status`;
  const control = ctx.feature.control;
  const open = store.gatesFor(control).filter((name) => !(control.gates[name] && control.gates[name].approved));
  return messages['G-LOCKED']({ slug: ctx.feature.name, gates: (open.length > 0 ? open : [lock.gate]).join(', '), next: lock.gate });
}

/** The refusal text for a card with the title "(withdrawn)", or null. An open task of such a card has one way back: its old title. */
function withdrawnText(ctx, id) {
  const card = plandoc.withdrawnTasks(fs.readFileSync(path.join(ctx.feature.docsAbs, planFile(ctx)), 'utf8')).find((item) => item.id === id);
  if (!card) return null;
  const t = state(ctx).tasks[id];
  if (!t || !OPEN_STATES.includes(t.state)) return `the card of ${id} is withdrawn in ${planFile(ctx)}. Its work is in: ${card.mergedInto.join(', ') || 'no task'}`;
  return `the card of ${id} has "(withdrawn)" in its title, but the task is open (${t.state}). Way back: write its old title in ${planFile(ctx)} again ("### ${id} <title>") `
    + `and commit ${planFile(ctx)}. Then: ${finishCommand(id, t)}. Withdraw a card only when its task is not open.`;
}

function cardOf(ctx, id, list) {
  const all = list || cards(ctx);
  const card = all.find((item) => item.id === id);
  if (card) return card;
  const withdrawn = withdrawnText(ctx, id);
  if (withdrawn) throw fail('ENOTASK', withdrawn);
  throw all.length === 0 ? refuse('the plan has no task cards') : fail('ENOTASK', `unknown task ${id}`);
}

function approvedContract(ctx) {
  try {
    return plandoc.loadContract(ctx, { approved: true });
  } catch (err) {
    if (err.code !== 'EPLAN_NOFILE') throw err;
    throw fail('ENOPLAN', `no approved plan: ${err.message}. Run: forgectl propose ${isSmall(ctx) ? 'spec' : 'plan'}, then the user types the line that it prints`);
  }
}

/** The approved contract for a run of repo code. Refuses when the working contract differs from the approved one. */
function runContract(ctx) {
  const contract = approvedContract(ctx);
  let working = null;
  try {
    working = plandoc.loadContract(ctx).hash;
  } catch (err) {
    if (err.code !== 'EPLAN_NOFILE') throw err;
  }
  if (working !== contract.hash) {
    const rel = `${ctx.feature.docsRel}/${contract.source}`;
    const part = isSmall(ctx) ? '' : ' (the part above the marker)';
    throw refuse(`${rel}${part} changed after the approval of gate ${contract.gate}. Wanted: forgectl propose ${contract.gate}, then the user types the line that it prints. By mistake: forgectl change revert ${rel}`);
  }
  return contract;
}

/** True when the plan has coverage rows and each one is manual or nv: the user wants no automated tests. */
function allManual(coverage) {
  const rows = Object.values(coverage || {});
  return rows.length > 0 && rows.every((row) => MANUAL_LEVELS.includes(row.level));
}

/** True when the baseline has level none and the plan of the working tree has no automated ID. Every gate summary then says so. */
function withoutTests(ctx) {
  const base = baselineLib.read(ctx);
  if (!base || base.level !== 'none') return false;
  try {
    return allManual(plandoc.loadContract(ctx).coverage);
  } catch (err) {
    if (err.code !== 'EPLAN_NOFILE') throw err;
    return false;
  }
}

function isEnablingCard(card) {
  return card.covers.length === 0 && Boolean(card.enabling);
}

/**
 * True when a task needs no red record: a card with "enabling: T-nnn" and no covers, or a task of a feature that started with no tests (baseline level none).
 * @remarks With level none only the first task that started counts, also when it starts again: it creates the test setup. Every later task is test-first.
 * When the plan has no automated ID at all (the user wants no tests), no task needs a red record.
 */
function isEnabling(card, base, st, coverage) {
  if (isEnablingCard(card)) return true;
  if (!base || base.level !== 'none') return false;
  if (allManual(coverage)) return true;
  const first = Object.keys(st.tasks)[0];
  return first === undefined || first === card.id;
}

/** The IDs of a card that need a failing test: every covered ID whose level is not manual or nv. */
function automatedIds(card, coverage) {
  return card.covers.filter((id) => {
    const row = coverage && coverage[id];
    return row ? !MANUAL_LEVELS.includes(row.level) : /^AC-/.test(id);
  });
}

function milestoneIds(coverage, name) {
  return Object.keys(coverage || {}).filter((id) => coverage[id].milestone === name && !MANUAL_LEVELS.includes(coverage[id].level)).sort();
}

// #endregion

// #region Git

function underDocs(rel, docsRel) {
  const file = lower(rel);
  return [].concat(docsRel || []).filter(Boolean).some((item) => {
    const base = lower(item).replace(/\/+$/, '');
    return file === base || file.startsWith(base + '/');
  });
}

/** True for a document under the docs folder: a source file there (codeInDocs) is code, not a document. */
function isDocument(rel, docsRel) {
  const file = String(rel).replace(/\\/g, '/').replace(/^\.\//, '');
  return [].concat(docsRel || []).filter(Boolean).some((item) => {
    const base = lower(item).replace(/\/+$/, '');
    if (lower(file) === base) return true;
    return lower(file).startsWith(base + '/') && !codeInDocs(file.slice(base.length + 1));
  });
}

/** The paths that are no code for the task checks: the docs folder of the feature and the domain file. */
function docsOf(ctx) {
  return [ctx.feature.docsRel, ctx.feature.control && ctx.feature.control.domainPath].filter(Boolean);
}

/** Make the result files of the approved verify block git-ignored. Returns the added patterns. */
function ignoreResults(ctx) {
  let contract = null;
  try {
    contract = plandoc.loadContract(ctx, { approved: true });
  } catch (err) {
    return [];
  }
  return runner.ignoreResults(ctx.repo, contract.verify).added;
}

function ignoredLine(added) {
  return added.length > 0 ? [`result files git-ignored (.git/info/exclude): ${listed(added, 5)}`] : [];
}

function isAgentWorktree(rel) {
  const file = lower(rel);
  return ALWAYS_EXCLUDED.some((dir) => file === dir || file.startsWith(dir + '/'));
}

function isCode(file, docsRel) {
  return !isDocument(file, docsRel) && !isAgentWorktree(file);
}

function dirtyCode(top, docsRel) {
  return git.statusPorcelain(top).map((entry) => entry.path).filter((file) => isCode(file, docsRel)).sort();
}

/** Files that differ from the base commit, with untracked files, without the documents. A rename gives both paths. */
function changedSince(top, base, docsRel) {
  const names = new Set();
  for (const entry of git.statusPorcelain(top)) {
    names.add(entry.path);
    if (entry.origPath) names.add(entry.origPath);
  }
  if (base) {
    const r = git.git(top, ['diff', '--name-only', '--no-renames', '-z', base]);
    if (r.code === 0) for (const name of r.stdout.split('\0')) if (name !== '') names.add(name);
  }
  return [...names].filter((file) => isCode(file, docsRel)).sort();
}

function freshTree(ctx, top) {
  return live.tree(top ? { top } : ctx.repo, ctx.feature.docsRel);
}

function fileHash(top, rel) {
  return hash.fileDocHash(path.join(top, ...rel.split('/')));
}

function commitOfTask(ctx, id, head) {
  const base = head || (ctx.feature.control.base && ctx.feature.control.base.sha);
  const r = git.git(ctx.repo.top, ['log', '--format=%H%x09%s', base ? `${base}..HEAD` : 'HEAD', '-n', '500']);
  if (r.code !== 0) return null;
  const line = r.stdout.split(/\r?\n/).find((row) => new RegExp(`^[0-9a-f]+\\t\\W*${id}\\b`).test(row));
  return line ? line.split('\t')[0] : null;
}

// #endregion

// #region Runs

function targetsGuard(ctx) {
  const targets = guarded('./targets');
  if (!targets || typeof targets.guard !== 'function') return { ok: false, reason: 'the targets check is not installed', runEnv: {} };
  return targets.guard(ctx, 'unit');
}

function envOf(guard, verify) {
  const env = Object.assign({}, guard.runEnv);
  for (const item of verify.env || []) {
    const at = String(item).indexOf('=');
    if (at > 0) env[item.slice(0, at)] = item.slice(at + 1);
  }
  return env;
}

function logPath(ctx, file) {
  const rel = path.relative(ctx.repo.top, file);
  return rel.startsWith('..') || path.isAbsolute(rel) ? file : rel.split(path.sep).join('/');
}

/**
 * Run the task line of the approved contract once and read its result files:
 * { run, record, r, set, base, error, log }. options: { kind, task, milestone, top, tree }.
 */
async function runTaskLine(ctx, contract, options) {
  const opts = options || {};
  const guard = targetsGuard(ctx);
  if (!guard.ok) throw refuse(`data targets are not confirmed: run forgectl targets (${cut(guard.reason, 200)})`);
  const verify = contract.verify;
  const parsed = plandoc.tokenize(verify.task || '');
  if (parsed.error || !parsed.tokens || parsed.tokens.length === 0) throw refuse('the approved plan has no task line in its forge-verify block: the user types /forge:change');
  const top = opts.top || ctx.repo.top;
  const base = baselineLib.read(ctx);
  const run = evidence.newRun(ctx, {
    kind: opts.kind, scope: 'task', task: opts.task || null, milestone: opts.milestone, tree: opts.tree,
    contract: contract.hash, baseline: base ? hash.fileDocHash(baselineLib.file(ctx)) : null,
  });
  const cwd = path.join(top, ...String(verify.cwd || '.').split(/[\\/]/));
  const resultsDir = run.resultsDir(STEP);
  const r = await runner.runLine(parsed.tokens, {
    cwd, env: envOf(guard, verify), resultsDir, logFile: run.logFile, scope: 'task', task: opts.task || '',
    timeoutMs: verify.timeout ? Number(verify.timeout) * 1000 : undefined, contract,
  });
  const files = run.keep(STEP, runner.collectResults(contract, { cwd, resultsDir, sinceMs: r.startedMs }));
  const set = verdict.readRun(files, { pluginRoot: ctx.pluginRoot });
  run.record.ids = set.ids;
  return { run, record: run.record, r, set, base, error: r.exit === 124 || r.exit === 127 ? r.error || `exit ${r.exit}` : null, log: logPath(ctx, run.logFile) };
}

function closeRun(result, status, reasons, extra) {
  const { run, record, r, set } = result;
  record.status = status;
  record.steps = [{
    id: STEP, owner: '05', row: true, status: status === 'invalid' ? 'error' : status, exit: r.exit, seconds: r.seconds,
    counts: verdict.countsOf(set), reasons: reasons || [], failed: verdict.failedNames(set, MAX_RED_NAMES),
  }];
  Object.assign(record, extra);
  run.finish(record);
  return record;
}

function lastWasError(ctx, id, run) {
  const last = evidence.list(ctx, { scope: 'task', task: id, finished: true }).find((record) => record.run !== run);
  return Boolean(last) && last.status === 'error';
}

/** What failed in a run, for the screen: the failed tests with their messages, else the last lines of the output. */
function failureLines(result, tests) {
  const lines = failfacts.failedTests(tests || []);
  if (lines.length > 0) return [`what failed in ${result.run.run}:`, ...lines];
  const last = failfacts.tail(result.run.logFile);
  return last.length > 0 ? [`last lines of ${result.run.run}:`, ...last] : [];
}

function errorRefusal(ctx, id, result) {
  const twice = lastWasError(ctx, id, result.run.run);
  closeRun(result, 'error', [result.error]);
  const details = failureLines(result);
  if (twice) return refuseWith(details, `STOP: the environment fails twice. Run /forge:doctor and tell the user. log: ${result.log}`);
  return refuseWith(details, `${id || 'the run'} error: ${cut(result.error, 160)}. The run does not count. Run it again. log: ${result.log}`);
}

function failedOutside(result) {
  const names = new Set(baselineLib.outside(result.set.result, result.base).failed);
  return result.set.result.tests.filter((test) => test.outcome === 'failed' && names.has(baselineLib.testName(test))).map(verdict.displayName).sort();
}

function holds(item, id) {
  return item.ids.has(id) || item.ids.has(id.replace(/\.\d+$/, ''));
}

/**
 * The IDs a test proves: the first ID of its name that a card holds, and the IDs right behind it ("AC-001.1, AC-001.3 ...").
 * @remarks An ID later in the sentence is only told about: "AC-001.3 a text that breaks BR-001" is a test of AC-001.3.
 */
function leadingIds(name, pattern, known) {
  const text = String(name);
  const found = [...text.matchAll(pattern)].map((m) => ({ id: verdict.normalizeId(m[0]), from: m.index, to: m.index + m[0].length }));
  const first = found.findIndex((item) => known(item.id));
  if (first === -1) return [];
  let last = first;
  while (last + 1 < found.length && /^[\s,;&+/()_-]*(?:and[\s_]+)?$/i.test(text.slice(found[last].to, found[last + 1].from))) last += 1;
  return found.slice(first, last + 1).map((item) => item.id);
}

/** The rule rows that the free "tests" line of a card names: "BR-002.1 to BR-002.4", "BR-002.1..4", "BR-002.6". */
function rowsOf(tests) {
  const out = new Set();
  for (const m of String(tests || '').matchAll(/(BR-\d{3})\.(\d+)(?:\s*(?:\.\.|to|-|–)\s*(?:\1\.)?(\d+)(?![\d-]))?/g)) {
    const to = m[3] === undefined ? Number(m[2]) : Math.min(Number(m[3]), Number(m[2]) + MAX_ROWS);
    for (let n = Number(m[2]); n <= to; n += 1) out.add(`${m[1]}.${n}`);
  }
  return out;
}

/**
 * True when a failing test of this ID stops the task. own and later: the cards that are started or done, and the cards that wait.
 * @remarks Two cards may name the same rule. Its row belongs to the waiting card when only the "tests" line there names the row,
 * or when every other card with the rule names rows of it and not this one.
 */
function isOwnRow(id, own, later) {
  const mine = own.filter((item) => holds(item, id));
  if (mine.length === 0) return false;
  if (!/^BR-\d{3}\.\d+$/.test(id) || !later.some((item) => holds(item, id))) return true;
  if (mine.some((item) => item.rows.has(id))) return true;
  if (later.some((item) => holds(item, id) && item.rows.has(id))) return false;
  const rule = id.replace(/\.\d+$/, '.');
  return !mine.every((item) => [...item.rows].some((row) => row.startsWith(rule)));
}

/**
 * Failed tests outside the baseline that test only IDs of later cards of the same milestone (not started yet): baseline names.
 * The IDs of a card are its automated covers IDs and its rules (a test named "BR-004.5 ..." belongs to the card with "rules: BR-004").
 * The test author writes the held tests of a whole milestone, so the tests of a later card fail until that card is built.
 */
function laterHeldFailures(ctx, card, st, result, coverage) {
  if (!card.milestone || isSmall(ctx)) return [];
  const own = [];
  const later = [];
  for (const other of cards(ctx)) {
    if (other.milestone !== card.milestone) continue;
    const t = st.tasks[other.id];
    const waiting = other.id !== card.id && (!t || t.state === 'todo');
    (waiting ? later : own).push({ ids: new Set(automatedIds(other, coverage).concat(other.rules || [])), rows: rowsOf(other.tests) });
  }
  if (later.length === 0) return [];
  const known = (id) => own.concat(later).some((item) => holds(item, id));
  const pattern = verdict.idPattern(ctx.pluginRoot);
  const names = new Set(baselineLib.outside(result.set.result, result.base).failed);
  return result.set.result.tests.filter((test) => {
    if (test.outcome !== 'failed' || !names.has(baselineLib.testName(test))) return false;
    const ids = leadingIds(test.name, pattern, known);
    return ids.some((id) => later.some((item) => holds(item, id))) && !ids.some((id) => isOwnRow(id, own, later));
  }).map(baselineLib.testName);
}

function withExpected(base, names) {
  if (names.length === 0) return base;
  const record = base && base.kind !== 'empty' ? base : {};
  return Object.assign({}, record, { kind: record.kind || 'later-cards', failed: (record.failed || []).concat(names) });
}

/** The IDs that "task hold --unchanged" accepted for a milestone. Their passing held tests count; a red run needs no failing test for them. */
function heldUnchanged(st, milestone) {
  return [].concat(...st.unchanged.filter((item) => item.task === HOLD_TASK && item.milestone === milestone).map((item) => item.ids));
}

function onlyPasses(tests) {
  return Array.isArray(tests) && tests.length > 0 && tests.every((test) => test.status === 'passed');
}

/** The changed files of a task that no test pattern names. */
function codeFiles(card, changed) {
  return changed.filter((file) => !looksLikeTest(card, file));
}

/**
 * The IDs that "task red --unchanged" may not name: no change named them, and nothing shows that code from before this task does them.
 * @remarks Two things show it: no code file changed since the start of the task, or the tests of the ID passed in a green run of a committed
 * task before this start. So code that this task wrote before its red run never counts.
 */
function notFromBefore(ctx, card, st, t, ids) {
  const open = ids.filter((id) => !sameOrRow(id, st.touched));
  if (open.length === 0 || codeFiles(card, changedSince(ctx.repo.top, t.head, docsOf(ctx))).length === 0) return [];
  const start = store.lastEvent(ctx, 'task.started', (event) => event.data.task === card.id);
  const runs = evidence.list(ctx, { kind: 'task-green', finished: true }).filter((record) => record.status === 'green' && start && record.seq < start.seq
    && (record.task === card.id || (st.tasks[record.task] && st.tasks[record.task].state === 'done')));
  return open.filter((id) => !runs.some((record) => onlyPasses((record.ids || {})[id])));
}

/** The way out for IDs that have a passing test and no failing one, or an empty text. */
function unchangedHint(ctx, card, st, t, result, ids) {
  const passing = ids.filter((id) => onlyPasses(result.set.ids[id]));
  const blocked = notFromBefore(ctx, card, st, t, passing);
  const ok = passing.filter((id) => !blocked.includes(id));
  if (ok.length === 0) return '';
  return `. If code from before this task already does ${listed(ok, 12)}, ask the user, then: forgectl task red ${card.id} --unchanged ${ok.join(',')} --decision D-nnn`;
}

/** Why no test can fail here and what helps, when the hint for --unchanged does not fit. */
function wayOut(ctx, card, t, ids) {
  const code = codeFiles(card, changedSince(ctx.repo.top, t.head, docsOf(ctx)));
  if (code.length > 0) return `. Code of ${card.id} is there already: ${listed(code, 5)}. Way out: take it out, run forgectl task red ${card.id}, then write it again.`;
  if (ids.length > 0) return `. Way out: write a test for ${listed(ids, 12)} that fails, with the ID in its name, then: forgectl task red ${card.id}`;
  const where = card.fixes ? `in ${plandoc.FIXES}` : isSmall(ctx) ? 'in spec.md (its plan part is approved: the user types /forge:change)' : 'in plan.md';
  return `. Code from before ${card.id} does it already. Way out: put "enabling: T-nnn" (the task that built the code) into the card of ${card.id} ${where}, then: forgectl task green ${card.id}`;
}

/** The tests that were red earlier in this round, before a test file was reopened, and pass now. */
function redBeforeReopen(ctx, t, result) {
  const names = new Set(t.redBefore.flatMap((run) => (evidence.read(ctx, run) || {}).redFailed || []));
  return result.set.result.tests.filter((test) => test.outcome === 'passed').map(verdict.displayName).filter((name) => names.has(name));
}

function failingIds(result, ids) {
  return ids.filter((id) => !(result.set.ids[id] || []).some((item) => item.status === 'failed'));
}

// #endregion

// #region Held tests

function heldIndexFile(ctx) {
  return path.join(ctx.feature.paths.held, 'index.json');
}

function heldIndex(ctx) {
  const data = jsonfile.readJson(heldIndexFile(ctx));
  if (data === null) return [];
  if (!Array.isArray(data.files)) throw refuse('Invalid held index: index.json must contain a files array.');
  return data.files;
}

function heldCopy(ctx, milestone, rel) {
  return path.join(ctx.feature.paths.held, `M${milestone}`, ...rel.split('/'));
}

function linesOf(text) {
  return String(text).split(/\r?\n/).map((line) => line.replace(/\s+$/, '')).filter((line) => line !== '');
}

/** True when the new text keeps every line of the old text in the same order: only lines were added. */
function addsOnly(oldText, newText) {
  const old = linesOf(oldText);
  const now = linesOf(newText);
  let at = 0;
  for (const line of now) if (at < old.length && line === old[at]) at += 1;
  return at === old.length;
}

/**
 * The refusal when a new version of a test file changes the frozen tests of another task, or null.
 * @remarks New tests may be added to a frozen file. A changed or removed line of an old test needs task reopen-test, so it is listed at the gate.
 */
function frozenRewrite(ctx, st, id, rel, newText) {
  const item = st.frozen[lower(rel)];
  if (!item || item.task === id || newText === null) return null;
  const top = ctx.repo.top;
  const reopen = `forgectl task reopen-test ${item.path} --reason "<why, 10+ characters>"`;
  if (fileHash(top, item.path) !== item.sha256) return `frozen test changed: ${item.path}. Restore it, or run: ${reopen}`;
  if (addsOnly(textOrNull(path.join(top, ...item.path.split('/'))), newText)) return null;
  return `${item.path} is a frozen test of ${item.task}: the new version changes or removes its lines. Only new tests may be added. If an old test is wrong: ${reopen}`;
}

/** True for a reopened file that nobody froze again and that still has the text of its freeze. */
function stillAsReopened(ctx, st, rel) {
  const last = st.reopened.filter((entry) => lower(entry.file || '') === lower(rel)).pop();
  return Boolean(last && last.sha256) && !st.frozen[lower(rel)] && fileHash(ctx.repo.top, rel) === last.sha256;
}

/** The held files of a task that are reopened and not frozen: its next red run freezes them, changed or not. */
function openHeld(ctx, id, st) {
  return heldIndex(ctx).filter((item) => item.task === id || (Array.isArray(item.tasks) && item.tasks.includes(id))).map((item) => item.path)
    .filter((file) => !st.frozen[lower(file)] && isFile(ctx.repo.top, file) && st.reopened.some((entry) => lower(entry.file || '') === lower(file)));
}

/**
 * Copy the held tests of a task into the tree: { tests: { path: hash }, replaced: { path: hash before } }.
 * @remarks A file that exists is replaced only when it is still the version the test author extended. Else the call refuses before the first copy.
 * A reopened file is kept as it is and its current version is frozen: when nobody froze it again, or when another task changed and froze it again.
 * A file shared by several cards goes to each of them.
 * With `leaveOpen` a reopened file that is still the text of before stays open (`open`): the red run of the task freezes it, so the test can change first.
 */
function copyHeld(ctx, id, st, leaveOpen) {
  const top = ctx.repo.top;
  const isOpen = (item) => {
    const now = fileHash(top, item.path);
    if (now === null || !st.reopened.some((entry) => lower(entry.file || '') === lower(item.path))) return false;
    const frozen = st.frozen[lower(item.path)];
    return !frozen || (frozen.sha256 === now && now !== item.hash && now !== item.was);
  };
  const all = heldIndex(ctx).filter((item) => item.task === id || (Array.isArray(item.tasks) && item.tasks.includes(id)));
  const reopened = all.filter(isOpen);
  const open = leaveOpen ? reopened.filter((item) => stillAsReopened(ctx, st, item.path)) : [];
  const kept = reopened.filter((item) => !open.includes(item));
  const files = all.filter((item) => !reopened.includes(item));
  for (const item of files) {
    const now = fileHash(top, item.path);
    const frozen = st.frozen[lower(item.path)];
    if (frozen && now !== null && now !== item.hash && now !== item.was && now !== frozen.sha256) throw refuse(frozenRewrite(ctx, st, null, item.path, ''));
    if (now !== null && now !== item.hash && now !== item.was) {
      throw refuse(`held test would overwrite ${item.path}: the file exists with other content. Run the test author again: forgectl brief test-author --part M${item.milestone}`);
    }
    const rewrite = now === item.hash ? null : frozenRewrite(ctx, st, id, item.path, textOrNull(heldCopy(ctx, item.milestone, item.path)));
    if (rewrite) throw refuse(rewrite);
  }
  const tests = {};
  const replaced = {};
  for (const item of files) {
    const target = path.join(top, ...item.path.split('/'));
    const now = fileHash(top, item.path);
    if (now !== item.hash) {
      if (now !== null) replaced[item.path] = now;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(heldCopy(ctx, item.milestone, item.path), target);
    }
    tests[item.path] = item.hash;
  }
  for (const item of kept) tests[item.path] = fileHash(top, item.path);
  return { tests, replaced, kept: kept.map((item) => item.path), open: open.map((item) => item.path) };
}

/** The first card in plan order that owns a test file: a test file of the card that is inside its "files" globs, or names it in "tests". */
function textOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    return null;
  }
}

function coverHits(card, text) {
  return (card.covers || []).filter((id) => new RegExp(`(^|[^A-Za-z0-9-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![0-9])`).test(text)).length;
}

/**
 * The card that owns a test file: among the cards whose globs fit, the one whose covers IDs the file text names most; the first card on a tie.
 * <remarks>Without text the glob alone decides (the first card that fits).</remarks>
 */
function ownerCard(list, file, text) {
  const fits = list.filter((card) => testFiles(card, [file]).length > 0 && (globMatch(file, card.files || []) || testGlobsOf(card) !== TEST_GLOBS));
  if (fits.length < 2 || typeof text !== 'string') return fits[0] || null;
  let best = fits[0];
  let most = coverHits(best, text);
  for (const card of fits.slice(1)) {
    const hits = coverHits(card, text);
    if (hits > most) {
      best = card;
      most = hits;
    }
  }
  return best;
}

/** The other cards whose covers IDs a shared test file names too. */
function sharedCards(list, file, text, owner) {
  if (!owner || typeof text !== 'string') return [];
  return list.filter((card) => card.id !== owner.id && testFiles(card, [file]).length > 0 && coverHits(card, text) > 0).map((card) => card.id);
}

// #endregion

// #region Start

function settleLost(ctx, id) {
  if (!store.lastEvent(ctx, 'feature.adopted')) return null;
  const commit = commitOfTask(ctx, id);
  if (!commit) return null;
  ctx.append('task.committed', { task: id, commit: short(commit), tree: null, redRun: 'lost' });
  return commit;
}

function settleMerged(ctx, st, checkout) {
  for (const id of Object.keys(st.tasks)) {
    const t = st.tasks[id];
    if (t.state !== 'green' || t.checkout === checkout) continue;
    const commit = commitOfTask(ctx, id, t.head);
    if (commit) ctx.append('task.committed', { task: id, commit: short(commit), tree: t.greenTree, merged: true });
  }
}

/**
 * The commit rule: settleCommit(ctx, early) -> { settled: id | null, problem: text | null }.
 * A green task of this checkout becomes done when the tree is clean outside the docs path and its code tree id is the green one.
 * @remarks early: untracked new test files of the next card. They are left out of both checks, so they never count for the green task.
 */
function settleCommit(ctx, early) {
  needFeature(ctx);
  const checkout = checkoutId(ctx.repo);
  const st = state(ctx);
  settleMerged(ctx, st, checkout);
  const open = openIn(st, checkout);
  if (!open || open.state !== 'green') return { settled: null, problem: null };
  const skip = Array.isArray(early) ? early : [];
  const dirty = dirtyCode(ctx.repo.top, docsOf(ctx)).filter((file) => !skip.includes(file));
  if (dirty.length > 0) return { settled: null, problem: `uncommitted code: ${listed(dirty, 5)}. Commit the green task first.` };
  const tree = skip.length > 0 ? require('./treeid').codeTreeId(ctx.repo.top, { exclude: [ctx.feature.docsRel].filter(Boolean).concat(skip) }) : freshTree(ctx);
  if (tree !== open.greenTree) {
    return { settled: null, problem: `the commit of ${open.id} does not hold the code that was green. Run: forgectl task green ${open.id}` };
  }
  ctx.append('task.committed', { task: open.id, commit: short(git.headSha(ctx.repo.top)), tree });
  return { settled: open.id, problem: null };
}

function milestoneLock(ctx, card) {
  const n = evidence.milestoneNumber(card.milestone);
  if (typeof n !== 'number' || n <= 1) return;
  const gate = ctx.feature.control.gates['m' + (n - 1)];
  if (gate && gate.approved) return;
  throw refuse(`${card.id} belongs to M${n}. M${n - 1} is not approved. Run: forgectl propose m${n - 1}, then the user types the line that it prints`);
}

function lessonLines(ctx, card) {
  const lessons = guarded('./lessons');
  if (!lessons || typeof lessons.match !== 'function') return [];
  try {
    const found = lessons.match(ctx, { phase: 'build', role: 'builder', max: 3, paths: card.files, via: 'task' });
    return (Array.isArray(found) ? found : []).slice(0, 3).map((line) => 'lesson: ' + cut(line, 200));
  } catch (err) {
    return [];
  }
}

function cardLines(card, enabling) {
  const lines = [`${card.id} ${card.title || ''}`.trim()];
  if (card.milestone) lines.push(`milestone: ${card.milestone}`);
  if (card.covers.length > 0) lines.push(`covers: ${listed(card.covers, 12)}`);
  if (enabling) lines.push(`enabling: ${card.enabling || 'yes'} (no red record is needed)`);
  if (card.design.length > 0) lines.push(`design: ${card.design.join(', ')}`);
  if (card.rules.length > 0) lines.push(`rules: ${card.rules.join(', ')}`);
  if (card.files.length > 0) lines.push(`files: ${listed(card.files, 12)}`);
  if (card.tests) lines.push(`tests: ${cut(card.tests, 200)}`);
  return lines;
}

function finishCommand(id, t) {
  return `forgectl task ${t.state === 'started' && !t.enabling ? 'red' : 'green'} ${id}`;
}

/** The untracked test files inside the "files" of a card, which no task froze: the first test of the task, written before its start. */
function newTestsOf(ctx, card, st) {
  return git.statusPorcelain(ctx.repo.top).filter((entry) => entry.x === '?').map((entry) => entry.path)
    .filter((file) => isCode(file, docsOf(ctx)) && looksLikeTest(card, file) && globMatch(file, card.files || []) && !st.frozen[lower(file)]);
}

/** forgectl task start <T>: { ok, lines }. Throws EREFUSED, ENOTASK, ENOPLAN. */
function start(ctx, id) {
  needFeature(ctx);
  const list = cards(ctx);
  const card = cardOf(ctx, id, list);
  const settled = settleCommit(ctx, newTestsOf(ctx, card, state(ctx)));
  if (settled.problem) throw refuse(settled.problem);
  const st = state(ctx);
  const checkout = checkoutId(ctx.repo);
  const own = st.tasks[id];
  if (own && own.state === 'done') throw refuse(`${id} is done (commit ${short(own.commit)})`);
  const open = openIn(st, checkout);
  if (open) throw refuse(`task ${open.id} is open (${open.state}). Finish it first: ${finishCommand(open.id, open)}`);
  if (own && OPEN_STATES.includes(own.state)) throw refuse(`task ${id} is open (${own.state}) in the checkout ${own.checkout}. Finish it there: ${finishCommand(id, own)}`);
  const lost = !own ? settleLost(ctx, id) : null;
  if (lost) throw refuse(`${id} is done (commit ${short(lost)})`);
  const problems = cardProblemsOf(card);
  if (problems.length > 0) throw refuse(`the card of ${id} is not complete: ${problems.join('; ')}`);
  const locked = lockProblem(ctx);
  if (locked) throw refuse(locked);
  tierProblem(ctx);
  milestoneLock(ctx, card);
  const added = ignoreResults(ctx);
  const early = newTestsOf(ctx, card, st);
  const dirty = dirtyCode(ctx.repo.top, docsOf(ctx)).filter((file) => !early.includes(file));
  if (dirty.length > 0) throw refuse(`uncommitted changes outside the task: ${listed(dirty, 5)}. Commit them first.`);
  const contract = approvedContract(ctx);
  const base = baselineLib.read(ctx);
  const enabling = isEnabling(card, base, st, contract.coverage);
  const n = evidence.milestoneNumber(card.milestone);
  const needsHeld = !isSmall(ctx) && !enabling && automatedIds(card, contract.coverage).length > 0;
  if (needsHeld && !st.held[String(n)]) throw refuse(`${card.milestone} has no held acceptance tests. Run the test author first: forgectl guide build`);
  const { tests, replaced, kept, open: stillOpen } = copyHeld(ctx, id, st, !enabling);
  for (const dep of testDeps(ctx.repo.top, card, Object.keys(tests))) {
    if (!st.frozen[lower(dep)]) tests[dep] = fileHash(ctx.repo.top, dep);
  }
  const data = { task: id, milestone: typeof n === 'number' ? n : null, enabling, checkout };
  if (Object.keys(tests).length > 0) data.tests = tests;
  if (Object.keys(replaced).length > 0) data.replaced = replaced;
  ctx.append('task.started', data);
  const held = Object.keys(tests);
  const lines = [`${id} started (base ${short(git.headSha(ctx.repo.top))})`, ...cardLines(card, enabling)];
  const copied = held.filter((file) => !kept.includes(file));
  if (copied.length > 0) lines.push(`held tests copied and frozen: ${listed(copied, 5)}`);
  if (kept.length > 0) lines.push(`reopened tests kept as they are and frozen: ${listed(kept, 5)}`);
  if (stillOpen.length > 0) lines.push(`reopened and not changed yet, so still open: ${listed(stillOpen, 5)}. Change the test now: forgectl task red ${id} freezes it.`);
  if (early.length > 0) lines.push(`new test files taken into the task: ${listed(early, 5)}`);
  lines.push(...ignoredLine(added));
  lines.push(...lessonLines(ctx, card));
  const proven = own && !enabling ? automatedIds(card, contract.coverage).filter((item) => own.proven.includes(item)) : [];
  if (proven.length > 0) {
    const fresh = automatedIds(card, contract.coverage).filter((item) => !proven.includes(item));
    lines.push(`restart: a failing test is needed only for new or changed IDs: ${fresh.length > 0 ? listed(fresh, 12) : 'none (one failing test for the new case)'}. Red before: ${listed(proven, 12)}`);
    if (fresh.length > 0) lines.push(`if the change did not change the behaviour of an ID, no honest failing test exists. Ask the user, then: forgectl task red ${id} --unchanged <IDs> --decision D-nnn`);
  }
  lines.push(enabling ? `next: write the code, then: forgectl task green ${id}` : `next: write the failing test, then: forgectl task red ${id}`);
  return { ok: true, lines };
}

// #endregion

// #region Red and green

/**
 * A started task whose card became an enabling card after the start (the plan lost its "covers" line): null when it did not, else { code: changed code files }.
 * @remarks Only a test-only task may then skip the red run: with a changed code file the red proof would be lost.
 */
function lateEnabling(ctx, card, t) {
  if (t.enabling || t.state !== 'started' || !isEnablingCard(card)) return null;
  return { code: codeFiles(card, changedSince(ctx.repo.top, t.head, docsOf(ctx))) };
}

function openOwn(ctx, id) {
  const st = state(ctx);
  const t = st.tasks[id];
  if (!t || !OPEN_STATES.includes(t.state) || t.checkout !== checkoutId(ctx.repo)) throw refuse(`${id} is not started`);
  return { st, t };
}

function stopText(id) {
  return `STOP: three failed runs on ${id}. Ask the user. After the answer: forgectl task retry ${id} --decision D-nnn`;
}

/** The first 5 failing tests of a red run, each with the first line of its message: it shows if the test fails for the right reason. */
function failedBlock(result, names) {
  const shown = new Set(names.slice(0, 5));
  return failfacts.failedTests(result.set.result.tests.filter((test) => shown.has(verdict.displayName(test))), { lines: 1 });
}

function unchangedProblem(result, wanted, unchanged) {
  const extra = unchanged.filter((item) => !wanted.includes(item));
  if (extra.length > 0) return `--unchanged names IDs that need no new failing test here: ${extra.join(', ')}. New or changed IDs: ${wanted.length > 0 ? wanted.join(', ') : 'none'}`;
  const notPassing = unchanged.filter((item) => !onlyPasses(result.set.ids[item]));
  if (notPassing.length > 0) return `--unchanged needs a passing test for each ID. No passing test carries: ${notPassing.join(', ')}`;
  return null;
}

/**
 * forgectl task red <T> [--unchanged <IDs> --decision D-nnn]: { ok, lines }. Runs the task line, needs a failing test per automated ID, freezes the test files.
 * @remarks `--unchanged` is the way out when no honest failing test exists: a change did not change behaviour, or code from before this task
 * already does it (an ID moved between cards, a test-only card). Those IDs need a passing test instead of a failing one, the decision is recorded
 * and the IDs are listed at the gate.
 */
async function red(ctx, id, options) {
  needFeature(ctx);
  const opts = options || {};
  const unchanged = [...new Set((Array.isArray(opts.unchanged) ? opts.unchanged : []).map((item) => String(item).trim()).filter(Boolean))];
  if (unchanged.length > 0) needAnswer(ctx, opts.decision);
  const card = cardOf(ctx, id);
  const { st, t } = openOwn(ctx, id);
  if (t.state === 'stopped') throw refuse(stopText(id));
  const late = lateEnabling(ctx, card, t);
  if (t.enabling || (late && late.code.length === 0)) throw refuse(`${id} is an enabling task: it needs no red record. Run: forgectl task green ${id}`);
  const frozen = frozenProblem(ctx, st, t.checkout);
  if (frozen) throw refuse(frozen);
  const contract = runContract(ctx);
  ignoreResults(ctx);
  const top = ctx.repo.top;
  const heldPaths = Object.values(st.frozen).filter((item) => item.task === id && item.kind === 'held').map((item) => item.path).concat(openHeld(ctx, id, st));
  const foreign = (file) => Boolean(st.frozen[lower(file)]) && st.frozen[lower(file)].task !== id;
  const changed = changedSince(top, t.head, docsOf(ctx)).filter((file) => looksLikeTest(card, file) && fileHash(top, file) !== null && !foreign(file));
  const own = [...new Set(changed.concat(heldPaths))];
  const files = [...new Set(own.concat(testDeps(top, card, own).filter((file) => !foreign(file))))].sort();
  if (files.length === 0) throw refuse(`${id} has no test files. Write the failing test first.`);
  const result = await runTaskLine(ctx, contract, { kind: 'task-red', task: id, milestone: t.milestone });
  if (result.error) throw errorRefusal(ctx, id, result);
  if (result.set.files.length === 0) {
    closeRun(result, 'red', ['no result file']);
    throw refuseWith(failureLines(result), `the run wrote no test results: this is not a red test run. log: ${result.log}`);
  }
  const failed = failedOutside(result);
  const all = automatedIds(card, contract.coverage);
  const heldSame = heldUnchanged(st, t.milestone);
  const open = all.filter((item) => !t.proven.includes(item) && !heldSame.includes(item));
  if (unchanged.length > 0) {
    const own = notFromBefore(ctx, card, st, t, unchanged);
    const problem = unchangedProblem(result, open, unchanged)
      || (own.length > 0 ? `--unchanged is only for IDs that a change named (forgectl change impact) or that code from before this task already does. This task changed code before its red run, and no earlier green run passed: ${own.join(', ')}. Take the code out and run it again, or write a failing test for them.` : null)
      || require('./decisions').unrecorded(ctx, opts.decision);
    if (problem) {
      closeRun(result, 'red', ['--unchanged refused']);
      throw refuse(problem);
    }
  }
  const wanted = open.filter((item) => !unchanged.includes(item));
  const passNow = all.length === 0 && failed.length === 0 ? redBeforeReopen(ctx, t, result) : [];
  const again = all.length === 0 && failed.length === 0 && (t.rounds > 0 || passNow.length > 0);
  const restart = wanted.length === 0 && (all.length > 0 || again);
  if (failed.length === 0 && !restart) {
    closeRun(result, 'green', []);
    throw refuse(`no test failed: a test must fail before the code exists${unchangedHint(ctx, card, st, t, result, wanted) || wayOut(ctx, card, t, wanted)}`);
  }
  const missing = failingIds(result, wanted);
  if (missing.length > 0) {
    closeRun(result, 'red', [`no failing test for ${missing.length} IDs`]);
    throw refuse(`no failing test for: ${missing.join(', ')}${unchangedHint(ctx, card, st, t, result, missing)}`);
  }
  const tests = {};
  for (const file of files) tests[file] = fileHash(top, file);
  const known = result.set.failed - failed.length;
  closeRun(result, 'red', [`${failed.length} failed`], { redFailed: failed.slice(0, MAX_RED_NAMES) });
  ctx.append('task.red', {
    task: id, milestone: t.milestone, tests, run: result.run.run,
    failed: failed.slice(0, MAX_EVENT_NAMES).map((name) => cut(name, NAME_CHARS)), acs: wanted,
    ...(unchanged.length > 0 ? { unchanged, decision: opts.decision } : {}),
    ...(again ? { restart: true } : {}),
  });
  const held = files.filter((file) => heldPaths.includes(file)).length;
  return {
    ok: true,
    lines: [
      `${id} red (run ${result.run.run}, ${Math.round(result.r.seconds)} s)`,
      `failing: ${failed.length} new, ${known} known   total ${result.set.total}`,
      ...(unchanged.length > 0 ? [`unchanged by decision ${opts.decision}: ${listed(unchanged, 12)}. Their passing tests count; the IDs are listed at the gate.`] : []),
      ...(restart && failed.length === 0 && !again ? [`restart: every ID was red before${unchanged.length > 0 ? ' or is unchanged' : ''} (${listed(all, 12)}); no new failing test is needed`] : []),
      ...(again && t.rounds === 0 ? [`restart: ${passNow.length} ${passNow.length === 1 ? 'test that was red before the reopen passes' : 'tests that were red before the reopen pass'} now; no new failing test is needed (the red event holds restart: true)`] : []),
      ...(again && t.rounds > 0 ? [`restart: the card covers no IDs and an earlier round of ${id} was committed; no new failing test is needed (the red event holds restart: true)`] : []),
      ...failedBlock(result, failed),
      `frozen: ${files.length} test files (${held} held, ${files.length - held} new)`,
      `next: write the code, then: forgectl task green ${id}`,
      `log: ${result.log}`,
    ],
  };
}

function frozenProblem(ctx, st, checkout) {
  const top = ctx.repo.top;
  for (const key of Object.keys(st.frozen).sort()) {
    const item = st.frozen[key];
    const owner = st.tasks[item.task];
    const here = owner && owner.checkout === checkout;
    const now = fileHash(top, item.path);
    if (!here && (item.kind !== 'held' || now === null || now === item.was)) continue;
    if (now !== item.sha256) return `frozen test changed: ${item.path}. Restore it, or run: forgectl task reopen-test ${item.path} --reason "<why, 10+ characters>"`;
  }
  return null;
}

/**
 * The scope refusal of a task, or null.
 * @remarks A file that forge itself makes passes while its text is what forge makes, see rules.ownFiles. A hand-changed one stays outside the card.
 */
function scopeProblem(ctx, card, st, t, changed) {
  if (!Array.isArray(card.files) || card.files.length === 0) return `card ${card.id} has no files line: add it below the plan marker`;
  const own = new Set(Object.values(st.frozen).filter((item) => item.task === card.id && item.kind === 'held').map((item) => lower(item.path)));
  const tests = new Set(testFiles(card, changed));
  const strange = changed.filter((file) => !globMatch(file, card.files) && !tests.has(file) && !own.has(lower(file)));
  if (strange.length === 0) return null;
  const top = ctx.repo.top;
  const made = require('./rules').ownFiles(ctx);
  const before = (file) => {
    const r = git.git(top, ['show', `${t.head}:${file}`]);
    return r.code === 0 ? r.stdout : null;
  };
  const outside = strange.filter((file) => made(file, textOrNull(path.join(top, ...file.split('/'))), before(file)) !== 'fresh');
  if (outside.length === 0) return null;
  const way = card.fixes
    ? `or add the path to the card of ${card.id} in ${plandoc.FIXES}`
    : isSmall(ctx)
    ? 'or the user types /forge:change (the plan part of spec.md is approved)'
    : `or add the path to the card of ${card.id} in plan.md (card changes are listed at the gate)`;
  return `files outside the card: ${listed(outside, 8)}. Remove the change, ${way}.`;
}

function tierProblem(ctx) {
  const tiercheck = guarded('./tiercheck');
  if (tiercheck && typeof tiercheck.recheck === 'function') {
    const tier = tiercheck.recheck(ctx);
    if (tier && tier.ok === false) throw refuse(tier.message);
  }
}

function otherChecks(ctx, id) {
  tierProblem(ctx);
  const diffcheck = guarded('./diffcheck');
  if (diffcheck && typeof diffcheck.run === 'function') {
    const found = diffcheck.run(ctx, { scope: 'task', task: id }) || {};
    const bad = (Array.isArray(found.red) ? found.red : []).filter((item) => !(item && item.kind === 'out-of-scope' && (isAgentWorktree(item.file || '') || isDocument(item.file || '', docsOf(ctx)))));
    if (bad.length > 0) throw refuse(`diffcheck: ${bad.slice(0, 5).map((item) => cut(typeof item === 'string' ? item : item.text || item.msg || JSON.stringify(item), 160)).join('; ')}`);
  }
}

function redNames(ctx, t) {
  const record = t.redRun ? evidence.read(ctx, t.redRun) : null;
  return record && Array.isArray(record.redFailed) ? record.redFailed : t.redFailed;
}

function notPassing(result, names) {
  const passed = new Set(result.set.result.tests.filter((test) => test.outcome === 'passed').map(verdict.displayName));
  return names.filter((name) => !passed.has(name) && ![...passed].some((full) => full.startsWith(name.replace(/\.\.\.$/, '')) && name.endsWith('...')));
}

function failedRun(ctx, id, t, result, tree, judged, later) {
  const reasons = judged.reasons;
  const attempt = t.fails + 1;
  const blocking = new Set(judged.newFailed);
  const failed = result.set.result.tests.filter((test) => test.outcome === 'failed' && blocking.has(baselineLib.testName(test)));
  const names = failed.map(verdict.displayName).sort();
  closeRun(result, 'red', reasons);
  ctx.append('task.green', {
    task: id, verdict: 'fail', ok: false, tree, run: result.run.run, redRun: t.redRun, attempt, flaky: [], protectedChanged: [],
    reason: reasons.includes('zero tests ran') ? 'zero-tests' : cut(reasons.join('; '), 200), text: cut(reasons.join('; '), 200),
  });
  const count = names.length > 0 ? `${names.length} failed. ${names.slice(0, 5).map((name) => cut(name, NAME_CHARS)).join('; ')}` : reasons.join('; ');
  let text = `${id} green failed: ${count}`;
  if (later.length > 0) text += ` (${later.length} tests of later cards also fail: they do not count)`;
  if (attempt === 2) text += ' Second failed run: read the debug guide: forgectl guide debug';
  if (attempt >= MAX_FAILS) text += ' ' + stopText(id);
  return refuseWith(failureLines(result, failed), `${text} log: ${result.log}`);
}

/**
 * An earlier run for the mixed rule, without the tests that fail now too.
 * @remarks A card edit between two runs can turn a failure into an expected one (a held test of a later card). Such a test did not pass now, so it is
 * not flaky. A cut list of names is left as it is.
 */
function withoutStillFailing(record, failing) {
  const passes = (names) => (Array.isArray(names) ? names.filter((name) => !failing.has(name)) : names);
  const steps = (record.steps || []).map((step) => (step.counts && step.counts.failed > (step.failed || []).length ? step : Object.assign({}, step, { failed: passes(step.failed) })));
  return Object.assign({}, record, { steps, wasFailed: passes(record.wasFailed) });
}

/** A refused check before the run: one task.green event with `refused: true` for the cause rules. It is no failed run. */
function refusedCheck(ctx, id, t, reason, text) {
  ctx.append('task.green', { task: id, verdict: 'fail', ok: false, refused: true, attempt: t.fails, reason, text: cut(text, 200) });
  return refuse(text);
}

/**
 * The change that hit a red task after its red run, while no frozen test of the task was reopened since: { change, files } or null.
 * @remarks Such a red run proves the old text of the changed IDs, so task green must not count it.
 */
function changedSinceRed(ctx, id) {
  let hit = null;
  for (const event of store.events(ctx, { type: ['change.assessed', 'test.reopened'] })) {
    const d = event.data || {};
    if (event.type === 'change.assessed' && Array.isArray(d.redTasks) && d.redTasks.includes(id)) hit = d.id || '(no id)';
    else if (event.type === 'test.reopened' && d.task === id) hit = null;
  }
  if (hit === null) return null;
  const task = ctx.feature && ctx.feature.control.tasks ? ctx.feature.control.tasks[id] : null;
  return { change: hit, files: Object.keys((task && task.tests) || {}).sort() };
}

/** The refusal text for a task whose red run is older than a change of its IDs. */
function changedText(id, found) {
  const file = found.files[0] || '<file>';
  return `forgectl task green ${id}: change ${found.change} changed the IDs of ${id} after its red run. The old red test is no proof. `
    + `Rewrite the test: forgectl task reopen-test ${file} --reason "change ${found.change}: <why>", then forgectl task red ${id} again.`;
}

/** forgectl task green <T>: { ok, lines }. Checks a change since the red run, the failure count, frozen tests, scope, tier and diff, then runs the task line. */
async function green(ctx, id) {
  needFeature(ctx);
  const hit = changedSinceRed(ctx, id);
  if (hit) throw refuse(changedText(id, hit));
  const card = cardOf(ctx, id);
  const { st, t } = openOwn(ctx, id);
  if (t.state === 'stopped' || t.fails >= MAX_FAILS) throw refuse(stopText(id));
  const late = lateEnabling(ctx, card, t);
  if (late && late.code.length > 0) {
    throw refuse(`${id} has no red record. Its card became an enabling card after the start, and code changed: ${listed(late.code, 5)}. Only a card that changes test files alone may do that. Put its "covers" line back, then: forgectl task red ${id}`);
  }
  if (t.state === 'started' && !t.enabling && !late) throw refuse(`${id} has no red record. Run: forgectl task red ${id}. When no test fails there, its answer names the way out.`);
  ignoreResults(ctx);
  const frozen = frozenProblem(ctx, st, t.checkout);
  if (frozen) throw refusedCheck(ctx, id, t, 'tests-changed', frozen);
  const top = ctx.repo.top;
  const changed = changedSince(top, t.head, docsOf(ctx));
  const scope = scopeProblem(ctx, card, st, t, changed);
  if (scope) throw refusedCheck(ctx, id, t, 'scope', scope);
  otherChecks(ctx, id);
  const contract = runContract(ctx);
  const tree = freshTree(ctx);
  const result = await runTaskLine(ctx, contract, { kind: 'task-green', task: id, milestone: t.milestone, tree });
  if (result.error) throw errorRefusal(ctx, id, result);
  const treeEnd = freshTree(ctx);
  result.record.treeEnd = treeEnd;
  if (treeEnd !== tree) {
    closeRun(result, 'invalid', ['the code changed during the run']);
    throw refuse('the code changed during the run. Run it again.');
  }
  const later = laterHeldFailures(ctx, card, st, result, contract.coverage);
  const judged = verdict.judge(result.set, result.r.exit, withExpected(result.base, later));
  if (judged.status !== 'green') throw failedRun(ctx, id, t, result, tree, judged, later);
  const laterNames = new Set(later);
  const laterShown = new Set(result.set.result.tests.filter((test) => laterNames.has(baselineLib.testName(test))).map(verdict.displayName));
  const stillRed = notPassing(result, redNames(ctx, t)).filter((name) => !laterShown.has(name));
  if (stillRed.length > 0) {
    closeRun(result, 'red', [`${stillRed.length} red tests do not pass`]);
    throw refuseWith(failureLines(result, result.set.result.tests.filter((test) => stillRed.includes(verdict.displayName(test)))), `red tests that do not pass now: ${listed(stillRed.map((name) => cut(name, NAME_CHARS)), 5)}`);
  }
  result.record.status = 'green';
  result.record.tightened = verdict.tightened(result.set, result.base);
  const failing = new Set(verdict.failedNames(result.set, Infinity));
  const earlier = evidence.list(ctx, { scope: 'task', task: id, tree, kind: 'task-green', finished: true }).map((record) => withoutStillFailing(record, failing));
  verdict.applyMixed(result.record, earlier);
  if (result.record.status === 'mixed') {
    const n = (result.record.wasFailed || []).length;
    const from = result.record.mixedFrom;
    closeRun(result, 'mixed', [`${n} tests failed in ${from}`]);
    throw refuse(`${id} mixed: ${n} tests failed in ${from} and pass now with no code change. Run it once more. Two passes in a row count as green with the mark "flaky".`);
  }
  const flaky = result.record.flaky || [];
  const protectedChanged = changed.filter((file) => globMatch(file, contract.protected || []));
  closeRun(result, 'green', []);
  ctx.append('task.green', {
    task: id, verdict: 'pass', ok: true, tree, run: result.run.run, redRun: t.redRun, attempt: t.fails + 1,
    flaky: flaky.slice(0, MAX_EVENT_NAMES).map((name) => cut(name, NAME_CHARS)), protectedChanged: protectedChanged.slice(0, MAX_EVENT_NAMES),
    ...(late ? { enabling: true } : {}),
  });
  const set = result.set;
  const lines = [
    `${id} green (run ${result.run.run}, ${Math.round(result.r.seconds)} s)   total ${set.total}, passed ${set.passed}${set.skipped > 0 ? `, skipped ${set.skipped} (baseline)` : ''}${set.failed > 0 ? `, failed ${set.failed} (baseline)` : ''}`,
    `scope: ${changed.length} ${changed.length === 1 ? 'file' : 'files'}, all in the card`,
  ];
  if (later.length > 0) lines.push(`expected to fail: ${later.length} held tests of later cards of ${card.milestone} (${listed(later.map((name) => cut(name, NAME_CHARS)), 3)})`);
  if (flaky.length > 0) lines.push(`flaky: ${listed(flaky.map((name) => cut(name, NAME_CHARS)), 3)} (listed at the gate)`);
  if (protectedChanged.length > 0) lines.push(`protected files changed: ${listed(protectedChanged, 5)} (listed at the gate)`);
  const next = nextCard(cards(ctx), st, id);
  const after = next ? `forgectl task start ${next.id}` : isSmall(ctx) ? 'forgectl verify --final' : 'forgectl next';
  lines.push(`next: commit (one commit, subject starts with "${id}"), then: ${after}`);
  lines.push(`log: ${result.log}`);
  return { ok: true, lines };
}

/** The next card to start after a task: a card of the same milestone that is not started. */
function nextCard(list, st, after) {
  const own = list.find((card) => card.id === after);
  const m = own ? own.milestone : null;
  return list.find((card) => card.id !== after && card.milestone === m && (!st.tasks[card.id] || st.tasks[card.id].state === 'todo')) || null;
}

// #endregion

// #region Hold

function authorRepo(ctx, fromDir) {
  const dir = path.resolve(ctx.cwd || ctx.repo.top, String(fromDir || ''));
  const repo = fromDir ? gitdir.findRepo(dir) : null;
  const same = repo && repo.linked && store.paths.same(repo.commonDir, ctx.repo.commonDir) && !store.paths.same(repo.top, ctx.repo.top);
  if (!same) throw refuse(`${fromDir || '(no folder)'} is not a linked worktree of this repo`);
  return repo;
}

function recordHeldDir(ctx) {
  const created = guarded('./created');
  if (!created || typeof created.add !== 'function') return;
  if (fs.existsSync(ctx.feature.paths.held)) return;
  created.add(ctx, { kind: 'dir', path: ctx.feature.paths.held, scope: 'feature', meta: { purpose: 'held-tests' } });
}

function brokenTests(result, coverage, n, pluginRoot) {
  const pattern = verdict.idPattern(pluginRoot);
  const earlier = (id) => {
    const row = coverage[id] || coverage[id.replace(/\.\d+$/, '')];
    const own = row ? evidence.milestoneNumber(row.milestone) : null;
    return typeof own === 'number' && own < n;
  };
  const names = new Set(baselineLib.outside(result.set.result, result.base).failed);
  return result.set.result.tests
    .filter((test) => test.outcome === 'failed' && names.has(baselineLib.testName(test)))
    .filter((test) => {
      const ids = Array.from(String(test.name).matchAll(pattern), (m) => verdict.normalizeId(m[0]));
      return ids.length === 0 || ids.every(earlier);
    })
    .sort((a, b) => (verdict.displayName(a) < verdict.displayName(b) ? -1 : 1));
}

/** True when the test author wrote this test: a changed file holds its name and no file of the commit does. */
function isNewTest(top, head, files, test) {
  const name = String(test.name || '').trim();
  if (name === '' || name.includes('\n')) return false;
  const written = files.some((file) => (textOrNull(path.join(top, ...file.split('/'))) || '').includes(name));
  return written && git.git(top, ['grep', '-q', '-F', '-e', name, head]).code === 1;
}

/** The refusal for failing tests that are no held tests of milestone n: old tests that broke, and new tests that no card of it owns. */
function brokenText(broken, isNew, name) {
  const show = (tests) => listed(tests.map((test) => cut(verdict.displayName(test), NAME_CHARS)), 5);
  const old = broken.filter((test) => !isNew(test));
  const fresh = broken.filter(isNew);
  const out = [];
  if (old.length > 0) out.push(`tests that passed before fail now: ${show(old)}`);
  if (fresh.length > 0) out.push(`new tests that fail and carry no ID of ${name}: ${show(fresh)}. Put the ID of ${name} that the test proves first in its name, or remove the test: no task of ${name} would make it pass`);
  return out.join('. ');
}

/** The document hash of a file at a commit, or null when the commit does not hold it. */
function hashAt(top, commit, rel) {
  const r = git.git(top, ['show', `${commit}:${rel}`]);
  return r.code === 0 ? hash.docHash(r.stdout) : null;
}

function neverRedOf(result, ids) {
  const out = new Set();
  for (const id of ids) for (const item of result.set.ids[id] || []) if (item.status === 'passed') out.add(item.test);
  return [...out].sort();
}

function coversId(covers, id) {
  return [...covers].some((item) => id === item || id.startsWith(item + '.'));
}

/** The IDs of a milestone that need a failing held test: not the IDs that only done cards cover. */
function holdIds(list, st, coverage, name) {
  const done = new Set();
  const open = new Set();
  for (const card of list) {
    const t = st.tasks[card.id];
    for (const id of automatedIds(card, coverage)) (t && t.state === 'done' ? done : open).add(id);
  }
  return milestoneIds(coverage, name).filter((id) => !coversId(done, id) || coversId(open, id));
}

/**
 * forgectl task hold <M> --from <dir> [--unchanged <IDs> --decision D-nnn]: store the tests of the test author in held/: { ok, lines }.
 * @remarks IDs that only done cards cover need no failing test. `--unchanged` accepts passing tests for IDs that earlier code already does;
 * the decision is listed at the gate, and the red run of the card needs no failing test for them.
 */
async function hold(ctx, milestone, fromDir, options) {
  needFeature(ctx);
  const opts = options || {};
  const unchanged = [...new Set((Array.isArray(opts.unchanged) ? opts.unchanged : []).map((item) => String(item).trim()).filter(Boolean))];
  if (unchanged.length > 0) needAnswer(ctx, opts.decision);
  const n = evidence.milestoneNumber(milestone);
  if (typeof n !== 'number') throw refuse(`"${milestone}" is not a milestone. Use: forgectl task hold M<n> --from <dir>`);
  const name = `M${n}`;
  const repo = authorRepo(ctx, fromDir);
  const mainHead = git.headSha(ctx.repo.top);
  const head = git.headSha(repo.top);
  if (head !== mainHead) {
    throw refuse(`the worktree is at ${short(head)}, the feature branch is at ${short(mainHead)}. The test author must start with: forgectl wt sync ${mainHead}`);
  }
  const list = cards(ctx).filter((card) => evidence.milestoneNumber(card.milestone) === n);
  if (list.length === 0) throw refuse(`the plan has no task cards for ${name}`);
  ignoreResults(ctx);
  const all = changedSince(repo.top, head, docsOf(ctx));
  const owners = all.filter((file) => fileHash(repo.top, file) !== null).map((file) => ({ file, card: ownerCard(list, file, textOrNull(path.join(repo.top, file))) }));
  const foreign = owners.filter((item) => !item.card).map((item) => item.file).concat(all.filter((file) => fileHash(repo.top, file) === null));
  if (foreign.length > 0) throw refuse(`the test author changed files that are no test files of a card of ${name}: ${listed(foreign, 8)}`);
  if (owners.length === 0) throw refuse(`the test author changed files that are no test files of a card of ${name}: (no file was changed)`);
  const before = state(ctx);
  for (const { file, card } of owners) {
    const rewrite = frozenRewrite(ctx, before, card.id, file, textOrNull(path.join(repo.top, file)));
    if (rewrite) throw refuse(rewrite);
  }
  const contract = runContract(ctx);
  const result = await runTaskLine(ctx, contract, { kind: 'held-red', milestone: n, top: repo.top, tree: freshTree(ctx, repo.top) });
  if (result.error) throw errorRefusal(ctx, null, result);
  if (result.set.files.length === 0) {
    closeRun(result, 'red', ['no result file']);
    throw refuseWith(failureLines(result), `the run wrote no test results (do the tests build?). log: ${result.log}`);
  }
  const st = state(ctx);
  const ids = holdIds(list, st, contract.coverage, name);
  if (unchanged.length > 0) {
    const problem = unchangedProblem(result, ids, unchanged) || require('./decisions').unrecorded(ctx, opts.decision);
    if (problem) {
      closeRun(result, 'red', ['--unchanged refused']);
      throw refuse(problem);
    }
  }
  const wanted = ids.filter((id) => !unchanged.includes(id));
  const missing = failingIds(result, wanted);
  if (missing.length > 0) {
    closeRun(result, 'red', [`no failing test for ${missing.length} IDs`]);
    throw refuse(`no failing test for: ${missing.join(', ')}. If code that exists already does this, ask the user, then: forgectl task hold ${name} --from <dir> --unchanged <IDs> --decision D-nnn`);
  }
  const broken = brokenTests(result, contract.coverage, n, ctx.pluginRoot);
  if (broken.length > 0) {
    closeRun(result, 'red', [`${broken.length} older tests fail`]);
    throw refuseWith(failureLines(result, broken), brokenText(broken, (test) => isNewTest(repo.top, head, all, test), name));
  }
  const neverRed = neverRedOf(result, wanted);
  const files = owners.map(({ file, card }) => {
    const item = { path: file, hash: fileHash(repo.top, file), task: card.id, acs: automatedIds(card, contract.coverage) };
    const shared = sharedCards(list, file, textOrNull(path.join(repo.top, file)), card);
    if (shared.length > 0) item.tasks = [card.id].concat(shared);
    const was = hashAt(repo.top, head, file);
    return was === null ? item : Object.assign(item, { was });
  });
  const previous = heldIndex(ctx);
  recordHeldDir(ctx);
  for (const item of files) {
    const target = heldCopy(ctx, n, item.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(repo.top, ...item.path.split('/')), target);
  }
  const index = previous.filter((item) => item.milestone !== n).concat(files.map((item) => Object.assign({ milestone: n }, item)));
  jsonfile.writeJsonAtomic(heldIndexFile(ctx), { files: index });
  closeRun(result, 'red', [`${result.set.failed} failed`]);
  const data = { milestone: n, base: short(head), run: result.run.run, files, neverRed: neverRed.slice(0, 10).map((item) => cut(item, NAME_CHARS)) };
  if (unchanged.length > 0) Object.assign(data, { unchanged, decision: opts.decision });
  if (JSON.stringify(data).length > 3000) data.files = files.map((item) => Object.assign({ path: item.path, hash: item.hash, task: item.task, acs: [] }, item.tasks ? { tasks: item.tasks } : {})).slice(0, 25);
  ctx.append('acceptance.held', data);
  const lines = [
    `${name} held: ${files.length} test files (run ${result.run.run}, ${Math.round(result.r.seconds)} s)`,
    `failing: ${result.set.failed} of ${result.set.total}   IDs with a failing test: ${wanted.length}`,
    ...files.slice(0, 8).map((item) => `  ${item.path} -> ${(item.tasks || [item.task]).join(', ')}`),
  ];
  if (files.length > 8) lines.push(`  ... ${files.length - 8} more`);
  if (unchanged.length > 0) lines.push(`unchanged by decision ${opts.decision}: ${listed(unchanged, 12)}. Their passing tests count; the IDs are listed at the gate.`);
  if (neverRed.length > 0) lines.push(`never red (shown at the gate): ${listed(neverRed.map((item) => cut(item, NAME_CHARS)), 3)}`);
  const todo = list.filter((card) => !(st.tasks[card.id] && st.tasks[card.id].state === 'done') && !isEnabling(card, result.base, st, contract.coverage));
  const owns = (card) => files.some((item) => (item.tasks || [item.task]).includes(card.id));
  const first = todo.find(owns) || todo[0] || list[0];
  lines.push(`next: forgectl task start ${first.id}`, `log: ${result.log}`);
  return { ok: true, lines };
}

// #endregion

// #region Reopen and retry

/** Refuses a decision that is no answer. red and hold ask for the record only after the IDs of --unchanged are checked, so the user never records one in vain. */
function needAnswer(ctx, decision) {
  const why = require('./decisions').unanswered(ctx, decision);
  if (why) throw refuse(why);
}

/** Refuses a decision that the user did not answer and record with /forge:approve D-nnn <id>. */
function needDecision(ctx, decision) {
  const why = require('./decisions').problem(ctx, decision);
  if (why) throw refuse(why);
}

function relOf(ctx, file) {
  const abs = path.resolve(ctx.cwd || ctx.repo.top, String(file || ''));
  const rel = path.relative(ctx.repo.top, abs);
  return rel.startsWith('..') || path.isAbsolute(rel) ? String(file).replace(/\\/g, '/') : rel.split(path.sep).join('/');
}

function coreFrozen(ctx, key) {
  const tasks = ctx.feature.control.tasks || {};
  for (const id of Object.keys(tasks)) {
    const file = Object.keys(tasks[id].tests || {}).find((name) => lower(name) === key);
    if (file !== undefined) return { task: id, sha256: tasks[id].tests[file], kind: 'task', path: file };
  }
  return null;
}

function holders(ctx, key) {
  const tasks = ctx.feature.control.tasks || {};
  return Object.keys(tasks).filter((id) => Object.keys(tasks[id].tests || {}).some((name) => lower(name) === key));
}

/** forgectl task reopen-test <file> --reason "<text>" [--decision D-nnn]: { ok, lines }. */
function reopenTest(ctx, file, options) {
  needFeature(ctx);
  const opts = options || {};
  const reason = String(opts.reason || '').replace(/\s+/g, ' ').trim();
  if (reason.length < 10) throw refuse('--reason is required (10 characters or more)');
  const st = state(ctx);
  const key = lower(relOf(ctx, file));
  const item = st.frozen[key] || coreFrozen(ctx, key);
  if (!item) throw refuse(`${file} is not frozen`);
  const owner = st.tasks[item.task] || null;
  const m = owner ? owner.milestone : null;
  const before = st.reopened.filter((entry) => entry.milestone === m).length;
  if (before >= MAX_REOPEN && !opts.decision) {
    throw refuse(`STOP: third reopened test in ${milestoneName(m) || 'this feature'}. Ask the user. Then add: --decision D-nnn`);
  }
  if (opts.decision) needDecision(ctx, opts.decision);
  const also = holders(ctx, key).filter((id) => id !== item.task);
  ctx.append('test.reopened', Object.assign(
    { task: item.task, file: item.path, reason: cut(reason, 300), kind: item.kind, decision: opts.decision || null },
    also.length > 0 ? { also } : {},
  ));
  const back = owner && (owner.state === 'red' || owner.state === 'green');
  const lines = [`${item.path} is open again (${item.kind} test of ${item.task}, reopened tests in ${milestoneName(m) || 'the feature'}: ${before + 1}). It is listed at the gate.`];
  lines.push(back
    ? `${item.task} is back at "started". Change the test, then: forgectl task red ${item.task} (the IDs that were red before need no new failing test)`
    : openIn(st, checkoutId(ctx.repo)) ? `Change the test inside a task: its next red run freezes the file again.`
      : owner && owner.state === 'done' ? `No task is open and ${item.task} is done. Change the test and commit it, then: forgectl next`
        : 'No task is open. Start its task and change the test there: the red run freezes the file again.');
  return { ok: true, lines };
}

/** forgectl task retry <T> --decision D-nnn: the failure count is 0 again: { ok, lines }. */
function retry(ctx, id, decision) {
  needFeature(ctx);
  const t = state(ctx).tasks[id];
  if (!t || t.state !== 'stopped') throw refuse(`${id} is not stopped`);
  needDecision(ctx, decision);
  ctx.append('task.retried', { task: id, decision });
  return { ok: true, lines: [`${id}: the failure count is 0 again (decision ${decision}). It is listed at the gate.`, `next: forgectl task green ${id}`] };
}

// #endregion

// #region Ranges

/**
 * The first commit of a milestone, or null: see evidence.milestoneStart.
 * @remarks Code committed after the approval before it and before the first "task start" is inside the range.
 */
function milestoneBase(ctx, milestone) {
  return evidence.milestoneStart(ctx, evidence.milestoneNumber(milestone));
}

/** The commit range of a scope: range(ctx, scope, task) -> { from, to, milestone }. to: null means the working tree. */
function range(ctx, scope, task) {
  needFeature(ctx);
  const head = git.headSha(ctx.repo.top);
  if (scope === 'task') {
    const st = state(ctx);
    const t = (task && st.tasks[task]) || openIn(st, checkoutId(ctx.repo));
    return { from: (t && t.head) || head, to: null, milestone: t ? t.milestone : null };
  }
  if (scope === 'milestone') {
    const given = evidence.milestoneNumber(task);
    const n = typeof given === 'number' ? given : ctx.state().milestone;
    return { from: milestoneBase(ctx, n) || head, to: head, milestone: typeof n === 'number' ? n : null };
  }
  const base = baselineLib.read(ctx);
  const control = ctx.feature.control;
  return { from: (base && base.baseSha) || (control.base && control.base.sha) || null, to: head, milestone: null };
}

// #endregion

// #region Hooks

function frozenText(file, task) {
  return `forge: ${file} is a frozen test of ${task}. Change the code, not the test. If the test is wrong: forgectl task reopen-test ${file} --reason "<why, 10+ characters>"`;
}

/** Hook helper: isFrozen(control, absPath, top) -> null | { task, kind, message }. It reads only the control record. */
function isFrozen(control, absPath, top) {
  const rel = path.relative(top, absPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const key = lower(rel.split(path.sep).join('/'));
  const tasks = (control && control.tasks) || {};
  for (const id of Object.keys(tasks)) {
    const file = Object.keys(tasks[id].tests || {}).find((name) => lower(name) === key);
    if (file === undefined) continue;
    const kind = ['green', 'done'].includes(tasks[id].state) ? 'held' : 'task';
    return { task: id, kind, message: frozenText(file, id) };
  }
  return null;
}

/** Hook helper for a git commit: { ok, message }. ok when every staged file is a document under the docs path, no task is open here, or the open task is green. */
function commitCheck(ctx, stagedFiles) {
  if (!ctx || !ctx.feature || !ctx.repo) return { ok: true, message: null };
  const files = Array.isArray(stagedFiles) ? stagedFiles : [];
  if (files.length > 0 && files.every((file) => isDocument(file, docsOf(ctx)))) return { ok: true, message: null };
  const open = openTask(ctx);
  if (!open || open.state === 'green') return { ok: true, message: null };
  return { ok: false, message: `forge: ${open.id} is ${open.state}. Only green code is committed. Run: forgectl task green ${open.id}` };
}

function mergeProblem(ctx, dir) {
  const wtmark = guarded('./wtmark');
  const wtsync = guarded('./wtsync');
  const repo = gitdir.findRepo(dir);
  if (!wtmark || !wtsync || !repo || !wtmark.readMark(repo)) return null;
  const own = store.paths.same(repo.top, ctx.repo.top) ? ctx : require('./ctx').createCtx({ cwd: repo.top, origin: 'hook', command: 'subagent-stop', env: ctx.env });
  if (!own.feature) return null;
  const result = wtsync.check(own, { final: true });
  if (result.ok) return null;
  const why = [];
  if (result.outOfScope.length > 0) why.push(`files out of scope: ${listed(result.outOfScope.map((item) => item.path), 3)}`);
  if (!result.clean) why.push('uncommitted files');
  if (result.commits === 0) why.push('no commit');
  if (!result.green) why.push('the committed code is not the green code');
  return { task: result.task, message: `forge: ${result.task} is not ready to merge: ${why.join('; ')}. Run forgectl wt check --final, fix it, or report why you stop.` };
}

/** Hook helper for the end of a builder: null, or { task, message } when the task of the checkout has no green record or its worktree is not ready. */
function builderStop(ctx, checkout) {
  if (!ctx || !ctx.feature || !ctx.repo) return null;
  const open = openTask(ctx, checkout);
  if (open && open.state !== 'green') {
    return { task: open.id, message: `forge: ${open.id} has no green record. Run forgectl task green ${open.id} and commit, or report why you stop.` };
  }
  try {
    return mergeProblem(ctx, checkout && path.isAbsolute(String(checkout)) ? checkout : ctx.repo.top);
  } catch (err) {
    return null;
  }
}

function currentMilestone(ctx) {
  const control = ctx.feature.control;
  const count = control.milestones || 0;
  for (let k = 1; k <= count; k += 1) if (!(control.gates['m' + k] && control.gates['m' + k].approved)) return k;
  return count > 0 ? null : 1;
}

function topOf(ctx, absPath) {
  let dir = path.dirname(absPath);
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  const repo = gitdir.findRepo(dir);
  return repo ? repo.top : ctx.repo.top;
}

/**
 * Why a test author of milestone n could store nothing, or null: plan.md has uncommitted edits (the author works from HEAD),
 * or every test file of the cards is frozen by an earlier task.
 */
function authorProblem(ctx, n) {
  const rel = `${ctx.feature.docsRel}/plan.md`;
  if (git.statusPorcelain(ctx.repo.top).some((entry) => entry.path === rel)) {
    return `${rel} has uncommitted edits. The test author works from the last commit and would not see the cards. Commit plan.md first.`;
  }
  const st = state(ctx);
  const open = cards(ctx).filter((card) => evidence.milestoneNumber(card.milestone) === n && !(st.tasks[card.id] && st.tasks[card.id].state === 'done'));
  const files = [...new Set(open.flatMap((card) => (testGlobsOf(card) === TEST_GLOBS ? ['**'] : testGlobsOf(card))))];
  const owner = (file) => (/[*?]|\/$/.test(file) ? null : st.frozen[lower(file)]);
  if (files.length === 0 || !files.every((file) => owner(file) && evidence.milestoneNumber((st.tasks[owner(file).task] || {}).milestone) !== n)) return null;
  return `every test file of the cards of M${n} is frozen by an earlier task: ${listed(files.map((file) => `${file} (${owner(file).task})`), 5)}. The test author may not write there. Add a new test file to the "files" of the cards of M${n} in plan.md and commit it.`;
}

/** Hook helper: may the test author write this path? True for a test file of a card of the first milestone that is not approved. */
function testAuthorMayWrite(ctx, absPath) {
  try {
    if (!ctx || !ctx.feature || !ctx.repo || typeof absPath !== 'string') return false;
    const rel = path.relative(topOf(ctx, absPath), absPath);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
    const file = rel.split(path.sep).join('/');
    if (underDocs(file, ctx.feature.docsRel)) return false;
    const n = currentMilestone(ctx);
    const list = cards(ctx).filter((card) => n === null || evidence.milestoneNumber(card.milestone) === n);
    return ownerCard(list, file) !== null;
  } catch (err) {
    return false;
  }
}

/** Hook helper: the test-file globs of the cards of the first milestone that is not approved, for the deny text. Empty on any error. */
function testAuthorGlobs(ctx) {
  try {
    if (!ctx || !ctx.feature || !ctx.repo) return [];
    const n = currentMilestone(ctx);
    const list = cards(ctx).filter((card) => n === null || evidence.milestoneNumber(card.milestone) === n);
    const out = [];
    for (const card of list) {
      const own = testGlobsOf(card);
      if (own === TEST_GLOBS) continue;
      for (const glob of own) if (!out.includes(glob)) out.push(glob);
    }
    return out;
  } catch (err) {
    return [];
  }
}

function commandFor(open) {
  if (open.state === 'stopped') return `ask the user, then forgectl task retry ${open.id} --decision D-nnn`;
  if (open.state === 'green') return `commit (subject starts with "${open.id}")`;
  if (open.state === 'started' && !open.enabling) return `forgectl task red ${open.id}`;
  return `forgectl task green ${open.id}`;
}

/** True when a green task is committed: the tree is clean outside the docs path and it is the green code. It writes nothing. */
function isCommitted(ctx, open) {
  if (open.state !== 'green' || open.checkout !== checkoutId(ctx.repo)) return false;
  return dirtyCode(ctx.repo.top, docsOf(ctx)).length === 0 && freshTree(ctx) === open.greenTree;
}

function reworkText(rework, label) {
  return `Rework ${rework.count} of ${label}: "${cut(rework.reason, 120)}".`;
}

/** One line for the resume card, or null: "Task <T> is <state> (<n> failed runs). Next: <command>". */
function resumeLine(ctx) {
  try {
    if (!ctx || !ctx.feature || !ctx.repo) return null;
    const open = openTask(ctx);
    if (!open || isCommitted(ctx, open)) return null;
    return `Task ${open.id} is ${open.state} (${open.fails} failed runs). Next: ${commandFor(open)}`;
  } catch (err) {
    return null;
  }
}

function todoStep(ctx, st) {
  const n = isSmall(ctx) ? null : currentMilestone(ctx);
  const all = cards(ctx);
  const list = all.filter((card) => n === null || evidence.milestoneNumber(card.milestone) === n);
  const isDone = (card) => st.tasks[card.id] && st.tasks[card.id].state === 'done';
  const where = n === null ? '' : `M${n}, `;
  const next = list.find((card) => !isDone(card) && !(st.tasks[card.id] && OPEN_STATES.includes(st.tasks[card.id].state)));
  const stale = all.filter((card) => st.tasks[card.id] && st.tasks[card.id].stale && st.tasks[card.id].state === 'todo').map((card) => card.id);
  if (stale.length > 0) return { guide: 'build', line: `A change made done tasks stale. Build them again: ${listed(stale, 8)}. Next task: forgectl task start ${stale[0]}` };
  const planGate = require('../gates/plan');
  const removed = n === null || isSmall(ctx) ? [] : planGate.removedCards(ctx, n);
  if (removed.length > 0) return { guide: 'build', line: `${planGate.removedText(removed)} Then: forgectl next` };
  if (list.length === 0) return { guide: 'build', line: n === null ? 'The plan has no task cards.' : `The plan has no task cards for M${n}: write the cards below the marker of plan.md.` };
  const rework = st.openRework[n === null ? 'finish' : String(n)];
  const label = n === null ? 'finish' : `M${n}`;
  if (rework && !next) {
    const where = isSmall(ctx) ? 'in the part "Plan" of spec.md' : `below the marker of plan.md${n === null ? '' : `, milestone ${label}`}`;
    return { guide: 'milestone', line: `${reworkText(rework, label)} Next: add a task card for the case of the user (${where}), then: forgectl task start <T>` };
  }
  const stubs = list.filter((card) => card.stub && !card.short && !isDone(card)).map((card) => card.id);
  if (stubs.length > 0) {
    return { guide: 'build', line: `${listed(stubs, 5)}: ${stubs.length === 1 ? 'the card is a stub' : 'the cards are stubs'}. Write the full cards${n === null ? '' : ` of M${n}`} first, below the marker of plan.md (templates/task-card.md). Then: forgectl next` };
  }
  if (!next) {
    const waiting = list.filter((card) => !isDone(card)).map((card) => card.id);
    if (waiting.length > 0) return { guide: 'build', line: `Tasks in other checkouts are not done: ${listed(waiting, 5)}. Merge them first.` };
    if (n === null) return { guide: 'build', line: 'All tasks are done. Next: forgectl verify --final' };
    return { guide: 'milestone', line: `All tasks of M${n} are done. Next: forgectl guide milestone` };
  }
  const base = baselineLib.read(ctx);
  let needsHeld = false;
  try {
    const coverage = approvedContract(ctx).coverage;
    needsHeld = n !== null && !st.held[String(n)] && !isEnabling(next, base, st, coverage) && automatedIds(next, coverage).length > 0;
  } catch (err) {
    needsHeld = false;
  }
  if (needsHeld) return { guide: 'build', line: `M${n} has no held acceptance tests. Next: forgectl brief test-author --part M${n}` };
  return { guide: 'build', line: `${rework ? reworkText(rework, label) + ' ' : ''}Next task: forgectl task start ${next.id} (${where}${list.filter(isDone).length} of ${list.length} done)` };
}

/**
 * The next step of phase 6 for "forgectl next": { guide: 'build' | 'milestone' | 'debug', line }.
 * @remarks A green task whose commit holds the green code is recorded as done here (one task.committed event).
 */
function nextStep(ctx) {
  needFeature(ctx);
  let st = state(ctx);
  let open = openIn(st, checkoutId(ctx.repo));
  if (open && isCommitted(ctx, open)) {
    try {
      settleCommit(ctx);
      st = state(ctx);
    } catch (err) {
      st.tasks[open.id].state = 'done';
    }
    open = openIn(st, checkoutId(ctx.repo));
  }
  if (!open) return todoStep(ctx, st);
  const guide = open.fails >= 2 || open.state === 'stopped' ? 'debug' : 'build';
  const hint = guide === 'debug' && open.state !== 'stopped' ? ' Read first: forgectl guide debug' : '';
  return { guide, line: `Task ${open.id} is ${open.state} (${open.fails} failed runs). Next: ${commandFor(open)}.${hint}` };
}

// #endregion

module.exports = {
  TEST_GLOBS, EVENT_TYPES, MAX_FAILS,
  globMatch, testGlobsOf, testFiles, fold, state, openTask, checkoutId, cards, automatedIds,
  withoutTests, start, red, green, hold, reopenTest, retry, settleCommit, changedSinceRed, changedText,
  milestoneBase, range, rowsOf, isFrozen, commitCheck, builderStop, testAuthorMayWrite, testAuthorGlobs, authorProblem, resumeLine, nextStep,
};
