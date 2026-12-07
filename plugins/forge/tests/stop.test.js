'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const helper = require('./helpers/store');
const store = require('../scripts/lib/store');
const hookstate = require('../scripts/lib/hookstate');
const handler = require('../scripts/hooks/stop');
const harness = require('./fixtures/02/harness');
const session = require('./fixtures/02/session-harness');

const made = [];
test.after(() => made.forEach((item) => item.cleanup()));

const T0 = Date.parse('2030-01-01T10:00:00Z');
const MIN = 60000;

function armed(options) {
  const item = harness.armedRepo(options);
  made.push(item);
  return item;
}

function call(item, now, more, map) {
  return session.call(handler, 'stop', session.sample('Stop', item.top, more), item, { now, load: session.loader(map) });
}

function memory(item) {
  return hookstate.read(item.ctx.feature.dir);
}

function sessionOf(item) {
  return memory(item).sessions[helper.SESSION];
}

function events(item, type) {
  return store.events(item.ctx, { type }).map((event) => event.data);
}

test('nothing to say: pass, and lastStop is stored with time, head and status hash', () => {
  const item = armed();
  const result = call(item, T0);
  assert.deepStrictEqual([result.name, result.stdout, result.code], ['pass', '', 0]);
  const stored = sessionOf(item);
  assert.deepStrictEqual(Object.keys(stored.lastStop), ['time', 'head', 'statusHash']);
  assert.strictEqual(stored.lastStop.time, T0);
  assert.strictEqual(stored.lastStop.head, item.repo.git(['rev-parse', 'HEAD']));
  assert.match(stored.lastStop.statusHash, /^sha256:[0-9a-f]{64}$/);
  assert.strictEqual(stored.noteReminded, false);
});

test('stop_hook_active: pass, nothing is checked and nothing is stored', () => {
  const item = armed();
  item.repo.write('src/Routes.cs', 'class Routes {}\n');
  const result = call(item, T0, { stop_hook_active: true });
  assert.deepStrictEqual([result.name, result.stdout], ['pass', '']);
  assert.deepStrictEqual(memory(item).sessions, {});
  assert.deepStrictEqual(events(item, 'changed.reported'), []);
});

test('changed files before code unlocks: one block, marked, in the ledger; the next stop passes', () => {
  const item = armed();
  item.repo.write('src/Routes.cs', 'class Routes {}\n');
  item.repo.write('docs/feat/spec.md', '# Spec\n\nmore\n');
  const first = call(item, T0);
  assert.strictEqual(first.name, 'block');
  assert.deepStrictEqual(JSON.parse(first.stdout), {
    decision: 'block',
    reason: 'forge: these files outside docs/feat/ changed while code is locked (before the first approval that unlocks code): src/Routes.cs. Report them to the user in your reply. If your own last command created a file by mistake, say so. Leave every file as it is.',
  });
  assert.deepStrictEqual(events(item, 'changed.reported'), [{ where: 'stop', files: ['src/Routes.cs'], blocked: true }]);
  assert.deepStrictEqual(Object.keys(memory(item).reported), ['src/Routes.cs']);
  assert.strictEqual(sessionOf(item).lastStop.time, T0);
  assert.strictEqual(call(item, T0 + 1000, { stop_hook_active: true }).name, 'pass');
  assert.strictEqual(call(item, T0 + MIN).name, 'pass');
  assert.strictEqual(events(item, 'changed.reported').length, 1);
});

test('a running background task holds the changed-files check back', () => {
  const item = armed();
  item.repo.write('src/Routes.cs', 'class Routes {}\n');
  assert.strictEqual(call(item, T0, { background_tasks: [{ id: 'bg-1', status: 'running' }] }).name, 'pass');
  assert.strictEqual(call(item, T0 + MIN, { background_tasks: ['agent-7'] }).name, 'pass');
  assert.strictEqual(call(item, T0 + 2 * MIN, { background_tasks: [{ id: 'bg-1', status: 'completed' }] }).name, 'block');
});

test('note reminder: work since the last stop and no ledger event block once per session', () => {
  const item = armed();
  item.approveAll();
  assert.strictEqual(call(item, T0).name, 'pass');
  item.repo.write('src/app.cs', 'class App { int x; }\n');
  const reminded = call(item, T0 + 5 * MIN);
  assert.strictEqual(reminded.name, 'block');
  assert.strictEqual(JSON.parse(reminded.stdout).reason, 'forge: files changed since 2030-01-01 10:00 UTC, and the ledger has no event. Record what was done and why: forgectl note "<text>" (or the task command). Then stop.');
  assert.strictEqual(sessionOf(item).noteReminded, true);
  assert.strictEqual(sessionOf(item).lastStop.time, T0 + 5 * MIN);
  assert.strictEqual(call(item, T0 + 6 * MIN, { stop_hook_active: true }).name, 'pass');
  item.repo.write('src/app.cs', 'class App { int x; int y; }\n');
  assert.strictEqual(call(item, T0 + 9 * MIN).name, 'pass');
  item.repo.write('src/other.cs', 'x\n');
  assert.strictEqual(call(item, T0 + 12 * MIN, { session_id: 'second-session' }).name, 'pass');
});

test('note reminder: a new commit counts as work; a ledger event after the last stop means no reminder', () => {
  const item = armed();
  item.approveAll();
  const at = (ms, origin) => helper.ctxFor(item.repo, { origin: origin || 'cli', now: () => new Date(ms), env: helper.envFor(item.repo) });
  call(item, T0);
  item.repo.write('src/app.cs', 'class App { int x; }\n');
  item.repo.commit('work');
  store.append(at(T0 + MIN), 'note.added', { text: 'did the work' });
  assert.strictEqual(call(item, T0 + 2 * MIN).name, 'pass');
  item.repo.write('src/app.cs', 'class App { int z; }\n');
  item.repo.commit('more work');
  store.append(at(T0 + 3 * MIN, 'hook'), 'gate.denied', { tool: 'Edit', path: 'x', rule: 'G-FROZEN' });
  assert.strictEqual(call(item, T0 + 4 * MIN).name, 'block');
});

test('no work since the last stop: no reminder', () => {
  const item = armed();
  item.approveAll();
  call(item, T0);
  assert.strictEqual(call(item, T0 + 5 * MIN).name, 'pass');
  assert.strictEqual(sessionOf(item).noteReminded, false);
});

test('at most one block per stop: changed files come first, the reminder is not added', () => {
  const item = armed();
  call(item, T0);
  item.repo.write('src/Routes.cs', 'class Routes {}\n');
  const result = call(item, T0 + 5 * MIN);
  assert.ok(JSON.parse(result.stdout).reason.startsWith('forge: these files outside'));
  assert.strictEqual(sessionOf(item).noteReminded, false);
});

test('finish phase: the done line as one systemMessage; other phases and a missing module: nothing', () => {
  const item = armed({ tier: 'S' });
  helper.approveFixture(item.ctx, 'spec', ['docs/feat/spec.md']);
  assert.strictEqual(call(item, T0, null, { done: 'done' }).name, 'pass');
  store.append(item.ctx, 'verify.recorded', { scope: 'final', verdict: 'green', tree: 'tree-1' });
  const line = call(item, T0 + MIN, null, { done: 'done' });
  assert.strictEqual(line.name, 'system');
  assert.deepStrictEqual(JSON.parse(line.stdout), { systemMessage: 'forge: NOT DONE: final verify is stale; 2 more. forgectl done (feat)' });
  const quick = call(item, T0 + 2 * MIN, null, { done: 'done-quick' });
  assert.deepStrictEqual(JSON.parse(quick.stdout), { systemMessage: 'forge: NOT DONE: 1 open finding' });
  assert.strictEqual(call(item, T0 + 3 * MIN, null, {}).name, 'pass');
  const throwing = session.call(handler, 'stop', session.sample('Stop', item.top), item, { now: T0 + 4 * MIN, load: () => ({ stopLine() { throw new Error('boom'); } }) });
  assert.strictEqual(throwing.name, 'pass');
});

test('paused and quick: pass, nothing stored', () => {
  const paused = armed();
  paused.repo.write('src/Routes.cs', 'x\n');
  store.setState(paused.ctx, 'paused');
  assert.strictEqual(call(paused, T0).name, 'pass');
  assert.deepStrictEqual(memory(paused).sessions, {});
  assert.strictEqual(call(armed({ kind: 'quick' }), T0).name, 'pass');
});

test('the reminder is not given when the hook memory cannot be written', () => {
  const item = armed();
  item.approveAll();
  call(item, T0);
  item.repo.write('src/app.cs', 'class App { int x; }\n');
  const lock = path.join(item.ctx.feature.dir, 'hookstate.lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, time: Date.now(), token: 'held' }));
  try {
    assert.strictEqual(call(item, T0 + 5 * MIN).name, 'pass');
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
  assert.strictEqual(call(item, T0 + 6 * MIN).name, 'block');
});

test('hook process: one JSON object for a block; silence when not armed', () => {
  const item = armed();
  item.repo.write('src/Routes.cs', 'class Routes {}\n');
  const result = harness.runHook('stop', session.sample('Stop', item.top), { env: item.env });
  assert.deepStrictEqual([result.status, result.stderr], [0, '']);
  assert.strictEqual(result.stdout.trim().split('\n').length, 1);
  assert.deepStrictEqual(Object.keys(JSON.parse(result.stdout)), ['decision', 'reason']);
  const again = harness.runHook('stop', session.sample('Stop', item.top), { env: item.env });
  assert.deepStrictEqual([again.status, again.stdout, again.stderr], [0, '', '']);
  assert.ok(result.ms < 2000, 'Stop took ' + result.ms + ' ms');

  const plain = makeRepo({ files: { 'a.txt': 'a\n' } });
  made.push(plain);
  plain.write('b.txt', 'b\n');
  const none = harness.runHook('stop', session.sample('Stop', plain.top), { env: harness.hookEnv(path.join(plain.root, 'forge-home')) });
  assert.deepStrictEqual([none.status, none.stdout, none.stderr], [0, '', '']);
});

test('hook process in the finish phase with the done library in the plugin: one systemMessage', () => {
  const item = armed({ tier: 'S' });
  helper.approveFixture(item.ctx, 'spec', ['docs/feat/spec.md']);
  store.append(item.ctx, 'verify.recorded', { scope: 'final', verdict: 'green', tree: 'tree-1' });
  const copy = session.copyWith({ done: 'done' });
  try {
    const result = harness.runHook('stop', session.sample('Stop', item.top), { env: item.env, entry: copy.entry });
    assert.deepStrictEqual([result.status, result.stderr], [0, '']);
    assert.deepStrictEqual(Object.keys(JSON.parse(result.stdout)), ['systemMessage']);
  } finally {
    copy.cleanup();
  }
});
