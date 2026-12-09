'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const approved = require('./approved');
const diffcheck = require('./diffcheck');
const gitlib = require('./git');
const proc = require('./proc');
const quality = require('./quality');
const runner = require('./runner');
const sabotage = require('./sabotage');
const secretscan = require('./secretscan');
const store = require('./store');
const targets = require('./targets');

const STANDARD_STEPS = ['format', 'lint', 'test'];
const CONTROL_TIMEOUT_MS = 20 * 60 * 1000;
const MIN_TIMEOUT_MS = 60 * 1000;
const PREPARE_TAIL_LINES = 5;
const PREPARE_TAIL_CHARS = 400;
const SECRET_FILES = ['forge-canary.env', '.env'];
const SKIP_LINES = ["it.skip('forge canary', () => {});", '[Fact(Skip = "forge canary")]', '@pytest.mark.skip(reason="forge canary")'];
const STEP_ALIASES = { test: ['test', 'unit-tests'], 'unit-tests': ['test', 'unit-tests'] };
const NODE_TEST_CANARY = "'use strict';\nconst test = require('node:test');\nconst assert = require('node:assert');\n\ntest('forge canary must fail', () => {\n  assert.strictEqual(1, 2);\n});\n";
const NODE_VALUE_FLAGS = /^(--(test-reporter|test-reporter-destination|test-name-pattern|test-skip-pattern|test-concurrency|test-timeout|test-shard|import|require|loader|experimental-loader|conditions|env-file)|-r)$/;

function fail(code, message, extra) {
  return Object.assign(new Error(message), { code }, extra);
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

/** Hash of the protected files: the one of diffcheck. When diffcheck cannot read the documents, the same rule is computed here at HEAD. */
function protectedHash(ctx, info) {
  let value = null;
  try {
    value = diffcheck.protectedHash(ctx);
  } catch (err) {
    value = null;
  }
  if (typeof value === 'string' && value !== '') return value;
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

/** The modes of the approved quality profile: Map of check -> { mode, reason }, or null when there is no approved profile. */
function profileModes(ctx) {
  try {
    const found = approved.textOf(ctx, `${ctx.feature.docsRel}/design.md`);
    const rows = found ? quality.parseProfile(found.text).rows || [] : [];
    if (rows.length === 0) return null;
    return new Map(rows.map((row) => [row.check, quality.modeOf(row.mode)]));
  } catch (err) {
    return null;
  }
}

function isStandard(step) {
  return (STEP_ALIASES[step] || [step]).some((name) => STANDARD_STEPS.includes(name));
}

/**
 * The canaries to plant and the steps left out: { plant, skipped: [{ step, mode, reason }] }.
 * @remarks A check that the approved profile names with a mode other than gate gets no canary: the pipeline does not have to fail on it.
 */
function wanted(ctx, canaries, depth) {
  const valid = canaries.filter((c) => c && typeof c.step === 'string' && typeof c.file === 'string' && typeof c.content === 'string'
    && !path.isAbsolute(c.file) && !c.file.split(/[\\/]/).includes('..'));
  const modes = profileModes(ctx);
  const out = { plant: [], skipped: [] };
  for (const c of valid) {
    const row = modes === null ? null : (STEP_ALIASES[c.step] || [c.step]).map((name) => modes.get(name)).find(Boolean) || null;
    if (row && row.mode !== 'gate') {
      if (isStandard(c.step) || depth === 'deep') out.skipped.push({ step: c.step, mode: row.mode || 'unknown', reason: row.reason || '' });
    } else if (isStandard(c.step) || (depth === 'deep' && (modes === null || row !== null))) {
      out.plant.push(c);
    }
  }
  return out;
}

/** The folder, relative to the repo, where a test file runs under a "node --test" task line, or null for another runner. */
function nodeTestFolder(argv, cwd) {
  if (!Array.isArray(argv) || !/^node(\.exe)?$/i.test(path.basename(String(argv[0] || ''))) || !argv.includes('--test')) return null;
  let target = null;
  for (let i = argv.indexOf('--test') + 1; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (NODE_VALUE_FLAGS.test(arg)) i += 1;
    else if (!arg.startsWith('-')) target = arg;
  }
  const parts = String(target || 'test').replace(/\\/g, '/').replace(/^\.\//, '').split('/').filter(Boolean);
  const glob = parts.findIndex((part) => /[*?{[]/.test(part));
  let folder = glob >= 0 ? parts.slice(0, glob) : parts;
  if (glob < 0 && /\.[cm]?[jt]s$/.test(parts[parts.length - 1] || '')) folder = parts.slice(0, -1);
  return String(cwd || '').split('/').filter(Boolean).concat(folder).join('/');
}

/** The canaries of the recipe; under a "node --test" task line the test canary is a node:test file in the folder the line runs. */
function canariesFor(list, info) {
  const folder = nodeTestFolder(info.fast, info.cwd);
  if (folder === null) return list;
  const file = (folder ? folder + '/' : '') + 'forge-canary.test.js';
  const isTest = (c) => c && (STEP_ALIASES[c.step] || []).length > 0;
  const own = { step: 'unit-tests', file, content: NODE_TEST_CANARY };
  const out = list.map((c) => (isTest(c) ? Object.assign({}, own, { step: c.step }) : c));
  return out.some(isTest) ? out : out.concat(own);
}

function tailOf(r) {
  const text = `${r.stdout || ''}\n${r.stderr || ''}`.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-PREPARE_TAIL_LINES).join(' | ');
  if (secretscan.scanText(text).length > 0) return '(output hidden: it looks like a secret)';
  return text.length > PREPARE_TAIL_CHARS ? text.slice(-PREPARE_TAIL_CHARS) : text;
}

function skippedText(item) {
  return `canary: the check "${item.step}" is not a gate in the quality profile (${item.mode}${item.reason ? ': ' + item.reason : ''}). No canary was planted for it.`;
}

function nameOf(file) {
  return path.basename(file).replace(/\.[^.]*$/, '');
}

async function plant(dir, canary, argv, opts) {
  const file = path.join(dir, ...canary.file.replace(/\\/g, '/').split('/'));
  if (fs.existsSync(file)) return { step: canary.step, file: canary.file, state: 'green', exit: null, note: 'the canary file exists in the repository' };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, canary.content);
  if (opts.contract) runner.makeResultFolders(opts.contract, opts.cwd);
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
  const picked = wanted(ctx, canariesFor(Array.isArray(rec.canaries) ? rec.canaries : [], info), depth);
  const canaries = picked.plant;
  const env = sabotage.runEnv(ctx, info, guard);
  const cwdOf = (dir) => path.join(dir, ...String(info.cwd || '').split('/').filter(Boolean));
  const done = await sabotage.withWorktree(ctx, 'canary', rec.worktreeLinks, async (dir) => {
    const prepare = sabotage.prepareCommand(rec, dir);
    const prepared = prepare ? await proc.runAsync(prepare[0], prepare.slice(1), { cwd: dir, env, timeoutMs: CONTROL_TIMEOUT_MS }) : null;
    if (prepared && prepared.code !== 0) {
      return { control: { state: 'prepare-failed', exit: prepared.code, ms: 0, command: prepare.join(' '), tail: tailOf(prepared) }, steps: [] };
    }
    runner.makeResultFolders({ results: info.resultLines }, cwdOf(dir));
    const first = await proc.runAsync(info.fast[0], info.fast.slice(1), { cwd: cwdOf(dir), env, timeoutMs: opts.controlTimeoutMs || info.timeoutMs || CONTROL_TIMEOUT_MS });
    const control = { state: first.timedOut ? 'timeout' : first.code === 0 ? 'green' : 'red', exit: first.code, ms: first.durationMs };
    if (control.state !== 'green') return { control, steps: [] };
    const each = { cwd: cwdOf(dir), env, contract: { results: info.resultLines }, timeoutMs: Math.max(opts.minTimeoutMs || MIN_TIMEOUT_MS, 3 * first.durationMs) };
    const steps = [];
    for (const canary of canaries) steps.push(await plant(dir, canary, info.fast, each));
    return { control, steps };
  });
  if (done.value.control.state !== 'green') {
    ctx.append('canary.run', { tree: ctx.live.tree(), ok: false, protectedHash: null, control: done.value.control.state, steps: {} });
    const c = done.value.control;
    const what = c.state === 'prepare-failed'
      ? ` The prepare command of the recipe failed in the throwaway copy: "${c.command}" (exit ${c.exit}).${c.tail ? ` Last output: ${c.tail}.` : ''}`
      : c.state === 'red' ? ` The task line "${info.fastText || info.fast.join(' ')}" failed in a clean copy of HEAD (exit ${c.exit}).` : '';
    throw fail('ECONTROL', `canary: the control run is not green (${c.state}).${what} Fix the pipeline first. No canary was planted.`, { state: c.state, command: c.command || null, tail: c.tail || '' });
  }
  const steps = done.value.steps.concat(builtIn(ctx));
  const hash = protectedHash(ctx, info);
  const result = {
    ok: done.mainUntouched && steps.every((s) => s.state !== 'green'), control: done.value.control, steps, protectedHash: hash,
    mainUntouched: done.mainUntouched, worktreeRemoved: done.removed, depth,
    skipped: picked.skipped, notVerified: picked.skipped.map(skippedText),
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
  for (const item of (result.skipped || []).slice(0, 6)) out.push(`  ${String(item.step).padEnd(8)}${'-'.padEnd(22)}not planted (profile mode ${item.mode}): listed under Not verified`);
  if (!result.mainUntouched) out.push('canary: the main tree changed during the run. Stop and report this to the user.');
  return out;
}

// #endregion

module.exports = { due, run, lines, protectedHash, builtIn, nodeTestFolder, canariesFor, STANDARD_STEPS };
