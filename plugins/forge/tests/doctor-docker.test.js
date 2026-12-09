'use strict';
const test = require('node:test');
const assert = require('node:assert');
const check = require('../scripts/doctor/docker');
const { makeFakeDocker, makeNoDocker } = require('./fixtures/09a/fake-docker');

const INFO = 'info --format {{json .}}';
const LOST = 'cold start, e2e, drill and tap will be "not verified"';

function info(extra) {
  return Object.assign({ available: true, running: true, version: '29.10.1', arch: 'amd64', memTotalBytes: 8319438848, composeVersion: '5.8.1' }, extra);
}

function infoJson(extra) {
  return JSON.stringify(Object.assign({ ServerVersion: '29.10.1', Architecture: 'aarch64', MemTotal: 8319438848, ClientInfo: { Version: '29.10.1', Arch: 'arm64', Plugins: [{ Name: 'compose', Version: 'v5.8.1' }] } }, extra));
}

test('module shape: named like the file, not a quick check', () => {
  assert.strictEqual(check.name, 'docker');
  assert.strictEqual(typeof check.run, 'function');
  assert.notStrictEqual(check.quick, true);
});

test('judge: ok line with version, architecture and memory', () => {
  assert.deepStrictEqual(check.judge(info()), { status: 'ok', line: 'Docker 29.10.1 amd64, 8.3 GB', fix: '' });
  assert.deepStrictEqual(check.judge(info({ memTotalBytes: null })), { status: 'ok', line: 'Docker 29.10.1 amd64', fix: '' });
});

test('judge: arm64 adds the emulation note and stays ok', () => {
  assert.deepStrictEqual(check.judge(info({ arch: 'arm64' })), { status: 'ok', line: 'Docker 29.10.1 arm64, 8.3 GB; amd64 images (SQL Server) run under emulation', fix: '' });
});

test('judge: missing and stopped Docker warn and name what is lost', () => {
  const missing = check.judge(info({ available: false, running: false }));
  assert.strictEqual(missing.status, 'warn');
  assert.strictEqual(missing.line, `Docker not found: ${LOST}`);
  assert.match(missing.fix, /install Docker/);
  const stopped = check.judge(info({ running: false }));
  assert.strictEqual(stopped.status, 'warn');
  assert.strictEqual(stopped.line, `Docker is not running: ${LOST}`);
  assert.match(stopped.fix, /start Docker/);
  assert.strictEqual(check.judge(null).status, 'warn');
});

test('judge: less than 4 GB warns; 4 GB is ok', () => {
  const low = check.judge(info({ memTotalBytes: 2e9 }));
  assert.strictEqual(low.status, 'warn');
  assert.strictEqual(low.line, 'Docker 29.10.1 amd64, 2.0 GB: Docker has less than 4 GB of memory');
  assert.match(low.fix, /4 GB/);
  assert.strictEqual(check.judge(info({ memTotalBytes: 4e9 - 1 })).status, 'warn');
  assert.strictEqual(check.judge(info({ memTotalBytes: 4e9 })).status, 'ok');
});

test('judge never fails: forge works without Docker', () => {
  const cases = [null, {}, info({ available: false }), info({ running: false }), info({ memTotalBytes: 1 }), info({ version: null, arch: null, memTotalBytes: null })];
  for (const item of cases) assert.notStrictEqual(check.judge(item).status, 'fail');
});

test('run: reads the fake docker through ctx.env', () => {
  const fake = makeFakeDocker([{ args: INFO, stdout: infoJson() }]);
  try {
    assert.deepStrictEqual(check.run({ env: fake.env }), { status: 'ok', line: 'Docker 29.10.1 arm64, 8.3 GB; amd64 images (SQL Server) run under emulation', fix: '' });
    fake.setRules([{ args: INFO, stdout: infoJson({ MemTotal: 2147483648 }) }]);
    assert.strictEqual(check.run({ env: fake.env }).line, 'Docker 29.10.1 arm64, 2.1 GB: Docker has less than 4 GB of memory');
    fake.setRules([{ args: INFO, code: 1, stdout: JSON.stringify({ ServerErrors: ['Cannot connect'], ClientInfo: { Version: '29.10.1' } }) }, { args: 'compose', code: 1 }]);
    assert.strictEqual(check.run({ env: fake.env }).line, `Docker is not running: ${LOST}`);
  } finally {
    fake.cleanup();
  }
});

test('run: no docker program gives the "not found" warning', () => {
  const none = makeNoDocker();
  try {
    const r = check.run({ env: none.env });
    assert.strictEqual(r.status, 'warn');
    assert.strictEqual(r.line, `Docker not found: ${LOST}`);
  } finally {
    none.cleanup();
  }
});

test('reachOf: a blocked socket is told apart from a stopped engine', () => {
  const sandboxed = check.reachOf('permission denied while trying to connect to the Docker daemon socket at unix:///Users/me/.docker/run/docker.sock: connect: operation not permitted');
  assert.deepStrictEqual(sandboxed, { blocked: true, socket: '/Users/me/.docker/run/docker.sock' });
  assert.deepStrictEqual(check.reachOf('Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?'), { blocked: false, socket: '/var/run/docker.sock' });
  assert.deepStrictEqual(check.reachOf(''), { blocked: false, socket: '/var/run/docker.sock' });
});

test('judge: a blocked socket says "cannot be reached" and names the sandbox setting', () => {
  const r = check.judge(info({ running: false }), { blocked: true, socket: '/var/run/docker.sock' });
  assert.strictEqual(r.status, 'warn');
  assert.strictEqual(r.line, `Docker cannot be reached from here (the sandbox may block its socket /var/run/docker.sock): ${LOST}`);
  assert.match(r.fix, /"allowUnixSockets": \["\/var\/run\/docker\.sock"\]/);
  assert.match(r.fix, /forge edits no settings/);
  assert.strictEqual(check.judge(info({ running: false }), { blocked: false, socket: '/var/run/docker.sock' }).line, `Docker is not running: ${LOST}`);
});

test('run: a denied socket in the docker answer gives the sandbox warning', () => {
  const denied = 'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: connect: operation not permitted\n';
  const fake = makeFakeDocker([
    { args: INFO, code: 1, stdout: JSON.stringify({ ServerErrors: [denied], ClientInfo: { Version: '29.10.1' } }) },
    { args: 'compose', code: 1 },
    { args: 'version', code: 1, stderr: denied },
  ]);
  try {
    const r = check.run({ env: fake.env });
    assert.strictEqual(r.line, `Docker cannot be reached from here (the sandbox may block its socket /var/run/docker.sock): ${LOST}`);
  } finally {
    fake.cleanup();
  }
});
