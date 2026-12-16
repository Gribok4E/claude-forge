'use strict';

const PATTERN = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/;

function entry(owner, flags) {
  return {
    owner,
    folded: flags.includes('F'),
    typed: flags.includes('T'),
    fsync: !flags.includes('q'),
  };
}

function group(owner, flags, names) {
  const out = {};
  for (const name of names.split(' ')) out[name] = entry(owner, flags);
  return out;
}

/** The ledger event list: type -> { owner, folded, typed, fsync }. */
const EVENTS = Object.assign(
  {},
  group('01', 'F', 'feature.armed feature.resumed feature.reopened feature.rebranched session.bound note.added'),
  group('01', 'FT', 'feature.adopted feature.paused'),
  group('01', 'q', 'cmd.run'),
  group('01', '', 'ledger.repaired forge.updated check.mismatch'),
  group('02', 'F', 'gate.proposed'),
  group('02', 'FT', 'gate.approved feature.retiered'),
  group('02', 'T', 'decision.recorded'),
  group('02', 'Fq', 'gate.denied agent.started'),
  group('02', 'q', 'hook.failed'),
  group('02', '', 'typed.refused guard.asked guard.denied secret.found changed.reported agent.stopped checker.rows'),
  group('03', 'F', 'feature.updated feature.raised playback.confirmed'),
  group('03', '', 'cites.checked trace.run'),
  group('04', 'F', 'change.requested change.assessed change.closed evidence.staled'),
  group('04', '', 'change.reverted env.checked baseline.started baseline.recorded quick.checked'),
  group('05', 'F', 'task.started task.red task.green task.committed task.retried test.reopened verify.recorded rework.started'),
  group('05', '', 'acceptance.held notverified.added done.checked'),
  group('06', '', 'wave.planned wave.started wave.picked wave.merged wave.aborted wave.authors-planned'),
  group('06', '', 'wt.synced wt.ready wt.rejected wt.added bg.started bg.ended deep.started deep.done'),
  group('07', '', 'review.started review.reported review.extended review.checked finding.added finding.judged finding.closed finding.reopened'),
  group('07', 'F', 'pr.printed'),
  group('07', '', 'base.checked clean.ran fix.opened fix.closed'),
  group('08', 'F', 'incident.recorded'),
  group('08', '', 'lesson.loaded lesson.queued lesson.recurred lesson.checked lesson.saved retro.done'),
  group('09a', '', 'coldstart.run stacklint.run signals.linted signals.observed signals.drilled signals.traced'),
  group('09b', '', 'diffcheck.run coverage.run sabotage.run canary.run weakened.explained personal.set'),
  group('09b', '', 'rules.linted rules.exported rules.routes-checked attack.passed'),
  group('10', '', 'ui.inited ui.step-done ui.generated ui.checked ui.shot ui.findings-checked ui.canary-missed ui.round-opened'),
  group('10', '', 'ui.feedback-imported ui.feedback-closed ui.look-picked ui.map-pinned ui.prompt-flagged ui.parity-recorded'),
  group('10', '', 'ui.deviation-accepted ui.needs-design'),
  group('11', '', 'targets.scanned targets.confirmed spike.started spike.ended'),
  group('12', '', 'brief.written companions.recorded'),
);

/** Nouns that area 01 never uses for an event of its own. */
const RESERVED_NOUNS = [
  'ticket', 'intake', 'targets', 'baseline', 'lint', 'decision', 'ui', 'wave', 'wt', 'review', 'finding',
  'attack', 'sabotage', 'coldstart', 'coverage', 'clean', 'retro', 'lesson', 'metric', 'quick',
  'gate', 'agent', 'checker', 'hook', 'typed', 'guard', 'secret', 'changed', 'playback', 'cites', 'trace', 'change', 'evidence', 'env',
  'task', 'test', 'verify', 'rework', 'acceptance', 'notverified', 'done', 'bg', 'deep', 'base', 'pr', 'fix', 'incident',
  'stacklint', 'signals', 'diffcheck', 'canary', 'weakened', 'personal', 'rules', 'spike', 'brief', 'companions',
];

/** True when the type has the form <noun>.<verb>. */
function isValidType(type) {
  return typeof type === 'string' && PATTERN.test(type);
}

/** True when only a typed command may append the type. */
function isTypedOnly(type) {
  return Boolean(EVENTS[type] && EVENTS[type].typed);
}

/** True when an append of the type is synced to disk. */
function needsFsync(type) {
  return EVENTS[type] ? EVENTS[type].fsync : true;
}

module.exports = { EVENTS, PATTERN, RESERVED_NOUNS, isValidType, isTypedOnly, needsFsync };
