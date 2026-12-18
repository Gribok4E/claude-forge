'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');
const { makeRepo } = require('./helpers/repo');
const { armFixture, isolateGit } = require('./helpers/store');
const store = require('../scripts/lib/store');
const coldstart = require('../scripts/lib/coldstart');
const command = require('../scripts/commands/coldstart');

isolateGit();

const TOY = path.join(__dirname, 'fixtures', '09a', 'toy');
const SABOTAGE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', '09a', 'sabotage.json'), 'utf8'));
const DEV = 'tools/dev.mjs';
const NO_DOCKER = {
  dockerInfo: () => ({ available: false, running: false, version: null, arch: null, memTotalBytes: null, composeVersion: null }),
  projectObjects: () => ({ containers: [], volumes: [], networks: [], error: null }),
  projectImages: () => [],
  memoryInUse: () => null,
};
const TARGETS_OK = { guard: () => ({ ok: true }) };

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, entry.name);
    const b = path.join(to, entry.name);
    if (entry.isDirectory()) copyDir(a, b);
    else fs.copyFileSync(a, b);
  }
}

function applyCase(repo, spec, vars) {
  const fill = (text) => text.replace(/\{\{(\w+)\}\}/g, (all, name) => String(vars[name]));
  for (const edit of spec.edits || []) {
    const before = repo.read(edit.file);
    assert.ok(before.includes(edit.find), `anchor of "${spec.name}" not found in ${edit.file}`);
    repo.write(edit.file, before.replace(edit.find, fill(edit.replace)));
  }
  for (const [file, text] of Object.entries(spec.write || {})) repo.write(file, text);
  for (const [file, text] of Object.entries(spec.append || {})) repo.write(file, repo.read(file) + text);
}

/** A temp repo with the toy product, an optional sabotage, and an armed feature. */
function makeToy(spec, vars, armOptions) {
  const repo = makeRepo();
  copyDir(TOY, repo.top);
  fs.chmodSync(path.join(repo.top, 'dev'), 0o755);
  repo.commit('toy');
  if (spec) {
    applyCase(repo, spec, vars || {});
    repo.commit('change: ' + spec.name);
  }
  const ctx = armFixture(repo, armOptions);
  for (const [file, text] of Object.entries((spec && spec.untracked) || {})) repo.write(file, text);
  return { repo, ctx };
}

function optionsFor(repo, extra) {
  const home = path.join(repo.root, 'home');
  return Object.assign({
    workDir: path.join(repo.root, 'work'), dockerq: NO_DOCKER, targets: TARGETS_OK, stepTimeoutMs: 60000,
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT },
  }, extra);
}

function killLeft(record) {
  for (const pid of (record && record.leaks && record.leaks.pids) || []) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch (err) {
      continue;
    }
  }
}

function firstRed(record) {
  const step = record.steps.find((s) => !s.ok && !s.levelOnly);
  return step ? step.name : null;
}

function holdPort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function runCase(spec) {
  const server = spec.holdPort ? await holdPort() : null;
  const { repo, ctx } = makeToy(spec, { PORT: server ? server.address().port : 0 });
  const opts = optionsFor(repo, { allowDirty: Boolean(spec.allowDirty) });
  Object.assign(opts.env, spec.env);
  try {
    const record = await coldstart.runColdstart(ctx, opts);
    killLeft(record);
    return { name: spec.name, want: spec.step, record };
  } finally {
    if (server) server.close();
    repo.cleanup();
  }
}

function patched(name) {
  return SABOTAGE.find((c) => c.name === name);
}

test('coldstart: toy repo is green', async (t) => {
  const { repo, ctx } = makeToy();
  t.after(() => repo.cleanup());
  const seen = [];
  const record = await coldstart.runColdstart(ctx, optionsFor(repo, { onStep: (s) => seen.push(s.name) }));
  assert.equal(record.result, 'green', JSON.stringify(record.steps));
  assert.equal(record.level, 5);
  assert.equal(record.mode, 'full');
  assert.equal(record.dirty, false);
  assert.match(record.instance, /^toy-[0-9a-f]{8}$/);
  const names = record.steps.map((s) => s.name);
  for (const name of ['clone', 'doctor', 'control-dead-target', 'up', 'run-json-local', 'test', 'e2e', 'e2e-rerun', 'reset', 'e2e-after-reset',
    'up-again', 'up-is-idempotent', 'down', 'leak-check', 'control-stack-down']) assert.ok(names.includes(name), 'step ' + name);
  assert.deepEqual(seen, names);
  assert.deepEqual(record.steps.find((s) => s.name === 'control-dead-target').counts, { total: 3, passed: 0 });
  assert.equal(record.steps.find((s) => s.name === 'control-stack-down').exit, 3);
  assert.deepEqual(fs.readdirSync(path.join(repo.root, 'work')), []);
  assert.ok(!fs.existsSync(path.join(repo.top, '.dev')), 'the working checkout is not touched');
  assert.match(record.record, /^evidence\/coldstart-[0-9a-f]{8}-[0-9a-f]{4}\.json$/);
  const saved = JSON.parse(fs.readFileSync(path.join(ctx.feature.dir, ...record.record.split('/')), 'utf8'));
  assert.equal(saved.result, 'green');
  assert.ok(saved.notVerified.includes('other operating systems'));
  const event = store.lastEvent(ctx, 'coldstart.run');
  assert.equal(event.data.ok, true);
  assert.equal(event.data.tree, record.tree);
  assert.equal(event.data.level, 5);
  assert.deepEqual(coldstart.coldstartVerdict(ctx, record.tree), { ok: true, reason: 'cold start is green' });
});

test('coldstart: 12 sabotaged launchers are red at the named step', async () => {
  assert.equal(SABOTAGE.length, 12);
  const results = [];
  for (let i = 0; i < SABOTAGE.length; i += 4) results.push(...await Promise.all(SABOTAGE.slice(i, i + 4).map(runCase)));
  for (const { name, want, record } of results) {
    assert.equal(record.result, 'red', `${name} must be red`);
    assert.ok(want.includes(firstRed(record)), `${name}: red at ${firstRed(record)}, wanted ${want.join(' or ')}: ${JSON.stringify(record.steps.find((s) => !s.ok && !s.levelOnly))}`);
  }
  const by = (name) => results.find((r) => r.name === name).record;
  assert.deepEqual(by('partly-hollow-e2e').hollow, ['AC-003.1 the list is shown']);
  assert.equal(by('leaked-process').leaks.pids.length, 1);
  assert.deepEqual(by('tracked-file-changed').leaks.trackedChanged, ['tests/unit.check.mjs']);
  assert.equal(by('untracked-file').dirty, true);
  assert.match(by('non-local-url').steps.find((s) => s.name === 'run-json-local').problems.join(' '), /10\.0\.0\.5 is not local/);
  assert.ok(by('ignored-file').log, 'a failure log is written');
});

test('coldstart: a leaked volume is red', async (t) => {
  const { repo, ctx } = makeToy({ name: 'compose-runner', edits: [{ file: DEV, find: "runner: 'process'", replace: "runner: 'compose'" }] });
  t.after(() => repo.cleanup());
  const dockerq = Object.assign({}, NO_DOCKER, {
    dockerInfo: () => ({ available: true, running: true, version: '29.0.0', arch: 'arm64', memTotalBytes: 8e9, composeVersion: '5.0.0' }),
    projectObjects: () => ({ containers: [], volumes: ['toy_db-data'], networks: [], error: null }),
  });
  const record = await coldstart.runColdstart(ctx, optionsFor(repo, { dockerq }));
  assert.equal(record.result, 'red');
  assert.equal(firstRed(record), 'leak-check');
  assert.deepEqual(record.leaks.volumes, ['toy_db-data']);
  assert.equal(record.level, 3);
});

test('coldstart: refuses a dirty tree; --allow-dirty marks the record', async (t) => {
  const { repo, ctx } = makeToy();
  t.after(() => repo.cleanup());
  repo.write('tools/app.mjs', repo.read('tools/app.mjs') + '\n');
  await assert.rejects(coldstart.runColdstart(ctx, optionsFor(repo)), (err) => {
    assert.equal(err.code, 'ECOLDREFUSED');
    assert.equal(err.message, 'coldstart: code changes are not committed. Cold start tests the commit HEAD. Commit first, or use --allow-dirty (no gate accepts that record).');
    return true;
  });
  assert.equal(store.lastEvent(ctx, 'coldstart.run'), null);
  const record = await coldstart.runColdstart(ctx, optionsFor(repo, { allowDirty: true }));
  assert.equal(record.result, 'green');
  assert.equal(record.dirty, true);
  assert.equal(store.lastEvent(ctx, 'coldstart.run').data.ok, false);
  assert.equal(coldstart.latestColdstart(ctx, record.tree), null);
  assert.deepEqual(coldstart.coldstartVerdict(ctx, record.tree), { ok: false, reason: 'no cold start record for this code' });
});

test('coldstart: a change under the docs folder is not dirty', async (t) => {
  const { repo, ctx } = makeToy();
  t.after(() => repo.cleanup());
  repo.write('docs/feat/spec.md', '# Spec\n');
  const record = await coldstart.runColdstart(ctx, optionsFor(repo, { mode: 'level' }));
  assert.equal(record.dirty, false);
  assert.equal(record.level, 5);
});

test('coldstart: files under .claude/worktrees are not dirty', async (t) => {
  const { repo, ctx } = makeToy();
  t.after(() => repo.cleanup());
  repo.write('.claude/worktrees/agent-1/note.txt', 'x\n');
  const record = await coldstart.runColdstart(ctx, optionsFor(repo, { mode: 'level' }));
  assert.equal(record.dirty, false);
  assert.equal(record.level, 5);
});

test('coldstart: other refusals', async (t) => {
  const { repo, ctx } = makeToy();
  t.after(() => repo.cleanup());
  await assert.rejects(coldstart.runColdstart(ctx, optionsFor(repo, { targets: { guard: () => ({ ok: false }) } })),
    { code: 'ECOLDREFUSED', message: 'coldstart: data targets are not confirmed. Run forgectl targets and let the user confirm.' });
  const lockDir = path.join(ctx.controlRoot, 'locks', 'coldstart');
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'other', at: Date.now() }));
  await assert.rejects(coldstart.runColdstart(ctx, optionsFor(repo)), (err) => {
    assert.equal(err.code, 'ECOLDREFUSED');
    assert.ok(err.message.startsWith('coldstart: another cold start of this repo is running (lock '));
    return true;
  });
  fs.rmSync(lockDir, { recursive: true, force: true });

  const bare = makeRepo({ files: { 'readme.txt': 'no launcher\n' } });
  t.after(() => bare.cleanup());
  const bareCtx = armFixture(bare);
  await assert.rejects(coldstart.runColdstart(bareCtx, optionsFor(bare)),
    { code: 'ECOLDREFUSED', message: 'coldstart: no launcher at HEAD (./dev is not committed). Level 0. See forgectl guide local-stack.' });

  bare.write('dev', '#!/bin/sh\nexit 0\n');
  bare.write('compose.yaml', 'services:\n  db:\n    image: postgres:17-alpine\n');
  bare.commit('launcher and stack');
  await assert.rejects(coldstart.runColdstart(bareCtx, optionsFor(bare)),
    { code: 'ECOLDREFUSED', message: 'coldstart: Docker is not running. The record would be empty. Start Docker or accept "not verified".' });
});

test('coldstart: --level never refuses a low level and reports 0..5', async (t) => {
  const cuts = [
    { level: 1, spec: { name: 'no-up', edits: [{ file: DEV, find: 'async function up() {\n', replace: 'async function up() {\n  if (root) return EXIT.fail;\n' }] } },
    { level: 2, spec: { name: 'no-reset', edits: [{ file: DEV, find: 'async function reset() {\n', replace: 'async function reset() {\n  if (root) return EXIT.fail;\n' }] } },
    { level: 3, spec: patched('leaked-process') },
    { level: 4, spec: patched('hollow-e2e') },
    { level: 5, spec: null },
  ];
  const records = await Promise.all(cuts.map(async (cut) => {
    const { repo, ctx } = makeToy(cut.spec);
    try {
      const record = await coldstart.runColdstart(ctx, optionsFor(repo, { mode: 'level' }));
      killLeft(record);
      return { record, stored: store.control(ctx).extra.launcherLevel, event: store.lastEvent(ctx, 'coldstart.run') };
    } finally {
      repo.cleanup();
    }
  }));
  records.forEach(({ record, stored, event }, i) => {
    assert.equal(record.mode, 'level');
    assert.equal(record.level, cuts[i].level, `cut ${i}: ${JSON.stringify(record.steps.map((s) => [s.name, s.ok]))}`);
    assert.equal(stored, cuts[i].level);
    assert.equal(event.data.mode, 'level');
  });
  assert.ok(records[0].record.steps.some((s) => s.name === 'control-stack-down'), 'level mode does not stop at a red step');

  const bare = makeRepo({ files: { 'readme.txt': 'no launcher\n' } });
  t.after(() => bare.cleanup());
  const bareCtx = armFixture(bare);
  const zero = await coldstart.runColdstart(bareCtx, optionsFor(bare, { mode: 'level' }));
  assert.equal(zero.level, 0);
  assert.equal(zero.result, 'skipped');
  const out = [];
  const code = await command.run(Object.assign(bareCtx, { out: { line: (l) => out.push(l), lines: (l) => out.push(...l) } }), ['--level'], optionsFor(bare));
  assert.equal(code, 0);
  assert.match(out[0], /^coldstart skipped .* level 0/);
});

const LIBUV_ADDS = ['HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'PROMPT', 'SYSTEMDRIVE', 'SYSTEMROOT', 'USERDOMAIN', 'USERNAME', 'WINDIR'];

test('coldstart: environment is stripped', async (t) => {
  const base = { PATH: '/bin', HOME: '/real/home', SECRET_TOKEN: 'x', AWS_PROFILE: 'prod', DOCKER_HOST: 'unix:///run/docker.sock', NUGET_PACKAGES: path.join(__dirname, 'no-such-folder'), npm_config_cache: __dirname };
  const env = coldstart.strippedEnv('/tmp/h-1', base, 'linux');
  assert.deepEqual(Object.keys(env).sort(), ['DOCKER_HOST', 'DOTNET_CLI_HOME', 'HOME', 'LANG', 'PATH', 'TMPDIR', 'USERPROFILE', 'npm_config_cache']);
  assert.equal(env.HOME, '/tmp/h-1');
  assert.equal(env.LANG, 'C');
  const win = coldstart.strippedEnv('C:\\t\\h-1', { Path: 'C:\\bin', SystemRoot: 'C:\\Windows', ComSpec: 'cmd.exe', PATHEXT: '.EXE', OTHER: '1' }, 'win32');
  assert.equal(win.PATH, 'C:\\bin');
  assert.equal(win.SystemRoot, 'C:\\Windows');
  assert.equal(win.OTHER, undefined);
  assert.ok(win.APPDATA.startsWith('C:\\t\\h-1'));

  const spec = { name: 'print-env', edits: [{ file: DEV, find: 'const verbs = { doctor: () => EXIT.ok,', replace: "const verbs = { doctor: () => { fs.writeFileSync(path.join(process.env.TMPDIR, 'toy-env.json'), JSON.stringify(Object.keys(process.env))); return EXIT.fail; }," }] };
  const { repo, ctx } = makeToy(spec);
  t.after(() => repo.cleanup());
  const tmp = path.join(repo.root, 'tmp');
  fs.mkdirSync(tmp);
  const opts = optionsFor(repo);
  Object.assign(opts.env, { TMPDIR: tmp, TOY_SHELL_VAR: 'leak', GITHUB_TOKEN: 'leak' });
  const record = await coldstart.runColdstart(ctx, opts);
  assert.equal(firstRed(record), 'doctor');
  const seen = JSON.parse(fs.readFileSync(path.join(tmp, 'toy-env.json'), 'utf8')).filter((name) => !/^(__CF|__PYVENV|npm_|NODE_)/.test(name));
  const allowed = new Set(['PATH', 'HOME', 'USERPROFILE', 'DOTNET_CLI_HOME', 'TMPDIR', 'LANG', 'SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'PWD', 'OLDPWD', 'SHLVL', '_'].concat(LIBUV_ADDS));
  assert.deepEqual(seen.filter((name) => !allowed.has(name)), []);
  assert.ok(record.steps.every((s) => s.name !== 'up'), 'a red step skips the rest');
});

test('coldstart: zero tests is red', async (t) => {
  const spec = { name: 'no-results', edits: [{ file: DEV, find: "  return nodeTest(path.join(root, 'e2e'), 'e2e', { DEV_RUN_FILE: runPath });", replace: '  return process.env.E2E_BASE_URL ? EXIT.fail : EXIT.ok;' }] };
  const { repo, ctx } = makeToy(spec);
  t.after(() => repo.cleanup());
  const record = await coldstart.runColdstart(ctx, optionsFor(repo, { mode: 'level' }));
  assert.equal(record.result, 'red');
  const e2e = record.steps.find((s) => s.name === 'e2e');
  assert.equal(e2e.exit, 0);
  assert.equal(e2e.ok, false);
  assert.equal(e2e.counts, null);
  assert.equal(record.steps.find((s) => s.name === 'control-dead-target').ok, false);
});

test('coldstart: verdict is bound to the tree id', async (t) => {
  const { repo, ctx } = makeToy();
  t.after(() => repo.cleanup());
  const record = await coldstart.runColdstart(ctx, optionsFor(repo));
  repo.write('docs/feat/spec.md', '# Spec\n');
  repo.commit('docs only');
  ctx.reload();
  assert.equal(ctx.live.tree(), record.tree);
  assert.equal(coldstart.coldstartVerdict(ctx, ctx.live.tree()).ok, true);
  repo.write('tools/app.mjs', repo.read('tools/app.mjs') + '\n');
  repo.commit('code');
  ctx.reload();
  assert.notEqual(ctx.live.tree(), record.tree);
  assert.deepEqual(coldstart.coldstartVerdict(ctx, ctx.live.tree()), { ok: false, reason: 'no cold start record for this code' });
  store.append(ctx, 'feature.updated', { extra: { launcherLevel: 5 } });
  ctx.reload();
  const dir = path.join(ctx.feature.dir, 'evidence');
  const write = (name, fields) => fs.writeFileSync(path.join(dir, name), JSON.stringify(Object.assign({}, record, fields)));
  write('coldstart-aaaaaaaa-0001.json', { tree: 'aaaa', level: 3, time: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(coldstart.coldstartVerdict(ctx, 'aaaa'), { ok: false, reason: 'level dropped from 5 to 3' });
  write('coldstart-aaaaaaaa-0002.json', { tree: 'aaaa', result: 'red', steps: [{ name: 'doctor', ok: true }, { name: 'up', ok: false }], time: '2026-01-02T00:00:00.000Z' });
  assert.deepEqual(coldstart.coldstartVerdict(ctx, 'aaaa'), { ok: false, reason: 'cold start is red: up' });
  write('coldstart-aaaaaaaa-0003.json', { tree: 'aaaa', result: 'skipped', steps: [], time: '2026-01-03T00:00:00.000Z' });
  assert.equal(coldstart.coldstartVerdict(ctx, 'aaaa').ok, false);
});

test('coldstart: --if-needed skips when no start-up file changed', async (t) => {
  const { repo, ctx } = makeToy(null, null, { tier: 'S' });
  t.after(() => repo.cleanup());
  const record = await coldstart.runColdstart(ctx, optionsFor(repo, { ifNeeded: true }));
  assert.equal(record.result, 'skipped');
  assert.equal(record.steps.length, 0);
  assert.equal(coldstart.coldstartVerdict(ctx, record.tree).ok, true);
  assert.equal(store.lastEvent(ctx, 'coldstart.run').data.ok, true);
  repo.write('tools/dev.mjs', repo.read('tools/dev.mjs') + '\n');
  repo.commit('launcher change');
  const again = await coldstart.runColdstart(ctx, optionsFor(repo, { ifNeeded: true }));
  assert.equal(again.result, 'green');
});

test('coldstart: levelOf', () => {
  const steps = (names) => names.map((name) => ({ name, ok: true }));
  assert.equal(coldstart.levelOf([]), 0);
  assert.equal(coldstart.levelOf(steps(['doctor'])), 1);
  assert.equal(coldstart.levelOf(steps(['doctor', 'up', 'run-json-local', 'down', 'leak-check'])), 2);
  const all = steps(['doctor', 'up', 'run-json-local', 'reset', 'up-again', 'up-is-idempotent', 'down', 'leak-check', 'control-dead-target', 'e2e', 'e2e-rerun', 'e2e-after-reset', 'control-stack-down']);
  assert.equal(coldstart.levelOf(all), 5);
  assert.equal(coldstart.levelOf(all.concat([{ name: 'stack-rules', ok: false, levelOnly: true }])), 3);
  assert.equal(coldstart.levelOf(all.map((s) => (s.name === 'e2e' ? { name: 'e2e', ok: false } : s))), 4);
});

test('coldstart command: usage, output and exit codes', async (t) => {
  const { repo, ctx } = makeToy(patched('e2e-ok-when-down'));
  t.after(() => repo.cleanup());
  const out = [];
  ctx.out = { line: (l) => out.push(l), lines: (l) => out.push(...l) };
  await assert.rejects(async () => command.run(ctx, ['--nope'], optionsFor(repo)), { exit: 2 });
  await assert.rejects(async () => command.run(ctx, ['--step-timeout', 'x'], optionsFor(repo)), { exit: 2 });
  const code = await command.run(ctx, [], optionsFor(repo));
  assert.equal(code, 1);
  assert.match(out[0], /^coldstart red {2}tree [0-9a-f]{8} {2}commit [0-9a-f]{8} {2}[\d.]+ s {2}level 4$/);
  assert.ok(out.some((l) => l.includes('FAIL control-stack-down (exit 0)')));
  assert.ok(out.some((l) => /^ record: evidence\/coldstart-/.test(l)));
  assert.ok(out.length <= 40);
  repo.write('tools/app.mjs', repo.read('tools/app.mjs') + '\n');
  await assert.rejects(async () => command.run(ctx, [], optionsFor(repo)), (err) => err.exit === 1 && /not committed/.test(err.message));
});

test('coldstart: a cli product uses the short step list', async (t) => {
  const find = "    if (!run || !await ready(run)) return notUp();\n  }\n  return nodeTest(path.join(root, 'e2e'), 'e2e', { DEV_RUN_FILE: runPath });";
  const replace = "    if (run === 1) return notUp();\n  }\n  return nodeTest(path.join(root, 'tests'), 'e2e', {});";
  const { repo, ctx } = makeToy({ name: 'cli-product', edits: [{ file: DEV, find, replace }] });
  t.after(() => repo.cleanup());
  store.append(ctx, 'feature.updated', { extra: { productKind: 'cli' } });
  ctx.reload();
  const record = await coldstart.runColdstart(ctx, optionsFor(repo));
  assert.equal(record.result, 'green', JSON.stringify(record.steps));
  assert.equal(record.productKind, 'cli');
  assert.equal(record.level, null);
  assert.deepEqual(record.steps.filter((s) => !s.levelOnly).map((s) => s.name), ['clone', 'doctor', 'check', 'test', 'e2e', 'e2e-rerun', 'leak-check']);
});

test('coldstart: the stack of the working checkout stays intact', async (t) => {
  const { repo, ctx } = makeToy();
  t.after(() => repo.cleanup());
  const launcher = require('../scripts/lib/launcher');
  const opts = optionsFor(repo);
  const up = await launcher.runVerb(repo.top, 'up', { args: ['--isolated'], env: opts.env, timeoutMs: 30000 });
  assert.equal(up.code, 0, up.output);
  const neighbour = launcher.readRun(repo.top);
  t.after(() => killLeft({ leaks: { pids: neighbour.pids } }));
  const record = await coldstart.runColdstart(ctx, opts);
  assert.equal(record.result, 'green', JSON.stringify(record.steps));
  assert.equal(record.steps.find((s) => s.name === 'neighbour-intact').ok, true);
  assert.notEqual(record.instance, neighbour.instance);
  assert.equal(await launcher.portClosed(neighbour.baseUrl), false, 'the working stack still answers');
  assert.equal((await launcher.runVerb(repo.top, 'down', { env: opts.env, timeoutMs: 30000 })).code, 0);
});

test('coldstart: steps.mapResult of area 05 reads a green, a red and a skipped record', async (t) => {
  const steps = require('../scripts/lib/steps');
  const { repo, ctx } = makeToy();
  t.after(() => repo.cleanup());
  const green = steps.mapResult('coldstart', await coldstart.runColdstart(ctx, optionsFor(repo, { mode: 'full' })));
  assert.equal(green.status, 'green', JSON.stringify(green));

  const bad = makeToy(patched('e2e-ok-when-down'));
  t.after(() => bad.repo.cleanup());
  const record = await coldstart.runColdstart(bad.ctx, optionsFor(bad.repo, { mode: 'full' }));
  const red = steps.mapResult('coldstart', record);
  assert.equal(red.status, 'red');
  assert.equal(red.reasons[0], 'cold start is red: control-stack-down');
  const saved = JSON.parse(fs.readFileSync(path.join(bad.ctx.feature.dir, ...record.record.split('/')), 'utf8'));
  assert.equal(saved.problems, undefined);

  const none = makeRepo({ files: { 'readme.txt': 'x\n' } });
  t.after(() => none.cleanup());
  const noneCtx = armFixture(none, { tier: 'S' });
  await assert.rejects(coldstart.runColdstart(noneCtx, { mode: 'full' }), { code: 'ECOLDREFUSED', message: coldstart.MESSAGES.noLauncher });
  const skipped = steps.mapResult('coldstart', await coldstart.runColdstart(noneCtx, { mode: 'full', ifNeeded: true }));
  assert.equal(skipped.status, 'skipped');
  assert.ok(skipped.notVerified.some((text) => text.includes('no launcher')), skipped.notVerified.join(' | '));
});

test('coldstart: a red run prints the last lines of its failure log', async (t) => {
  const { repo, ctx } = makeToy(patched('ignored-file'));
  t.after(() => repo.cleanup());
  const out = [];
  ctx.out = { line: (line) => out.push(line), lines: (lines) => out.push(...lines) };
  assert.equal(await command.run(ctx, [], optionsFor(repo)), 1);
  const at = out.findIndex((line) => line.startsWith(' failure log: '));
  assert.ok(at > 0, out.join('\n'));
  const shown = out.slice(at + 1, out.findIndex((line) => / record: /.test(line)));
  assert.ok(shown.length > 0 && shown.length <= 16 && out.length <= 40, out.join('\n'));
  assert.ok(shown.some((line) => /^ {2}.*Error: ENOENT/.test(line)), out.join('\n'));
});
