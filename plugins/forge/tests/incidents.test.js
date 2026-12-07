'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const I = require('../scripts/lib/incidents');

const FIXTURES = path.join(__dirname, 'fixtures', '08-learn');
const ledger = (name) => fs.readFileSync(path.join(FIXTURES, name), 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
const m1 = ledger('ledger-m1.jsonl');
const reject = ledger('ledger-reject.jsonl');

let seq = 0;
function ev(type, data, extra) {
  seq += 1;
  return Object.assign({ v: 1, seq, t: '2026-12-06T10:00:00.000Z', type, by: 'cli', cmd: 'fixture', session: 's1', data: data || {} }, extra);
}
function fresh() {
  seq = 0;
}
const lesson = (id, cause, extra) => Object.assign({ id, text: '[build] when x, do y', stack: 'all', role: 'main', cause }, extra);

test('incidents-without-the-model: machine events count, bursts collapse, the first red is no incident', () => {
  const list = I.build(m1, m1);
  const byRule = Object.fromEntries(list.map((incident) => [incident.rule, incident]));
  assert.deepStrictEqual(list.map((incident) => incident.rule), ['gate-deny', 'task-second-red', 'model', 'verify-zero', 'hook-error', 'reopen-test']);
  assert.strictEqual(byRule['gate-deny'].count, 3);
  assert.deepStrictEqual(byRule['gate-deny'].seqs, [11, 12, 13]);
  assert.strictEqual(byRule['gate-deny'].cause, 'process.gate-skipped');
  assert.strictEqual(byRule['gate-deny'].explained, false);
  assert.strictEqual(byRule['task-second-red'].seq, 18, 'the first failed green (attempt 1, seq 17) is no incident');
  assert.strictEqual(byRule['verify-zero'].cause, 'test.missing');
  assert.strictEqual(list.some((incident) => incident.rule.startsWith('finding')), false, 'a minor finding and a refuted finding do not count');
  assert.strictEqual(byRule.model.kind, 'user');
  assert.strictEqual(byRule.model.by, 'model');
});

test('incidents: a major confirmed review finding counts once; source and severity come from finding.added', () => {
  fresh();
  const events = [
    ev('finding.added', { id: 'F-1', source: 'review', severity: 'major' }),
    ev('finding.judged', { id: 'F-1', verdict: 'confirmed' }),
    ev('finding.added', { id: 'F-2', source: 'bug', severity: 'minor' }),
    ev('finding.judged', { id: 'F-2', verdict: 'confirmed' }),
    ev('finding.added', { id: 'F-3', source: 'attack', severity: 'blocker' }),
    ev('finding.judged', { id: 'F-3', verdict: 'unclear' }),
  ];
  const list = I.build(events, events);
  assert.deepStrictEqual(list.map((incident) => [incident.rule, incident.kind, incident.cause]), [
    ['finding-review', 'finding', 'test.missing'], ['finding-escape', 'escape', 'review.missed'],
  ]);
});

test('finding-closed: a human, ci or bug finding that is fixed with no verdict is one incident with the cause of the close', () => {
  fresh();
  const events = [
    ev('finding.added', { id: 'FD-1', source: 'human', severity: 'major' }),
    ev('finding.closed', { id: 'FD-1', end: 'fixed', commit: 'abc1234', missedBy: 'review', cause: 'test.missing' }),
    ev('finding.added', { id: 'FD-2', source: 'ci', severity: 'minor' }),
    ev('finding.closed', { id: 'FD-2', end: 'fixed', commit: 'abc1234', missedBy: 'verify', cause: 'no.such-code' }),
    ev('finding.added', { id: 'FD-3', source: 'review', severity: 'major' }),
    ev('finding.closed', { id: 'FD-3', end: 'fixed', commit: 'abc1234', missedBy: 'review', cause: 'test.missing' }),
    ev('finding.added', { id: 'FD-4', source: 'bug', severity: 'major' }),
    ev('finding.closed', { id: 'FD-4', end: 'refuted', reason: 'not a defect' }),
  ];
  const list = I.build(events, events);
  assert.deepStrictEqual(list.map((i) => [i.rule, i.kind, i.cause, i.missed_by, i.explained, i.count]), [
    ['finding-human-closed', 'human', 'test.missing', 'review', true, 1],
    ['finding-escape-closed', 'escape', 'review.missed', 'verify', false, 1],
  ]);
});

test('finding-closed: the close of a finding with a confirmed verdict adds to that incident and never counts twice', () => {
  fresh();
  const events = [
    ev('finding.added', { id: 'FD-1', source: 'human', severity: 'major' }),
    ev('finding.judged', { id: 'FD-1', verdict: 'confirmed' }),
    ev('finding.closed', { id: 'FD-1', end: 'fixed', commit: 'abc1234', missedBy: 'attack', cause: 'spec.missing-case' }),
  ];
  const list = I.build(events, events);
  assert.deepStrictEqual(list.map((i) => [i.rule, i.cause, i.missed_by, i.explained, i.count, i.seqs]), [
    ['finding-human', 'spec.missing-case', 'attack', true, 1, [2, 3]],
  ]);
  assert.deepStrictEqual(I.build(events.slice(2), events), [], 'the verdict was counted in an earlier window');
  const told = events.concat([ev('incident.recorded', { cause: 'spec.ambiguous', text: 'the criterion had two readings', ref: 3 })]);
  assert.strictEqual(I.build(told, told)[0].cause, 'spec.ambiguous', 'an incident with --ref wins over the cause of the close');
});

test('finding-review-fixed: a milestone review major fixed with a test and never judged is one incident', () => {
  fresh();
  const events = [
    ev('finding.added', { id: 'FD-001', source: 'review', severity: 'major' }),
    ev('finding.closed', { id: 'FD-001', end: 'fixed', commit: 'abc1234', test: 'export keeps the header' }),
    ev('finding.added', { id: 'FD-002', source: 'review', severity: 'minor' }),
    ev('finding.closed', { id: 'FD-002', end: 'fixed', commit: 'abc1234', test: 't' }),
    ev('finding.added', { id: 'FD-003', source: 'review', severity: 'blocker' }),
    ev('finding.closed', { id: 'FD-003', end: 'fixed', commit: 'abc1234', noTest: 'wording' }),
  ];
  const list = I.build(events, events);
  assert.deepStrictEqual(list.map((i) => [i.rule, i.kind, i.cause, i.count, i.seqs]), [['finding-review-fixed', 'finding', 'test.missing', 1, [2]]]);
  const judged = events.slice(0, 2).concat([ev('finding.judged', { id: 'FD-001', verdict: 'confirmed' })]);
  assert.deepStrictEqual(I.build(judged, judged).map((i) => [i.rule, i.count, i.seqs]), [['finding-review-fixed', 1, [2, 7]]], 'a later verdict joins it and never counts twice');
  const first = [events[0], ev('finding.judged', { id: 'FD-001', verdict: 'confirmed' }), events[1]];
  assert.deepStrictEqual(I.build(first, first).map((i) => [i.rule, i.count]), [['finding-review', 1]]);
});

test('incidents: an incident with --ref explains its machine incident, also when it was written after the window', () => {
  const list = I.build(m1, m1);
  const second = list.find((incident) => incident.rule === 'task-second-red');
  assert.deepStrictEqual([second.cause, second.explained, second.kind, second.what, second.by], ['test.shared-state', true, 'rework', 'two test projects wrote one database', 'machine']);
  assert.strictEqual(list.filter((incident) => incident.by === 'model').length, 1, 'the explanation is not a second incident');

  const window = m1.filter((event) => event.seq <= 19);
  const early = I.build(window, m1).find((incident) => incident.rule === 'task-second-red');
  assert.strictEqual(early.cause, 'test.shared-state');
  const later = I.build(m1.filter((event) => event.seq > 19), m1);
  assert.deepStrictEqual(later.filter((incident) => incident.by === 'model').map((incident) => incident.cause), ['rule.user-preference'], 'an explanation of a closed window is no new incident');
});

test('rejected-gate-counts-once: a model incident with --gate and the second proposal are one incident', () => {
  const two = reject.filter((event) => event.seq <= 6);
  const list = I.build(two, two);
  assert.deepStrictEqual(list.map((incident) => [incident.rule, incident.kind, incident.gate]), [['model', 'reject', 'spec']]);
  const all = I.build(reject, reject);
  assert.deepStrictEqual(all.map((incident) => incident.rule), ['model', 'gate-rejected'], 'the third proposal has no model incident before it');
  assert.strictEqual(all[1].seq, 7);
});

test('rejected gate: the round starts again after an approval; the first proposal is never an incident', () => {
  fresh();
  const events = [
    ev('gate.proposed', { gate: 'spec' }), ev('gate.approved', { gate: 'spec' }), ev('gate.proposed', { gate: 'spec' }),
    ev('gate.proposed', { gate: 'plan' }), ev('gate.proposed', { gate: 'plan' }),
  ];
  assert.deepStrictEqual(I.build(events, events).map((incident) => [incident.rule, incident.gate, incident.seq]), [['gate-rejected', 'plan', 5]]);
});

test('retro-slots: at most 3 slots, a user correction first, a recurrence named, fixed order', () => {
  const list = I.build(m1, m1);
  const lessons = [lesson('S-16', 'test.shared-state'), lesson('L-aaaaaa', 'test.missing'), lesson('L-bbbbbb', 'test.wrong', { stack: 'python' })];
  const loaded = I.loadedOf(m1).concat([{ seq: 10, ids: ['L-bbbbbb'] }]);
  const out = I.group(list, lessons, loaded, ['dotnet'], []);
  assert.deepStrictEqual(out.slots.map((slot) => slot.cause), ['rule.user-preference', 'test.shared-state', 'process.gate-skipped']);
  assert.deepStrictEqual(out.slots.map((slot) => slot.score), [101, 56, 3]);
  assert.deepStrictEqual(out.slots[1].recurred, ['S-16']);
  assert.deepStrictEqual(out.slots.map((slot) => slot.sort), ['lesson', 'lesson', 'one-off']);
  assert.deepStrictEqual(out.rest.map((slot) => slot.cause), ['test.missing', 'test.wrong', 'tool.forge-defect'], 'ties are ordered by cause code');
  assert.deepStrictEqual(out.rest.map((slot) => slot.recurred), [[], [], []], 'a lesson that was not loaded, or of another stack, cannot recur');
  assert.deepStrictEqual(I.recurrences(out.slots.concat(out.rest)), [{ id: 'S-16', cause: 'test.shared-state' }]);
  assert.deepStrictEqual(I.group(list, lessons, loaded, ['dotnet'], []), out, 'the same input gives the same order');
  assert.strictEqual(I.group(list, lessons, loaded, ['dotnet'], [], 1).slots.length, 1);
  assert.deepStrictEqual(I.group([], [], [], [], []), { slots: [], rest: [] });
});

test('retro-slots: a lesson that was loaded after the incident did not recur', () => {
  const list = I.build(m1, m1);
  const out = I.group(list, [lesson('S-16', 'test.shared-state')], [{ seq: 19, ids: ['S-16'] }], [], []);
  assert.deepStrictEqual(out.slots.find((slot) => slot.cause === 'test.shared-state').recurred, []);
});

test('tombstone: a dropped cause gets no slot', () => {
  const list = I.build(m1, m1);
  const out = I.group(list, [], [], [], ['rule.user-preference']);
  assert.deepStrictEqual(out.slots.map((slot) => slot.cause), ['test.shared-state', 'process.gate-skipped', 'test.missing']);
  const held = out.rest.find((slot) => slot.cause === 'rule.user-preference');
  assert.strictEqual(held.droppedBefore, true);
});

test('idle-step: one step with zero yield, agents first; null when every step had a yield', () => {
  assert.deepStrictEqual(I.idleStep(m1), { step: 'agent:attacker@spec', starts: 1, note: '1 start, 0 valid findings' });
  fresh();
  const busy = [
    ev('agent.started', { role: 'reviewer', phase: 'build' }),
    ev('finding.added', { id: 'F-1', source: 'review', severity: 'major' }),
    ev('finding.judged', { id: 'F-1', verdict: 'confirmed' }),
    ev('agent.started', { role: 'forge:builder', phase: 'build' }),
    ev('task.green', { task: 'T-1', verdict: 'pass' }),
    ev('coldstart.run', { ok: false }),
    ev('agent.started', { role: 'scout', phase: 'discover' }),
  ];
  assert.strictEqual(I.idleStep(busy), null);
  fresh();
  const milestone = [
    ev('agent.started', { role: 'reviewer', phase: 'build' }), ev('agent.started', { role: 'reviewer', phase: 'build' }),
    ev('finding.added', { id: 'FD-001', source: 'review', severity: 'major' }),
    ev('finding.closed', { id: 'FD-001', end: 'fixed', commit: 'abc1234', test: 'export keeps the header' }),
  ];
  assert.strictEqual(I.idleStep(milestone), null, 'a finding that was fixed with a test is a valid finding, also with no verdict');
  fresh();
  const dropped = [
    ev('agent.started', { role: 'reviewer', phase: 'build' }),
    ev('finding.added', { id: 'FD-001', source: 'review', severity: 'major' }), ev('finding.closed', { id: 'FD-001', end: 'rejected', reason: 'not real' }),
    ev('finding.added', { id: 'FD-002', source: 'review', severity: 'minor' }), ev('finding.closed', { id: 'FD-002', end: 'fixed', noTest: 'wording' }),
    ev('finding.added', { id: 'FD-003', source: 'attack', severity: 'major' }), ev('finding.closed', { id: 'FD-003', end: 'fixed', test: 't' }),
  ];
  assert.deepStrictEqual(I.idleStep(dropped), { step: 'agent:reviewer@build', starts: 1, note: '1 start, 0 valid findings' });
  fresh();
  const quiet = [
    ev('coldstart.run', { ok: true }), ev('coldstart.run', { ok: true }), ev('trace.run', { ok: true }),
    ev('agent.started', { role: 'builder', phase: 'build' }),
  ];
  assert.deepStrictEqual(I.idleSteps(quiet).map((item) => item.step), ['agent:builder@build', 'check:coldstart', 'check:trace']);
  assert.strictEqual(I.idleSteps(quiet)[1].note, '2 runs, 0 red');
  fresh();
  const level = [ev('coldstart.run', { ok: false, mode: 'level' }), ev('coldstart.run', { ok: true, mode: 'full' })];
  assert.deepStrictEqual(I.idleSteps(level), [{ step: 'check:coldstart', starts: 1, note: '1 run, 0 red' }], 'a level measurement is no check run');
  const skipped = [ev('coldstart.run', { ok: false, mode: 'full', result: 'skipped' }), ev('coldstart.run', { ok: true, mode: 'full', result: 'green' })];
  assert.deepStrictEqual(I.idleSteps(skipped), [{ step: 'check:coldstart', starts: 1, note: '1 run, 0 red' }], 'a skip is no check run');
  assert.deepStrictEqual(I.build(level, level), []);
});

test('window: starts after the last retro.done; the print mark is the cmd.run of "forgectl retro"', () => {
  fresh();
  const events = [
    ev('gate.denied', { rule: 'G-LOCKED' }),
    ev('cmd.run', { args: '--scope m1', exit: 0, ms: 3 }, { cmd: 'retro' }),
    ev('retro.done', { scope: 'm1', from: 0, to: 1 }),
    ev('gate.denied', { rule: 'G-LOCKED' }),
    ev('cmd.run', { args: 'close --to 4', exit: 1, ms: 3 }, { cmd: 'retro' }),
    ev('cmd.run', { args: '--feature other', exit: 0, ms: 3 }, { cmd: 'retro' }),
    ev('cmd.run', { args: '--scope gate:spec', exit: 0, ms: 3 }, { cmd: 'retro' }),
    ev('note.added', { text: 'x' }),
  ];
  assert.deepStrictEqual(I.windowOf(events), { from: 1, last: 8, print: { seq: 7, to: 6, scope: 'gate:spec' } });
  assert.deepStrictEqual(I.windowOf(events.slice(0, 3)), { from: 1, last: 3, print: null });
  assert.deepStrictEqual(I.windowOf([]), { from: 0, last: 0, print: null });
  const retro = I.retro({ all: events, from: 1, to: 6, scope: 'gate:spec', lessons: [], stack: [], tombstones: [] });
  assert.strictEqual(retro.incidents.length, 1);
  assert.strictEqual(retro.slots.length, 1);
  assert.strictEqual(retro.unexplained.length, 1);
});
