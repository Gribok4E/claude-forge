'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { makeRepo } = require('./helpers/repo');
const { armFixture } = require('./helpers/store');
const taste = require('../scripts/lib/ui-taste');

function world(t) {
  const repo = makeRepo();
  t.after(() => repo.cleanup());
  const ctx = armFixture(repo, { feature: 'inv', ui: true });
  const imported = (items) => ctx.append('ui.feedback-imported', { round: 1, comments: items.length, must: 0, via: 'page', taste: items });
  return { repo, ctx, imported };
}

const COMPACT = { axis: 'density', scope: 'table', prefer: 'the compact row height', always: false };

test('ui-taste: 2 occurrences', (t) => {
  const w = world(t);
  w.imported([COMPACT]);
  assert.deepStrictEqual(taste.candidates(w.ctx), [], 'one occurrence is not enough');
  w.imported([COMPACT]);
  assert.deepStrictEqual(taste.candidates(w.ctx), [{ text: '[density] when a table is shown, prefer the compact row height', scope: 'table', axis: 'density', occurrences: 2, rule: null }]);
});

test('ui-taste: word "always"', (t) => {
  const w = world(t);
  w.imported([{ axis: 'shape', scope: 'all', prefer: 'small corner radius', always: true }]);
  const found = taste.candidates(w.ctx);
  assert.strictEqual(found.length, 1);
  assert.strictEqual(found[0].text, '[shape] when any screen, prefer small corner radius');
  assert.strictEqual(found[0].occurrences, 1);
});

test('ui-taste: one-off dropped, bad axis dropped, private text dropped, length cap', (t) => {
  const w = world(t);
  w.imported([
    { axis: 'tone', scope: 'error', prefer: 'short sentences', always: false },
    { axis: 'speed', scope: 'all', prefer: 'fast', always: true },
    { axis: 'tone', scope: 'email', prefer: 'write to jo@example.com', always: true },
  ]);
  assert.deepStrictEqual(taste.candidates(w.ctx), []);
  w.imported([{ axis: 'colour', scope: 's'.repeat(90), prefer: 'x'.repeat(200), always: true }]);
  const long = taste.candidates(w.ctx);
  assert.strictEqual(long.length, 1);
  assert.ok(long[0].text.length <= 160, 'scope and value are cut, the line stays under 160 characters');
});

test('ui-taste: look picks with axes count per axis', (t) => {
  const w = world(t);
  w.ctx.append('ui.look-picked', { look: 'b', mix: {}, tweaks: 0, round: 1, axes: { hue: 'teal', density: 'compact', shell: 'side' } });
  w.ctx.append('ui.look-picked', { look: 'b', mix: {}, tweaks: 0, round: 2, axes: { hue: 'teal', density: 'comfortable' } });
  assert.deepStrictEqual(taste.candidates(w.ctx).map((item) => item.text), ['[colour] when any screen, prefer hue teal']);
});

test('ui-taste: queue sends kind taste to the lessons writer', (t) => {
  const w = world(t);
  w.imported([COMPACT, COMPACT]);
  const sent = [];
  w.ctx.uiDeps = { 'lesson-write': { queue(ctx, cand) { sent.push(cand); return { ok: true, n: 1 }; } } };
  assert.strictEqual(taste.queue(w.ctx), 1);
  assert.deepStrictEqual(sent, [{ kind: 'taste', text: '[density] when a table is shown, prefer the compact row height', scope: 'table' }]);
  w.ctx.uiDeps = { 'lesson-write': { queue() { return { ok: false, errors: [], refusal: 'exists' }; } } };
  assert.strictEqual(taste.queue(w.ctx), 0);
  w.ctx.uiDeps = { 'lesson-write': { queue() { throw new Error('locked'); } } };
  assert.strictEqual(taste.queue(w.ctx), 0, 'a failing writer never throws here');
  w.ctx.uiDeps = { 'lesson-write': null };
  assert.strictEqual(taste.queue(w.ctx), 0);
});

test('ui-taste: the real lessons writer of area 08 takes a taste candidate once', (t) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const w = world(t);
  w.imported([COMPACT, COMPACT]);
  assert.strictEqual(w.ctx.uiDeps, undefined, 'no stub');
  assert.strictEqual(taste.queue(w.ctx), 1);
  const pending = fs.readFileSync(path.join(w.ctx.personal, 'lessons.pending.md'), 'utf8');
  assert.match(pending, /\[density\] when a table is shown, prefer the compact row height/);
  assert.match(pending, /taste/);
  assert.strictEqual(taste.queue(w.ctx), 0, 'the same text is refused the second time and nothing throws');
});
