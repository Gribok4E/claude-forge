'use strict';
const fs = require('node:fs');
const path = require('node:path');
const failfacts = require('./failfacts');
const { testName } = require('./baseline');
const wavestore = require('./wavestore');
const waveplan = require('./waveplan');

const MAX_BISECT_ROUNDS = 2;
const BISECT_TIMEOUT_MS = 4 * 60 * 60 * 1000;
const MAX_FILES = 5;

function fail(code, message, extra) {
  return Object.assign(new Error(message), { code }, extra);
}

function short(sha) {
  return String(sha || '').slice(0, 7);
}

function optional(name) {
  try {
    return require('./' + name);
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND') return null;
    throw err;
  }
}

function quietly(fn) {
  try {
    return fn();
  } catch (err) {
    return null;
  }
}

// #region Test

function contractOf(ctx) {
  return require('./plandoc').loadContract(ctx, { approved: true });
}

function taskLine(contract) {
  const plandoc = require('./plandoc');
  const line = contract.verify ? contract.verify.task : null;
  const parsed = typeof line === 'string' ? plandoc.tokenize(line) : { error: 'missing' };
  if (parsed.error || !Array.isArray(parsed.tokens) || parsed.tokens.length === 0) {
    throw fail('EWAVE_NO_TEST', 'refused: the approved plan has no usable "task" row in its verify block');
  }
  return parsed.tokens;
}

function logFileOf(ctx) {
  const dir = ctx.feature.paths.logs;
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `wave-test-${ctx.now().getTime()}-${process.pid}.log`);
}

/** What failed: the tests outside the baseline with their messages, else the last lines of the output. */
function factsOf(set, judged, logFile) {
  const names = new Set(judged.newFailed);
  const tests = failfacts.failedTests(set.result.tests.filter((test) => names.has(testName(test))), { lines: 2 });
  return tests.length > 0 ? tests : failfacts.tail(logFile);
}

/** Run the "task" row of the verify block in a checkout: waveTest(ctx, cwd) -> { status: 'green' | 'red', total, failed: [name], facts: [line], logFile }. */
async function waveTest(ctx, cwd) {
  const runner = require('./runner');
  const verdict = require('./verdict');
  const contract = contractOf(ctx);
  const argv = taskLine(contract);
  const sub = contract.verify.cwd ? String(contract.verify.cwd).split(/[\\/]/).filter((part) => part && part !== '.' && part !== '..') : [];
  const runCwd = path.join(cwd, ...sub);
  fs.mkdirSync(ctx.tempRoot, { recursive: true });
  const resultsDir = fs.mkdtempSync(path.join(ctx.tempRoot, 'wave-results-'));
  const logFile = logFileOf(ctx);
  try {
    const run = await runner.runLine(argv, { cwd: runCwd, env: Object.assign({}, process.env, ctx.env), resultsDir, logFile, scope: 'task', contract });
    const files = runner.collectResults(contract, { cwd: runCwd, resultsDir, sinceMs: run.startedMs });
    if (files.length === 0) return { status: verdict.judgeExit(run.exit) === 'green' ? 'green' : 'red', total: 0, failed: [], facts: failfacts.tail(logFile), logFile };
    const set = verdict.readRun(files, { pluginRoot: ctx.pluginRoot });
    const baseline = optional('baseline');
    const judged = verdict.judge(set, run.exit, baseline ? quietly(() => baseline.read(ctx)) : null);
    return { status: judged.status === 'green' ? 'green' : 'red', total: set.total, failed: verdict.failedNames(set), facts: judged.status === 'green' ? [] : factsOf(set, judged, logFile), logFile };
  } finally {
    fs.rmSync(resultsDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

// #endregion

// #region Checks

function featureBranch(ctx) {
  return (ctx.lookup && ctx.lookup.recordBranch) || ctx.branch;
}

function guardMain(ctx) {
  const branch = featureBranch(ctx);
  if (!ctx.repo || ctx.repo.linked || ctx.branch !== branch || (ctx.lookup && ctx.lookup.via && ctx.lookup.via !== 'branch')) {
    throw fail('EWAVE_NOT_MAIN', `refused: run this in the main checkout on branch ${branch}`);
  }
}

function underDocs(ctx, rel) {
  const docs = ctx.feature.docsRel ? ctx.feature.docsRel.toLowerCase().replace(/\/+$/, '') : null;
  const low = rel.toLowerCase();
  return docs !== null && (low === docs || low.startsWith(docs + '/'));
}

/** Code files of the main checkout that differ from the base of the wave (commits and working tree), without docs files. */
function changedInMain(ctx, record) {
  const { git, statusPorcelain } = require('./git');
  const top = ctx.repo.top;
  const names = new Set();
  const diff = git(top, ['diff', '--name-only', '-z', record.base]);
  for (const name of diff.code === 0 ? diff.stdout.split('\0') : []) if (name !== '') names.add(name);
  for (const entry of statusPorcelain(top)) names.add(entry.path);
  return Array.from(names).filter((rel) => !underDocs(ctx, rel) && !rel.replace(/\\/g, '/').startsWith('.claude/worktrees')).sort();
}

function guardTree(ctx, record) {
  if (wavestore.codeTree(ctx) === record.mainTree) return;
  const files = changedInMain(ctx, record);
  const shown = files.slice(0, MAX_FILES).join(', ') + (files.length > MAX_FILES ? `, ... ${files.length - MAX_FILES} more` : '');
  throw fail('EWAVE_MAIN_CHANGED',
    `refused: the main checkout changed during the wave: ${shown || '(code tree differs)'}. Commit or restore them, then run forgectl wave merge again`, { files });
}

function guardRunning(record, text) {
  const running = record.tasks.find((item) => item.state === 'started');
  if (running) throw fail('EWAVE_RUNNING', text(running), { task: running.task, pid: running.pid || null });
}

// #endregion

// #region Pick

function scopeProblem(ctx, record, item, names) {
  const hit = (globs, rel) => (globs || []).some((glob) => waveplan.matches(glob, rel));
  for (const rel of names) {
    if (underDocs(ctx, rel)) return `${rel} (docs)`;
    if (hit(item.files, rel) || (item.held || []).some((held) => held.toLowerCase() === rel.toLowerCase())) continue;
    if (hit(record.hot, rel)) return `${rel} (hot)`;
    if (hit(record.protected, rel)) return `${rel} (protected)`;
    const other = record.tasks.find((task) => task.task !== item.task && hit(task.files, rel));
    if (other) return `${rel} (file of ${other.task})`;
  }
  return null;
}

function undoPick(dir) {
  const { git } = require('./git');
  git(dir, ['cherry-pick', '--abort']);
  git(dir, ['reset', '--hard', '--quiet']);
  git(dir, ['clean', '-fdq']);
}

/** GIT_COMMITTER_NAME and GIT_COMMITTER_EMAIL from the config of the main checkout: the clone has no repo config of its own. */
function committerOf(top) {
  const { git } = require('./git');
  const env = {};
  for (const [key, name] of [['user.name', 'GIT_COMMITTER_NAME'], ['user.email', 'GIT_COMMITTER_EMAIL']]) {
    const r = git(top, ['config', '--get', key]);
    if (r.code === 0 && r.stdout.trim() !== '') env[name] = r.stdout.trim();
  }
  return env;
}

/** Put one task on top of the integration clone as one commit: { commit } or { state, why }. The branch is read in the main checkout. */
function pickOne(ctx, record, dir, item) {
  const { git, headSha } = require('./git');
  const tip = git(ctx.repo.top, ['rev-parse', '--verify', '--quiet', `refs/heads/${item.branch}^{commit}`]);
  if (tip.code !== 0) return { state: 'conflict', why: 'the branch cannot be read' };
  const sha = tip.stdout.trim();
  const range = `${record.base}..${sha}`;
  const names = git(dir, ['diff', '--name-only', '-z', record.base, sha]);
  if (names.code !== 0) return { state: 'conflict', why: 'the branch cannot be read' };
  const bad = scopeProblem(ctx, record, item, names.stdout.split('\0').filter((name) => name !== ''));
  if (bad) return { state: 'conflict', why: 'out of scope: ' + bad };
  if (git(dir, ['cherry-pick', '--no-commit', range]).code !== 0) {
    undoPick(dir);
    return { state: 'conflict', why: 'cherry-pick conflict' };
  }
  if (git(dir, ['diff', '--cached', '--quiet']).code === 0) {
    undoPick(dir);
    return { state: 'conflict', why: 'no change over the feature branch' };
  }
  const done = git(dir, ['commit', '--quiet', '-C', sha], { env: committerOf(ctx.repo.top) });
  if (done.code !== 0) {
    undoPick(dir);
    return { state: 'conflict', why: 'the commit failed: ' + String(done.stderr).trim().split(/\r?\n/).pop() };
  }
  return { commit: headSha(dir) };
}

function pickAll(ctx, record, dir, items, onPick) {
  const picks = [];
  const failed = {};
  for (const item of items) {
    const r = pickOne(ctx, record, dir, item);
    if (r.commit) {
      picks.push({ task: item.task, commit: r.commit });
      if (onPick) onPick(item.task, r.commit);
    } else {
      failed[item.task] = r;
    }
  }
  return { picks, failed };
}

// #endregion

// #region Bisect

function stepScript(ctx) {
  return path.join(ctx.pluginRoot, 'scripts', 'wave-step.js');
}

/** The first bad commit between start (green) and tip (red), or null when the bisect did not end. */
function bisect(ctx, record, dir, start, tip) {
  const { git } = require('./git');
  const env = Object.assign({}, ctx.env, { FORGE_WAVE_STEP: '1' });
  let bad = null;
  if (git(dir, ['bisect', 'start', tip, start]).code === 0) {
    const run = git(dir, ['bisect', 'run', process.execPath, stepScript(ctx), wavestore.fileOf(ctx, record.id)], { env, timeoutMs: BISECT_TIMEOUT_MS });
    const ref = git(dir, ['rev-parse', '--verify', '--quiet', 'refs/bisect/bad']);
    if (run.code === 0 && ref.code === 0) bad = ref.stdout.trim();
  }
  git(dir, ['bisect', 'reset']);
  return bad;
}

function moveTo(dir, sha) {
  const { gitOk } = require('./git');
  gitOk(dir, ['checkout', '--quiet', '--detach', sha]);
  gitOk(dir, ['reset', '--hard', '--quiet', sha]);
}

/** Find the guilty tasks of a red wave: at most 2 rounds. Returns { picks, guilty: [T], rounds: [{ guilty, test }], test }. */
async function hunt(ctx, record, dir, start, first, items) {
  const { headSha } = require('./git');
  let picks = first.picks;
  let test = first.test;
  const guilty = [];
  const rounds = [];
  while (test.status !== 'green' && rounds.length < MAX_BISECT_ROUNDS && picks.length > 0) {
    const bad = picks.length === 1 ? picks[0].commit : bisect(ctx, record, dir, start, headSha(dir));
    const who = picks.find((pick) => pick.commit === bad);
    if (!who) break;
    guilty.push(who.task);
    moveTo(dir, start);
    const rest = items.filter((item) => picks.some((pick) => pick.task === item.task) && item.task !== who.task);
    picks = pickAll(ctx, record, dir, rest, null).picks;
    test = picks.length > 0 ? await waveTest(ctx, dir) : { status: 'green', total: 0, failed: [], logFile: null };
    rounds.push({ guilty: who.task, test });
  }
  if (test.status !== 'green') {
    for (const pick of picks) guilty.push(pick.task);
    picks = [];
    moveTo(dir, start);
  }
  return { picks, guilty, rounds, test };
}

// #endregion

// #region Cleanup

function deleteBranch(ctx, top, branch) {
  if (!branch) return false;
  const { git } = require('./git');
  if (git(top, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).code !== 0) return false;
  const gone = git(top, ['branch', '-D', branch]).code === 0;
  if (gone) quietly(() => require('./created').markRemoved(ctx, branch, { how: 'wave' }));
  return gone;
}

function isClean(dir) {
  const { statusPorcelain } = require('./git');
  return quietly(() => statusPorcelain(dir).length === 0) === true;
}

function dropWorktree(ctx, top, item, onlyClean) {
  if (!item.worktreeRel) return null;
  const wtsync = require('./wtsync');
  const dir = path.join(top, ...item.worktreeRel.split('/'));
  if (!fs.existsSync(dir)) return null;
  if (onlyClean && !isClean(dir)) return null;
  if (!wtsync.removeWorktree(top, dir).removed) return null;
  quietly(() => require('./created').markRemoved(ctx, dir, { how: 'wave' }));
  return dir;
}

function dropBranches(ctx, top, item) {
  const store = require('./store');
  const gone = deleteBranch(ctx, top, item.branch);
  deleteBranch(ctx, top, item.agentBranch);
  if (gone) quietly(() => store.removeChild(ctx, item.branch));
  return gone;
}

function cleanUp(ctx, record) {
  const { git } = require('./git');
  const top = ctx.repo.top;
  for (const item of record.tasks) {
    if (item.state === 'merged') {
      dropWorktree(ctx, top, item, false);
      dropBranches(ctx, top, item);
    } else {
      dropWorktree(ctx, top, item, true);
    }
  }
  git(top, ['worktree', 'prune']);
}

// #endregion

// #region Merge

function builderMs(ctx, record) {
  const store = require('./store');
  const started = store.lastEvent(ctx, 'wave.started', (e) => e.data.wave === record.id);
  const events = store.events(ctx, { type: ['wt.synced', 'wt.ready'], since: started ? started.seq : 0 });
  const syncAt = {};
  let sum = 0;
  for (const event of events) {
    if (event.type === 'wt.synced') syncAt[event.data.branch] = Date.parse(event.t);
    else if (syncAt[event.data.branch] !== undefined) sum += Math.max(0, Date.parse(event.t) - syncAt[event.data.branch]);
  }
  return Number.isFinite(sum) ? sum : 0;
}

function finish(ctx, record, facts) {
  const merged = record.tasks.filter((item) => item.state === 'merged').map((item) => item.task);
  const notMerged = {};
  for (const item of record.tasks) if (item.state !== 'merged') notMerged[item.task] = item.state;
  const states = Object.values(notMerged);
  const result = states.includes('guilty') ? 'red' : states.includes('conflict') ? 'conflict' : 'ok';
  const wallMs = Math.max(0, ctx.now().getTime() - Date.parse(record.startedAt)) || 0;
  const built = builderMs(ctx, record);
  const gain = wallMs > 0 ? Math.round((built / wallMs) * 10) / 10 : 0;
  record.state = states.length === 0 ? 'merged' : 'failed';
  record.endedAt = ctx.now().toISOString();
  record.head = facts.head;
  wavestore.saveWave(ctx, record);
  ctx.append('wave.merged', { wave: record.id, result, merged, notMerged, head: facts.head, wallMs, builderMs: built, gain, bisectRounds: facts.rounds.length });
  return {
    state: record.state, result, merged, notMerged, head: facts.head, start: facts.start, test: facts.test, firstTest: facts.firstTest,
    rounds: facts.rounds, bisectRounds: facts.rounds.length, gain, picked: facts.picked, why: facts.why, record,
  };
}

/**
 * Merge the open wave: mergeWave(ctx, record) -> { state, result, merged, notMerged, head, test, bisectRounds, gain, picked, rounds, why, record }.
 * Every ready task becomes one commit in a throwaway shared clone; the wave test runs there; a red test is bisected; the green rest is fast-forwarded.
 * Throws EWAVE_NOT_MAIN, EWAVE_RUNNING, EWAVE_MAIN_CHANGED, EWAVE_NONE_READY, EWAVE_BASE_RED. With EWAVE_BASE_RED nothing changes.
 */
async function mergeWave(ctx, record) {
  const { gitOk, headSha, localFetch } = require('./git');
  const cleanroom = require('./cleanroom');
  const wtsync = require('./wtsync');
  guardMain(ctx);
  const live = wavestore.withStates(ctx, record);
  guardRunning(live, (item) => `refused: task ${item.task} is still running (worktree locked by pid ${item.pid || 'unknown'}): wait, or run forgectl wave abort`);
  guardTree(ctx, live);
  const ready = live.tasks.filter((item) => item.state === 'ready');
  if (ready.length === 0) throw fail('EWAVE_NONE_READY', `refused: no task of wave ${live.id} is ready: run forgectl wave abort`);
  const top = ctx.repo.top;
  const start = headSha(top);
  const room = cleanroom.open(ctx, start, { purpose: 'wave-' + live.id });
  const facts = { start, head: start, rounds: [], picked: [], why: {}, test: null, firstTest: null };
  try {
    const contract = contractOf(ctx);
    wtsync.prepareCheckout(top, room.dir, contract.verify ? contract.verify['local-setup'] : []);
    const first = pickAll(ctx, live, room.dir, ready, (task, commit) => {
      facts.picked.push({ task, commit });
      ctx.append('wave.picked', { wave: live.id, task, commit });
    });
    for (const task of Object.keys(first.failed)) facts.why[task] = first.failed[task].why;
    let picks = first.picks;
    let guilty = [];
    facts.test = picks.length > 0 ? await waveTest(ctx, room.dir) : null;
    facts.firstTest = facts.test;
    if (facts.test && facts.test.status !== 'green') {
      const tip = headSha(room.dir);
      moveTo(room.dir, start);
      const atBase = await waveTest(ctx, room.dir);
      if (atBase.status !== 'green') {
        throw fail('EWAVE_BASE_RED',
          `refused: the wave test is red at the base ${short(start)}: fix the feature branch first, then run forgectl wave merge again`, { test: atBase });
      }
      moveTo(room.dir, tip);
      const found = await hunt(ctx, live, room.dir, start, { picks, test: facts.test }, ready);
      picks = found.picks;
      guilty = found.guilty;
      facts.rounds = found.rounds;
      facts.test = found.test;
    }
    if (picks.length > 0) {
      facts.head = headSha(room.dir);
      const fetched = localFetch(top, room.dir, 'HEAD');
      if (fetched.code !== 0) throw fail('EGIT', `the merged commits could not be copied from the clone: ${String(fetched.stderr).trim().split(/\r?\n/).pop()}`);
      gitOk(top, ['merge', '--ff-only', '--quiet', facts.head]);
    }
    for (const item of live.tasks) {
      const pick = picks.find((p) => p.task === item.task);
      if (pick) Object.assign(item, { state: 'merged', commit: pick.commit });
      else if (guilty.includes(item.task)) item.state = 'guilty';
      else if (first.failed[item.task]) item.state = first.failed[item.task].state;
    }
  } finally {
    room.close();
  }
  cleanUp(ctx, live);
  return finish(ctx, live, facts);
}

// #endregion

// #region Abort

/** Close the open wave without a merge: abortWave(ctx, record) -> { removed: [path], kept: [branch], record }. Throws EWAVE_RUNNING. */
function abortWave(ctx, record) {
  const { git } = require('./git');
  const top = record.main || ctx.repo.top;
  const live = wavestore.withStates(ctx, record);
  guardRunning(live, (item) => `refused: task ${item.task} is still running (pid ${item.pid || 'unknown'})`);
  const removed = [];
  const kept = [];
  const seen = new Set();
  const trees = wavestore.waveWorktrees(ctx, live).map((tree) => ({ task: tree.task, branch: tree.branch, agentBranch: tree.agentBranch, worktreeRel: tree.rel }));
  for (const item of trees.concat(live.tasks)) {
    if (!item.branch || seen.has(item.branch)) continue;
    seen.add(item.branch);
    const dir = dropWorktree(ctx, top, item, false);
    if (dir) removed.push(dir);
    const count = git(top, ['rev-list', '--count', `${live.base}..refs/heads/${item.branch}`]);
    if (count.code !== 0) continue;
    if (Number(count.stdout.trim()) > 0) kept.push(item.branch);
    else dropBranches(ctx, top, item);
  }
  git(top, ['worktree', 'prune']);
  live.state = 'aborted';
  live.endedAt = ctx.now().toISOString();
  wavestore.saveWave(ctx, live);
  ctx.append('wave.aborted', { wave: live.id, kept });
  return { removed, kept, record: live };
}

// #endregion

module.exports = { mergeWave, abortWave, waveTest, changedInMain, MAX_BISECT_ROUNDS };
