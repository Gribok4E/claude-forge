'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const events = require('../scripts/lib/events');

const SCRIPTS = path.join(__dirname, '..', 'scripts');

function jsFiles(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) jsFiles(file, out);
    else if (entry.name.endsWith('.js')) out.push(file);
  }
  return out;
}

/** Event types written as a string literal in an append( call. */
function appendedTypes(text) {
  const found = [];
  const pattern = /\bappend(?:To)?\(\s*(?:[A-Za-z_$][\w$.]*\s*,\s*)?(['"`])([a-z][a-z0-9-]*\.[a-z][a-z0-9-]*)\1/g;
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) found.push(m[2]);
  return found;
}

test('every type has the form noun.verb and the four fields', () => {
  for (const [type, entry] of Object.entries(events.EVENTS)) {
    assert.ok(events.isValidType(type), type);
    assert.deepStrictEqual(Object.keys(entry).sort(), ['folded', 'fsync', 'owner', 'typed']);
    assert.match(entry.owner, /^\d\d[ab]?$/);
  }
  assert.ok(!events.isValidType('approval'));
  assert.ok(!events.isValidType('Gate.approved'));
  assert.ok(!events.isValidType('gate.approved.twice'));
});

test('the typed-only types are exactly the five that loosen', () => {
  const typed = Object.keys(events.EVENTS).filter((type) => events.isTypedOnly(type)).sort();
  assert.deepStrictEqual(typed, ['decision.recorded', 'feature.adopted', 'feature.paused', 'feature.retiered', 'gate.approved']);
  assert.strictEqual(events.isTypedOnly('wave.started'), false);
});

test('fsync on every append except cmd.run, gate.denied, agent.started, hook.failed', () => {
  const quick = Object.keys(events.EVENTS).filter((type) => !events.needsFsync(type)).sort();
  assert.deepStrictEqual(quick, ['agent.started', 'cmd.run', 'gate.denied', 'hook.failed']);
  assert.strictEqual(events.needsFsync('wave.started'), true);
});

test('area 01 uses no reserved noun; every noun without a type of area 01 is reserved', () => {
  const nounsOf01 = new Set(Object.keys(events.EVENTS).filter((type) => events.EVENTS[type].owner === '01').map((type) => type.split('.')[0]));
  assert.deepStrictEqual([...nounsOf01].sort(), ['check', 'cmd', 'feature', 'forge', 'ledger', 'note', 'session']);
  for (const noun of nounsOf01) assert.ok(!events.RESERVED_NOUNS.includes(noun), noun);
  for (const type of Object.keys(events.EVENTS)) {
    const noun = type.split('.')[0];
    if (!nounsOf01.has(noun)) assert.ok(events.RESERVED_NOUNS.includes(noun), `the noun of ${type} is not reserved`);
  }
  assert.strictEqual(new Set(events.RESERVED_NOUNS).size, events.RESERVED_NOUNS.length, 'no noun twice');
});

const CATALOGUE = {
  '01': 'feature.armed feature.adopted feature.paused feature.resumed feature.reopened feature.rebranched session.bound note.added cmd.run ledger.repaired forge.updated check.mismatch',
  '02': 'feature.retiered gate.proposed gate.approved decision.recorded gate.denied typed.refused guard.asked guard.denied secret.found changed.reported agent.started agent.stopped checker.rows hook.failed',
  '03': 'feature.updated feature.raised playback.confirmed cites.checked trace.run',
  '04': 'change.requested change.assessed change.closed change.reverted env.checked baseline.started baseline.recorded quick.checked evidence.staled',
  '05': 'task.started task.red task.green task.committed task.retried acceptance.held test.reopened verify.recorded rework.started notverified.added done.checked',
  '06': 'wave.planned wave.started wave.picked wave.merged wave.aborted wave.authors-planned wt.synced wt.ready wt.rejected wt.added bg.started bg.ended deep.started deep.done',
  '07': 'review.started review.reported review.extended review.checked finding.added finding.judged finding.closed finding.reopened base.checked clean.ran pr.printed fix.opened fix.closed',
  '08': 'incident.recorded lesson.loaded lesson.queued lesson.recurred lesson.checked lesson.saved retro.done',
  '09a': 'coldstart.run stacklint.run signals.linted signals.observed signals.drilled signals.traced',
  '09b': 'diffcheck.run coverage.run sabotage.run canary.run weakened.explained personal.set rules.linted rules.exported rules.routes-checked attack.passed',
  '10': 'ui.inited ui.step-done ui.generated ui.checked ui.shot ui.findings-checked ui.canary-missed ui.round-opened ui.feedback-imported ui.feedback-closed ui.look-picked ui.map-pinned ui.prompt-flagged ui.parity-recorded ui.deviation-accepted ui.needs-design',
  '11': 'targets.scanned targets.confirmed spike.started spike.ended',
  '12': 'brief.written companions.recorded',
};
const FOLDED = 'feature.armed feature.adopted feature.updated feature.raised feature.retiered feature.paused feature.resumed feature.reopened feature.rebranched session.bound note.added pr.printed '
  + 'playback.confirmed change.requested change.assessed change.closed gate.proposed gate.approved gate.denied agent.started task.started task.red task.green task.committed task.retried test.reopened verify.recorded rework.started evidence.staled incident.recorded';

test('the list is the event catalogue of the contracts: every type with its owner', () => {
  const want = {};
  for (const owner of Object.keys(CATALOGUE)) {
    for (const type of CATALOGUE[owner].split(' ')) want[type] = owner;
  }
  const have = {};
  for (const type of Object.keys(events.EVENTS)) have[type] = events.EVENTS[type].owner;
  assert.deepStrictEqual(have, want);
  assert.strictEqual(Object.keys(have).length, 123);
});

test('the folded types are the ones the fold of control.js handles', () => {
  const folded = Object.keys(events.EVENTS).filter((type) => events.EVENTS[type].folded).sort();
  assert.deepStrictEqual(folded, FOLDED.split(' ').sort());
  assert.deepStrictEqual(require('../scripts/lib/control').FOLDED.slice().sort(), folded);
});

test('names the contracts rule out are not in the list', () => {
  for (const type of ['intake.armed', 'tier.changed', 'test.freeze', 'task.fail', 'milestone.rework', 'lessons.loaded', 'bg.start', 'bg.end']) {
    assert.strictEqual(events.EVENTS[type], undefined, type);
  }
});

test('the scanner finds literal types in append calls', () => {
  const sample = "store.append(ctx, 'note.added', {}); ctx.append(\"gate.proposed\", d); append(ctx, `x.y`); appendLine(file, 'a.b');";
  assert.deepStrictEqual(appendedTypes(sample), ['note.added', 'gate.proposed', 'x.y']);
});

test('every append( call in the code base uses a type of the list', () => {
  const unknown = [];
  for (const file of jsFiles(SCRIPTS, [])) {
    for (const type of appendedTypes(fs.readFileSync(file, 'utf8'))) {
      if (!events.EVENTS[type]) unknown.push(`${path.relative(SCRIPTS, file)}: ${type}`);
    }
  }
  assert.deepStrictEqual(unknown, []);
});
