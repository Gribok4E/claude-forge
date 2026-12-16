'use strict';
const { allowPlanted } = require('./helpers/typed-lessons');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, isolateGit } = require('./helpers/store');
const store = require('../scripts/lib/store');
const L = require('../scripts/lib/lessons');
const C = require('../scripts/lib/lesson-checks');

isolateGit();

const SLEEP = {
  id: 'L-3fa2c1', text: '[build] when a test waits for a result, do poll with a timeout', stack: 'all', role: 'main', cause: 'none',
  origin: 'retro', date: '2026-12-01', state: 'check', check: 'forbid', a: 'Thread.Sleep(', b: '**/*Tests.cs', level: 'warn',
  bad: 'Thread.Sleep(500);', good: 'await WaitFor(() => done);',
};
const HEADER = {
  id: 'L-77e0aa', text: '[build] when a migration file is added, do name the ticket in it', stack: 'all', role: 'main', cause: 'none',
  origin: 'retro', date: '2026-12-01', state: 'check', check: 'require', a: 'Ticket:', b: 'db/migrations/*.sql', level: 'warn',
  bad: 'create table t (id int);', good: '-- Ticket: ABC-1',
};
const PAIR = {
  id: 'L-0a1b2c', text: '[build] when the schema changes, do add a migration', stack: 'all', role: 'main', cause: 'none',
  origin: 'retro', date: '2026-12-01', state: 'check', check: 'together', a: 'src/schema/*.json', b: 'db/migrations/*.sql', level: 'warn',
  bad: 'src/schema/order.json,src/app.js', good: 'src/schema/order.json,db/migrations/002.sql',
};

function with_(check, change) {
  return Object.assign({}, check, change);
}

function diffOf(parts) {
  return Object.assign({ added: [], changed: [], addedFiles: [] }, parts);
}

function fixture(checks, options) {
  const repo = makeRepo({ files: { 'README.md': 'x\n' } });
  const ctx = armFixture(repo, options);
  fs.mkdirSync(ctx.personal, { recursive: true });
  const lines = checks.map((check) => (check.raw ? check.raw : L.formatLine(check)));
  fs.writeFileSync(path.join(ctx.personal, 'lessons.md'), L.HEADERS.lessons + lines.join('\n') + '\n');
  allowPlanted(ctx.personal);
  return { repo, ctx };
}

test('check-proof: the bad sample must hit and the good sample must not', () => {
  assert.deepStrictEqual(C.prove(SLEEP), { ok: true, bad: true, good: true });
  assert.deepStrictEqual(C.prove(HEADER), { ok: true, bad: true, good: true });
  assert.deepStrictEqual(C.prove(PAIR), { ok: true, bad: true, good: true });
  assert.deepStrictEqual(C.prove(with_(SLEEP, { bad: 'await Task.Delay(5);' })), { ok: false, bad: false, good: true });
  assert.deepStrictEqual(C.prove(with_(SLEEP, { good: 'Thread.Sleep(1);' })), { ok: false, bad: true, good: false });
  assert.deepStrictEqual(C.prove(with_(HEADER, { bad: '-- Ticket: ABC-2' })), { ok: false, bad: false, good: true });
  assert.deepStrictEqual(C.prove(with_(PAIR, { good: 'src/schema/order.json' })), { ok: false, bad: true, good: false });
  assert.deepStrictEqual(C.prove(with_(PAIR, { bad: 'src/app.js' })), { ok: false, bad: false, good: true });
});

test('check-proof: a check with a bad shape is never proven', () => {
  const none = { ok: false, bad: false, good: false };
  assert.deepStrictEqual(C.prove(null), none);
  assert.deepStrictEqual(C.prove({}), none);
  assert.deepStrictEqual(C.prove(with_(SLEEP, { check: 'regex' })), none);
  assert.deepStrictEqual(C.prove(with_(SLEEP, { a: 'ab', bad: 'ab', good: 'x' })), none);
  assert.deepStrictEqual(C.prove(with_(SLEEP, { a: 'x'.repeat(81), bad: 'x'.repeat(81) })), none);
  assert.deepStrictEqual(C.prove(with_(SLEEP, { b: '' })), none);
  assert.deepStrictEqual(C.prove(with_(SLEEP, { bad: undefined })), none);
  assert.deepStrictEqual(C.prove(with_(PAIR, { b: undefined })), none);
});

test('check-engine: forbid hits an added line of a file that fits the glob, and only there', () => {
  const diff = diffOf({
    added: [
      { file: 'tests/App.Tests/Unit/WorkerTests.cs', line: 22, text: '    Thread.Sleep(500);' },
      { file: 'tests/App.Tests/Unit/WorkerTests.cs', line: 23, text: '    Assert.True(done);' },
      { file: 'src/App/Worker.cs', line: 5, text: 'Thread.Sleep(10);' },
      { file: 'WorkerTests.cs', line: 1, text: 'Thread.Sleep(1);' },
    ],
    changed: ['tests/App.Tests/Unit/WorkerTests.cs', 'src/App/Worker.cs', 'WorkerTests.cs'],
  });
  const hits = C.runOn([SLEEP], diff);
  assert.deepStrictEqual(hits, [
    { id: 'L-3fa2c1', level: 'warn', file: 'tests/App.Tests/Unit/WorkerTests.cs', line: 22, text: 'Thread.Sleep(', lesson: SLEEP.text },
    { id: 'L-3fa2c1', level: 'warn', file: 'WorkerTests.cs', line: 1, text: 'Thread.Sleep(', lesson: SLEEP.text },
  ]);
  assert.deepStrictEqual(C.runOn([SLEEP], diffOf({})), []);
});

test('check-engine: forbid reads plain text, never a pattern', () => {
  const dots = with_(SLEEP, { a: 'a.c(', bad: 'a.c(1)', good: 'abc(1)' });
  assert.strictEqual(C.prove(dots).ok, true);
  const diff = diffOf({ added: [{ file: 'FooTests.cs', line: 1, text: 'abc(1); axc(' }, { file: 'FooTests.cs', line: 2, text: 'thread.sleep(1)' }] });
  assert.deepStrictEqual(C.runOn([dots, SLEEP], diff), []);
});

test('check-engine: require hits a new file that fits the glob and has no added line with the text', () => {
  const diff = diffOf({
    added: [
      { file: 'db/migrations/001.sql', line: 1, text: 'create table a (id int);' },
      { file: 'db/migrations/002.sql', line: 1, text: '-- Ticket: ABC-7' },
      { file: 'db/migrations/002.sql', line: 2, text: 'create table b (id int);' },
      { file: 'db/migrations/000.sql', line: 9, text: 'alter table z add c int;' },
      { file: 'src/a.sql', line: 1, text: 'select 1' },
    ],
    changed: ['db/migrations/000.sql', 'db/migrations/001.sql', 'db/migrations/002.sql', 'src/a.sql'],
    addedFiles: ['db/migrations/001.sql', 'db/migrations/002.sql', 'src/a.sql'],
  });
  assert.deepStrictEqual(C.runOn([HEADER], diff), [
    { id: 'L-77e0aa', level: 'warn', file: 'db/migrations/001.sql', line: 0, text: '', lesson: HEADER.text, missing: 'Ticket:' },
  ]);
});

test('check-engine: together hits when a changed file fits a and no changed file fits b', () => {
  const alone = diffOf({ changed: ['src/schema/order.json', 'src/app.js'] });
  assert.deepStrictEqual(C.runOn([PAIR], alone), [
    { id: 'L-0a1b2c', level: 'warn', file: 'src/schema/order.json', line: 0, text: '', lesson: PAIR.text, missing: 'db/migrations/*.sql' },
  ]);
  assert.deepStrictEqual(C.runOn([PAIR], diffOf({ changed: ['src/schema/order.json', 'db/migrations/003.sql'] })), []);
  assert.deepStrictEqual(C.runOn([PAIR], diffOf({ changed: ['src/app.js'] })), []);
});

test('check-engine: paths with a backslash and other letter case still fit', () => {
  const diff = diffOf({ added: [{ file: 'Tests\\Unit\\workertests.CS', line: 3, text: 'Thread.Sleep(1);' }] });
  assert.strictEqual(C.runOn([SLEEP], diff).length, 1);
});

test('check-engine: a record that is not a check, and a broken diff, give no hit and no throw', () => {
  const plain = with_(SLEEP, { state: undefined });
  const diff = diffOf({ added: [{ file: 'ATests.cs', line: 1, text: 'Thread.Sleep(1);' }] });
  assert.deepStrictEqual(C.runOn([plain, with_(SLEEP, { state: 'retired' })], diff), []);
  assert.deepStrictEqual(C.runOn([SLEEP], null), []);
  assert.deepStrictEqual(C.runOn(null, diff), []);
  assert.deepStrictEqual(C.runOn([SLEEP], { added: 'x', changed: 5 }), []);
});

test('broken-check-not-run: a check whose own samples fail is listed and does not run', (t) => {
  const broken = with_(SLEEP, { id: 'L-bbbbbb', good: 'Thread.Sleep(2);' });
  const { repo, ctx } = fixture([SLEEP, broken]);
  t.after(() => repo.cleanup());
  repo.write('tests/WorkerTests.cs', 'class W {\n  void T() { Thread.Sleep(500); }\n}\n');
  repo.commit('work');
  const result = C.run(ctx, {});
  assert.strictEqual(result.ran, 1);
  assert.deepStrictEqual(result.broken, ['L-bbbbbb']);
  assert.deepStrictEqual(result.hits.map((hit) => [hit.id, hit.file, hit.line]), [['L-3fa2c1', 'tests/WorkerTests.cs', 2]]);
  assert.strictEqual(result.blocked, false);
});

test('run: reads the diff from the branch point to HEAD and writes one event per check with a hit', (t) => {
  const { repo, ctx } = fixture([SLEEP, HEADER, PAIR]);
  t.after(() => repo.cleanup());
  repo.write('tests/A Tests.cs', 'Thread.Sleep(1);\nThread.Sleep(2);\n');
  repo.write('db/migrations/001.sql', 'create table a (id int);\r\n');
  const mid = repo.commit('one');
  repo.write('src/schema/order.json', '{}\n');
  const schema = repo.commit('schema');
  repo.write('db/migrations/002.sql', '-- Ticket: ABC-9\n');
  repo.commit('two');
  repo.write('tests/B Tests.cs', 'Thread.Sleep(3);\n');

  const result = C.run(ctx, {});
  assert.strictEqual(result.ran, 3);
  assert.deepStrictEqual(result.broken, []);
  assert.deepStrictEqual(result.hits.map((hit) => `${hit.id} ${hit.file}:${hit.line}`), [
    'L-3fa2c1 tests/A Tests.cs:1', 'L-3fa2c1 tests/A Tests.cs:2', 'L-77e0aa db/migrations/001.sql:0',
  ]);
  const events = store.events(ctx, { type: 'lesson.checked' });
  assert.deepStrictEqual(events.map((e) => [e.data.id, e.data.level, e.data.hits, e.data.ok]), [['L-3fa2c1', 'warn', 2, true], ['L-77e0aa', 'warn', 1, true]]);
  assert.ok(events.every((e) => typeof e.data.tree === 'string' && e.data.tree !== ''));
  assert.ok(!JSON.stringify(events).includes('poll with a timeout'), 'no lesson text in the ledger');

  const first = C.run(ctx, { head: mid });
  assert.deepStrictEqual(first.hits.map((hit) => hit.id), ['L-3fa2c1', 'L-3fa2c1', 'L-77e0aa']);
  const alone = C.run(ctx, { base: mid, head: schema });
  assert.deepStrictEqual(alone.hits.map((hit) => `${hit.id} ${hit.file}`), ['L-0a1b2c src/schema/order.json']);
  const second = C.run(ctx, { base: mid, head: 'HEAD' });
  assert.deepStrictEqual(second.hits, []);
  assert.strictEqual(second.ran, 3);
});

test('run: no check means no git call and no event', (t) => {
  const { repo, ctx } = fixture([with_(SLEEP, { state: undefined, check: undefined, a: undefined, b: undefined, level: undefined, bad: undefined, good: undefined })]);
  t.after(() => repo.cleanup());
  assert.deepStrictEqual(C.run(ctx, { base: 'no-such-commit' }), { ran: 0, hits: [], broken: [], blocked: false });
  assert.deepStrictEqual(store.events(ctx, { type: 'lesson.checked' }), []);
});

test('run: a line edited by hand is not a check', (t) => {
  const edited = L.formatLine(SLEEP).replace('level=warn', 'level=block');
  const { repo, ctx } = fixture([{ raw: edited }]);
  t.after(() => repo.cleanup());
  repo.write('tests/WorkerTests.cs', 'Thread.Sleep(500);\n');
  repo.commit('work');
  assert.deepStrictEqual(C.run(ctx, {}), { ran: 0, hits: [], broken: [], blocked: false });
});

test('stack-filter: a check runs when its stack fits the feature, "all" always', (t) => {
  const dotnet = with_(SLEEP, { stack: 'dotnet,sqlserver' });
  const node = with_(SLEEP, { id: 'L-aaaaaa', stack: 'node' });
  const every = with_(SLEEP, { id: 'L-cccccc', stack: 'all' });
  const { repo, ctx } = fixture([dotnet, node, every]);
  t.after(() => repo.cleanup());
  repo.write('tests/WorkerTests.cs', 'Thread.Sleep(500);\n');
  repo.commit('work');
  const unknown = C.run(ctx, {});
  assert.deepStrictEqual(unknown.hits.map((hit) => hit.id), ['L-cccccc']);
  assert.strictEqual(unknown.ran, 1);
  const fits = C.run(ctx, { stack: ['dotnet'] });
  assert.deepStrictEqual(fits.hits.map((hit) => hit.id), ['L-3fa2c1', 'L-cccccc']);
  assert.strictEqual(fits.ran, 2);
  assert.deepStrictEqual(C.applies([dotnet, node, every], ['node']).map((check) => check.id), ['L-aaaaaa', 'L-cccccc']);
});

test('stack-filter: the stack comes from the feature record', (t) => {
  const { repo, ctx } = fixture([with_(SLEEP, { stack: 'dotnet' })]);
  t.after(() => repo.cleanup());
  repo.write('tests/WorkerTests.cs', 'Thread.Sleep(500);\n');
  repo.commit('work');
  ctx.feature.control.extra.stack = ['dotnet'];
  assert.strictEqual(C.run(ctx, {}).hits.length, 1);
});

test('block-level: only a hit of a check with level=block blocks', (t) => {
  const block = with_(HEADER, { level: 'block' });
  const { repo, ctx } = fixture([SLEEP, block]);
  t.after(() => repo.cleanup());
  repo.write('tests/WorkerTests.cs', 'Thread.Sleep(500);\n');
  const mid = repo.commit('warn only');
  assert.strictEqual(C.run(ctx, {}).blocked, false);
  repo.write('db/migrations/001.sql', 'create table a (id int);\n');
  repo.commit('block');
  const result = C.run(ctx, { base: mid });
  assert.strictEqual(result.blocked, true);
  assert.deepStrictEqual(result.hits.map((hit) => [hit.id, hit.level]), [['L-77e0aa', 'block']]);
  const last = store.lastEvent(ctx, 'lesson.checked');
  assert.deepStrictEqual([last.data.id, last.data.level, last.data.ok], ['L-77e0aa', 'block', false]);
});

test('run: a range that git does not know is refused with a code', (t) => {
  const { repo, ctx } = fixture([SLEEP]);
  t.after(() => repo.cleanup());
  assert.throws(() => C.run(ctx, { base: 'no-such-commit' }), (err) => err.code === 'ECHECKRANGE' && err.exit === 2 && /^lessons: /.test(err.message));
  assert.throws(() => C.run(ctx, { base: '--output=x' }), (err) => err.code === 'ECHECKRANGE');
  assert.throws(() => C.run(Object.assign({}, ctx, { repo: null }), {}), (err) => err.code === 'ECHECKRANGE');
});

test('run: the output of the command has the form of the spec', (t) => {
  const { repo, ctx } = fixture([SLEEP]);
  t.after(() => repo.cleanup());
  repo.write('tests/App.Tests/Unit/WorkerTests.cs', '\n'.repeat(21) + 'Thread.Sleep(500);\n');
  repo.commit('work');
  const printed = [];
  const view = Object.create(ctx);
  view.out = { line: (text) => printed.push(text), lines: (list) => printed.push(...list) };
  const code = require('../scripts/commands/lessons').run(view, ['check']);
  assert.strictEqual(code, 0);
  assert.deepStrictEqual(printed, [
    'lesson checks: 1 ran, 1 hit, 0 broken',
    'L-3fa2c1 (warn) tests/App.Tests/Unit/WorkerTests.cs:22 has "Thread.Sleep("',
    '  lesson: [build] when a test waits for a result, do poll with a timeout',
    '  wrong alarm? /forge:lessons retire L-3fa2c1',
  ]);
});

test('check-proof: queue and accept use the proof, and the saved check runs', (t) => {
  const W = require('../scripts/lib/lesson-write');
  const source = { id: L.newId('L', SLEEP.text), text: SLEEP.text, stack: 'all', role: 'main', cause: 'none', origin: 'retro', date: '2026-12-01' };
  const { repo, ctx } = fixture([source]);
  t.after(() => repo.cleanup());
  const sample = { kind: 'check', from: source.id, check: 'forbid', a: 'Thread.Sleep(', b: '**/*Tests.cs', bad: 'Thread.Sleep(500);', good: 'await WaitFor(done);' };

  const refused = W.queue(ctx, Object.assign({}, sample, { good: 'Thread.Sleep(1);' }));
  assert.strictEqual(refused.ok, false);
  assert.strictEqual(refused.refusal, 'lessons: check not queued. The bad sample must hit and the good sample must not (bad hit: yes, good clean: no).');

  const queued = W.queue(ctx, sample);
  assert.strictEqual(queued.ok, true, JSON.stringify(queued));
  const typed = Object.create(ctx);
  typed.origin = 'typed';
  const accepted = require('./helpers/typed-lessons').acceptShown(typed, [queued.n]);
  assert.deepStrictEqual(accepted.refused, []);
  assert.strictEqual(accepted.saved[0].id, source.id);

  repo.write('tests/WorkerTests.cs', 'Thread.Sleep(500);\n');
  repo.commit('work');
  const result = C.run(ctx, {});
  assert.strictEqual(result.ran, 1);
  assert.deepStrictEqual(result.hits.map((hit) => [hit.id, hit.level, hit.line]), [[source.id, 'warn', 1]]);
});

test('real verify: the step lessons of forgectl verify runs the real checks; block makes it red, warn stays green', async (t) => {
  const loop = require('./fixtures/05b-task-loop/loop');
  const walk = require('./fixtures/05c-verify-gate-done/walk');
  const { ctxFor } = require('./helpers/store');
  const verify = require('../scripts/commands/verify');
  const evidence = require('../scripts/lib/evidence');
  const { git } = require('../scripts/lib/git');
  const before = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  const home = loop.isolateHome();
  const toy = walk.makeWalk();
  t.after(() => {
    toy.cleanup();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    for (const name of Object.keys(before)) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  });
  walk.tasksDone(toy, ['T-001', 'T-002', 'T-003'], 1);
  fs.mkdirSync(path.join(toy.top, 'extra'), { recursive: true });
  fs.writeFileSync(path.join(toy.top, 'extra', 'SlowTests.cs'), 'class A {\n  void M() { Thread.Sleep(500); }\n}\n');
  assert.strictEqual(git(toy.top, ['add', '-A']).code, 0);
  assert.strictEqual(git(toy.top, ['commit', '-q', '-m', 'slow test']).code, 0);
  const personal = ctxFor(toy.repo).personal;
  fs.mkdirSync(personal, { recursive: true });
  const setLevel = (level) => {
    fs.writeFileSync(path.join(personal, 'lessons.md'), L.HEADERS.lessons + L.formatLine(with_(SLEEP, { level })) + '\n');
    allowPlanted(personal);
  };
  const modules = Object.assign({}, walk.NO_MODULES);
  delete modules['lesson-checks'];
  const run = () => walk.runCommand(toy, 'verify', (ctx) => verify.runWith(ctx, ['--milestone', 'M1'], { modules, stage: 2 }));
  const step = (record) => record.steps.find((item) => item.id === 'lessons');

  setLevel('block');
  const red = await run();
  assert.strictEqual(red.code, 1, red.lines.join('\n'));
  assert.ok(red.lines.some((line) => /lessons\s+RED\s+L-3fa2c1 extra\/SlowTests\.cs:2 Thread\.Sleep\(/.test(line)), red.lines.join('\n'));
  assert.ok(red.lines.some((line) => line.startsWith('RESULT: red at step lessons.')));

  setLevel('warn');
  const green = await run();
  assert.strictEqual(green.code, 0, green.lines.join('\n'));
  const records = evidence.list(ctxFor(toy.repo), { scope: 'milestone' });
  assert.deepStrictEqual(records.map((record) => [step(record).status, step(record).data.hits, step(record).data.ran]).sort(), [['green', 1, 1], ['red', 1, 1]]);

  const ctx = ctxFor(toy.repo);
  assert.deepStrictEqual(
    store.events(ctx, { type: 'lesson.checked' }).map((event) => [event.data.id, event.data.level, event.data.hits, event.data.ok]),
    [['L-3fa2c1', 'block', 1, false], ['L-3fa2c1', 'warn', 1, true]],
  );
  const recorded = store.events(ctx, { type: 'verify.recorded' });
  assert.deepStrictEqual(recorded.map((event) => [event.data.verdict, event.data.step || null]), [['red', 'lessons'], ['green', null]]);
});

test('protected level: a hand edit of lessons.md that lowers the level, drops the check or changes the pattern changes nothing', (t) => {
  const block = with_(SLEEP, { level: 'block' });
  const { repo, ctx } = fixture([block]);
  t.after(() => repo.cleanup());
  repo.write('tests/WorkerTests.cs', 'Thread.Sleep(500);\n');
  repo.commit('work');
  const file = path.join(ctx.personal, 'lessons.md');
  const edits = [
    with_(block, { level: 'warn' }),
    with_(block, { state: 'retired' }),
    with_(block, { state: undefined, check: undefined, a: undefined, b: undefined, level: undefined, bad: undefined, good: undefined }),
    with_(block, { a: 'Never.Seen(', bad: 'Never.Seen(1);' }),
  ];
  for (const edit of edits) {
    fs.writeFileSync(file, L.HEADERS.lessons + L.formatLine(edit) + '\n');
    const result = C.run(ctx, {});
    assert.deepStrictEqual([result.blocked, result.hits.map((hit) => [hit.id, hit.level])], [true, [['L-3fa2c1', 'block']]], JSON.stringify(edit));
  }
});
