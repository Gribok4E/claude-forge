'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const config = require('../scripts/lib/config');

let dir;
let n = 0;
test.before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge config ')); });
test.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
const ctxOf = (origin) => ({ origin, personal: path.join(dir, 'personal ' + (n += 1)), config: {} });
const fileOf = (ctx) => path.join(ctx.personal, 'config.json');
const DEFAULTS = { v: 1, selfApprove: false, roles: {}, answers: {}, jit: false, maxParallel: 4, models: {}, personalChecks: [] };

test('load: defaults when the file is missing; the folder is not made by a read', () => {
  const ctx = ctxOf('cli');
  assert.deepStrictEqual(config.load(ctx.personal), DEFAULTS);
  assert.strictEqual(config.get(ctx, 'selfApprove'), false);
  assert.strictEqual(config.get(ctx, 'answers.localCommits'), undefined);
  assert.strictEqual(fs.existsSync(ctx.personal), false);
});

test('set selfApprove or roles with origin cli or hook throws ETYPED and writes nothing', () => {
  for (const origin of ['cli', 'hook', undefined]) {
    const ctx = ctxOf(origin);
    assert.throws(() => config.set(ctx, 'selfApprove', true), { code: 'ETYPED' });
    assert.throws(() => config.set(ctx, 'roles.reviewer', 'my-reviewer'), { code: 'ETYPED' });
    assert.throws(() => config.set(ctx, 'roles', { reviewer: 'x' }), { code: 'ETYPED' });
    assert.strictEqual(fs.existsSync(fileOf(ctx)), false);
  }
});

test('a typed command sets selfApprove and roles', () => {
  for (const origin of ['typed', 'test']) {
    const ctx = ctxOf(origin);
    config.set(ctx, 'selfApprove', true);
    config.set(ctx, 'roles.reviewer', 'my-reviewer');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(fileOf(ctx), 'utf8')), { v: 1, roles: { reviewer: 'my-reviewer' } });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(ctx.personal, 'approved', 'config.json'), 'utf8')), { v: 1, selfApprove: true });
    assert.strictEqual(config.get(ctx, 'roles.reviewer'), 'my-reviewer');
    assert.strictEqual(ctx.config.selfApprove, true);
    assert.strictEqual(config.load(ctx.personal).selfApprove, true);
    assert.deepStrictEqual(fs.readdirSync(ctx.personal).sort(), ['approved', 'config.json', 'locks']);
    assert.deepStrictEqual(fs.readdirSync(path.join(ctx.personal, 'locks')), []);
  }
});

test('any script may set an answer; key and value are checked', () => {
  const ctx = ctxOf('cli');
  assert.strictEqual(config.set(ctx, 'answers.localCommits', 'yes'), 'yes');
  config.set(ctx, 'answers.testProjectWhenMissing', 'ask');
  assert.deepStrictEqual(config.get(ctx, 'answers'), { localCommits: 'yes', testProjectWhenMissing: 'ask' });
  assert.throws(() => config.set(ctx, 'answers.bad-key', 'x'), { code: 'EKEY' });
  assert.throws(() => config.set(ctx, 'answers.9x', 'x'), { code: 'EKEY' });
  assert.throws(() => config.set(ctx, 'answers.a.b', 'x'), { code: 'EKEY' });
  assert.throws(() => config.set(ctx, 'other', 'x'), { code: 'EKEY' });
  assert.throws(() => config.get(ctx, 'other'), { code: 'EKEY' });
  assert.throws(() => config.set(ctx, 'answers.long', 'x'.repeat(201)), { code: 'EVALUE' });
  assert.throws(() => config.set(ctx, 'answers.num', 5), { code: 'EVALUE' });
  assert.strictEqual(config.set(ctx, 'answers.max', 'x'.repeat(200)).length, 200);
  const typed = Object.assign(ctxOf('typed'));
  assert.throws(() => config.set(typed, 'selfApprove', 'yes'), { code: 'EVALUE' });
  assert.throws(() => config.set(typed, 'roles.reviewer', ''), { code: 'EVALUE' });
});

test('unknown keys survive a rewrite', () => {
  const ctx = ctxOf('cli');
  fs.mkdirSync(ctx.personal, { recursive: true });
  fs.writeFileSync(fileOf(ctx), '\uFEFF{\r\n "v": 1, "future": { "x": [1, 2] }, "roles": { "reviewer": "r" }, "answers": { "a": "1" }\r\n}\r\n');
  config.set(ctx, 'answers.b', '2');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(fileOf(ctx), 'utf8')), { v: 1, future: { x: [1, 2] }, roles: { reviewer: 'r' }, answers: { a: '1', b: '2' } });
  assert.deepStrictEqual(config.load(ctx.personal).future, { x: [1, 2] });
});

test('a broken file gives the defaults and an error text; set does not overwrite it', () => {
  const ctx = ctxOf('typed');
  fs.mkdirSync(ctx.personal, { recursive: true });
  fs.writeFileSync(fileOf(ctx), '{ "selfApprove": true, ');
  assert.deepStrictEqual(config.load(ctx.personal), DEFAULTS);
  const info = config.loadInfo(ctx.personal);
  assert.match(info.error, /config\.json cannot be parsed/);
  assert.throws(() => config.set(ctx, 'roles.reviewer', 'x'), { code: 'EDAMAGED' });
  assert.strictEqual(fs.readFileSync(fileOf(ctx), 'utf8'), '{ "selfApprove": true, ');
  fs.writeFileSync(fileOf(ctx), '[1]');
  assert.ok(config.loadInfo(ctx.personal).error);
});

test('wrong types in the file fall back to the defaults', () => {
  const ctx = ctxOf('cli');
  fs.mkdirSync(ctx.personal, { recursive: true });
  fs.writeFileSync(fileOf(ctx), '{ "selfApprove": "yes", "roles": [], "answers": null }');
  assert.deepStrictEqual(config.load(ctx.personal), DEFAULTS);
});

test('jit, maxParallel, models and personalChecks: any script may set them; values are checked', () => {
  const ctx = ctxOf('cli');
  assert.deepStrictEqual([config.get(ctx, 'jit'), config.get(ctx, 'maxParallel'), config.get(ctx, 'models'), config.get(ctx, 'personalChecks')], [false, 4, {}, []]);
  config.set(ctx, 'jit', true);
  config.set(ctx, 'maxParallel', 16);
  config.set(ctx, 'models.designer', 'model-a');
  config.set(ctx, 'models.uiReviewer', 'model-b');
  config.set(ctx, 'personalChecks', ['cs-no-line-comments', 'no-comments-in-yml']);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(fileOf(ctx), 'utf8')), {
    v: 1, jit: true, maxParallel: 16, models: { designer: 'model-a', uiReviewer: 'model-b' }, personalChecks: ['cs-no-line-comments', 'no-comments-in-yml'],
  });
  assert.strictEqual(config.get(ctx, 'models.designer'), 'model-a');
  assert.strictEqual(ctx.config.jit, true);
  assert.strictEqual(ctx.config.selfApprove, false, 'none of these keys loosens');
  config.set(ctx, 'models', { designer: 'model-c' });
  assert.deepStrictEqual(config.get(ctx, 'models'), { designer: 'model-c' });
  for (const [key, value] of [
    ['jit', 'yes'], ['maxParallel', 0], ['maxParallel', 17], ['maxParallel', 2.5], ['maxParallel', '4'],
    ['models.designer', ''], ['models.designer', 7], ['models', ['x']], ['models', { designer: 5 }],
    ['personalChecks', 'one'], ['personalChecks', ['Bad Name']], ['personalChecks', [5]], ['personalChecks', Array(51).fill('a')],
  ]) {
    assert.throws(() => config.set(ctx, key, value), { code: 'EVALUE' }, `${key} = ${JSON.stringify(value)}`);
  }
  for (const key of ['jit.x', 'maxParallel.x', 'personalChecks.x', 'models.bad key', 'models.a.b']) {
    assert.throws(() => config.set(ctx, key, 'x'), { code: 'EKEY' }, key);
  }
  assert.strictEqual(config.get(ctx, 'maxParallel'), 16, 'a refused value changes nothing');
});

test('wrong types of the new keys in the file fall back to the defaults', () => {
  const ctx = ctxOf('cli');
  fs.mkdirSync(ctx.personal, { recursive: true });
  fs.writeFileSync(fileOf(ctx), JSON.stringify({ v: 1, jit: 'on', maxParallel: 99, models: 'big', personalChecks: ['ok-name', 7] }));
  const loaded = config.load(ctx.personal);
  assert.deepStrictEqual([loaded.jit, loaded.maxParallel, loaded.models, loaded.personalChecks], [false, 4, {}, ['ok-name']]);
});

test('selfApprove in config.json of the personal folder is ignored: only the protected folder counts', () => {
  const ctx = ctxOf('cli');
  fs.mkdirSync(ctx.personal, { recursive: true });
  fs.writeFileSync(fileOf(ctx), JSON.stringify({ v: 1, selfApprove: true }));
  assert.strictEqual(config.load(ctx.personal).selfApprove, false);
  fs.mkdirSync(path.join(ctx.personal, 'approved'), { recursive: true });
  fs.writeFileSync(path.join(ctx.personal, 'approved', 'config.json'), JSON.stringify({ v: 1, selfApprove: 'true' }));
  assert.strictEqual(config.load(ctx.personal).selfApprove, false);
  fs.writeFileSync(path.join(ctx.personal, 'approved', 'config.json'), JSON.stringify({ v: 1, selfApprove: true }));
  assert.strictEqual(config.load(ctx.personal).selfApprove, true);
});
