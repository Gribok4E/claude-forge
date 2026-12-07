'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const gitlib = require('./git');
const proc = require('./proc');
const sabotage = require('./sabotage');
const secretscan = require('./secretscan');
const store = require('./store');
const targets = require('./targets');

const STANDARD_STEPS = ['format', 'lint', 'test'];
const CONTROL_TIMEOUT_MS = 20 * 60 * 1000;
const MIN_TIMEOUT_MS = 60 * 1000;
const SECRET_FILES = ['forge-canary.env', '.env'];
const SKIP_LINES = ["it.skip('forge canary', () => {});", '[Fact(Skip = "forge canary")]', '@pytest.mark.skip(reason="forge canary")'];
const STEP_ALIASES = { test: ['test', 'unit-tests'], 'unit-tests': ['test', 'unit-tests'] };

function fail(code, message, extra) {
  return Object.assign(new Error(message), { code }, extra);
}

function optional(name) {
  try {
    return require(name);
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND' && String(err.message).includes(name.replace(/^\.\//, ''))) return null;
    throw err;
  }
}

// #region Due

function ownProtectedHash(ctx, globs) {
  const isProtected = sabotage.matcher(globs);
  const listed = gitlib.git(ctx.repo.top, ['ls-tree', '-r', '-z', 'HEAD']);
  if (listed.code !== 0) return null;
  const rows = [];
  for (const entry of listed.stdout.split('\0')) {
    const m = /^\d+ \w+ ([0-9a-f]+)\t(.+)$/.exec(entry);
    if (m && isProtected(m[2])) rows.push(`${m[2]} ${m[1]}`);
  }
  return 'sha256:' + crypto.createHash('sha256').update(rows.sort().join('\n')).digest('hex');
}

/** Hash of the protected files at HEAD: the one of diffcheck when that module exists, else the same rule computed here. */
function protectedHash(ctx, info) {
  const diffcheck = optional('./diffcheck');
  if (diffcheck && typeof diffcheck.protectedHash === 'function') {
    try {
      const value = diffcheck.protectedHash(ctx);
      if (typeof value === 'string' && value !== '') return value;
    } catch (err) {
      return null;
    }
  }
  const globs = sabotage.qualityRules(ctx.pluginRoot).protectedDefaults.concat((info && info.protected) || []);
  return ownProtectedHash(ctx, globs);
}

function infoOrNull(ctx) {
  try {
    return sabotage.suiteInfo(ctx);
  } catch (err) {
    return null;
  }
}

/** Is a canary run due now: { due, reason }. Computed from the ledger and the protected files; no flag. */
function due(ctx) {
  const control = ctx.feature.control;
  if (control.tier === 'S' || control.kind === 'quick') return { due: false, reason: 'tier S and quick mode have no canary run' };
  const info = infoOrNull(ctx);
  if (!info) return { due: false, reason: 'no approved plan with a task line yet' };
  const last = store.lastEvent(ctx, 'canary.run', (e) => Boolean(e.data && e.data.ok));
  if (!last) return { due: true, reason: 'the pipeline has no green canary run yet' };
  const now = protectedHash(ctx, info);
  if (now === null || now !== last.data.protectedHash) return { due: true, reason: 'the protected files changed since the last green canary run' };
  return { due: false, reason: 'the protected files are the same as in the last green canary run' };
}

// #endregion

// #region Run

function gateSteps(ctx) {
  const quality = optional('./quality');
  const approved = optional('./approved');
  if (!quality || typeof quality.parseProfile !== 'function' || !approved) return null;
  try {
    const found = approved.textOf(ctx, `${ctx.feature.docsRel}/design.md`);
    if (!found) return null;
    return (quality.parseProfile(found.text).rows || []).filter((row) => row.mode === 'gate').map((row) => row.check);
  } catch (err) {
    return null;
  }
}

function wanted(ctx, canaries, depth) {
  const valid = canaries.filter((c) => c && typeof c.step === 'string' && typeof c.file === 'string' && typeof c.content === 'string'
    && !path.isAbsolute(c.file) && !c.file.split(/[\\/]/).includes('..'));
  if (depth !== 'deep') return valid.filter((c) => STANDARD_STEPS.includes(c.step));
  const gates = gateSteps(ctx);
  if (gates === null) return valid;
  return valid.filter((c) => (STEP_ALIASES[c.step] || [c.step]).some((name) => gates.includes(name)) || STANDARD_STEPS.includes(c.step));
}

function nameOf(file) {
  return path.basename(file).replace(/\.[^.]*$/, '');
}

async function plant(dir, canary, argv, opts) {
  const file = path.join(dir, ...canary.file.replace(/\\/g, '/').split('/'));
  if (fs.existsSync(file)) return { step: canary.step, file: canary.file, state: 'green', exit: null, note: 'the canary file exists in the repository' };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, canary.content);
  let r;
  try {
    r = await proc.runAsync(argv[0], argv.slice(1), opts);
  } finally {
    fs.rmSync(file, { force: true });
    gitlib.git(dir, ['checkout', '-q', '--', '.']);
  }
  if (r.code === 0) return { step: canary.step, file: canary.file, state: 'green', exit: 0 };
  const named = `${r.stdout}\n${r.stderr}`.includes(nameOf(canary.file));
  return { step: canary.step, file: canary.file, state: named ? 'red' : 'red-unnamed', exit: r.code };
}

function fakeSecret() {
  return ['Server=localhost;Database=forge;User Id=sa;Pass', 'word=', crypto.randomBytes(12).toString('hex'), 'Aa1!;'].join('');
}

/** The canaries of the built-in checks. They need no model and no worktree. */
function builtIn(ctx) {
  const out = [];
  const hits = secretscan.scanPaths(SECRET_FILES).length + secretscan.scanText(fakeSecret()).length;
  out.push({ step: 'secret', file: SECRET_FILES[0], state: hits > 0 ? 'red' : 'green', exit: null, note: 'diffcheck: secret' });
  const skips = sabotage.qualityRules(ctx.pluginRoot).skips;
  if (skips.length > 0) {
    const caught = skips.some((item) => {
      try {
        const re = new RegExp(item.re, 'i');
        return SKIP_LINES.some((line) => re.test(line));
      } catch (err) {
        return false;
      }
    });
    out.push({ step: 'skip', file: 'forge-canary.test', state: caught ? 'red' : 'green', exit: null, note: 'diffcheck: test-skipped' });
  }
  return out;
}

/**
 * Prove that each step of the check pipeline can fail: { ok, control, steps, protectedHash }.
 * @remarks Throws ECONTROL, ETARGETS, EDIRTY, EPLAN. Every canary file lives only in a throwaway worktree.
 */
async function run(ctx, options) {
  const opts = options || {};
  const depth = opts.depth || (ctx.feature.control.depth === 'deep' ? 'deep' : 'standard');
  const info = sabotage.suiteInfo(ctx);
  const guard = targets.guard(ctx, 'attack');
  if (!guard.ok) throw fail('ETARGETS', 'canary: data targets are not all local (forgectl targets). No run.');
  const rec = sabotage.recipe(ctx);
  const canaries = wanted(ctx, Array.isArray(rec.canaries) ? rec.canaries : [], depth);
  const env = sabotage.runEnv(ctx, info, guard);
  const cwdOf = (dir) => path.join(dir, ...String(info.cwd || '').split('/').filter(Boolean));
  const done = await sabotage.withWorktree(ctx, 'canary', rec.worktreeLinks, async (dir) => {
    const prepare = Array.isArray(rec.worktreePrepare) && rec.worktreePrepare.length > 0 ? rec.worktreePrepare : null;
    if (prepare && (await proc.runAsync(prepare[0], prepare.slice(1), { cwd: dir, env, timeoutMs: CONTROL_TIMEOUT_MS })).code !== 0) {
      return { control: { state: 'prepare-failed', exit: null, ms: 0 }, steps: [] };
    }
    const first = await proc.runAsync(info.fast[0], info.fast.slice(1), { cwd: cwdOf(dir), env, timeoutMs: opts.controlTimeoutMs || info.timeoutMs || CONTROL_TIMEOUT_MS });
    const control = { state: first.timedOut ? 'timeout' : first.code === 0 ? 'green' : 'red', exit: first.code, ms: first.durationMs };
    if (control.state !== 'green') return { control, steps: [] };
    const each = { cwd: cwdOf(dir), env, timeoutMs: Math.max(opts.minTimeoutMs || MIN_TIMEOUT_MS, 3 * first.durationMs) };
    const steps = [];
    for (const canary of canaries) steps.push(await plant(dir, canary, info.fast, each));
    return { control, steps };
  });
  if (done.value.control.state !== 'green') {
    ctx.append('canary.run', { tree: ctx.live.tree(), ok: false, protectedHash: null, control: done.value.control.state, steps: {} });
    throw fail('ECONTROL', `canary: the control run is not green (${done.value.control.state}). Fix the pipeline first. No canary was planted.`, { state: done.value.control.state });
  }
  const steps = done.value.steps.concat(builtIn(ctx));
  const hash = protectedHash(ctx, info);
  const result = {
    ok: done.mainUntouched && steps.every((s) => s.state !== 'green'), control: done.value.control, steps, protectedHash: hash,
    mainUntouched: done.mainUntouched, worktreeRemoved: done.removed, depth,
  };
  const byStep = {};
  for (const s of steps) byStep[s.step] = s.state;
  ctx.append('canary.run', { tree: ctx.live.tree(), ok: result.ok, protectedHash: hash, control: 'green', steps: byStep });
  return result;
}

function stepLine(s) {
  let tail = 'red (exit ' + s.exit + ', named in output)';
  if (s.exit === null) tail = s.state === 'red' ? `red (${s.note})` : `GREEN (${s.note})`;
  else if (s.state === 'red-unnamed') tail = `red (exit ${s.exit}, step not identified)`;
  else if (s.state === 'green') tail = 'GREEN (exit 0)';
  return `  ${String(s.step).padEnd(8)}${String(path.basename(s.file)).padEnd(22)}${tail}`;
}

/** The text of forgectl verify --canary. */
function lines(result) {
  const green = result.steps.filter((s) => s.state === 'green');
  const out = [`canary: control green. ${result.steps.length} canaries: ${result.steps.length - green.length} red as expected: ${result.ok ? 'PASS' : 'RED'}`];
  for (const s of result.steps.slice(0, 30)) out.push(stepLine(s));
  for (const s of green.slice(0, 4)) out.push(`canary: step "${s.step}" did not fail on a planted violation. The step proves nothing. Fix the pipeline.`);
  if (!result.mainUntouched) out.push('canary: the main tree changed during the run. Stop and report this to the user.');
  return out;
}

// #endregion

module.exports = { due, run, lines, protectedHash, builtIn, STANDARD_STEPS };
