'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { isolateGit, ctxFor } = require('./helpers/store');
const store = require('../scripts/lib/store');
const gate = require('../scripts/gates/spec');
const mutations = require('./fixtures/03-intake-discover-spec/mutations');
const { makeWorld } = require('./fixtures/03-intake-discover-spec/world');

isolateGit();

const SPEC = `docs/${mutations.FEATURE}/spec.md`;
const worlds = [];
test.after(() => worlds.forEach((world) => world.repo.cleanup()));

function world(options) {
  const made = makeWorld(options);
  worlds.push(made);
  return made;
}

function checked(w) {
  const ctx = ctxFor(w.repo);
  store.append(ctx, 'playback.confirmed', { decisionsHash: 'sha256:00', tier: ctx.feature.control.tier, shape: null });
  for (const role of ['spec-checker', 'attacker']) store.append(ctx, 'agent.stopped', { role, task: null, status: 'done', blocked: false });
  return w;
}

test('BK-100: the values to check keep the spaces of a code span and show the whole result', () => {
  const w = checked(world());
  const row = '| BR-014.2 | Voided | yes | exported, status "Voided" | edge |';
  const longRow = '| BR-014.2 | `"  --Voided,  now--  "` | yes | `"  --Voided,  now--  "` gives `"voided-now"` and the status "Voided" | edge |';
  w.repo.write(SPEC, w.repo.read(SPEC).replace(row, longRow));
  const extra = gate.summary(ctxFor(w.repo)).extra;
  const line = extra.find((item) => item.startsWith('Please check these values: BR-014.2 '));
  assert.ok(line, extra.join('\n'));
  assert.ok(line.includes('`"  --Voided,  now--  "`'), line);
  assert.ok(line.endsWith('-> `"  --Voided,  now--  "` gives `"voided-now"` and the status "Voided"'), line);
  assert.ok(extra.some((item) => item.startsWith('Please check also: BR-014.3 ')), extra.join('\n'));
});

test('BK-101: a checker finding that Claude closed with a note is listed under Weakened; an older one before the approval is not', () => {
  const w = checked(world());
  const ctx = ctxFor(w.repo);
  store.append(ctx, 'note.added', { text: 'closed old finding AC-001.1: before approval' });
  store.append(ctx, 'gate.approved', { gate: 'spec' });
  store.append(ctx, 'note.added', { text: 'closed spec-checker blocker AC-002.1/AC-002.2: fixed per D-002' });
  store.append(ctx, 'note.added', { text: 'the user prefers CSV' });
  const weakened = gate.summary(ctxFor(w.repo)).weakened;
  assert.deepStrictEqual(weakened, ['checker finding closed by Claude, not asked: spec-checker blocker AC-002.1/AC-002.2: fixed per D-002']);
});

test('BK-110: lint all runs the rules lint of the gate: 20 abuse rows are red', () => {
  const { runCommand } = require('./fixtures/03-intake-discover-spec/world');
  const w = checked(world());
  const extra = Array.from({ length: 16 }, (_, i) => `| AB-${String(i + 5).padStart(3, '0')} | enumeration | insider | Export number ${i + 5}. | R-005 |`).join('\n');
  const last = '| AB-004 | state-skip | user | n/a (the export changes no invoice state) | n/a |';
  w.repo.write(SPEC, w.repo.read(SPEC).replace(last, `${last}\n${extra}`));
  const run = runCommand(w, 'lint', ['all']);
  assert.strictEqual(run.code, 1, run.lines.join('\n'));
  assert.match(run.lines[0], /^lint all: FAIL .*, rules FAIL$/);
  assert.ok(run.lines.some((line) => /20 rows; the limit is 16/.test(line)), run.lines.join('\n'));
});

test('a finding closed with an answer of the user after the checkers names the answer; a default or an older answer stays "not asked"', () => {
  const w = checked(world());
  const file = SPEC.replace('spec.md', 'decisions.md');
  const row = (id, origin, picked) => `- ${id} risk decided 2026-12-16 ${origin}\n  Q: Are these findings outside the product? A: yes, close them. Rejected: keep one.\n  picked: ${picked}; rec: none; basis: none; check: n/a; carrier: no effect (closed findings)\n`;
  w.repo.write(file, w.repo.read(file).trimEnd() + '\n' + row('D-101', 'gate-spec', 'other') + row('D-102', 'attacker', 'default') + row('D-103', 'round-1', 'other'));
  const ctx = ctxFor(w.repo);
  for (const text of ['closed note risk AB-012: kg as grams, user closed it in D-101', 'closed note gap AB-011: D-101 and D-102', 'closed note gap AB-013: D-103', 'closed note gap AB-014: D-199']) store.append(ctx, 'note.added', { text });
  const decisions = require('../scripts/lib/decisions');
  const said = () => gate.summary(ctxFor(w.repo)).weakened;
  assert.deepStrictEqual(said(), [
    'checker finding closed with your answer in D-101 (written by Claude: check it): note risk AB-012: kg as grams, user closed it in D-101',
    'checker finding closed by Claude, not asked: note gap AB-011: D-101 and D-102',
    'checker finding closed by Claude, not asked: note gap AB-013: D-103',
    'checker finding closed by Claude, not asked: note gap AB-014: D-199',
  ]);
  const typed = ctxFor(w.repo, { origin: 'typed' });
  store.append(typed, decisions.EVENT, { id: 'D-101', hash: decisions.hashOf(decisions.find(typed, 'D-101')) });
  assert.strictEqual(said()[0], 'checker finding closed with your answer in D-101: note risk AB-012: kg as grams, user closed it in D-101');
});
