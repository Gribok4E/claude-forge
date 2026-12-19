'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');
const { makeRepo } = require('./helpers/repo');
const { armFixture, isolateGit } = require('./helpers/store');
const launcher = require('../scripts/lib/launcher');
const created = require('../scripts/lib/created');

isolateGit();

const SCRIPT = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const { spawn } = require('node:child_process');",
  'const verb = process.argv[2];',
  "if (verb === 'env') { fs.writeFileSync(path.join(__dirname, '..', 'env.json'), JSON.stringify(process.env)); console.log('args ' + process.argv.slice(3).join(',')); process.exit(0); }",
  "if (verb === 'fail') { console.error('it broke'); process.exit(7); }",
  "if (verb === 'hang') { const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' }); fs.writeFileSync(path.join(__dirname, '..', 'child.pid'), String(c.pid)); setTimeout(() => {}, 60000); }",
  "if (verb === 'spawn') { const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { detached: true, stdio: 'inherit' }); c.unref(); console.log('started'); process.exit(0); }",
  '',
].join('\n');

function withLauncher() {
  const repo = makeRepo({
    files: {
      dev: '#!/bin/sh\nexec node "$(dirname "$0")/tools/dev.js" "$@"\n',
      'dev.cmd': '@echo off\r\nnode "%~dp0tools\\dev.js" %*\r\n',
      'tools/dev.js': SCRIPT,
      '.gitignore': '.dev/\nenv.json\nchild.pid\n',
    },
    commit: false,
  });
  fs.chmodSync(path.join(repo.top, 'dev'), 0o755);
  repo.commit('launcher');
  return repo;
}

function baseEnv() {
  const env = { PATH: process.env.PATH };
  for (const name of ['SystemRoot', 'ComSpec', 'PATHEXT']) if (process.env[name]) env[name] = process.env[name];
  return env;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return false;
  }
}

test('launcher: file groups', () => {
  const groups = (rel) => launcher.groupsOf(rel);
  assert.deepEqual(groups('compose.yaml'), ['stack']);
  assert.deepEqual(groups('ops/docker-compose.override.yml'), ['stack']);
  assert.deepEqual(groups('src/Api/Dockerfile.dev'), ['stack']);
  assert.deepEqual(groups('src/Api/appsettings.Development.json'), ['stack']);
  assert.deepEqual(groups('src/Api/Properties/launchSettings.json'), ['stack']);
  assert.deepEqual(groups('.env.example'), ['stack']);
  assert.deepEqual(groups('dev'), ['launcher']);
  assert.deepEqual(groups('dev.cmd'), ['launcher']);
  assert.deepEqual(groups('tools/dev.mjs'), ['launcher']);
  assert.deepEqual(groups('tools/Dev/Program.cs'), ['launcher']);
  assert.deepEqual(groups('src/dev'), []);
  assert.deepEqual(groups('e2e/shop.spec.ts'), ['tests']);
  assert.deepEqual(groups('src/Shop.Tests/OrderTests.cs'), ['tests']);
  assert.deepEqual(groups('src/a.test.js'), ['tests']);
  assert.deepEqual(groups('.github/workflows/ci.yml'), ['ci']);
  assert.deepEqual(groups('azure-pipelines.yml'), ['ci']);
  assert.deepEqual(groups('db/001.sql'), ['seed']);
  assert.deepEqual(groups('tests/seed.users.json'), ['tests', 'seed']);
  assert.deepEqual(groups('src\\Api\\compose.yaml'), ['stack']);
  assert.deepEqual(groups('src/Order.cs'), []);
});

test('launcher: findLauncher and launcherInCommit', (t) => {
  const repo = withLauncher();
  t.after(() => repo.cleanup());
  const posix = launcher.findLauncher(repo.top, 'linux');
  assert.equal(posix.path, path.join(repo.top, 'dev'));
  assert.equal(posix.shell, false);
  const win = launcher.findLauncher(repo.top, 'win32');
  assert.equal(win.path, path.join(repo.top, 'dev.cmd'));
  assert.equal(win.shell, true);
  const head = repo.git(['rev-parse', 'HEAD']);
  assert.equal(launcher.launcherInCommit(repo.top, head), true);
  const empty = makeRepo({ files: { 'readme.txt': 'x\n' } });
  t.after(() => empty.cleanup());
  assert.equal(launcher.findLauncher(empty.top), null);
  empty.write('dev', '#!/bin/sh\n');
  assert.notEqual(launcher.findLauncher(empty.top, 'linux'), null);
  assert.equal(launcher.launcherInCommit(empty.top, empty.git(['rev-parse', 'HEAD'])), false, 'a launcher that is not committed does not count');
});

test('launcher: runVerb passes exactly the given environment', async (t) => {
  const repo = withLauncher();
  t.after(() => repo.cleanup());
  process.env.FORGE_TEST_LEAK = 'must not pass';
  t.after(() => delete process.env.FORGE_TEST_LEAK);
  const env = Object.assign(baseEnv(), { ONLY_THIS: '1' });
  const before = JSON.stringify(env);
  const r = await launcher.runVerb(repo.top, 'env', { args: ['--isolated', 'a b'], env });
  assert.equal(r.code, 0);
  assert.equal(r.timedOut, false);
  assert.match(r.output, /args --isolated,a b/);
  assert.equal(r.logFile, null);
  assert.equal(JSON.stringify(env), before, 'the env object is not changed');
  const seen = JSON.parse(repo.read('env.json'));
  assert.equal(seen.ONLY_THIS, '1');
  assert.equal(seen.FORGE_TEST_LEAK, undefined);
  assert.equal(seen.HOME, undefined);
});

test('launcher: runVerb reports the exit code, keeps a log file, and does not wait for a background process', async (t) => {
  const repo = withLauncher();
  t.after(async () => {
    if (process.platform === 'win32') await new Promise((resolve) => setTimeout(resolve, 4000));
    repo.cleanup();
  });
  const logFile = path.join(repo.root, 'logs', 'fail.log');
  const failed = await launcher.runVerb(repo.top, 'fail', { env: baseEnv(), logFile });
  assert.equal(failed.code, 7);
  assert.match(failed.output, /it broke/);
  assert.equal(failed.logFile, logFile);
  assert.match(fs.readFileSync(logFile, 'utf8'), /it broke/);
  const started = Date.now();
  const spawned = await launcher.runVerb(repo.top, 'spawn', { env: baseEnv(), timeoutMs: 20000 });
  assert.equal(spawned.code, 0);
  assert.ok(Date.now() - started < 2500, 'the call ends when the launcher ends');
  const none = makeRepo({ files: { 'readme.txt': 'x\n' } });
  t.after(() => none.cleanup());
  assert.equal((await launcher.runVerb(none.top, 'up', { env: baseEnv() })).code, 127);
});

test('launcher: a timeout kills the process tree', async (t) => {
  const repo = withLauncher();
  t.after(() => repo.cleanup());
  const r = await launcher.runVerb(repo.top, 'hang', { env: baseEnv(), timeoutMs: 1500 });
  assert.equal(r.timedOut, true);
  assert.equal(r.code, 124);
  const pid = Number(repo.read('child.pid'));
  for (let i = 0; i < 40 && isAlive(pid); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(isAlive(pid), false, 'the grandchild is gone');
});

test('launcher: readRun and checkRunLocal', (t) => {
  const repo = makeRepo({ files: { 'readme.txt': 'x\n' } });
  t.after(() => repo.cleanup());
  assert.equal(launcher.readRun(repo.top), null);
  repo.write('.dev/run.json', '{ not json');
  assert.throws(() => launcher.readRun(repo.top), { code: 'ERUNJSON' });
  repo.write('.dev/run.json', JSON.stringify({ schema: 2 }));
  assert.throws(() => launcher.readRun(repo.top), { code: 'ERUNJSON' });
  const instance = launcher.instanceName('Shop', repo.top);
  assert.match(instance, /^shop-[0-9a-f]{8}$/);
  assert.equal(instance, launcher.instanceName('Shop', repo.top));
  assert.notEqual(instance, launcher.instanceName('Shop', repo.root));
  const run = {
    schema: 1, instance, baseUrl: 'http://127.0.0.1:64720',
    services: { app: { role: 'app', url: 'http://localhost:64720' }, db: { role: 'dependency', url: 'tcp://[::1]:64721' }, otelcol: { role: 'telemetry' } },
  };
  repo.write('.dev/run.json', '﻿' + JSON.stringify(run));
  assert.deepEqual(launcher.readRun(repo.top), run);
  assert.deepEqual(launcher.checkRunLocal(run, { checkoutPath: repo.top }), { ok: true, problems: [] });
  assert.deepEqual(launcher.checkRunLocal(run, { checkoutPath: repo.root }).problems, ['instance is not made from the path of this checkout']);
  assert.deepEqual(launcher.checkRunLocal(run, { neighbour: instance }).problems, ['instance equals the instance of the working checkout']);
  const far = Object.assign({}, run, { instance: 'shop', services: { app: { url: 'http://10.0.0.5:80' }, db: { url: 'nonsense' } } });
  assert.deepEqual(launcher.checkRunLocal(far).problems, ['app: host 10.0.0.5 is not local', 'db: the URL cannot be read', 'instance does not end with 8 hex characters']);
  assert.equal(launcher.checkRunLocal(null).ok, false);
});

test('launcher: readResults merges the result files of a verb', (t) => {
  const repo = makeRepo({ files: { 'readme.txt': 'x\n' } });
  t.after(() => repo.cleanup());
  assert.equal(launcher.readResults(repo.top, 'e2e'), null);
  const junit = (cases) => `<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n<testsuite name="s" tests="${cases.length}">\n${cases.join('\n')}\n</testsuite>\n</testsuites>\n`;
  repo.write('.dev/results/e2e/a.xml', junit(['<testcase name="AC-001.1 ok" classname="s" time="0.1"/>', '<testcase name="AC-001.2 bad" classname="s" time="0.1"><failure message="no">x</failure></testcase>']));
  repo.write('.dev/results/e2e/sub/b.xml', junit(['<testcase name="AC-002.1 ok" classname="s" time="0.1"/>', '<testcase name="AC-002.2 later" classname="s" time="0"><skipped/></testcase>']));
  repo.write('.dev/results/e2e/notes.txt', 'not a result');
  assert.deepEqual(launcher.readResults(repo.top, 'e2e'), { total: 4, passed: 2, failed: 1, skipped: 1, passedNames: ['AC-001.1 ok', 'AC-002.1 ok'], unreadable: [] });
  assert.equal(launcher.readResults(repo.top, 'test'), null);
});

test('launcher: a passing report cannot hide a damaged report', (t) => {
  const repo = makeRepo({ files: { 'readme.txt': 'x\n' } });
  t.after(() => repo.cleanup());
  repo.write('.dev/results/e2e/ok.xml', '<testsuite tests="1"><testcase name="ok"/></testsuite>');
  repo.write('.dev/results/e2e/sub/broken.trx', '<TestRun');
  const found = launcher.readResults(repo.top, 'e2e');
  assert.equal(found.passed, 1);
  assert.deepEqual(found.unreadable, ['sub/broken.trx']);
});

test('launcher: start-up files and changed e2e files', (t) => {
  const repo = makeRepo({
    files: { dev: '#!/bin/sh\n', 'compose.yaml': 'services: {}\n', 'src/app.js': '1\n', 'e2e/a.spec.ts': 'a\n', 'e2e/b.spec.ts': 'b\n', '.gitignore': '.dev/\n' },
  });
  t.after(() => repo.cleanup());
  const base = repo.git(['rev-parse', 'HEAD']);
  assert.deepEqual(launcher.startupFiles(repo.top), ['compose.yaml', 'dev']);
  assert.deepEqual(launcher.startupFilesChanged(repo.top, base), []);
  assert.deepEqual(launcher.changedE2eFiles(repo.top, base), []);
  repo.write('src/app.js', '2\n');
  repo.write('e2e/a.spec.ts', 'changed\n');
  repo.commit('code and a test');
  repo.write('tools/dev.mjs', 'new\n');
  repo.write('e2e/c.spec.ts', 'new\n');
  repo.write('.dev/run.json', '{}');
  fs.rmSync(path.join(repo.top, 'e2e', 'b.spec.ts'));
  assert.deepEqual(launcher.startupFilesChanged(repo.top, base), ['tools/dev.mjs']);
  assert.deepEqual(launcher.changedE2eFiles(repo.top, base), ['e2e/a.spec.ts', 'e2e/c.spec.ts']);
  assert.deepEqual(launcher.startupFiles(repo.top), ['compose.yaml', 'dev', 'tools/dev.mjs']);
  assert.throws(() => launcher.startupFilesChanged(repo.top, 'no-such-commit'), { code: 'EGIT' });
});

test('launcher: freePort and portClosed', async () => {
  const port = await launcher.freePort();
  assert.ok(port > 0 && port < 65536);
  assert.equal(await launcher.portClosed(`http://127.0.0.1:${port}`), true);
  const server = net.createServer();
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  assert.equal(await launcher.portClosed(`tcp://127.0.0.1:${port}`), false);
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await launcher.portClosed('not a url'), true);
  assert.equal(await launcher.portClosed('http://127.0.0.1'), true);
});

test('launcher: noteDevFolder writes one entry for an ignored .dev folder', (t) => {
  const repo = makeRepo({ files: { 'readme.txt': 'x\n' } });
  t.after(() => repo.cleanup());
  const ctx = armFixture(repo);
  const devEntries = () => created.list(ctx).filter((e) => e.ref === path.join(repo.top, '.dev'));
  launcher.noteDevFolder(ctx);
  assert.equal(devEntries().length, 0, 'no folder, no entry');
  repo.write('.dev/run.json', '{}');
  launcher.noteDevFolder(ctx);
  assert.equal(devEntries().length, 0, 'a folder that git does not ignore is not noted');
  repo.write('.gitignore', '.dev/\n');
  launcher.noteDevFolder(ctx);
  assert.equal(devEntries().length, 0, 'an ignored .dev without the launcher marker is the user\'s');
  repo.write(`.dev/${launcher.DEV_MARKER}`, '{}');
  launcher.noteDevFolder(ctx);
  launcher.noteDevFolder(ctx);
  const entries = devEntries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, 'dir');
  assert.equal(entries[0].meta.purpose, 'dev-folder');
  assert.equal(entries[0].meta.ignored, true);
  assert.doesNotThrow(() => launcher.noteDevFolder({ repo: null }));
});

test('launcher: the noted .dev folder can be removed by forge, an old entry without the flag is replaced', (t) => {
  const repo = makeRepo({ files: { 'readme.txt': 'x\n', '.gitignore': '.dev/\n' } });
  t.after(() => repo.cleanup());
  const ctx = armFixture(repo);
  const dir = path.join(repo.top, '.dev');
  repo.write('.dev/run.json', '{}');
  repo.write(`.dev/${launcher.DEV_MARKER}`, '{}');
  created.add(ctx, { kind: 'dev-folder', path: dir, scope: 'feature' });
  launcher.noteDevFolder(ctx);
  const entries = created.list(ctx).filter((e) => e.ref === dir);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].meta.ignored, true);
  const result = created.remove(ctx, entries[0].id, { force: true });
  assert.equal(result.removed, true, JSON.stringify(result));
  assert.equal(fs.existsSync(dir), false);
});

test('launcher: isUp and baseUrl read .dev/run.json of the checkout', (t) => {
  const repo = makeRepo({ files: { 'readme.txt': 'x\n' } });
  t.after(() => repo.cleanup());
  const ctx = { repo: { top: repo.top } };
  assert.equal(launcher.isUp(ctx), false);
  assert.equal(launcher.baseUrl(ctx), null);
  assert.equal(launcher.isUp(null), false);
  repo.write('.dev/run.json', '{ not json');
  assert.equal(launcher.isUp(ctx), false);
  assert.equal(launcher.baseUrl(ctx), null);
  repo.write('.dev/run.json', JSON.stringify({ schema: 1, instance: 'shop-00000000', baseUrl: 'http://127.0.0.1:64720' }));
  assert.equal(launcher.isUp(ctx), true);
  assert.equal(launcher.baseUrl(ctx), 'http://127.0.0.1:64720');
  repo.write('.dev/run.json', JSON.stringify({ schema: 1, instance: 'shop-00000000', baseUrl: 'http://shop.example.com' }));
  assert.equal(launcher.isUp(ctx), true);
  assert.equal(launcher.baseUrl(ctx), null);
  repo.write('.dev/run.json', JSON.stringify({ schema: 1, instance: 'shop-00000000' }));
  assert.equal(launcher.baseUrl(ctx), null);
});

test('launcher: recipeHot lists the files of the recipe table "Files to create"', (t) => {
  assert.deepEqual(launcher.recipeHot('dotnet-sqlserver'), ['dev', 'dev.cmd', 'tools/Dev/**', 'tools/Seed/**', 'compose.yaml', 'ops/otelcol.yaml', '.gitattributes', '.gitignore']);
  assert.deepEqual(launcher.recipeHot('ts-node-react'), ['dev', 'dev.cmd', 'tools/dev.mjs', 'tools/dev.config.json', 'compose.yaml', 'ops/otelcol.yaml', 'instrumentation.ts', '.gitignore']);
  assert.deepEqual(launcher.recipeHot(), ['dev', 'dev.cmd', 'ops/otelcol.yaml', '.gitignore']);
  assert.deepEqual(launcher.recipeHot('generic'), launcher.recipeHot(null));
  assert.deepEqual(launcher.recipeHot('no-such-stack'), []);
  assert.deepEqual(launcher.recipeHot('../guides'), []);
  const repo = makeRepo({ files: { 'own/recipe.md': '# Recipe\n\n## 3 Files to create\n\nNo table here.\n\n## 4 Next\n\n| File |\n|---|\n| `x` |\n' } });
  t.after(() => repo.cleanup());
  assert.deepEqual(launcher.recipeHot('own', repo.top), []);
});

test('launcher: tools/dev.config.json is a start-up file', () => {
  assert.deepEqual(launcher.groupsOf('tools/dev.config.json'), ['launcher']);
  assert.deepEqual(launcher.groupsOf('tools/dev.mjs'), ['launcher']);
  assert.deepEqual(launcher.groupsOf('tools/other/dev.config.json'), []);
});
