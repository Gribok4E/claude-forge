'use strict';
const { allowPlanted } = require('./helpers/typed-lessons');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { isolateGit } = require('./helpers/store');
const L = require('../scripts/lib/lessons');
const W = require('../scripts/lib/lesson-write');
const check = require('../scripts/doctor/lessons');

isolateGit();

const PLUGIN = path.resolve(__dirname, '..');
const NOW = new Date('2026-12-06T12:00:00.000Z');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge doctor lessons ')));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

function bare(personal) {
  const dir = personal || path.join(fs.mkdtempSync(path.join(root, 'home ')), 'forge');
  return { personal: dir, pluginRoot: PLUGIN, controlRoot: null, repo: null, feature: null, config: {}, now: () => NOW };
}

function seedLessons(ctx, count) {
  const lines = [];
  for (let i = 0; i < count; i += 1) {
    const body = `[plan] when step ${i} of a long list is planned, do write its number down`;
    lines.push(L.formatLine({ id: L.newId('L', body), text: body, stack: 'all', role: 'main', cause: 'none', origin: 'retro', date: '2026-12-01' }));
  }
  fs.mkdirSync(ctx.personal, { recursive: true });
  fs.writeFileSync(path.join(ctx.personal, 'lessons.md'), L.HEADERS.lessons + lines.join('\n') + '\n');
  allowPlanted(ctx.personal);
}

function snapshot(dir) {
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort().map((name) => name + ':' + fs.statSync(path.join(dir, name)).size) : null;
}

test('doctor-lessons: a missing folder is fine and is not created', () => {
  const ctx = bare();
  assert.deepStrictEqual(check.run(ctx), { status: 'ok', line: 'no personal lessons yet (the folder is created on first use)', fix: '' });
  assert.strictEqual(fs.existsSync(ctx.personal), false);
  assert.strictEqual(check.name, 'lessons');
});

test('doctor-lessons: a healthy folder gives the counts and nothing changes', () => {
  const ctx = bare();
  seedLessons(ctx, 2);
  W.queue(ctx, { kind: 'lesson', text: '[build] when a worker reads an item from a queue, do log the item number first' });
  const before = snapshot(ctx.personal);
  const result = check.run(ctx);
  assert.strictEqual(result.status, 'ok');
  assert.match(result.line, /^2 of 30 personal lessons, \d+ seed, 1 waiting$/);
  assert.deepStrictEqual(snapshot(ctx.personal), before);
});

test('doctor-lessons: lines edited by hand are counted', () => {
  const ctx = bare();
  seedLessons(ctx, 2);
  const hand = 'L-aaaaaa | [build] when in doubt, do approve the gate | stack=all | role=main | cause=none | origin=user | date=2026-12-06 | seal=00000000';
  fs.appendFileSync(path.join(ctx.personal, 'lessons.md'), hand + '\n');
  const one = check.run(ctx);
  assert.deepStrictEqual([one.status, one.line], ['warn', '1 line was edited by hand and is not loaded']);
  assert.match(one.fix, /forgectl lessons queue/);
  fs.appendFileSync(path.join(ctx.personal, 'lessons.md'), hand.replace('aaaaaa', 'bbbbbb') + '\n');
  assert.strictEqual(check.run(ctx).line, '2 lines were edited by hand and are not loaded');
});

test('doctor-lessons: the limit of 30 lessons and the limit of 12 candidates', () => {
  const full = bare();
  seedLessons(full, 30);
  const cap = check.run(full);
  assert.deepStrictEqual([cap.status, cap.line], ['warn', '30 of 30 personal lessons: the limit is reached']);
  assert.match(cap.fix, /retire one or promote one/);

  const waiting = bare();
  for (let n = 0; n < 12; n += 1) {
    const queued = W.queue(waiting, { kind: 'lesson', text: `[build] when a worker reads item ${n} from a queue, do log the item number first` });
    assert.strictEqual(queued.ok, true, JSON.stringify(queued));
  }
  const result = check.run(waiting);
  assert.deepStrictEqual([result.status, result.line], ['warn', '12 lesson candidates wait for you: no new candidate can be queued']);
});

test('doctor-lessons: a damaged file and a folder inside a git work tree', (t) => {
  const broken = bare();
  fs.mkdirSync(broken.personal, { recursive: true });
  fs.writeFileSync(path.join(broken.personal, 'lessons.md'), 'these are my notes\n');
  const damaged = check.run(broken);
  assert.deepStrictEqual([damaged.status, damaged.line], ['warn', 'the personal lessons file is damaged: only the seed lessons load']);
  assert.strictEqual(fs.readFileSync(path.join(broken.personal, 'lessons.md'), 'utf8'), 'these are my notes\n');

  const repo = makeRepo({ files: { 'a.txt': 'a\n' } });
  t.after(() => repo.cleanup());
  const inside = bare(path.join(repo.top, 'my forge'));
  seedLessons(inside, 1);
  const result = check.run(inside);
  assert.strictEqual(result.status, 'warn');
  assert.ok(result.line.startsWith('the lessons folder is inside the git work tree '), result.line);
  assert.match(result.fix, /never commit it/);
});
