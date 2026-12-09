'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { isolateGit } = require('./helpers/store');
const card = require('../scripts/lib/card');
const subjects = require('../scripts/cards/subjects');
const { makeWorld } = require('./fixtures/04-design-plan-tiers/world');

isolateGit();

const worlds = [];
test.after(() => worlds.forEach((world) => world.repo.cleanup()));

function world() {
  const made = makeWorld();
  worlds.push(made);
  return made;
}

const LONG = 'docs(20261209-ordertotal-with-bulk-discount): plan and design of the order total';

test('cards/subjects: no line while every subject since the base fits in 72 characters', () => {
  const w = world();
  w.repo.commit('docs: plan');
  w.ctx.reload();
  assert.deepStrictEqual([subjects.name, subjects.status(w.ctx), subjects.next(w.ctx), subjects.status({ feature: null })], ['subjects', [], [], []]);
});

test('cards/subjects: a subject over 72 characters gives an early warning in status and next', () => {
  const w = world();
  assert.ok(LONG.length > 72);
  w.repo.commit('docs: plan');
  w.repo.commit(LONG);
  w.repo.commit(LONG + ' again');
  w.ctx.reload();
  const found = subjects.longSubjects(w.ctx);
  assert.deepStrictEqual(found.map((row) => row.subject), [LONG + ' again', LONG]);
  const head = `subjects: ${found[0].sha} "${LONG.slice(0, 40)}..." is longer than 72 characters and 1 more. The finish gate refuses it.`;
  assert.deepStrictEqual(subjects.status(w.ctx), [head]);
  const next = subjects.next(w.ctx);
  assert.strictEqual(next[0], head);
  assert.match(next[1], /^Tell the user now: .*at most 72 characters/);
  assert.ok(card.statusLines(w.ctx, { all: true }).includes(head), 'forgectl status shows the warning');
  assert.ok(card.nextLines(w.ctx).includes(head), 'forgectl next shows the warning');
});

test('cards/subjects: a commit before the base does not count; no base gives no line', () => {
  const w = world();
  const head = w.repo.commit(LONG);
  w.ctx.reload();
  assert.strictEqual(subjects.longSubjects(w.ctx).length, 1);
  w.ctx.feature.control.base = { ref: null, sha: head };
  assert.deepStrictEqual(subjects.status(w.ctx), []);
  w.ctx.feature.control.base = { ref: null, sha: null };
  assert.deepStrictEqual(subjects.status(w.ctx), []);
});

test('guides: the docs commit subjects never hold the feature or program name', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = path.join(__dirname, '..', 'guides');
  for (const name of fs.readdirSync(dir).filter((file) => file.endsWith('.md'))) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.doesNotMatch(text, /commit -m "\w+\(</, name);
  }
});
