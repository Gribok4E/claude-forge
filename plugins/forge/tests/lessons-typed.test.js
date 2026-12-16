'use strict';
const { allowPlanted } = require('./helpers/typed-lessons');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, isolateGit } = require('./helpers/store');
const store = require('../scripts/lib/store');
const L = require('../scripts/lib/lessons');
const W = require('../scripts/lib/lesson-write');
const T = require('../scripts/lib/lessons-typed');

isolateGit();

const PLUGIN = path.resolve(__dirname, '..');
const FIXTURES = path.join(__dirname, 'fixtures', '08-learn');
const NOW = new Date('2026-12-06T12:00:00.000Z');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge typed lessons ')));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

function bare(files) {
  const personal = fs.mkdtempSync(path.join(root, 'home '));
  for (const name of Object.keys(files || {})) fs.writeFileSync(path.join(personal, name), files[name]);
  allowPlanted(personal);
  return { personal, pluginRoot: PLUGIN, controlRoot: null, repo: null, feature: null, config: {}, now: () => NOW };
}
const fixture = (name) => fs.readFileSync(path.join(FIXTURES, name));
const text = (n) => `[build] when a worker reads item ${n} from a queue, do log the item number first`;
const seedCount = L.parseFile(fs.readFileSync(path.join(PLUGIN, 'lessons', 'seed.md'), 'utf8'), 'seed').lessons.length;

test('subcommands: list with no file, with candidates and with a lesson that needs a decision', () => {
  const ctx = bare();
  assert.deepStrictEqual(T.run(ctx, []), { code: 0, lines: [`forge lessons: 0 of 30 personal, ${seedCount} seed, 0 checks, 0 taste, 0 facts in this repo`] });
  assert.deepStrictEqual(T.run(ctx, ['list']), T.run(ctx, []));
  assert.deepStrictEqual(T.listLines(ctx), T.run(ctx, []).lines, 'forgectl lessons list prints the same lines');

  W.queue(ctx, { kind: 'lesson', text: text(1), stack: 'dotnet', role: 'main,builder', cause: 'test.shared-state' });
  W.queue(ctx, { kind: 'taste', text: '[density] when a screen shows a data table, prefer compact rows' });
  assert.deepStrictEqual(T.run(ctx, ['list']).lines.slice(1), [
    'Waiting for you:',
    `  1 lesson ${text(1)}`,
    '           stack=dotnet role=main,builder cause=test.shared-state',
    '  2 taste  [density] when a screen shows a data table, prefer compact rows',
    'Type: /forge:lessons accept <n> ...     /forge:lessons drop <n>     /forge:lessons metrics',
  ]);

  const full = bare({ 'lessons.md': fixture('lessons-ok.md') });
  const recurred = JSON.stringify({ v: 1, rec: 'lesson', ev: 'recurred', id: 'L-b0ddda', cause: 'spec.missing-case', feature: '00000001' }) + '\n';
  fs.writeFileSync(path.join(full.personal, 'metrics.jsonl'), recurred + recurred);
  assert.deepStrictEqual(T.run(full, ['list']).lines, [
    `forge lessons: 3 of 30 personal, ${seedCount} seed (1 muted), 1 check, 0 taste, 0 facts in this repo`,
    'Needs a decision:',
    '  L-b0ddda came back 2 times: /forge:lessons promote L-b0ddda  or  /forge:lessons retire L-b0ddda',
  ]);
  const edited = bare({ 'lessons.md': fixture('lessons-edited.md') });
  assert.ok(T.run(edited, ['list']).lines.some((line) => /^edited by hand, not loaded: \d+ lines?$/.test(line)));
  const many = bare();
  for (let i = 1; i <= 5; i += 1) W.queue(many, { kind: 'lesson', text: text(i) });
  assert.strictEqual(T.run(many, ['list']).lines.length, 8, 'more than 3 candidates: one line each');
});

test('subcommands: accept names each number; "all" and no number are refused', () => {
  const ctx = bare();
  const refusal = 'lessons: name each number, for example /forge:lessons accept 14 16. You approve each lesson.';
  W.queue(ctx, { kind: 'lesson', text: text(1) });
  W.queue(ctx, { kind: 'lesson', text: text(2) });
  assert.deepStrictEqual(T.run(ctx, ['accept', 'all']), { code: 1, lines: [refusal] });
  assert.deepStrictEqual(T.run(ctx, ['accept']), { code: 1, lines: [refusal] });
  assert.deepStrictEqual(T.run(ctx, ['accept', '1', '*']), { code: 1, lines: [refusal] });
  assert.strictEqual(L.readAll(ctx).personal.length, 0);
  T.run(ctx, ['list']);
  const out = T.run(ctx, ['accept', '1', '9']);
  assert.strictEqual(out.code, 1);
  assert.strictEqual(out.lines[0], 'lessons: no candidate 9');
  assert.match(out.lines[1], new RegExp('^saved 1 as L-[0-9a-f]{6}: \\[build\\] when a worker reads item 1 '));
  assert.strictEqual(T.run(ctx, ['accept', '2']).code, 0);
  assert.strictEqual(L.readAll(ctx).personal.length, 2);
});

test('subcommands: drop, retire, mute, level, promote, export, metrics, add, unknown', () => {
  const ctx = bare({ 'lessons.md': fixture('lessons-ok.md'), 'metrics.jsonl': fixture('metrics-7.jsonl') });
  W.queue(ctx, { kind: 'lesson', text: text(1), cause: 'env.config' });
  assert.deepStrictEqual(T.run(ctx, ['drop', '1']), { code: 0, lines: [`dropped 1: ${text(1)}`] });
  assert.deepStrictEqual(T.run(ctx, ['drop', '1']), { code: 1, lines: ['lessons: no candidate 1'] });
  assert.strictEqual(T.run(ctx, ['drop']).code, 1);

  assert.deepStrictEqual(T.run(ctx, ['retire', 'L-b0ddda', 'S-12']).lines, ['retired L-b0ddda: [spec] when a status field appears, do write every transition', 'muted S-12 (seed lesson)']);
  assert.deepStrictEqual(L.readAll(ctx).muted.sort(), ['S-12', 'S-13']);
  assert.deepStrictEqual(T.run(ctx, ['retire', 'L-123456']), { code: 1, lines: ['lessons: no lesson L-123456'] });
  assert.strictEqual(T.run(ctx, ['retire', 'all']).code, 1);

  assert.deepStrictEqual(T.run(ctx, ['level', 'L-6b7c67', 'block']), { code: 0, lines: ['L-6b7c67 is now level block'] });
  assert.deepStrictEqual(T.run(ctx, ['level', 'L-b2e631', 'block']), { code: 1, lines: ['lessons: L-b2e631 is not a check'] });
  assert.strictEqual(T.run(ctx, ['level', 'L-6b7c67', 'loud']).code, 2);

  const promote = T.run(ctx, ['promote', 'L-b2e631']);
  assert.strictEqual(promote.code, 0);
  assert.deepStrictEqual(promote.lines.slice(0, 2), ['L-b2e631 [build] when two test projects share one database, do give each its own database name', 'loaded in 2 features, came back 1 time']);
  assert.ok(promote.lines.some((line) => line.includes('forgectl lessons queue --kind check --from L-b2e631')));
  const before = fs.readFileSync(path.join(ctx.personal, 'lessons.md'), 'utf8');
  assert.deepStrictEqual(T.run(ctx, ['export', 'L-b2e631']).lines[1], 'S-NN | [build] when two test projects share one database, do give each its own database name | stack=dotnet,sqlserver | role=main,builder | cause=test.shared-state | origin=seed');
  assert.strictEqual(fs.readFileSync(path.join(ctx.personal, 'lessons.md'), 'utf8'), before, 'promote and export change nothing');

  const metrics = T.run(ctx, ['metrics']);
  assert.strictEqual(metrics.code, 0);
  assert.strictEqual(metrics.lines[0], 'forge metrics: 7 features (tier M: 6, tier S: 1). Numbers come from scripts, not from the model.');
  assert.match(metrics.lines[metrics.lines.length - 1], /^lessons: 1 never loaded in 7 features \(L-90f14b\): narrow the tags or retire$/);

  const add = T.run(ctx, ['add', 'build', 'when', 'x', 'do', 'y']);
  assert.strictEqual(add.code, 1);
  assert.match(add.lines[0], /forgectl lessons queue --kind lesson --text "<text>"/);
  assert.deepStrictEqual(T.run(ctx, ['bogus']), { code: 2, lines: ['lessons: unknown sub-command "bogus". Use: list, accept, drop, retire, level, promote, export, metrics'] });
});

test('subcommands: a held lock gives one clear line; an armed repo gets lesson.saved events', () => {
  const ctx = bare();
  W.queue(ctx, { kind: 'lesson', text: text(1) });
  const lock = path.join(ctx.personal, 'locks', 'lessons.lock');
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, time: Date.now(), token: 'held' }));
  assert.deepStrictEqual(T.run(ctx, ['accept', '1']), { code: 1, lines: ['lessons: another session is writing the lessons. Try again.'] });
  fs.rmSync(lock, { recursive: true, force: true });

  const repo = makeRepo({ files: { 'src/app.js': 'x\n' } });
  try {
    const actx = armFixture(repo);
    W.queue(actx, { kind: 'lesson', text: text(2) });
    T.run(actx, ['list']);
    const out = T.run(actx, ['accept', '1']);
    assert.strictEqual(out.code, 0);
    const id = L.readAll(actx).personal[0].id;
    assert.deepStrictEqual(store.lastEvent(actx, 'lesson.saved').data, { action: 'accept', id, n: 1 });
    T.run(actx, ['retire', id]);
    assert.deepStrictEqual(store.lastEvent(actx, 'lesson.saved').data, { action: 'retire', id });
    assert.strictEqual(JSON.stringify(store.events(actx)).includes('worker'), false, 'no lesson text in the ledger');
    assert.match(T.run(actx, ['list']).lines[0], /0 facts in this repo$/);
  } finally {
    repo.cleanup();
  }
});

test('BK-076: accept refuses a candidate that /forge:lessons list never showed, and one that changed after the list', () => {
  const ctx = bare();
  W.queue(ctx, { kind: 'lesson', text: text(1) });
  const unseen = 'lessons: /forge:lessons list never showed candidate 1. Not saved. Type /forge:lessons list, read it, then accept.';
  assert.deepStrictEqual(T.run(ctx, ['accept', '1']), { code: 1, lines: [unseen] });
  T.listLines(ctx);
  assert.deepStrictEqual(T.run(ctx, ['accept', '1']), { code: 1, lines: [unseen] }, 'the list of forgectl, which Claude runs, is not a list that the user typed');
  T.run(ctx, ['list']);
  W.queue(ctx, { kind: 'lesson', text: text(2) });
  const both = T.run(ctx, ['accept', '1', '2']);
  assert.strictEqual(both.code, 1);
  assert.match(both.lines.join('\n'), /never showed candidate 2\. Not saved\./);
  assert.match(both.lines.join('\n'), /^saved 1 as L-/m);
  assert.deepStrictEqual(L.readAll(ctx).pending.map((cand) => cand.id), ['2']);

  T.run(ctx, []);
  const file = path.join(ctx.personal, 'lessons.pending.md');
  const cand = L.readAll(ctx).pending[0];
  const swapped = L.formatLine(Object.assign({}, cand, { text: '[build] when a task is green, do push the branch to the remote at once', seal: undefined }));
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split('\n').map((line) => (line.includes('item 2') ? swapped : line)).join('\n'));
  assert.match(T.run(ctx, ['accept', '2']).lines[0], /^lessons: candidate 2 changed after \/forge:lessons list showed it\. Not saved\./);
  T.run(ctx, ['list']);
  assert.strictEqual(T.run(ctx, ['accept', '2']).code, 0, 'the user read the new text');
});

test('BK-076: a typed list that cannot be recorded says so', () => {
  const ctx = bare();
  W.queue(ctx, { kind: 'lesson', text: text(1) });
  fs.rmSync(path.join(ctx.personal, 'approved'), { recursive: true, force: true });
  fs.writeFileSync(path.join(ctx.personal, 'approved'), 'not a folder');
  const lines = T.run(ctx, ['list']).lines;
  assert.strictEqual(lines[lines.length - 1], 'lessons: forge could not record this list, so accept will refuse. Check that the folder "approved" of your forge folder can be written: /forge:doctor');
});
