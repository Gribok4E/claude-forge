'use strict';
const assert = require('node:assert/strict');
const net = require('node:net');
const test = require('node:test');
const { makeRepo } = require('./helpers/repo');
const { ctxFor, isolateGit } = require('./helpers/store');
const ports = require('../scripts/doctor/ports');

isolateGit();

function hold() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function compose(a, b) {
  return `services:\n  db:\n    image: postgres:17-alpine\n    ports:\n      - "127.0.0.1:\${DB_PORT:-${a}}:5432"\n  api:\n    build: .\n    ports:\n      - "127.0.0.1:\${API_PORT:-${b}}:8080"\n    environment:\n      RETRIES: \${RETRIES:-3}\n`;
}

test('doctor ports: no repo and no stack file are skipped', async (t) => {
  assert.deepEqual(await ports.run({ repo: null }), { status: 'ok', line: 'no stack file: skipped', fix: '' });
  const repo = makeRepo({ files: { 'readme.txt': 'x\n' } });
  t.after(() => repo.cleanup());
  assert.equal((await ports.run(ctxFor(repo))).line, 'no stack file: skipped');
  repo.write('compose.yaml', 'services:\n  db:\n    image: postgres:17-alpine\n');
  assert.equal((await ports.run(ctxFor(repo))).line, 'no default ports in the stack file');
});

test('doctor ports: free ports, a taken port, and the own stack', async (t) => {
  const first = await hold();
  const second = await hold();
  const a = first.address().port;
  const b = second.address().port;
  await new Promise((resolve) => second.close(resolve));
  t.after(() => first.close());
  const repo = makeRepo({ files: { 'compose.yaml': compose(a, b) } });
  t.after(() => repo.cleanup());
  const ctx = ctxFor(repo);
  assert.deepEqual(ports.defaultPorts(repo.top).map((r) => r.port), [a, b].sort((x, y) => x - y));

  const taken = await ports.run(ctx);
  assert.equal(taken.status, 'warn');
  assert.equal(taken.line, `port ${a} is in use; ./dev up --isolated still works`);
  assert.match(taken.fix, /--isolated/);

  repo.write('.dev/run.json', JSON.stringify({ schema: 1, instance: 'shop-0a0b0c0d', services: { db: { role: 'dependency', url: `tcp://127.0.0.1:${a}` } } }));
  assert.deepEqual(await ports.run(ctx), { status: 'ok', line: "held by this checkout's stack", fix: '' });

  await new Promise((resolve) => first.close(resolve));
  assert.equal((await ports.run(ctx)).line, `ports free: ${[a, b].sort((x, y) => x - y).join(', ')}`);
});

test('doctor ports: the verdict is never a failure', () => {
  const rows = [{ name: 'DB_PORT', port: 14330, file: 'compose.yaml' }, { name: 'API_PORT', port: 18080, file: 'compose.yaml' }];
  assert.equal(ports.name, 'ports');
  assert.equal(ports.judge(rows, new Set([14330, 18080]), new Set([18080])).line, 'port 14330 is in use; ./dev up --isolated still works');
  assert.equal(ports.judge(rows, new Set(), new Set()).line, 'ports free: 14330, 18080');
  for (const verdict of [ports.judge(null), ports.judge([], new Set(), new Set()), ports.judge(rows, new Set([14330]), new Set())]) {
    assert.notEqual(verdict.status, 'fail');
  }
});
