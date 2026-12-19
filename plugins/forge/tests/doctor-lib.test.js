'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { ctxFor, envFor, isolateGit } = require('./helpers/store');
const doctor = require('../scripts/lib/doctor');
const command = require('../scripts/commands/doctor');

isolateGit();

const repos = [];
test.after(() => { for (const repo of repos) repo.cleanup(); });

const COUNTER = (name, extra) => `'use strict';
const fs = require('node:fs');
module.exports = { name: '${name}', ${extra || ''} run() { fs.appendFileSync(process.env.FORGE_TEST_DOCTOR_RUNS, '${name}\\n'); return { status: 'ok', line: 'fine', fix: 'ignored for ok' }; } };
`;

function setup(now) {
  const repo = makeRepo({ files: { 'src/app.js': 'x\n' } });
  repos.push(repo);
  const dir = path.join(repo.root, 'checks');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'a-quick.js'), COUNTER('a-quick', 'quick: true,'));
  fs.writeFileSync(path.join(dir, 'b-slow.js'), COUNTER('b-slow'));
  const runs = path.join(repo.root, 'runs.txt');
  process.env.FORGE_TEST_DOCTOR_RUNS = runs;
  const clock = { now: now || new Date('2026-12-07T10:00:00.000Z') };
  const ctx = ctxFor(repo, { now: () => clock.now });
  const ran = () => (fs.existsSync(runs) ? fs.readFileSync(runs, 'utf8').trim().split('\n') : []);
  return { repo, ctx, dir, ran, clock };
}

test('module shape: runAll, cached and the limits', () => {
  assert.strictEqual(typeof doctor.runAll, 'function');
  assert.strictEqual(typeof doctor.cached, 'function');
  assert.strictEqual(doctor.TIMEOUT_MS, 5000);
  assert.strictEqual(command.runAll, doctor.runAll, 'the command uses the library');
  assert.strictEqual(command.lastRun, doctor.cached);
});

test('cached: null before a run, the saved run after it, null for a broken or foreign file', async () => {
  const { ctx, dir } = setup();
  assert.strictEqual(doctor.cached(ctx), null);
  const results = await doctor.runAll(ctx, { dir });
  assert.deepStrictEqual(results, [{ name: 'a-quick', status: 'ok', line: 'fine', fix: '' }, { name: 'b-slow', status: 'ok', line: 'fine', fix: '' }]);
  const saved = doctor.cached(ctx);
  assert.deepStrictEqual(Object.keys(saved).sort(), ['forge', 'quick', 'repo', 'results', 't', 'v']);
  assert.deepStrictEqual([saved.v, saved.t, saved.quick, saved.forge], [1, '2026-12-07T10:00:00.000Z', false, ctx.version]);
  assert.match(saved.repo, /^[0-9a-f]{12}$/);
  assert.deepStrictEqual(saved.results, results);
  const file = path.join(ctx.personal, 'cache', 'doctor.json');
  fs.writeFileSync(file, '{"v":1,"results":"no list"}');
  assert.strictEqual(doctor.cached(ctx), null);
  fs.writeFileSync(file, 'not json');
  assert.strictEqual(doctor.cached(ctx), null);
});

test('runAll with cached: true reuses a saved run; without it every call runs the checks', async () => {
  const { ctx, dir, ran } = setup();
  await doctor.runAll(ctx, { dir, cached: true });
  assert.deepStrictEqual(ran(), ['a-quick', 'b-slow'], 'nothing saved yet: it runs');
  const again = await doctor.runAll(ctx, { dir, cached: true });
  assert.deepStrictEqual(ran(), ['a-quick', 'b-slow'], 'the saved run is used');
  assert.deepStrictEqual(again.map((item) => item.name), ['a-quick', 'b-slow']);
  await doctor.runAll(ctx, { dir, cached: true, quick: true });
  assert.deepStrictEqual(ran(), ['a-quick', 'b-slow'], 'a full run also answers a quick question');
  await doctor.runAll(ctx, { dir });
  await doctor.runAll(ctx, { dir, cached: false });
  assert.strictEqual(ran().length, 6);
});

test('runAll with cached: true runs again when the saved run is quick only, old, from another forge or from another repository', async () => {
  const { repo, ctx, dir, ran, clock } = setup();
  await doctor.runAll(ctx, { dir, quick: true });
  assert.deepStrictEqual(ran(), ['a-quick']);
  await doctor.runAll(ctx, { dir, cached: true });
  assert.deepStrictEqual(ran(), ['a-quick', 'a-quick', 'b-slow'], 'a quick run does not answer a full question');
  clock.now = new Date('2026-12-07T21:59:59.000Z');
  await doctor.runAll(ctx, { dir, cached: true });
  assert.strictEqual(ran().length, 3, 'under 12 hours: reused');
  clock.now = new Date('2026-12-07T22:00:00.000Z');
  await doctor.runAll(ctx, { dir, cached: true });
  assert.strictEqual(ran().length, 5, '12 hours old: run again');
  clock.now = new Date('2026-12-07T09:00:00.000Z');
  await doctor.runAll(ctx, { dir, cached: true });
  assert.strictEqual(ran().length, 7, 'a run from the future is not trusted');
  ctx.version = '9.9.9';
  await doctor.runAll(ctx, { dir, cached: true });
  assert.strictEqual(ran().length, 9, 'another forge version');
  const other = makeRepo({ files: { 'a.txt': 'a\n' } });
  repos.push(other);
  const otherCtx = ctxFor(other, { env: envFor(repo), now: () => clock.now });
  otherCtx.version = '9.9.9';
  assert.strictEqual(otherCtx.personal, ctx.personal, 'the same personal folder');
  await doctor.runAll(otherCtx, { dir, cached: true });
  assert.strictEqual(ran().length, 11, 'another repository');
});

test('the command never answers from the cache', async () => {
  const { ctx, dir, ran } = setup();
  await doctor.runAll(ctx, { dir });
  const io = { write() { return true; } };
  ctx.out = { line() {}, lines() {}, finish() {} };
  ctx.stderr = io;
  assert.strictEqual(await command.run(ctx, [], { dir, cached: true }), 0);
  assert.strictEqual(ran().length, 4);
});

test('loadChecks: an unreadable checks folder fails even a quick run', async () => {
  const { ctx, dir } = setup();
  const rows = await doctor.runAll(ctx, { dir: path.join(dir, 'missing'), quick: true });
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].status, 'fail');
  assert.match(rows[0].line, /ENOENT/);
});

test('loadChecks: every check file of this plugin loads; the name equals the file name', () => {
  const files = fs.readdirSync(path.join(__dirname, '..', 'scripts', 'doctor')).filter((name) => name.endsWith('.js')).sort();
  const checks = doctor.loadChecks();
  assert.deepStrictEqual(checks.filter((check) => check.error).map((check) => check.name + ': ' + check.error), []);
  assert.deepStrictEqual(checks.map((check) => check.name + '.js'), files);
  for (const name of ['auto-memory', 'hooks-alive', 'parallel', 'ports', 'quality-tools', 'ui-browser', 'ui-port']) {
    assert.ok(checks.some((check) => check.name === name && typeof check.run === 'function'), name);
  }
});

test('loadChecks: a file that does not load or has no run function is an error row, not a throw', () => {
  const { dir } = setup();
  fs.writeFileSync(path.join(dir, 'c-broken.js'), 'module.exports = {');
  fs.writeFileSync(path.join(dir, 'd-empty.js'), 'module.exports = { name: "d-empty" };');
  const rows = doctor.loadChecks(dir);
  assert.deepStrictEqual(rows.map((row) => [row.name, Boolean(row.error), row.quick === true]),
    [['a-quick', false, true], ['b-slow', false, false], ['c-broken', true, false], ['d-empty', true, false]]);
});
