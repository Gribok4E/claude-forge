'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const lessons = require('../scripts/lib/lessons');
const lint = require('../scripts/lib/lesson-lint');

const SEED_FILE = path.resolve(__dirname, '..', 'lessons', 'seed.md');
const text = fs.readFileSync(SEED_FILE, 'utf8');
const seed = lessons.parseFile(text, 'seed');

test('seed-parses: every seed line parses, IDs are unique and have the form S-nn, 12 to 24 lessons', () => {
  assert.deepStrictEqual(seed.bad, []);
  assert.deepStrictEqual(seed.unsealed, []);
  assert.ok(seed.lessons.length >= 12 && seed.lessons.length <= 24, 'count ' + seed.lessons.length);
  assert.strictEqual(new Set(seed.lessons.map((l) => l.id)).size, seed.lessons.length);
  for (const l of seed.lessons) {
    assert.match(l.id, /^S-\d\d$/);
    assert.strictEqual(l.origin, 'seed', l.id);
    assert.match(l.date, /^\d{4}-\d{2}-\d{2}$/, l.id);
    assert.strictEqual(l.seal, undefined, l.id);
    assert.strictEqual(l.state, undefined, l.id);
  }
  assert.ok(text.includes(lessons.MARKERS.seed));
  assert.ok(!/[^\x0A\x20-\x7E]/.test(text), 'the seed file is plain ASCII with LF line ends');
});

test('seed-parses: the text of two seed lessons is never the same', () => {
  const texts = seed.lessons.map((l) => lessons.norm(l.text));
  assert.strictEqual(new Set(texts).size, texts.length);
});

test('seed-passes-lint: every seed lesson passes the text lint and the tag lint; length <= 220', () => {
  for (const l of seed.lessons) {
    const errors = lint.lint(l.text, 'lesson', { terms: [] }).concat(lint.lintMeta(l));
    assert.deepStrictEqual(errors, [], l.id + ': ' + JSON.stringify(errors));
    assert.ok(l.text.length <= lessons.MAX_TEXT, l.id + ' length ' + l.text.length);
  }
});

test('seed-passes-lint: a seed line with a seal, a personal ID or a bad form is refused by the parser', () => {
  const good = seed.lessons[0];
  const sealed = lessons.formatLine(good);
  assert.strictEqual(lessons.parseFile(sealed, 'seed').bad.length, 1, 'a seed line has no seal');
  const personal = lessons.formatLine(Object.assign({}, good, { id: 'L-0a1b2c' }), { seal: false });
  assert.strictEqual(lessons.parseFile(personal, 'seed').bad.length, 1);
  assert.strictEqual(lessons.parseFile('S-1 | [build] when a, do b | origin=seed', 'seed').bad.length, 1);
});

test('seed: every phase with a guide has a seed lesson that the main thread gets', () => {
  const all = { personal: [], seed: seed.lessons, muted: [] };
  for (const phase of ['intake', 'discover', 'spec', 'design', 'plan', 'build', 'fix']) {
    assert.ok(lessons.matchIn(all, { phase, role: 'main', max: 20 }).ids.length > 0, phase);
  }
  const builder = lessons.matchIn(all, { phase: 'build', role: 'builder', max: 20 });
  assert.ok(builder.ids.includes('S-17'));
  assert.ok(!lessons.matchIn(all, { phase: 'build', role: 'main', max: 20 }).ids.includes('S-17'));
});
