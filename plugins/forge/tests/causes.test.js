'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const causes = require('../scripts/lib/causes');
const lessons = require('../scripts/lib/lessons');
const { EVENTS } = require('../scripts/lib/events');

const PLUGIN = path.resolve(__dirname, '..');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge causes test ')));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const vocab = causes.load(PLUGIN);
const raw = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'rules', 'causes.json'), 'utf8'));

function pluginWith(change) {
  const dir = fs.mkdtempSync(path.join(root, 'plugin '));
  fs.mkdirSync(path.join(dir, 'rules'));
  const copy = JSON.parse(JSON.stringify(raw));
  const text = typeof change === 'string' ? change : JSON.stringify(change(copy) || copy);
  fs.writeFileSync(path.join(dir, 'rules', 'causes.json'), text);
  return dir;
}

function ev(type, data) {
  return { v: 1, seq: 1, t: '2026-12-06T10:00:00.000Z', type, by: 'cli', cmd: 'x', session: 's', head: null, forge: '1.0.0', data };
}

test('causes-valid: codes are unique, every list of the spec is there', () => {
  const codes = vocab.causes.map((c) => c.code);
  assert.strictEqual(new Set(codes).size, codes.length);
  for (const code of ['spec.missing-case', 'test.shared-state', 'review.missed', 'rule.user-preference', 'ui.taste', 'tool.forge-defect', 'other']) {
    assert.ok(codes.includes(code), code);
  }
  for (const code of ['ui.script-miss', 'ui.reviewer-miss', 'ui.design-gap', 'ui.parity-drift']) assert.ok(codes.includes(code), code);
  for (const c of vocab.causes) {
    assert.ok(vocab.phases.includes(c.phase), c.code + ' phase');
    assert.ok(causes.SORTS.includes(c.sort), c.code + ' sort');
    assert.ok(c.means.length > 10 && !/[^\x20-\x7E]/.test(c.means), c.code + ' means');
  }
  assert.deepStrictEqual(vocab.phases, ['intake', 'discover', 'spec', 'ui', 'design', 'plan', 'build', 'finish', 'fix', 'any']);
  assert.deepStrictEqual(vocab.roles, ['main', 'builder', 'reviewer', 'spec-checker', 'attacker', 'test-author', 'saboteur', 'designer', 'ui-reviewer']);
  assert.deepStrictEqual(vocab.tasteAxes, ['density', 'colour', 'shape', 'type', 'tone', 'layout', 'motion']);
  assert.deepStrictEqual(vocab.tasteScopes, ['all', 'back-office', 'public', 'mobile']);
  assert.strictEqual(vocab.kinds.length, 17);
  assert.strictEqual(causes.cause('review.missed', vocab).sort, 'lesson');
  assert.strictEqual(causes.cause('env.config', vocab).sort, 'fact');
  assert.strictEqual(causes.cause('nope', vocab), null);
});

test('causes-valid: every machine rule names a known cause, a known kind and an event type of the ledger list', () => {
  const codes = vocab.causes.map((c) => c.code);
  const names = vocab.machine.map((r) => r.rule);
  assert.strictEqual(new Set(names).size, names.length);
  assert.ok(vocab.machine.length >= 20);
  for (const rule of vocab.machine) {
    assert.ok(codes.includes(rule.cause), rule.rule + ' cause');
    assert.ok(vocab.kinds.includes(rule.kind), rule.rule + ' kind');
    assert.ok(Object.prototype.hasOwnProperty.call(EVENTS, rule.match.type), rule.rule + ' names the unknown event ' + rule.match.type);
    assert.ok(Array.isArray(rule.key));
  }
});

test('causes-valid: every seed cause and every fixture cause is in the list', () => {
  const codes = vocab.causes.map((c) => c.code);
  const seed = lessons.parseFile(fs.readFileSync(path.join(PLUGIN, 'lessons', 'seed.md'), 'utf8'), 'seed').lessons;
  const fixture = lessons.parseFile(fs.readFileSync(path.join(__dirname, 'fixtures', '08-learn', 'lessons-ok.md'), 'utf8'), 'lessons').lessons;
  assert.ok(seed.length > 0 && fixture.length > 0);
  for (const l of seed.concat(fixture)) {
    if (l.cause !== undefined && l.cause !== 'none') assert.ok(codes.includes(l.cause), l.id + ' ' + l.cause);
  }
});

test('causes-valid: an alias maps to one tag; stack words name known tags', () => {
  const seen = new Map();
  for (const tag of Object.keys(vocab.stacks)) {
    for (const name of [tag].concat(vocab.stacks[tag])) {
      assert.ok(!seen.has(name), name + ' is listed twice');
      seen.set(name, tag);
      assert.strictEqual(causes.normStack(name, vocab), tag);
    }
  }
  for (const word of Object.keys(vocab.stackWords)) assert.ok(vocab.stacks[vocab.stackWords[word]], word);
  assert.strictEqual(causes.normStack('C#'), 'dotnet');
  assert.strictEqual(causes.normStack(' MSSQL '), 'sqlserver');
  assert.strictEqual(causes.normStack('cobol'), null);
  assert.strictEqual(causes.normStack(''), null);
  assert.strictEqual(causes.normStack(null), null);
  assert.strictEqual(causes.normStack('constructor'), null);
  assert.deepStrictEqual(causes.normStacks('c#, mssql,cobol,dotnet'), ['dotnet', 'sqlserver']);
  assert.deepStrictEqual(causes.normStacks(['ts', 'TS']), ['typescript']);
  assert.deepStrictEqual(causes.normStacks(null), []);
});

test('load: a missing or broken file throws ECAUSES; a good file is read once', () => {
  assert.throws(() => causes.load(path.join(root, 'no plugin')), { code: 'ECAUSES' });
  assert.throws(() => causes.load(pluginWith('{ not json')), { code: 'ECAUSES' });
  assert.throws(() => causes.load(pluginWith('[]')), { code: 'ECAUSES' });
  const bad = [
    (c) => { c.causes.push(c.causes[0]); },
    (c) => { c.causes[0].phase = 'coding'; },
    (c) => { c.causes[0].sort = 'maybe'; },
    (c) => { c.machine[0].cause = 'no.such'; },
    (c) => { c.machine[0].kind = 'no-kind'; },
    (c) => { delete c.machine[0].match.type; },
    (c) => { c.machine.push(c.machine[0]); },
    (c) => { c.stacks.go.push('c#'); },
    (c) => { c.stack_words.rust = 'rust'; },
    (c) => { delete c.roles; },
    (c) => { delete c.stacks.all; },
  ];
  for (const change of bad) assert.throws(() => causes.load(pluginWith(change)), { code: 'ECAUSES' }, String(change));
  const good = pluginWith((c) => c);
  const first = causes.load(good);
  fs.rmSync(path.join(good, 'rules', 'causes.json'));
  assert.strictEqual(causes.load(good), first);
  assert.strictEqual(causes.load(pluginWith('\uFEFF' + JSON.stringify(raw))).causes.length, raw.causes.length);
});

test('matchRule: a value, a list and ">=n" are read from the data of a ledger event', () => {
  const rule = { match: { type: 'task.green', verdict: 'fail', attempt: '>=2' } };
  assert.strictEqual(causes.matchRule(rule, ev('task.green', { verdict: 'fail', attempt: 2 })), true);
  assert.strictEqual(causes.matchRule(rule, ev('task.green', { verdict: 'fail', attempt: 1 })), false, 'the first failed green is no incident');
  assert.strictEqual(causes.matchRule(rule, ev('task.green', { verdict: 'fail' })), false);
  assert.strictEqual(causes.matchRule(rule, ev('task.green', { verdict: 'pass', attempt: 3 })), false);
  assert.strictEqual(causes.matchRule(rule, ev('task.red', { verdict: 'fail', attempt: 3 })), false);
  const list = { match: { type: 'wave.merged', result: ['conflict', 'red'] } };
  assert.strictEqual(causes.matchRule(list, ev('wave.merged', { result: 'red' })), true);
  assert.strictEqual(causes.matchRule(list, ev('wave.merged', { result: 'ok' })), false);
  assert.strictEqual(causes.matchRule({ match: { type: 'coldstart.run', ok: false } }, ev('coldstart.run', { ok: false })), true);
  assert.strictEqual(causes.matchRule({ match: { type: 'coldstart.run', ok: false } }, ev('coldstart.run', {})), false);
  assert.strictEqual(causes.matchRule({ match: { type: 'x.y', round: '>=2' } }, { type: 'x.y', round: 2 }), true, 'a field beside data is read too');
  assert.strictEqual(causes.matchRule({ match: { type: 'x.y', by: 'cli' } }, ev('x.y', { by: 'model' })), false, 'data wins over a common field');
  assert.strictEqual(causes.matchRule(null, ev('x.y', {})), false);
  assert.strictEqual(causes.matchRule(rule, null), false);
});

test('findRule: the first rule that fits wins; events that are no incident give null', () => {
  const name = (type, data) => {
    const rule = causes.findRule(ev(type, data), vocab);
    return rule ? rule.rule : null;
  };
  assert.strictEqual(name('gate.denied', { rule: 'G-ROLE', agent: 'forge:builder' }), 'role-deny');
  assert.strictEqual(name('gate.denied', { rule: 'G-FROZEN', path: 'tests/a.test.js' }), 'frozen-test');
  assert.strictEqual(name('gate.denied', { rule: 'G-LOCKED' }), 'gate-deny');
  assert.strictEqual(name('guard.denied', { class: 'weaken' }), 'guard-noverify');
  assert.strictEqual(name('guard.denied', { class: 'forge' }), 'guard-control');
  assert.strictEqual(name('guard.denied', { class: 'destroy' }), 'guard-other');
  assert.strictEqual(name('guard.asked', { class: 'destroy' }), null);
  assert.strictEqual(name('changed.reported', { where: 'stop', files: [] }), 'changed-files');
  assert.strictEqual(name('gate.proposed', { gate: 'spec' }), null, 'a first proposal is no incident');
  assert.strictEqual(name('gate.proposed', { gate: 'spec', round: 2 }), 'gate-rejected');
  assert.strictEqual(name('rework.started', { milestone: 2, count: 1 }), 'rework');
  assert.strictEqual(name('verify.recorded', { scope: 'milestone', verdict: 'red', reason: 'zero-tests' }), 'verify-zero');
  assert.strictEqual(name('verify.recorded', { scope: 'milestone', verdict: 'red', reason: 'mixed-rerun' }), 'verify-mixed');
  assert.strictEqual(name('verify.recorded', { scope: 'milestone', verdict: 'red', step: 'check', reason: 'zero tests ran' }), 'verify-zero', 'the text of verdict.judge');
  assert.strictEqual(name('verify.recorded', { scope: 'final', verdict: 'red', step: null, reason: 'mixed:' }), 'verify-mixed', 'the text of verify.js for a mixed run');
  assert.strictEqual(name('verify.recorded', { scope: 'milestone', verdict: 'red', step: 'check', reason: '1 failed' }), 'verify-red');
  assert.strictEqual(name('verify.recorded', { scope: 'milestone', verdict: 'red', step: 'check', reason: 'toy :: not mixed: a name' }), 'verify-red');
  assert.strictEqual(name('verify.recorded', { scope: 'final', verdict: 'red' }), 'verify-red');
  assert.strictEqual(name('verify.recorded', { scope: 'task', verdict: 'red' }), null);
  assert.strictEqual(name('verify.recorded', { scope: 'milestone', verdict: 'green' }), null);
  assert.strictEqual(name('task.red', { task: 'T-001' }), null, 'the first red of a task is no incident');
  assert.strictEqual(name('task.green', { task: 'T-001', verdict: 'fail', attempt: 1 }), null);
  assert.strictEqual(name('task.green', { task: 'T-001', verdict: 'fail', attempt: 2 }), 'task-second-red');
  assert.strictEqual(name('task.green', { task: 'T-001', verdict: 'fail', attempt: 2, reason: 'scope' }), 'task-scope');
  assert.strictEqual(name('task.green', { task: 'T-001', verdict: 'fail', attempt: 1, reason: 'tests-changed' }), 'task-tests-changed');
  assert.strictEqual(name('test.reopened', { file: 'tests/a.cs' }), 'reopen-test');
  assert.strictEqual(name('finding.judged', { id: 'FD-001', verdict: 'confirmed', source: 'review', severity: 'major' }), 'finding-review');
  assert.strictEqual(name('finding.judged', { id: 'FD-002', verdict: 'confirmed', source: 'review', severity: 'minor' }), null);
  assert.strictEqual(name('finding.judged', { id: 'FD-003', verdict: 'refuted', source: 'review', severity: 'major' }), null);
  assert.strictEqual(name('finding.judged', { id: 'FD-004', verdict: 'confirmed', source: 'attack', severity: 'blocker' }), 'finding-attack');
  assert.strictEqual(name('finding.judged', { id: 'FD-005', verdict: 'confirmed', source: 'human', severity: 'minor' }), 'finding-human');
  assert.strictEqual(name('finding.judged', { id: 'FD-006', verdict: 'confirmed', source: 'ci' }), 'finding-escape');
  assert.strictEqual(name('sabotage.run', { milestone: 1, survived: 1 }), 'sabotage-survivor');
  assert.strictEqual(name('sabotage.run', { milestone: 1, survived: 0 }), null);
  assert.strictEqual(name('wave.merged', { wave: 'w1', result: 'conflict' }), 'wave-failed');
  assert.strictEqual(name('agent.stopped', { role: 'builder', status: 'BLOCKED' }), null, 'no hook writes this status: the guide asks for forgectl incident');
  assert.strictEqual(name('agent.stopped', { role: 'builder', status: 'NEEDS_CONTEXT' }), null);
  assert.strictEqual(name('agent.stopped', { role: 'builder', task: 'T-001', status: 'no-green', blocked: true }), 'agent-stuck');
  assert.strictEqual(name('agent.stopped', { role: 'builder', status: 'ok', blocked: false }), null);
  assert.strictEqual(name('finding.closed', { id: 'FD-007', end: 'fixed', missedBy: 'review', cause: 'test.missing', source: 'human' }), 'finding-human-closed');
  assert.strictEqual(name('finding.closed', { id: 'FD-008', end: 'fixed', missedBy: 'verify', cause: 'test.missing', source: 'ci' }), 'finding-escape-closed');
  assert.strictEqual(name('finding.closed', { id: 'FD-009', end: 'fixed', source: 'human' }), null, 'a close without missedBy is no incident');
  assert.strictEqual(name('finding.closed', { id: 'FD-010', end: 'fixed', missedBy: 'review', source: 'review' }), null);
  assert.strictEqual(name('finding.closed', { id: 'FD-011', end: 'fixed', test: 'keeps the header', source: 'review', severity: 'major' }), 'finding-review-fixed');
  assert.strictEqual(name('finding.closed', { id: 'FD-012', end: 'fixed', test: 't', source: 'review', severity: 'minor' }), null);
  assert.strictEqual(name('finding.closed', { id: 'FD-013', end: 'fixed', noTest: 'wording', source: 'review', severity: 'major' }), null);
  assert.strictEqual(name('finding.closed', { id: 'FD-014', end: 'rejected', test: 't', source: 'review', severity: 'blocker' }), null);
  assert.strictEqual(name('agent.stopped', { role: 'builder', status: 'ok' }), null);
  assert.strictEqual(name('coldstart.run', { ok: false, mode: 'full', result: 'red' }), 'coldstart-red');
  assert.strictEqual(name('coldstart.run', { ok: false, mode: 'full', result: 'skipped' }), null, 'a --if-needed skip is no incident');
  assert.strictEqual(name('coldstart.run', { ok: false, mode: 'level' }), null, 'a level measurement is no incident');
  assert.strictEqual(name('coldstart.run', { ok: false, mode: 'level', result: 'red' }), null, 'a level measurement is no incident, also with a red result');
  assert.strictEqual(name('coldstart.run', { ok: true, mode: 'full' }), null);
  assert.strictEqual(causes.matchRule({ match: { type: 'x.y', a: '*' } }, ev('x.y', { a: '' })), false);
  assert.strictEqual(causes.matchRule({ match: { type: 'x.y', a: '*' } }, ev('x.y', { a: 0 })), true);
  assert.strictEqual(name('hook.failed', { event: 'Stop' }), 'hook-error');
  assert.strictEqual(name('incident.recorded', { cause: 'other' }), null);
  assert.strictEqual(causes.findRule(ev('gate.denied', { rule: 'G-ROLE' }), vocab).cause, 'process.scope-creep');
});

test('matchRule: "~text" fits a value that holds the text, "^text" a value that starts with it, also inside a list', () => {
  const rule = (reason) => ({ match: { type: 'verify.recorded', reason } });
  const event = (reason) => ev('verify.recorded', { reason });
  assert.strictEqual(causes.matchRule(rule('~zero tests'), event('broken result file: a.xml; zero tests ran')), true);
  assert.strictEqual(causes.matchRule(rule('~zero tests'), event('1 failed')), false);
  assert.strictEqual(causes.matchRule(rule('~zero tests'), event(undefined)), false);
  assert.strictEqual(causes.matchRule(rule('~zero tests'), event(7)), false);
  assert.strictEqual(causes.matchRule(rule('^mixed:'), event('mixed: 2 tests')), true);
  assert.strictEqual(causes.matchRule(rule('^mixed:'), event('not mixed: 2 tests')), false);
  assert.strictEqual(causes.matchRule(rule(['mixed-rerun', '^mixed:']), event('mixed-rerun')), true);
  assert.strictEqual(causes.matchRule(rule(['mixed-rerun', '^mixed:']), event('mixed:')), true);
  assert.strictEqual(causes.matchRule(rule(['mixed-rerun', '^mixed:']), event('red')), false);
  assert.strictEqual(causes.matchRule(rule([['mixed:']]), event('mixed:')), false, 'a list inside a list is no form');
});

test('real verdict: the reason of a run with zero tests is the text the rule verify-zero reads', () => {
  const verdict = require('../scripts/lib/verdict');
  const judged = verdict.judge({ files: ['a.xml'], problems: [], total: 0, passed: 0, failed: 0, skipped: 0, result: { tests: [] } }, 0, null);
  assert.strictEqual(judged.status, 'red');
  const rule = causes.findRule(ev('verify.recorded', { scope: 'milestone', verdict: 'red', step: 'check', reason: judged.reasons[0] }), vocab);
  assert.strictEqual(rule.rule, 'verify-zero');
});
