'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, isolateGit } = require('./helpers/store');
const store = require('../scripts/lib/store');
const bg = require('../scripts/lib/bg');
const card = require('../scripts/cards/jobs');

isolateGit();

function world(t, options) {
  const repo = makeRepo({ files: { 'README.md': 'toy\n' } });
  t.after(() => repo.cleanup());
  return { repo, ctx: armFixture(repo, options) };
}

/** A pid that no process has: above the pid limit of Linux and macOS, and not a multiple of 4 as every Windows pid is. */
function deadPid() {
  return 2147483645;
}

function writeJob(ctx, job, fields) {
  const dir = path.join(ctx.feature.dir, 'bg');
  fs.mkdirSync(dir, { recursive: true });
  const record = Object.assign({
    v: 1, job, argv: [job], pid: process.pid, gate: 'spec', startedAt: new Date(Date.now() - 5000).toISOString(), endedAt: null, code: null,
    logRel: `logs/bg-${job}.log`,
  }, fields);
  fs.writeFileSync(path.join(dir, job + '.json'), JSON.stringify(record));
  return record;
}

function readJob(ctx, job) {
  return JSON.parse(fs.readFileSync(path.join(ctx.feature.dir, 'bg', job + '.json'), 'utf8'));
}

async function waitFor(check, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return check();
}

function stateOf(ctx, job) {
  return (bg.listJobs(ctx).find((item) => item.job === job) || {}).state;
}

function fakePlugin(repo, cliText, commands) {
  const root = path.join(repo.root, 'fake plugin');
  fs.mkdirSync(path.join(root, 'scripts', 'commands'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scripts', 'cli.js'), cliText);
  for (const name of commands) fs.writeFileSync(path.join(root, 'scripts', 'commands', name + '.js'), "'use strict';\n");
  return root;
}

function withPlugin(ctx, root, lines) {
  return Object.assign({}, ctx, { pluginRoot: root, out: { line: (text) => lines.push(text), lines: (list) => lines.push(...list) } });
}

test('bg: a job runs detached and writes its end record; a killed job is lost; a second start returns the running job', async (t) => {
  const { ctx } = world(t);
  const res = bg.startJob(ctx, { job: 'facts', argv: ['status'], gate: 'spec' });
  assert.ok(Number.isInteger(res.pid) && res.pid !== process.pid);
  assert.deepStrictEqual([res.logRel, res.already], ['logs/bg-facts.log', false]);
  assert.strictEqual(await waitFor(() => stateOf(ctx, 'facts') === 'ok', 20000), true, 'the job ends with code 0');
  const record = readJob(ctx, 'facts');
  assert.strictEqual(await waitFor(() => store.lastEvent(ctx, 'bg.ended') !== null, 20000), true, 'the end is in the ledger');
  assert.deepStrictEqual([record.v, record.job, record.argv, record.gate, record.code, record.logRel], [1, 'facts', ['status'], 'spec', 0, 'logs/bg-facts.log']);
  assert.ok(record.pid === res.pid && record.endedAt >= record.startedAt && record.ms >= 0);
  assert.match(fs.readFileSync(path.join(ctx.feature.dir, 'logs', 'bg-facts.log'), 'utf8'), /forge /);
  const started = store.lastEvent(ctx, 'bg.started');
  const ended = store.lastEvent(ctx, 'bg.ended');
  assert.deepStrictEqual(started.data, { job: 'facts', pid: res.pid, gate: 'spec' });
  assert.deepStrictEqual([ended.data.job, ended.data.code, ended.data.ms], ['facts', 0, record.ms]);
  const view = bg.listJobs(ctx)[0];
  assert.deepStrictEqual([view.job, view.state, view.code, view.ms, view.logRel], ['facts', 'ok', 0, record.ms, 'logs/bg-facts.log']);

  writeJob(ctx, 'coldstart', { pid: deadPid(), gate: 'm1' });
  const lost = bg.listJobs(ctx).find((item) => item.job === 'coldstart');
  assert.deepStrictEqual([lost.state, lost.code, lost.ms], ['lost', null, null]);

  writeJob(ctx, 'retro', { pid: process.pid });
  const events = store.events(ctx, { type: 'bg.started' }).length;
  assert.deepStrictEqual(bg.startJob(ctx, { job: 'retro', argv: ['status'], gate: 'm1' }), { pid: process.pid, logRel: 'logs/bg-retro.log', already: true });
  assert.strictEqual(store.events(ctx, { type: 'bg.started' }).length, events, 'no second start event');
  const running = bg.listJobs(ctx).find((item) => item.job === 'retro');
  assert.ok(running.state === 'running' && running.ms >= 4000);
});

test('bg: a job that exits with an error is failed, and a new start replaces the old record', async (t) => {
  const { ctx } = world(t);
  bg.startJob(ctx, { job: 'guide', argv: ['guide', '--no-such-flag', 'x', 'y', 'z'], gate: 'design' });
  await waitFor(() => stateOf(ctx, 'guide') !== 'running', 20000);
  const first = bg.listJobs(ctx)[0];
  if (first.state === 'ok') {
    writeJob(ctx, 'guide', { pid: deadPid(), endedAt: new Date().toISOString(), code: 2, ms: 10 });
  }
  const failed = bg.listJobs(ctx)[0];
  assert.ok(failed.state === 'failed' && failed.code !== 0);
  const again = bg.startJob(ctx, { job: 'guide', argv: ['status'], gate: 'design' });
  assert.strictEqual(again.already, false);
  assert.strictEqual(await waitFor(() => stateOf(ctx, 'guide') === 'ok', 20000), true);
});

test('bg: startJob refuses a bad name, an empty command and a ctx with no feature', (t) => {
  const { ctx, repo } = world(t);
  const code = (fn) => {
    try {
      fn();
    } catch (err) {
      return err.code;
    }
    return null;
  };
  assert.strictEqual(code(() => bg.startJob(ctx, { job: '../x', argv: ['status'] })), 'EBG_NAME');
  assert.strictEqual(code(() => bg.startJob(ctx, { job: 'facts', argv: [] })), 'EBG_ARGV');
  assert.strictEqual(code(() => bg.startJob(ctx, { job: 'facts', argv: ['a', 1] })), 'EBG_ARGV');
  assert.strictEqual(code(() => bg.startJob(Object.assign({}, ctx, { feature: null }), { job: 'facts', argv: ['status'] })), 'EBG_NO_FEATURE');
  assert.deepStrictEqual(bg.listJobs(Object.assign({}, ctx, { feature: null })), []);
  assert.deepStrictEqual(bg.listJobs(ctx), []);
  assert.ok(!fs.existsSync(path.join(repo.top, 'bg')));
});

test('bg: finishJob closes an open record once and does nothing without a record', (t) => {
  const { ctx } = world(t);
  assert.strictEqual(bg.finishJob(ctx, 'facts', 0), null);
  assert.strictEqual(bg.finishJob(ctx, '../facts', 0), null);
  assert.strictEqual(bg.finishJob(Object.assign({}, ctx, { feature: null }), 'facts', 0), null);
  writeJob(ctx, 'facts', {});
  const closed = bg.finishJob(ctx, 'facts', 3);
  assert.deepStrictEqual([closed.code, closed.job], [3, 'facts']);
  assert.ok(closed.ms >= 4000 && closed.endedAt);
  assert.deepStrictEqual(store.lastEvent(ctx, 'bg.ended').data, { job: 'facts', code: 3, ms: closed.ms });
  assert.strictEqual(bg.finishJob(ctx, 'facts', 0), null, 'a closed record stays');
  assert.strictEqual(readJob(ctx, 'facts').code, 3);
  assert.strictEqual(store.events(ctx, { type: 'bg.ended' }).length, 1);
  assert.strictEqual(bg.listJobs(ctx)[0].state, 'failed');
  fs.writeFileSync(path.join(ctx.feature.dir, 'bg', 'broken.json'), '{ not json');
  assert.deepStrictEqual(bg.listJobs(ctx).map((item) => item.job), ['facts']);
});

test('bg: pickGateJobs follows the table, the conditions and the command list', (t) => {
  const { ctx, repo } = world(t);
  const pick = (gate, facts) => bg.pickGateJobs(ctx, gate, { facts }).map((row) => `${row.job}:${row.skip || 'start'}`);
  assert.deepStrictEqual(pick('spec', {}), ['facts:start', 'targets:start']);
  assert.deepStrictEqual(pick('plan', {}), []);
  assert.deepStrictEqual(pick('ui-kit', {}), []);
  assert.deepStrictEqual(pick('nosuch', {}), []);
  assert.strictEqual(pick('design', { targetsConfirmed: false, hasStack: false })[0], 'baseline:when');
  assert.strictEqual(pick('design', { targetsConfirmed: true, hasStack: false, verifyBlock: true })[0], 'baseline:start');
  assert.strictEqual(pick('design', { targetsConfirmed: true, hasStack: false, verifyBlock: false })[0], 'baseline:needs');
  assert.strictEqual(pick('design', { targetsConfirmed: false, hasStack: false, verifyBlock: true })[0], 'baseline:when');
  const odd = { gateJobs: { spec: [{ job: 'a', argv: ['status'], when: 'always', needs: 'nosuch' }, { job: 'b', argv: ['status'], when: 'always', needs: 'verifyBlock', green: 'x.y' }] } };
  assert.deepStrictEqual(bg.pickGateJobs(ctx, 'spec', { rules: odd, facts: { verifyBlock: true } }).map((row) => [row.skip, row.needs, row.green]), [['needs', 'nosuch', null], [null, 'verifyBlock', 'x.y']]);
  assert.deepStrictEqual(pick('finish', {}), ['clean:start']);
  const m3 = bg.pickGateJobs(ctx, 'm3', { facts: { hasStack: false } });
  assert.deepStrictEqual(m3.map((row) => row.job), ['coldstart', 'retro', 'clean']);
  assert.deepStrictEqual(m3.find((row) => row.job === 'retro').argv, ['retro', '--scope', 'm3']);
  assert.notStrictEqual(m3.find((row) => row.job === 'coldstart').skip, null);
  assert.deepStrictEqual([bg.gateKey('m12'), bg.gateKey('m0'), bg.gateKey('spec')], ['mN', 'm0', 'spec']);

  const rules = { gateJobs: { spec: [{ job: 'ghost', argv: ['ghost-command'], when: 'always' }, { job: 'odd', argv: ['status'], when: 'sometimes' }, { job: 's', argv: ['status'], when: 'hasStack' }] } };
  assert.strictEqual(bg.hasStack(ctx), false);
  assert.deepStrictEqual(bg.pickGateJobs(ctx, 'spec', { rules }).map((row) => row.skip), ['no-command', 'when', 'when']);
  repo.write(process.platform === 'win32' ? 'dev.cmd' : 'dev', '#!/bin/sh\n');
  assert.strictEqual(bg.hasStack(ctx), true);
  assert.deepStrictEqual(bg.pickGateJobs(ctx, 'spec', { rules }).map((row) => row.skip), ['no-command', 'when', null]);
});

test('bg: startGateJobs starts the picked jobs, stays off for a test ctx and for FORGE_BG=off, and reports a job that is gone', async (t) => {
  const { ctx, repo } = world(t);
  const rules = { gateJobs: { spec: [{ job: 'one', argv: ['status'], when: 'always' }, { job: 'two', argv: ['status'], when: 'hasStack' }] } };
  assert.deepStrictEqual(bg.startGateJobs(ctx, 'spec', { rules }), [], 'a test ctx starts nothing');
  const off = Object.assign({}, ctx, { origin: 'cli', env: Object.assign({}, ctx.env, { FORGE_BG: 'off' }) });
  assert.deepStrictEqual(bg.startGateJobs(off, 'spec', { rules }), []);
  assert.deepStrictEqual(bg.startGateJobs(Object.assign({}, ctx, { feature: null }), 'spec', { rules, force: true }), []);
  assert.deepStrictEqual(bg.listJobs(ctx), []);

  const started = bg.startGateJobs(ctx, 'spec', { rules, force: true, settleMs: 0 });
  assert.deepStrictEqual(started.map((row) => [row.job, row.already, row.gone]), [['one', false, false]]);
  assert.strictEqual(await waitFor(() => stateOf(ctx, 'one') === 'ok', 20000), true);
  assert.strictEqual(readJob(ctx, 'one').gate, 'spec');

  const lines = [];
  const dying = withPlugin(ctx, fakePlugin(repo, 'process.exit(3);\n', ['dies']), lines);
  const gone = bg.startGateJobs(dying, 'm1', { rules: { gateJobs: { mN: [{ job: 'dies', argv: ['dies', '--at', '{gate}'], when: 'always' }] } }, force: true, settleMs: 1500 });
  assert.deepStrictEqual(gone.map((row) => [row.job, row.gone]), [['dies', true]]);
  assert.deepStrictEqual(lines, ['check: the background job dies did not stay alive. Run it with the Bash option run_in_background: forgectl dies --at m1']);
  assert.strictEqual(await waitFor(() => stateOf(ctx, 'dies') === 'lost', 20000), true);
});

test('bg: the job gets its arguments, the job name and the folder, also with spaces in paths; a killed job is lost', async (t) => {
  const { ctx, repo } = world(t);
  const lines = [];
  const cli = `'use strict';\nconst fs = require('node:fs');\nfs.writeFileSync(process.argv[2], JSON.stringify({ job: process.env.FORGE_BG_JOB, argv: process.argv.slice(3), cwd: process.cwd() }));\nsetTimeout(() => {}, 60000);\n`;
  const fake = withPlugin(ctx, fakePlugin(repo, cli, ['echo']), lines);
  const mark = path.join(repo.root, 'mark file.json');
  const res = bg.startJob(fake, { job: 'echo', argv: [mark, 'a b', 'c'], gate: 'spec' });
  t.after(() => {
    try {
      process.kill(res.pid);
    } catch (err) {
      return;
    }
  });
  const seen = await waitFor(() => (fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8') : ''), 20000);
  const data = JSON.parse(seen);
  assert.deepStrictEqual([data.job, data.argv], ['echo', ['a b', 'c']]);
  assert.strictEqual(fs.realpathSync(data.cwd), fs.realpathSync(repo.top));
  assert.strictEqual(stateOf(ctx, 'echo'), 'running');
  assert.strictEqual(bg.startJob(fake, { job: 'echo', argv: [mark], gate: 'spec' }).already, true);
  process.kill(res.pid);
  assert.strictEqual(await waitFor(() => stateOf(ctx, 'echo') === 'lost', 20000), true, 'a killed job is lost');
});

test('bg: the baseline job of the design gate waits for the document with the verify block', (t) => {
  const pick = (ctx) => bg.pickGateJobs(ctx, 'design', { facts: { targetsConfirmed: true, hasStack: false } })[0].skip;
  const block = 'text\n\n```forge-verify\nmilestone: ./dev test\n```\n';
  const m = world(t, { feature: 'feat', tier: 'M' });
  assert.strictEqual(pick(m.ctx), 'needs', 'tier M: no plan.md at the design gate');
  m.repo.write('docs/feat/spec.md', block);
  assert.strictEqual(pick(m.ctx), 'needs', 'tier M reads plan.md, not spec.md');
  m.repo.write('docs/feat/plan.md', '# Plan\n');
  assert.strictEqual(pick(m.ctx), 'needs', 'a plan with no verify block');
  m.repo.write('docs/feat/plan.md', block);
  assert.strictEqual(pick(m.ctx), null);
  const s = world(t, { feature: 'feat', tier: 'S' });
  assert.strictEqual(pick(s.ctx), 'needs');
  s.repo.write('docs/feat/spec.md', block);
  assert.strictEqual(pick(s.ctx), null);
  const lines = [];
  const cli = withPlugin(m.ctx, m.ctx.pluginRoot, lines);
  m.repo.write('docs/feat/plan.md', '# Plan\n');
  assert.deepStrictEqual(bg.startGateJobs(cli, 'design', { facts: { targetsConfirmed: true, hasStack: false }, force: true, settleMs: 0 }), []);
  assert.deepStrictEqual([bg.listJobs(m.ctx), lines], [[], []]);
});

test('bg: a failed job is replaced by a later green run of the same command; the card prints no line for it', (t) => {
  const { ctx } = world(t);
  const failed = (job, fields) => {
    writeJob(ctx, job, Object.assign({ pid: deadPid() }, fields));
    bg.finishJob(ctx, job, 1);
  };
  failed('baseline', { argv: ['baseline', 'run'], gate: 'design', green: 'baseline.recorded' });
  failed('stacklint', { argv: ['stacklint'], gate: 'design' });
  assert.deepStrictEqual(bg.listJobs(ctx).map((item) => item.state), ['failed', 'failed']);
  store.append(ctx, 'baseline.recorded', { ok: false, status: 'red' });
  store.append(ctx, 'cmd.run', { args: 'stacklint', exit: 1, ms: 5 });
  store.append(ctx, 'cmd.run', { args: 'stacklint --fix', exit: 0, ms: 5 });
  assert.deepStrictEqual(bg.listJobs(ctx).map((item) => item.state), ['failed', 'failed'], 'a red run and another command change nothing');
  assert.strictEqual(card.next(ctx).length, 2);
  store.append(ctx, 'baseline.recorded', { ok: true, status: 'ok' });
  assert.deepStrictEqual(bg.listJobs(ctx).map((item) => [item.job, item.state]), [['baseline', 'replaced'], ['stacklint', 'failed']]);
  assert.deepStrictEqual(card.status(ctx), ['jobs: 1 failed (stacklint)']);
  assert.deepStrictEqual(card.next(ctx).map((line) => line.slice(0, 20)), ['job stacklint failed']);
  store.append(ctx, 'cmd.run', { args: 'stacklint', exit: 0, ms: 5 });
  assert.deepStrictEqual(bg.listJobs(ctx).map((item) => item.state), ['replaced', 'replaced']);
  assert.deepStrictEqual([card.status(ctx), card.next(ctx)], [[], []]);
  failed('baseline', { argv: ['baseline', 'run'], gate: 'design', green: 'baseline.recorded' });
  assert.strictEqual(stateOf(ctx, 'baseline'), 'failed', 'a new failed run counts again');
  failed('facts', { argv: ['facts'] });
  store.append(ctx, 'baseline.recorded', { ok: true, status: 'ok' });
  assert.strictEqual(stateOf(ctx, 'facts'), 'failed', 'a record with no green event type needs a cmd.run event');
});

test('cards/jobs: status and next lines for each job state; no job gives no line', (t) => {
  const { ctx } = world(t);
  assert.deepStrictEqual([card.status(ctx), card.next(ctx)], [[], []]);
  assert.deepStrictEqual(card.status(Object.assign({}, ctx, { feature: null })), []);
  writeJob(ctx, 'facts', { pid: deadPid(), endedAt: new Date().toISOString(), code: 0, ms: 900 });
  writeJob(ctx, 'coldstart', { pid: deadPid(), endedAt: new Date().toISOString(), code: 1, ms: 900, gate: 'm1' });
  writeJob(ctx, 'clean', { pid: deadPid(), gate: 'm1' });
  writeJob(ctx, 'retro', { gate: 'm1' });
  assert.deepStrictEqual(card.status(ctx), ['jobs: 1 running (retro) | 1 failed (coldstart) | 1 lost (clean) | 1 ok (facts)']);
  const next = card.next(ctx);
  assert.strictEqual(next.length, 4);
  assert.strictEqual(next[0], `job coldstart failed (exit 1). Run it again: forgectl coldstart. Log: ${path.join(ctx.feature.dir, 'logs', 'bg-coldstart.log')}`);
  assert.match(next[1], /^job clean was stopped before its end\. Run it again: forgectl clean\. Log: /);
  fs.mkdirSync(path.join(ctx.feature.dir, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(ctx.feature.dir, 'logs', 'bg-coldstart.log'), 'one\ntwo\nthree\nfour\nthe port is in use\n');
  const shown = card.next(ctx);
  assert.match(shown[0], /^job coldstart failed \(exit 1\)\. Its last lines are below\. Log: /);
  assert.deepStrictEqual(shown.slice(1, 5), ['  two', '  three', '  four', '  the port is in use']);
  assert.match(next[2], /^job retro is running \d+ s\. Do not wait for it\.$/);
  assert.match(next[3], /^jobs done: facts\. Logs: /);
  assert.ok(card.name === 'jobs' && Number.isFinite(card.order) && typeof card.resume === 'undefined');
});

test('bg: a non-zero exit named in the results of the job row is an ok result, not a failure', (t) => {
  const { ctx } = world(t);
  const row = bg.pickGateJobs(ctx, 'm1', { facts: { hasStack: false } }).find((item) => item.job === 'clean');
  assert.deepStrictEqual(row.results, { 1: 'leftovers found' });
  writeJob(ctx, 'clean', { pid: deadPid(), gate: 'm1', argv: ['clean', '--check'], endedAt: new Date().toISOString(), code: 1, ms: 50, results: row.results });
  writeJob(ctx, 'retro', { pid: deadPid(), gate: 'm1', endedAt: new Date().toISOString(), code: 2, ms: 50, results: row.results });
  const view = bg.listJobs(ctx);
  assert.deepStrictEqual(view.map((item) => [item.job, item.state, item.code, item.result]), [['clean', 'ok', 1, 'leftovers found'], ['retro', 'failed', 2, null]]);
  assert.deepStrictEqual(card.status(ctx), ['jobs: 1 failed (retro) | 1 ok (clean)']);
  const next = card.next(ctx);
  assert.strictEqual(next[1], `job clean: leftovers found (exit 1). Show it: forgectl clean --check. Log: ${path.join(ctx.feature.dir, 'logs', 'bg-clean.log')}`);
  assert.ok(!next.some((line) => /job clean failed|jobs done/.test(line)), next.join('\n'));
});

test('bg: startJob stores the results of the row in the job record', async (t) => {
  const { ctx } = world(t);
  bg.startJob(ctx, { job: 'facts', argv: ['status'], gate: 'm1', results: { 1: 'leftovers found', x: 'no', 2: '' } });
  assert.deepStrictEqual(readJob(ctx, 'facts').results, { 1: 'leftovers found' });
  await waitFor(() => stateOf(ctx, 'facts') !== 'running', 20000);
});

test('cards/jobs: at depth deep the card prints the state of the prep notes of the proposed gate from deep.prepState', (t) => {
  const deep = require('../scripts/lib/deep');
  const live = require('../scripts/lib/live');
  const { repo, ctx } = world(t, { feature: 'feat', tier: 'M', depth: 'deep' });
  repo.write('docs/feat/spec.md', '# Spec\n');
  assert.deepStrictEqual(card.status(ctx), []);
  const hashes = { 'docs/feat/spec.md': live.hashKey(repo.top, 'docs/feat/spec.md') };
  store.append(ctx, 'gate.proposed', { gate: 'spec', hashes, tree: null });
  ctx.reload();
  assert.deepStrictEqual(card.status(ctx), []);
  deep.storeResult(ctx, 'prep', { gate: 'spec', inputs: hashes, notes: [{ id: 'conventions', summary: 's', refs: [] }] });
  assert.strictEqual(deep.prepState(ctx, 'spec'), 'fresh');
  assert.deepStrictEqual([card.status(ctx), card.next(ctx)], [['prep spec: fresh'], ['prep spec: fresh']]);
  deep.storeResult(ctx, 'prep', { gate: 'spec', inputs: { 'docs/feat/spec.md': 'sha256:00' }, notes: [] });
  assert.deepStrictEqual(card.status(ctx), ['prep spec: out of date (a document changed). Run: forgectl deep start prep --gate spec']);
  const standard = world(t, { feature: 'feat', tier: 'M', depth: 'standard' });
  store.append(standard.ctx, 'gate.proposed', { gate: 'spec', hashes: {}, tree: null });
  standard.ctx.reload();
  assert.deepStrictEqual(card.status(standard.ctx), []);
});

test('bg: the job commands of the gate table exist in this plugin; the stack check uses the launcher of the checkout', (t) => {
  const { repo, ctx } = world(t);
  const rules = bg.loadRules(ctx.pluginRoot);
  for (const gate of Object.keys(rules.gateJobs)) {
    const picked = bg.pickGateJobs(ctx, gate === 'mN' ? 'm2' : gate, { facts: { targetsConfirmed: true, hasStack: true, verifyBlock: true } });
    assert.deepStrictEqual(picked.filter((row) => row.skip !== null).map((row) => `${gate}:${row.job}:${row.skip}`), []);
  }
  assert.deepStrictEqual(bg.pickGateJobs(ctx, 'm2', { facts: { hasStack: true } }).find((row) => row.job === 'retro').argv, ['retro', '--scope', 'm2']);
  assert.strictEqual(bg.hasStack(ctx), false);
  repo.write(process.platform === 'win32' ? 'dev.cmd' : 'dev', 'echo dev\n');
  assert.strictEqual(bg.hasStack(ctx), true);
});
