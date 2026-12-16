'use strict';
const fs = require('node:fs');
const path = require('node:path');
const baseline = require('../lib/baseline');
const designdoc = require('../lib/designdoc');
const envcheck = require('../lib/envcheck');
const gitlib = require('../lib/git');
const jsonfile = require('../lib/jsonfile');
const manifest = require('../lib/manifest');
const plandoc = require('../lib/plandoc');
const proc = require('../lib/proc');
const worker = require('../lib/baseline-worker');

const USAGE = 'forgectl baseline env | forgectl baseline run [--wait <seconds>] [--none] | forgectl baseline show';
const WORKER = path.join(__dirname, '..', 'lib', 'baseline-worker.js');
const DEFAULT_WAIT_S = 420;
const MAX_WAIT_S = 540;
const POLL_MS = 200;
const MAX_ROWS = 30;
const MAX_NAMES = 5;
const MAX_ERRORS = 5;
const TARGETS_REFUSAL = 'Baseline refused: data targets are not confirmed. Run forgectl targets, show the map to the user, and wait for the answer.';

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function oneLine(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function readOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    return null;
  }
}

function docOf(ctx, name) {
  return ctx.feature.docsAbs ? readOrNull(path.join(ctx.feature.docsAbs, name)) : null;
}

function needRunnable(ctx) {
  if (ctx.feature.control.kind === 'program') throw refusal(1, 'baseline: a program record has no baseline. Run it on the branch of a feature.');
}

// #region Env

function missingLine(row) {
  const label = row.kind === 'image' ? 'docker image ' : '';
  const note = row.needed === 'optional' ? ' (optional)' : row.size ? ` (${row.size})` : '';
  const state = row.found && row.found !== 'on PATH' ? ` [${row.found}]` : '';
  return `missing  ${label}${row.name}${note}${state}  -> ${row.install || 'no install command in DS-11'}`;
}

function envRow(row) {
  const out = { name: row.name, kind: row.kind, wanted: row.version || null, here: row.here === true, found: row.found || null, needed: row.needed };
  if (row.unchecked) out.unchecked = true;
  return out;
}

function env(ctx, argv) {
  if (argv.length > 0) throw refusal(2, 'baseline: usage: forgectl baseline env');
  if (ctx.feature.control.tier === 'S') {
    ctx.out.line('env check: tier S has no design.md. Nothing to check.');
    return 0;
  }
  const text = docOf(ctx, 'design.md');
  if (text === null) throw refusal(1, `baseline: ${ctx.feature.docsRel}/design.md is missing. Write the design first: forgectl guide design.`);
  if (!designdoc.parse(text).sections['DS-11']) throw refusal(1, 'design.md has no section DS-11 "Tools and downloads".');
  const rows = envcheck.check(designdoc.toolsList(text), { env: Object.assign({}, process.env, ctx.env) });
  const missing = rows.filter((row) => !row.here);
  const unchecked = rows.filter((row) => row.unchecked).length;
  jsonfile.writeJsonAtomic(path.join(ctx.feature.dir, 'env.json'), { v: 1, at: ctx.now().toISOString(), rows: rows.map(envRow) });
  ctx.append('env.checked', { rows: rows.length, missing: missing.slice(0, 50).map((row) => row.name) });
  ctx.out.line(`env check: ${rows.length} rows, ${rows.length - missing.length} present, ${missing.length} missing`);
  ctx.out.lines(missing.slice(0, MAX_ROWS).map(missingLine));
  if (missing.length > MAX_ROWS) ctx.out.line(`${missing.length - MAX_ROWS} more missing rows: see env.json in the control folder`);
  if (unchecked > 0) ctx.out.line(`not checked on this machine: ${unchecked} rows (browser, package). The cell "here" of DS-11 was copied.`);
  if (missing.length > 0) ctx.out.line('forge installs nothing. Ask the user to run the commands, or accept "not verified".');
  return missing.some((row) => row.needed === 'must') ? 1 : 0;
}

// #endregion

// #region Show

function shortList(names) {
  const list = names.slice(0, MAX_NAMES).join(', ');
  return names.length > MAX_NAMES ? `${list} (+${names.length - MAX_NAMES} more, see baseline.json)` : list;
}

function headLine(ctx, record) {
  const control = ctx.feature.control;
  const sha = String(record.baseSha || '').slice(0, 8);
  const base = record.baseBranch || (control.base && control.base.ref);
  return base ? `baseline at ${sha} (branch point of ${control.branch} on ${base})` : `baseline at ${sha} (base of ${control.branch})`;
}

/**
 * The lines of a red baseline. No test ran: a repo with no tests at the base commit looks the same as a wrong command, so both ways out are named.
 * @remarks A command that was not found, or that changes tracked files, is wrong also in a repo without tests.
 */
function redLines(ctx, record) {
  const red = `The baseline is red: ${record.reason}.`;
  const noTests = record.level !== 'none' && /^(?:no tests ran|the command crashed \(exit \d+\) and no tests ran)$/.test(record.reason || '');
  if (!noTests) return [`${red} Fix the verify block and run it again.`];
  const gate = verifySource(ctx) === 'spec.md' ? 'spec' : 'plan';
  return [
    red,
    `No test at the base commit ${String(record.baseSha || '').slice(0, 8)} yet (no test folder, or an empty one)? Then the verify block is not wrong. Ask the user "no tests?" now, before forgectl propose ${gate}. On yes run: forgectl baseline run --none`,
    'The base commit has tests? Then fix the verify block and run it again.',
  ];
}

/** The lines that describe a stored baseline record. */
function recordLines(ctx, record) {
  if (record.kind === 'empty') return ['baseline: empty (new product, nothing to run)'];
  const commands = record.commands || [];
  const lines = [
    headLine(ctx, record),
    `${record.runs} runs, ${commands.length} command${commands.length === 1 ? '' : 's'}: ${commands.join(' ; ')}`,
    `tests ${record.total}, passed ${record.passed}, failed ${(record.failed || []).length}, skipped ${(record.skipped || []).length}, flaky ${(record.flaky || []).length}`,
  ];
  if ((record.failed || []).length > 0) lines.push(`failed at baseline: ${shortList(record.failed)}`);
  if ((record.skipped || []).length > 0) lines.push(`skipped at baseline: ${record.skipped.length} (see log)`);
  if ((record.flaky || []).length > 0) lines.push(`flaky at baseline: ${shortList(record.flaky)}`);
  if ((record.notExcused || []).length > 0) lines.push(`not excused (they passed at the baseline of the approved gate): ${shortList(record.notExcused)}. Fix them, or the user types /forge:change.`);
  if ((record.mutates || []).length > 0) lines.push(`changed tracked files: ${shortList(record.mutates)}`);
  const cannot = (record.cannotRun || []).length > 0 ? ` (cannot run here: ${record.cannotRun.join(', ')})`
    : record.level === 'partial' ? ' (the baseline key runs a smaller command)'
      : record.level === 'none' ? ' (the user confirmed: no tests at the base commit)' : '';
  lines.push(`level: ${record.level}${cannot}`);
  if (record.warnings > 0) lines.push(`warnings: ${record.warnings} (see log)`);
  if (record.status !== 'ok') lines.push(...redLines(ctx, record));
  lines.push(`log: ${worker.logFile(ctx)}`);
  return lines;
}

function verifySource(ctx) {
  return ctx.feature.control.tier === 'S' ? 'spec.md' : 'plan.md';
}

function freshLine(ctx, record) {
  const text = docOf(ctx, verifySource(ctx));
  const fresh = baseline.isFresh(ctx, text === null ? null : plandoc.verifyBlock(text));
  return fresh.ok || record.status !== 'ok' ? null : `not fresh: ${fresh.reason}. Run forgectl baseline run.`;
}

/** Remove what a killed run left: the worktree and the job file. Returns the job. */
function clearDeadJob(ctx, job) {
  if (job.worktree) worker.dropWorktree(ctx, job.worktree, 'baseline run was killed');
  worker.dropJob(ctx);
  return job;
}

function printRecord(ctx, record) {
  ctx.out.lines(recordLines(ctx, record));
  const stale = freshLine(ctx, record);
  if (stale) ctx.out.line(stale);
  return record.status === 'ok' ? 0 : 1;
}

function show(ctx, argv) {
  if (argv.length > 0) throw refusal(2, 'baseline: usage: forgectl baseline show');
  const job = worker.readJob(ctx);
  if (job && worker.jobAlive(job)) {
    ctx.out.line(`baseline: still running (started ${job.startedAt}, phase ${job.phase}). Run forgectl baseline show again later.`);
    return 0;
  }
  if (job) {
    clearDeadJob(ctx, job);
    ctx.out.line(`baseline: the run that started ${job.startedAt || 'earlier'} was killed in phase ${job.phase || 'unknown'}. Its worktree and job file were removed.`);
    ctx.out.line('Run forgectl baseline run.');
    return 1;
  }
  const record = baseline.read(ctx);
  if (!record) {
    ctx.out.line('baseline: none recorded. Run forgectl baseline run.');
    return 1;
  }
  return printRecord(ctx, record);
}

// #endregion

// #region Run

/** The flags of baseline run: { waitS, none }. */
function parseRun(argv) {
  const none = argv.filter((word) => word === '--none').length;
  const rest = argv.filter((word) => word !== '--none');
  const bad = () => refusal(2, `baseline: usage: forgectl baseline run [--wait <seconds>] (0 to ${MAX_WAIT_S}) [--none]`);
  if (none > 1) throw bad();
  if (rest.length === 0) return { waitS: DEFAULT_WAIT_S, none: none === 1 };
  const seconds = Number(rest[1]);
  if (rest.length !== 2 || rest[0] !== '--wait' || !/^\d{1,3}$/.test(String(rest[1])) || seconds > MAX_WAIT_S) throw bad();
  return { waitS: seconds, none: none === 1 };
}

/** The gate whose approval freezes the known lists: spec for tier S, else plan. True while it is approved and no change is open. */
function isFrozen(ctx) {
  const control = ctx.feature.control;
  const gate = control.tier === 'S' ? 'spec' : 'plan';
  const record = control.gates && control.gates[gate];
  return Boolean(record && record.approved) && !control.change;
}

/**
 * The commit to measure: the merge base of the feature branch and the base branch, so a sync moves the baseline forward.
 * @remarks It falls back to control.base.sha when the base branch is unknown, or the merge base is not a descendant of base.sha.
 */
function measuredBase(ctx) {
  const control = ctx.feature.control;
  const intake = control.base.sha;
  const ref = control.base.ref;
  if (!ref) return intake;
  const merged = gitlib.mergeBase(ctx.repo.top, control.branch || 'HEAD', ref) || gitlib.mergeBase(ctx.repo.top, 'HEAD', ref);
  if (!merged || merged === intake || !gitlib.isAncestor(ctx.repo.top, intake, merged)) return intake;
  return merged;
}

function baseHasManifest(ctx, baseSha) {
  const r = gitlib.git(ctx.repo.top, ['ls-tree', '-r', '--name-only', '-z', baseSha]);
  if (r.code !== 0) throw refusal(1, `Baseline refused: the base commit ${String(baseSha).slice(0, 8)} cannot be read.`);
  return r.stdout.split('\0').some((name) => name !== '' && manifest.isManifest(name));
}

function storeEmpty(ctx, baseSha) {
  const stored = baseline.write(ctx, Object.assign(baseline.emptyRecord(baseSha), { intakeSha: ctx.feature.control.base.sha }));
  ctx.append('baseline.recorded', baseline.eventData(stored));
  ctx.out.line('baseline: empty (new product, nothing to run)');
  return 0;
}

/** The targets check. A missing targets module refuses: nothing runs without the check. */
function targetsGuard(ctx) {
  let targets;
  try {
    targets = require('../lib/targets');
  } catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND') throw err;
    return { ok: false, reason: 'targets: the check is not installed', runEnv: {} };
  }
  return targets.guard(ctx, 'integration');
}

function verifyPlan(ctx) {
  const name = verifySource(ctx);
  const text = docOf(ctx, name);
  if (text === null) throw refusal(1, `Baseline refused: ${ctx.feature.docsRel}/${name} is missing. It holds the verify block.`);
  const parsed = plandoc.parseVerify(text);
  if (parsed.errors.length > 0) {
    const shown = parsed.errors.slice(0, MAX_ERRORS).map((item) => (item.line > 0 ? `line ${item.line}: ${item.msg}` : item.msg)).join('; ');
    const more = parsed.errors.length > MAX_ERRORS ? `; +${parsed.errors.length - MAX_ERRORS} more` : '';
    throw refusal(1, `Baseline refused: the verify block has ${parsed.errors.length} errors. ${shown}${more}`);
  }
  return { verify: parsed.verify, block: plandoc.verifyBlock(text) };
}

/** True when the user already confirmed "no tests" for this base commit: a changed verify block does not need the question again. */
function confirmedNone(ctx, baseSha) {
  const record = baseline.read(ctx);
  return Boolean(record) && record.status === 'ok' && record.level === 'none' && record.baseSha === baseSha;
}

function planOf(ctx, guard, opts) {
  const control = ctx.feature.control;
  const { verify, block } = verifyPlan(ctx);
  const own = verify.baseline.length > 0;
  const commands = own ? verify.baseline : verify.milestone;
  return {
    baseSha: opts.baseSha, intakeSha: control.base.sha, baseBranch: control.base.ref || null, commands, taskCommands: verify.task ? [verify.task] : [],
    none: opts.none, noneKnown: confirmedNone(ctx, opts.baseSha), frozen: isFrozen(ctx), cwd: verify.cwd || null, env: verify.env, runEnv: guard.runEnv || {},
    results: verify.results, localSetup: verify['local-setup'], timeoutSec: verify.timeout ? Number(verify.timeout) : null,
    verifyHash: baseline.verifyHash(block), partial: own && commands.join('\n') !== verify.milestone.join('\n'), cannotRun: [],
  };
}

/**
 * Start the worker: { detached, pid, exited }.
 * @remarks proc.startDetached lets the worker outlive this process. Without it the worker is a plain child and this process stays until it ends.
 */
function startWorker(ctx) {
  const args = [WORKER, '--top', ctx.repo.top, '--feature', ctx.feature.name];
  const options = { cwd: ctx.repo.top, env: ctx.env };
  if (typeof proc.startDetached === 'function') {
    const child = proc.startDetached(process.execPath, args, options) || {};
    return { detached: true, pid: Number.isInteger(child.pid) ? child.pid : null, exited: false };
  }
  const state = { detached: false, pid: null, exited: false };
  proc.runAsync(process.execPath, args, options).then(() => {
    state.exited = true;
  });
  return state;
}

function workerGone(child) {
  return child.detached ? !worker.pidAlive(child.pid) : child.exited;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Wait until the job file is gone, the worker died, or the time is over: 'done' | 'dead' | 'running'. A worker that is not detached is waited for to its end. */
async function waitForJob(ctx, child, waitMs) {
  const end = Date.now() + waitMs;
  for (;;) {
    if (!fs.existsSync(baseline.jobFile(ctx))) return 'done';
    if (workerGone(child)) {
      await sleep(POLL_MS);
      return fs.existsSync(baseline.jobFile(ctx)) ? 'dead' : 'done';
    }
    if (child.detached && Date.now() >= end) return 'running';
    await sleep(POLL_MS);
  }
}

async function run(ctx, argv) {
  const { waitS, none } = parseRun(argv);
  const control = ctx.feature.control;
  if (!(control.base && control.base.sha)) throw refusal(1, 'Baseline refused: the feature has no base commit.');
  const baseSha = measuredBase(ctx);
  const old = worker.readJob(ctx);
  if (old && worker.jobAlive(old)) throw refusal(1, `Baseline is already running (started ${old.startedAt}). Run forgectl baseline show.`);
  if (control.repoType === 'new' && !baseHasManifest(ctx, baseSha)) {
    if (old) clearDeadJob(ctx, old);
    return storeEmpty(ctx, baseSha);
  }
  const guard = targetsGuard(ctx);
  if (!guard.ok) throw refusal(1, `${TARGETS_REFUSAL} ${oneLine(guard.reason || '')}`.trim());
  const plan = planOf(ctx, guard, { baseSha, none });
  if (old) clearDeadJob(ctx, old);
  const log = worker.logFile(ctx);
  fs.mkdirSync(path.dirname(log), { recursive: true, mode: 0o700 });
  fs.writeFileSync(log, `baseline run at ${baseSha}\n`);
  worker.writeJob(ctx, { pid: process.pid, pidAt: new Date().toISOString(), startedAt: ctx.now().toISOString(), worktree: worker.worktreePath(ctx, baseSha), phase: 'starting', plan });
  ctx.append('baseline.started', { baseSha, commands: plan.commands });
  const child = startWorker(ctx);
  const state = await waitForJob(ctx, child, waitS * 1000);
  if (state === 'running') {
    ctx.out.line('baseline: still running. Go on with the next step and run forgectl baseline show later.');
    return 0;
  }
  const record = state === 'done' ? baseline.read(ctx) : null;
  if (!record) {
    const job = worker.readJob(ctx);
    if (job) clearDeadJob(ctx, job);
    throw refusal(1, `baseline: the run stopped before it stored a result. Log: ${log}. Run forgectl baseline run again.`);
  }
  return printRecord(ctx, record);
}

// #endregion

module.exports = {
  name: 'baseline',
  summary: 'Check the tools of the design on this machine, or run the tests at the base commit in a throwaway worktree',
  usage: USAGE,
  recordLines,
  run(ctx, argv) {
    needRunnable(ctx);
    if (argv[0] === 'env') return env(ctx, argv.slice(1));
    if (argv[0] === 'run') return run(ctx, argv.slice(1));
    if (argv[0] === 'show') return show(ctx, argv.slice(1));
    throw refusal(2, 'forgectl baseline: usage: ' + USAGE);
  },
};
