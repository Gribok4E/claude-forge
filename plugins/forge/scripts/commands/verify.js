'use strict';
const fs = require('node:fs');
const path = require('node:path');
const baselineLib = require('../lib/baseline');
const cleanroom = require('../lib/cleanroom');
const evidence = require('../lib/evidence');
const git = require('../lib/git');
const hash = require('../lib/hash');
const notverified = require('../lib/notverified');
const plandoc = require('../lib/plandoc');
const runner = require('../lib/runner');
const steps = require('../lib/steps');
const taskloop = require('../lib/taskloop');
const verdict = require('../lib/verdict');
const { ALWAYS_EXCLUDED } = require('../lib/treeid');

const USAGE = 'forgectl verify --task <T> | --milestone <M> | --final | --canary | --status | --not-verified "<text>" [--ids <ID,...>]';
const TASK = /^T-\d{3}$/;
const MILESTONE = /^[Mm]?\d{1,2}$/;
const MODES = ['task', 'milestone', 'final', 'canary', 'status', 'not-verified'];
const OPEN_STATES = ['started', 'red', 'green', 'stopped'];
const REFUSAL_CODES = new Set(['EREFUSED', 'ENOTASK', 'ENOPLAN', 'ECONTROL', 'ETARGETS', 'EPLAN', 'EDIRTY', 'ESHA', 'EGIT']);
const MAX_FAILED_SHOWN = 5;
const MAX_NOT_VERIFIED_SHOWN = 12;
const NAME_CHARS = 110;
const REASON_CHARS = 230;
const LOCK_YOUNG_MS = 5000;
const LOCK_GUARD_MS = 30000;
const LOCK_MAX_MS = 6 * 3600 * 1000;

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function refuse(text) {
  return Object.assign(new Error(text), { code: 'EREFUSED' });
}

function usage(text) {
  return refusal(2, `forgectl verify: ${text}. usage: ${USAGE}`);
}

function cut(text, max) {
  const one = String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim();
  return one.length > max ? one.slice(0, max - 3) + '...' : one;
}

function listed(items, max) {
  const shown = items.slice(0, max).join(', ');
  return items.length > max ? `${shown} (+${items.length - max} more)` : shown;
}

/** Parse the arguments: { mode, task, milestone, text, ids }. Throws a refusal with exit 2. */
function parseArgs(argv) {
  const list = (Array.isArray(argv) ? argv : []).map(String);
  const args = { mode: null, task: null, milestone: null, text: null, ids: [] };
  const setMode = (mode) => {
    if (args.mode !== null) throw usage(`--${args.mode} and --${mode} do not go together`);
    args.mode = mode;
  };
  for (let i = 0; i < list.length; i += 1) {
    const word = list[i];
    const name = word.startsWith('--') ? word.slice(2) : null;
    const value = () => {
      const next = list[i + 1];
      if (next === undefined || next.startsWith('--')) throw usage(`--${name} needs a value`);
      i += 1;
      return next;
    };
    if (name === 'ids') {
      args.ids = value().split(',').map((id) => id.trim()).filter(Boolean);
    } else if (MODES.includes(name)) {
      setMode(name);
      if (name === 'task') args.task = value();
      else if (name === 'not-verified') args.text = value();
      else if (name === 'milestone' && list[i + 1] !== undefined && !list[i + 1].startsWith('--')) args.milestone = value();
    } else {
      throw usage(name === null ? `"${cut(word, 40)}" is one argument too many` : `unknown option "${cut(word, 40)}"`);
    }
  }
  if (args.mode === null) throw usage('one of the options is needed');
  if (args.mode === 'task' && !TASK.test(args.task)) throw usage(`"${cut(args.task, 40)}" is not a task id (T-nnn)`);
  if (args.milestone !== null && !MILESTONE.test(args.milestone)) throw usage(`"${cut(args.milestone, 40)}" is not a milestone (M<n>)`);
  if (args.ids.length > 0 && args.mode !== 'not-verified') throw usage('--ids goes only with --not-verified');
  return args;
}

// #region Contract and checks before a run

function runContract(ctx) {
  const small = ctx.feature.control.tier === 'S';
  let contract;
  try {
    contract = plandoc.loadContract(ctx, { approved: true });
  } catch (err) {
    if (err.code !== 'EPLAN_NOFILE') throw err;
    throw refuse(`no approved plan: ${err.message}. Run: forgectl propose ${small ? 'spec' : 'plan'}, then the user types the line that it prints`);
  }
  let working = null;
  try {
    working = plandoc.loadContract(ctx).hash;
  } catch (err) {
    if (err.code !== 'EPLAN_NOFILE') throw err;
  }
  if (working !== contract.hash) throw refuse('the verify commands changed after the plan approval: the user types /forge:change');
  runner.ignoreResults(ctx.repo, contract.verify);
  return contract;
}

function targetsGuard(ctx, modules) {
  const targets = steps.load(modules, 'targets');
  if (!targets || typeof targets.guard !== 'function') throw refuse('data targets are not confirmed: run forgectl targets (the targets check is not installed)');
  const guard = targets.guard(ctx, 'unit');
  if (!guard.ok) throw refuse(`data targets are not confirmed: run forgectl targets (${cut(guard.reason, 200)})`);
  return guard;
}

function runEnvOf(guard, verify) {
  const env = Object.assign({}, guard.runEnv);
  for (const item of verify.env || []) {
    const at = String(item).indexOf('=');
    if (at > 0) env[item.slice(0, at)] = item.slice(at + 1);
  }
  return env;
}

function underDocs(rel, docsRel) {
  if (!docsRel) return false;
  const base = docsRel.toLowerCase().replace(/\/+$/, '');
  const file = String(rel).replace(/\\/g, '/').toLowerCase();
  return file === base || file.startsWith(base + '/');
}

function isAgentWorktree(rel) {
  const file = String(rel).replace(/\\/g, '/').toLowerCase();
  return ALWAYS_EXCLUDED.some((dir) => file === dir || file.startsWith(dir + '/'));
}

function dirtyCode(ctx) {
  const hidden = require('../lib/gateparts').hiddenChanges(ctx.repo.top, []);
  const names = git.statusPorcelain(ctx.repo.top).map((entry) => entry.path).concat(hidden.names || []);
  return [...new Set(names)].filter((file) => !underDocs(file, ctx.feature.docsRel) && !isAgentWorktree(file)).sort();
}

function milestoneCount(ctx) {
  const control = ctx.feature.control;
  return control.tier === 'S' ? 0 : Number(control.milestones) || 0;
}

function approved(ctx, gate) {
  const row = ctx.feature.control.gates[gate];
  return Boolean(row && row.approved);
}

/** The text of the first rule of step "state" that does not hold, or null. */
function stateProblem(ctx, scope, n, contract) {
  const label = scope === 'final' ? null : `M${n}`;
  const settled = taskloop.settleCommit(ctx);
  const st = taskloop.state(ctx);
  const open = Object.keys(st.tasks).find((id) => OPEN_STATES.includes(st.tasks[id].state));
  if (open && settled.problem && st.tasks[open].state === 'green') return settled.problem;
  if (open) {
    return `open task: ${open} (${st.tasks[open].state}). ${label ? `A milestone verify needs every task of ${label} done.` : 'The final verify needs every task done.'}`;
  }
  if (scope === 'milestone') {
    for (let k = 1; k < n; k += 1) {
      if (!approved(ctx, 'm' + k)) return `M${k} is not approved. Run: forgectl propose m${k}, then the user types the line that it prints`;
    }
  } else {
    const missing = [];
    for (let k = 1; k <= milestoneCount(ctx); k += 1) if (!approved(ctx, 'm' + k)) missing.push('M' + k);
    if (missing.length > 0) return `--final needs every milestone approved. Open: ${missing.join(', ')}`;
  }
  const planGate = require('../gates/plan');
  const removed = planGate.removedCards(ctx, scope === 'final' ? undefined : n);
  if (removed.length > 0) return planGate.removedText(removed);
  const cards = taskloop.cards(ctx).filter((card) => scope === 'final' || evidence.milestoneNumber(card.milestone) === n);
  const notDone = cards.filter((card) => !st.tasks[card.id] || st.tasks[card.id].state !== 'done').map((card) => card.id);
  if (notDone.length > 0) {
    const adopted = ctx.feature.control.extra && ctx.feature.control.extra.adopted === true;
    const hint = adopted ? `. This feature was adopted: forgectl task start ${notDone[0]} (a task with a commit counts as done, then the next one)` : '';
    return `tasks${label ? ` of ${label}` : ''} not done: ${listed(notDone, 10)}${hint}`;
  }
  const dirty = dirtyCode(ctx);
  if (dirty.length > 0) return `uncommitted code: ${listed(dirty, 5)}. Evidence is for committed code.`;
  const fresh = baselineLib.isFresh(ctx, contract.verifyBlock);
  if (!fresh.ok) return `the baseline is not fresh: ${fresh.reason}. Run: forgectl baseline run`;
  return null;
}

// #endregion

// #region Lock

function holderOf(file) {
  try {
    const m = /^(\d+)\s+(\S+)/.exec(fs.readFileSync(file, 'utf8'));
    return m ? { pid: Number(m[1]), since: m[2] } : null;
  } catch (err) {
    return null;
  }
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function ageMs(dir) {
  try {
    return Date.now() - fs.statSync(dir).mtimeMs;
  } catch (err) {
    return null;
  }
}

/**
 * The holder of the lock folder, or null when it is free to take over. A young folder without a pid file is a taker that has not written it yet.
 * @remarks A lock older than LOCK_MAX_MS is free even when its pid is alive: after a crash or a reboot the pid can belong to another process.
 */
function heldBy(dir, file) {
  const holder = holderOf(file);
  const age = ageMs(dir);
  if (holder) return holder.pid > 1 && isRunning(holder.pid) && !(age !== null && age > LOCK_MAX_MS) ? holder : null;
  return age !== null && age < LOCK_YOUNG_MS ? { pid: null, since: '' } : null;
}

/** Remove a lock nobody holds. Only one taker does it at a time (guard folder), and it checks the holder again inside the guard. */
function breakLock(dir, file) {
  const guard = dir + '.break';
  try {
    fs.mkdirSync(guard);
  } catch (err) {
    const age = ageMs(guard);
    if (age !== null && age > LOCK_GUARD_MS) fs.rmSync(guard, { recursive: true, force: true, maxRetries: 3 });
    return;
  }
  try {
    if (!heldBy(dir, file)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } finally {
    fs.rmSync(guard, { recursive: true, force: true, maxRetries: 3 });
  }
}

/**
 * Take the verify lock of the feature: -> release(). A lock of a dead process is taken over. Throws EREFUSED while another verify runs.
 * @remarks release() removes the folder only while this process is its holder.
 */
function takeLock(ctx) {
  const dir = path.join(ctx.feature.dir, 'verify.lock');
  const file = path.join(dir, 'pid');
  fs.mkdirSync(ctx.feature.dir, { recursive: true });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      fs.mkdirSync(dir);
      fs.writeFileSync(file, `${process.pid} ${ctx.now().toISOString()}\n`);
      return () => {
        const holder = holderOf(file);
        if (holder && holder.pid === process.pid) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    const holder = heldBy(dir, file);
    if (holder && holder.pid === null) throw refuse('verify is already running (it starts now). Wait for it.');
    if (holder) throw refuse(`verify is already running (pid ${holder.pid}, since ${holder.since.slice(11, 16) || '?'}). Wait for it.`);
    breakLock(dir, file);
  }
  throw refuse('verify is already running. Wait for it.');
}

// #endregion

// #region Output

function logPath(ctx, file) {
  const rel = path.relative(ctx.repo.top, file);
  return rel.startsWith('..') || path.isAbsolute(rel) ? file : rel.split(path.sep).join('/');
}

function word(status) {
  if (status === 'green') return 'ok';
  if (status === 'skipped') return 'skip';
  return status === 'red' ? 'RED' : status.toUpperCase();
}

function stepLine(index, step, result) {
  const detail = result.detail || (result.status === 'green' || result.status === 'skipped' ? '' : cut(result.reasons[0] || '', NAME_CHARS));
  const time = step.kind === 'line' ? `   ${Math.round(result.seconds || 0)} s` : '';
  return `${String(index).padStart(2)} ${step.id.padEnd(12)} ${word(result.status)}${detail ? '   ' + detail : ''}${time}`;
}

function hitDetails(result) {
  const lines = result.hitLines.map((line) => `      lesson check: ${cut(line, NAME_CHARS)}`);
  const total = result.data && Number.isInteger(result.data.hits) ? result.data.hits : lines.length;
  if (total > lines.length) lines.push(`      ... and ${total - lines.length} more hits (forgectl lessons check)`);
  return lines;
}

function stepDetails(result) {
  if (result.hitLines && result.hitLines.length > 0) return hitDetails(result);
  if (result.status === 'green' || result.status === 'skipped') return [];
  if (result.facts && result.facts.length > 0) return result.facts;
  const long = !result.detail && cut(result.reasons[0] || '', REASON_CHARS).length > NAME_CHARS;
  const names = result.failed && result.failed.length > 0 ? result.failed : result.detail || long ? result.reasons : result.reasons.slice(1);
  const lines = names.slice(0, MAX_FAILED_SHOWN).map((name) => `      ${cut(name, REASON_CHARS)}`);
  if (names.length > MAX_FAILED_SHOWN) lines.push(`      ... and ${names.length - MAX_FAILED_SHOWN} more`);
  return lines;
}

function storedStep(step, result) {
  const out = { id: step.id, owner: step.owner, status: result.status, seconds: result.seconds || 0 };
  if (step.row) out.row = true;
  if (result.exit !== undefined) out.exit = result.exit;
  if (result.counts) out.counts = result.counts;
  out.reasons = (result.reasons || []).slice(0, MAX_FAILED_SHOWN);
  if (result.failed && result.failed.length > 0) out.failed = result.failed.slice(0, verdict.MAX_NAMES);
  if (result.notVerified && result.notVerified.length > 0) out.notVerified = result.notVerified.slice(0, 20);
  if (result.data !== undefined) out.data = result.data;
  if (result.detail) out.detail = result.detail;
  if (result.reused) out.reused = result.reused;
  if (result.hitLines && result.hitLines.length > 0) out.hitLines = result.hitLines;
  return out;
}

function totals(record) {
  const out = { total: 0, passed: 0, failed: 0, skipped: 0 };
  for (const step of record.steps) {
    if (!step.counts) continue;
    for (const key of Object.keys(out)) out[key] += Number(step.counts[key]) || 0;
  }
  return out;
}

// #endregion

// #region Run

function mergeIds(record, stepId, ids) {
  for (const id of Object.keys(ids || {})) {
    if (!record.ids[id]) record.ids[id] = [];
    for (const item of ids[id]) record.ids[id].push({ test: item.test, status: item.status, step: stepId });
  }
}

function copyIds(record, from, stepIds) {
  for (const id of Object.keys((from && from.ids) || {})) {
    const kept = from.ids[id].filter((item) => stepIds.includes(item.step));
    if (kept.length > 0) record.ids[id] = (record.ids[id] || []).concat(kept);
  }
}

function budgetLine(ctx, contract, n) {
  const minutes = Number(contract.budgets && contract.budgets['verify-minutes']);
  if (!(minutes > 0) || n === null) return null;
  const seconds = evidence.list(ctx, { scope: 'milestone', milestone: n }).reduce((sum, record) => sum + (Number(record.seconds) || 0), 0);
  return seconds > minutes * 60 ? `STOP after this run: the verify budget of ${minutes} minutes for M${n} is used. Tell the user.` : null;
}

function writeVerifyMd(ctx, modules, lines) {
  const verifymd = steps.load(modules, 'verifymd');
  if (!verifymd || typeof verifymd.write !== 'function') return;
  try {
    verifymd.write(ctx);
  } catch (err) {
    lines.push(`verify.md was not updated: ${cut(err.message, 120)}`);
  }
}

/** The reason code that rules/causes.json reads, or null: 'mixed-rerun', 'zero-tests'. */
function reasonCode(record, bad) {
  if (record.status === 'mixed') return 'mixed-rerun';
  return bad && (bad.reasons || []).includes('zero tests ran') ? 'zero-tests' : null;
}

function recorded(ctx, record, extra) {
  const bad = record.steps.find((step) => !['green', 'skipped', 'not-run'].includes(step.status));
  const data = {
    scope: record.scope, verdict: record.status === 'green' ? 'green' : 'red', ok: record.status === 'green', tree: record.tree,
    counts: totals(record), log: `evidence/${record.run}.log`, run: record.run,
  };
  if (record.scope === 'milestone') data.milestone = record.milestone;
  if (record.status !== 'green') {
    data.step = bad ? bad.id : null;
    const why = record.status === 'mixed' ? `${(record.wasFailed || []).length} tests failed in ${record.mixedFrom} and pass now with no code change` : (bad && bad.reasons[0]) || record.reason || '';
    data.text = cut(`${record.status === 'red' ? '' : record.status + ': '}${why}`, 200);
    data.reason = reasonCode(record, bad) || data.text;
  }
  ctx.append('verify.recorded', Object.assign(data, extra));
}

/** A run that stopped before its first command line has no log yet: the step lines become the log, so the printed path exists. */
function keepLog(file, lines) {
  if (fs.existsSync(file)) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines.join('\n') + '\n');
  } catch (err) {
    lines.push(`the log file was not written: ${cut(err.message, 120)}`);
  }
}

function reuse(ctx, deps, want, label, lines) {
  const found = evidence.findGreen(ctx, want);
  if (!found) return false;
  const known = ctx.feature.control.evidence.milestone[String(want.milestone)];
  if (!known || known.verdict !== 'green' || known.tree !== want.tree) recorded(ctx, found, { reused: true });
  lines.push(`${label} verify: reused ${found.run} (green, tree ${String(want.tree).slice(0, 7)}, the code did not change)`);
  writeVerifyMd(ctx, deps.modules, lines);
  lines.push(`log: ${logPath(ctx, path.join(ctx.feature.paths.evidence, found.run + '.log'))}`);
  return true;
}

/**
 * One milestone or final run under the verify lock: -> { code, lines }.
 * The steps come from steps.plan. A red step stops the run; "down" lines still run. The code tree id is compared after every step that runs repo code.
 */
async function runScope(ctx, scope, wanted, deps) {
  const control = ctx.feature.control;
  if (scope === 'milestone' && control.tier === 'S') throw refuse('tier S has no milestone verify. Run: forgectl verify --final');
  const contract = runContract(ctx);
  const n = scope === 'milestone' ? evidence.milestoneNumber(wanted !== null ? wanted : ctx.state().milestone) : null;
  if (scope === 'milestone' && typeof n !== 'number') throw refuse('every milestone is approved. Run: forgectl verify --final');
  if (scope === 'milestone' && (n < 1 || n > milestoneCount(ctx))) throw refuse(`the plan has no milestone M${n}`);
  const label = scope === 'final' ? 'final' : `M${n}`;
  const guard = targetsGuard(ctx, deps.modules);
  const release = takeLock(ctx);
  let room = null;
  try {
    const problem = stateProblem(ctx, scope, n, contract);
    if (problem) throw refuse(problem);
    const top = ctx.repo.top;
    const tree = steps.treeNow(ctx);
    const base = baselineLib.read(ctx);
    const baselineHash = base ? hash.fileDocHash(baselineLib.file(ctx)) : null;
    const want = { scope, tree, contract: contract.hash, baseline: baselineHash };
    if (n !== null) want.milestone = n;
    const lines = [];
    if (scope === 'milestone' && reuse(ctx, deps, want, label, lines)) return { code: 0, lines };

    const range = taskloop.range(ctx, scope, n === null ? undefined : n);
    const planned = steps.plan(ctx, scope, { contract, milestone: n, modules: deps.modules, stage: deps.stage, from: range.from });
    const resume = evidence.resumeSteps(ctx, want);
    const before = resume.from ? evidence.read(ctx, resume.from) : null;
    const run = evidence.newRun(ctx, { kind: scope, scope, milestone: n, tree, contract: contract.hash, baseline: baselineHash, clean: scope === 'final' });
    const record = run.record;
    const earlier = evidence.list(ctx, { scope, tree, finished: true }).filter((item) => item.run !== record.run);
    const tightened = [...new Set(evidence.list(ctx, { finished: true }).filter((item) => item.status === 'green').flatMap((item) => item.tightened || []))];
    lines.push(`${label} verify (run ${record.run})   tree ${String(tree).slice(0, 7)}   plan contract ok${resume.from ? `   resumed after ${resume.from}` : ''}`);

    let codeTop = top;
    if (scope === 'final') {
      room = cleanroom.open(ctx, 'HEAD', { purpose: 'final', clone: true });
      codeTop = room.dir;
    }
    const env = {
      run, scope, milestone: n, task: null, tier: control.tier, top: codeTop, tree, contract, baseline: base, tightened,
      cwd: path.join(codeTop, ...String(contract.verify.cwd || '.').split(/[\\/]/)), runEnv: runEnvOf(guard, contract.verify),
      timeoutMs: contract.verify.timeout ? Number(contract.verify.timeout) * 1000 : undefined, lineState: { files: 0 },
      modules: deps.modules, stage: deps.stage, startedMs: Date.now(), range,
    };

    let stopped = null;
    const notRun = [];
    const finishStep = (index, step, result) => {
      record.steps.push(storedStep(step, result));
      mergeIds(record, step.id, result.ids);
      record.tightened = [...new Set(record.tightened.concat(result.tightened || []))].sort();
      lines.push(stepLine(index, step, result), ...stepDetails(result));
      run.save();
    };
    if (resume.from) {
      for (const step of planned.filter((item) => item.always)) finishStep(0, Object.assign({}, step, { id: step.id + '-first' }), await steps.runStep(ctx, step, env));
    }
    for (let i = 0; i < planned.length; i += 1) {
      const step = planned[i];
      if (stopped && !step.always) {
        notRun.push(step.id);
        record.steps.push({ id: step.id, owner: step.owner, status: 'not-run' });
        continue;
      }
      let result;
      if (step.id === 'state') result = { status: 'green', reasons: [], seconds: 0 };
      else if (scope === 'final' && step.id === 'frozen' && room.tree !== tree) result = { status: 'red', reasons: ['the clean checkout of HEAD does not hold the code of the working tree'], seconds: 0 };
      else if (!stopped && resume.skip.includes(step.id) && !step.always) result = { status: 'green', reasons: [], seconds: 0, detail: `done in ${resume.from}`, reused: resume.from };
      else result = await steps.runStep(ctx, step, step.id === 'frozen' ? Object.assign({}, env, { top }) : env);
      if (result.reused) copyIds(record, before, [step.id]);
      finishStep(i + 1, step, result);
      if (stopped) continue;
      if (!['green', 'skipped'].includes(result.status)) stopped = { step: step.id, status: result.status === 'error' ? 'error' : 'red' };
      else if (steps.runsRepoCode(step)) {
        record.treeEnd = steps.treeNow(ctx);
        if (record.treeEnd !== tree) stopped = { step: step.id, status: 'invalid' };
      }
    }

    record.status = stopped ? stopped.status : 'green';
    if (record.status === 'invalid') record.reason = 'the code changed during the run';
    record.notVerified = record.steps.flatMap((step) => step.notVerified || []);
    verdict.applyMixed(record, earlier);
    run.finish(record);
    recorded(ctx, record);

    if (record.status === 'green') {
      const flaky = record.flaky.length > 0 ? `   flaky: ${listed(record.flaky.map((name) => cut(name, 60)), 3)}` : '';
      lines.push(`RESULT: green.${flaky}`);
      lines.push(scope === 'final' ? 'next: forgectl done' : `next: forgectl guide milestone   (then: forgectl propose m${n})`);
    } else if (record.status === 'mixed') {
      lines.push(`RESULT: mixed. ${(record.wasFailed || []).length} tests failed in ${record.mixedFrom} and pass now with no code change. Run it once more. Two passes in a row count as green with the mark "flaky".`);
    } else if (record.status === 'invalid') {
      lines.push('RESULT: invalid. the code changed during the run. Run it again.');
    } else {
      lines.push(`RESULT: ${record.status} at step ${stopped.step}.${notRun.length > 0 ? ` Steps not run: ${notRun.join(', ')}` : ''}`);
    }
    const skipped = record.steps.filter((step) => step.status === 'skipped').map((step) => step.id);
    if (skipped.length > 0) lines.push(`not verified (step skipped): ${skipped.join(', ')}`);
    const budget = budgetLine(ctx, contract, n);
    if (budget) lines.push(budget);
    writeVerifyMd(ctx, deps.modules, lines);
    keepLog(run.logFile, lines);
    lines.push(`log: ${logPath(ctx, run.logFile)}`);
    return { code: record.status === 'green' ? 0 : 1, lines };
  } finally {
    if (room) room.close();
    release();
  }
}

/** verify --task: the task line once. It changes no task state and appends no event; its record counts for the mixed rule. */
async function runTask(ctx, id, deps) {
  const contract = runContract(ctx);
  if (!taskloop.cards(ctx).some((card) => card.id === id)) throw refuse(`unknown task ${id}`);
  const guard = targetsGuard(ctx, deps.modules);
  const planned = steps.plan(ctx, 'task', { contract });
  const tree = steps.treeNow(ctx);
  const base = baselineLib.read(ctx);
  const st = taskloop.state(ctx).tasks[id];
  const run = evidence.newRun(ctx, {
    kind: 'task-check', scope: 'task', task: id, milestone: st ? st.milestone : null, tree, contract: contract.hash,
    baseline: base ? hash.fileDocHash(baselineLib.file(ctx)) : null,
  });
  const record = run.record;
  const env = {
    run, scope: 'task', milestone: null, task: id, tier: ctx.feature.control.tier, top: ctx.repo.top, tree, contract, baseline: base, tightened: [],
    cwd: path.join(ctx.repo.top, ...String(contract.verify.cwd || '.').split(/[\\/]/)), runEnv: runEnvOf(guard, contract.verify),
    timeoutMs: contract.verify.timeout ? Number(contract.verify.timeout) * 1000 : undefined, lineState: { files: 0 },
  };
  const result = await steps.runStep(ctx, planned[0], env);
  record.steps.push(storedStep(planned[0], result));
  mergeIds(record, 'task', result.ids);
  record.treeEnd = steps.treeNow(ctx);
  record.status = record.treeEnd !== tree ? 'invalid' : result.status;
  verdict.applyMixed(record, evidence.list(ctx, { scope: 'task', task: id, tree, finished: true }));
  run.finish(record);
  const lines = [`${id} check: ${record.status} (run ${record.run}, ${Math.round(result.seconds || 0)} s)   ${result.detail || cut(result.reasons[0] || '', NAME_CHARS)}`.trimEnd()];
  lines.push(...stepDetails(result));
  if (record.status === 'invalid') lines.push('the code changed during the run. Run it again.');
  lines.push('This run is no proof for a gate and changes no task state.');
  lines.push(`log: ${logPath(ctx, run.logFile)}`);
  return { code: record.status === 'green' ? 0 : 1, lines };
}

// #endregion

// #region Other modes

function statusLines(ctx) {
  const tree = steps.treeNow(ctx);
  const all = evidence.list(ctx, {});
  const seen = new Set();
  const lines = [`verify status   tree ${String(tree).slice(0, 7)}`];
  for (const record of all) {
    const held = record.kind === 'held-red' || (record.scope === 'task' && !record.task);
    const key = held ? `held M${record.milestone}` : record.scope === 'task' ? `task ${record.task}` : record.scope === 'final' ? 'final' : `M${record.milestone}`;
    if (seen.has(key) || (record.scope === 'task' && seen.size >= 12)) continue;
    seen.add(key);
    const state = record.finished !== true ? 'not finished' : record.status;
    const fresh = record.tree !== tree ? 'other code' : evidence.isStale(ctx, record) ? 'stale' : 'current code';
    lines.push(`${key.padEnd(12)} ${state.padEnd(12)} ${record.run}   ${fresh}`);
  }
  if (seen.size === 0) lines.push('no verify run is recorded');
  const list = notverified.list(ctx);
  lines.push(`not verified: ${list.length}`);
  for (const item of list.slice(0, MAX_NOT_VERIFIED_SHOWN)) lines.push(`  ${cut(item.text, NAME_CHARS)}`);
  if (list.length > MAX_NOT_VERIFIED_SHOWN) lines.push(`  ... and ${list.length - MAX_NOT_VERIFIED_SHOWN} more (see verify.md)`);
  return lines;
}

async function runCanary(ctx, deps) {
  const canary = steps.load(deps.modules, 'canary');
  const stage = steps.stageOf(ctx, deps.stage);
  if (!canary || typeof canary.run !== 'function' || (stage > 0 && stage < 2)) {
    return { code: 1, lines: ['the canary run is not verified (forge stage 2): the check is not part of this version'] };
  }
  const result = await canary.run(ctx, { depth: ctx.feature.control.depth });
  const lines = typeof canary.lines === 'function' ? canary.lines(result) : [`canary: ${result.ok ? 'ok' : 'RED'}`];
  return { code: result.ok ? 0 : 1, lines: Array.isArray(lines) ? lines : String(lines).split(/\r?\n/) };
}

// #endregion

/** forgectl verify. deps: { modules: { name: module | null }, stage } replaces checks of other areas (tests). */
async function runWith(ctx, argv, deps) {
  const args = parseArgs(argv);
  const d = deps || {};
  let result;
  try {
    if (args.mode === 'status') result = { code: 0, lines: statusLines(ctx) };
    else if (args.mode === 'not-verified') {
      notverified.add(ctx, args.text, args.ids);
      result = { code: 0, lines: [`not verified: 1 line added (${notverified.list(ctx).length} in the list). Nothing removes a line.`] };
    } else if (args.mode === 'canary') result = await runCanary(ctx, d);
    else if (args.mode === 'task') result = await runTask(ctx, args.task, d);
    else result = await runScope(ctx, args.mode, args.milestone, d);
  } catch (err) {
    if (err && REFUSAL_CODES.has(err.code)) throw refusal(1, err.message);
    throw err;
  }
  ctx.out.lines(result.lines);
  return result.code;
}

module.exports = {
  name: 'verify',
  summary: 'Run the verify steps of a task, a milestone or the whole feature and store the evidence',
  usage: USAGE,
  run: (ctx, argv) => runWith(ctx, argv, {}),
  runWith,
  parseArgs,
  takeLock,
  LOCK_MAX_MS,
};
