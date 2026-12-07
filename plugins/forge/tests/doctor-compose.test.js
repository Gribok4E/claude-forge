'use strict';
const test = require('node:test');
const assert = require('node:assert');
const check = require('../scripts/doctor/compose');
const docker = require('../scripts/doctor/docker');
const { makeFakeDocker, makeNoDocker } = require('./fixtures/09a/fake-docker');

const INFO = 'info --format {{json .}}';

function info(extra) {
  return Object.assign({ available: true, running: true, version: '29.10.1', arch: 'arm64', memTotalBytes: 8319438848, composeVersion: '5.8.1' }, extra);
}

test('module shape: named like the file, not a quick check', () => {
  assert.strictEqual(check.name, 'compose');
  assert.strictEqual(typeof check.run, 'function');
  assert.notStrictEqual(check.quick, true);
});

test('judge: ok for 2.20 and newer', () => {
  assert.deepStrictEqual(check.judge(info()), { status: 'ok', line: 'Compose 5.8.1', fix: '' });
  assert.strictEqual(check.judge(info({ composeVersion: '2.20.0' })).status, 'ok');
  assert.strictEqual(check.judge(info({ composeVersion: '2.100.1' })).status, 'ok');
  assert.strictEqual(check.judge(info({ running: false })).status, 'ok', 'Compose is read from the client: a stopped engine is the docker check');
});

test('judge: older than 2.20 warns with the reason', () => {
  for (const old of ['2.19.1', '2.3.0', '1.29.2']) {
    const r = check.judge(info({ composeVersion: old }));
    assert.strictEqual(r.status, 'warn');
    assert.strictEqual(r.line, `Compose ${old} is too old: need 2.20 for up --wait`);
    assert.match(r.fix, /update/);
  }
});

test('judge: missing Compose or missing Docker warns; never fail', () => {
  for (const item of [info({ composeVersion: null }), info({ available: false }), null, {}]) {
    const r = check.judge(item);
    assert.strictEqual(r.status, 'warn');
    assert.strictEqual(r.line, 'Compose not found: need 2.20 for up --wait');
    assert.match(r.fix, /install/);
  }
});

test('run: fake docker with a new, an old and no Compose', () => {
  const fake = makeFakeDocker([{ args: INFO, stdout: JSON.stringify({ ServerVersion: '29.10.1', ClientInfo: { Plugins: [{ Name: 'compose', Version: 'v5.8.1' }] } }) }]);
  try {
    assert.deepStrictEqual(check.run({ env: fake.env }), { status: 'ok', line: 'Compose 5.8.1', fix: '' });
    fake.setRules([{ args: INFO, stdout: '{"ServerVersion":"24.0.2"}' }, { args: 'compose version --short', stdout: '2.17.3\n' }]);
    assert.strictEqual(check.run({ env: fake.env }).line, 'Compose 2.17.3 is too old: need 2.20 for up --wait');
    fake.setRules([{ args: INFO, stdout: '{"ServerVersion":"24.0.2"}' }, { args: 'compose', code: 1 }]);
    assert.strictEqual(check.run({ env: fake.env }).line, 'Compose not found: need 2.20 for up --wait');
  } finally {
    fake.cleanup();
  }
  const none = makeNoDocker();
  try {
    assert.strictEqual(check.run({ env: none.env }).status, 'warn');
  } finally {
    none.cleanup();
  }
});

test('the docker and compose checks of one doctor run share one docker call', () => {
  const fake = makeFakeDocker([{ args: INFO, stdout: JSON.stringify({ ServerVersion: '29.10.1', Architecture: 'x86_64', MemTotal: 8e9, ClientInfo: { Plugins: [{ Name: 'compose', Version: 'v5.8.1' }] } }) }]);
  try {
    const ctx = { env: fake.env };
    assert.strictEqual(docker.run(ctx).line, 'Docker 29.10.1 amd64, 8.0 GB');
    assert.strictEqual(check.run(ctx).line, 'Compose 5.8.1');
    assert.strictEqual(fake.calls().length, 1);
  } finally {
    fake.cleanup();
  }
});

test('both checks run through the doctor runner and keep its result shape', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const doctor = require('../scripts/lib/doctor');
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-doctor-09a-')));
  const dir = path.join(home, 'checks');
  fs.mkdirSync(dir);
  for (const name of ['docker', 'compose']) {
    fs.writeFileSync(path.join(dir, name + '.js'), `module.exports = require(${JSON.stringify(path.join(__dirname, '..', 'scripts', 'doctor', name + '.js'))});\n`);
  }
  const none = makeNoDocker();
  try {
    const ctx = { env: none.env, personal: path.join(home, 'forge-home'), repo: null, version: '0.0.0', now: () => new Date() };
    const results = await doctor.runAll(ctx, { dir });
    assert.deepStrictEqual(results.map((r) => [r.name, r.status]), [['compose', 'warn'], ['docker', 'warn']]);
    assert.ok(results.every((r) => r.fix !== ''));
  } finally {
    none.cleanup();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
