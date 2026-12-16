'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { isolateGit, ctxFor, approveFixture } = require('./helpers/store');
const live = require('../scripts/lib/live');
const store = require('../scripts/lib/store');
const baseline = require('../scripts/lib/baseline');
const plandoc = require('../scripts/lib/plandoc');
const speclint = require('../scripts/lib/speclint');
const propose = require('../scripts/commands/propose');
const gate = require('../scripts/gates/spec');
const mutations = require('./fixtures/03-intake-discover-spec/mutations');
const { makeWorld, forgectl } = require('./fixtures/03-intake-discover-spec/world');

isolateGit();

const SPEC = `docs/${mutations.FEATURE}/spec.md`;
const RULES_KEY = 'docs/domain.md#rules:BR-014,BR-015,BR-016,BR-017';
const REMOTE = 'devsql01.corp.example';
const PLAN_PART = [
  '## Plan', '', '### Design notes', '', 'none', '', '### Coverage', '',
  '| Covers | Level | Note |', '|---|---|---|', '| AC-001.1..2 | unit | |', '',
  '### Verify commands', '', '```forge-verify', 'task: ./dev test', 'milestone: ./dev verify', 'final: ./dev verify',
  'results: TestResults/**/*.trx trx', '```', '', '### Tasks', '', '- [ ] T-001 Round per line (files: src/Reports/**)', '',
].join('\n');

const worlds = [];
test.after(() => worlds.forEach((world) => world.repo.cleanup()));

function world(options) {
  const made = makeWorld(options);
  worlds.push(made);
  return made;
}

function fresh(w) {
  return ctxFor(w.repo);
}

/** Record what the hooks and intake record before a spec proposal: the playback and the two checker runs. */
function checked(w) {
  const ctx = fresh(w);
  if (ctx.feature.control.tier !== 'S') store.append(ctx, 'playback.confirmed', { decisionsHash: 'sha256:00', tier: ctx.feature.control.tier, shape: null });
  for (const role of ['spec-checker', 'attacker']) store.append(ctx, 'agent.stopped', { role, task: null, status: 'done', blocked: false });
  return w;
}

/** Store a green baseline that fits the verify block of spec.md now, as forgectl baseline run does for tier S. */
function writeBaseline(repo, rel) {
  const ctx = ctxFor(repo);
  baseline.write(ctx, {
    kind: 'run', status: 'ok', baseSha: ctx.feature.control.base.sha, commands: ['./dev test'],
    verifyHash: baseline.verifyHash(plandoc.verifyBlock(repo.read(rel || SPEC))), runs: 2, total: 10, passed: 10,
    failed: [], skipped: [], flaky: [], mutates: [], level: 'full', cannotRun: [], durationMs: [10, 10], warnings: 0, reason: null,
  });
}

function smallWorld(options) {
  const w = world({ tier: 'S', ticket: null });
  const text = w.repo.read(SPEC);
  w.repo.write(SPEC, text.slice(0, text.indexOf('## Plan')) + PLAN_PART);
  if (!(options && options.noBaseline)) writeBaseline(w.repo);
  return w;
}

async function runLints(ctx) {
  const out = {};
  for (const lint of gate.lints(ctx)) out[lint.name] = await lint.run();
  return out;
}

function red(results) {
  return Object.keys(results).filter((name) => !results[name].ok && results[name].warn !== true);
}

function addRemoteTarget(w) {
  const text = JSON.stringify({ ConnectionStrings: { Default: `Server=${REMOTE},1433;Database=shop_dev;User Id=walker;Password=Walk-pw-771;` } }, null, 2) + '\n';
  w.repo.write('appsettings.Development.json', text);
}

async function proposeSpec(w) {
  const chunks = [];
  const ctx = ctxFor(w.repo, { command: 'propose', origin: 'cli', stream: { write(text) { chunks.push(String(text)); return true; } } });
  const code = await propose.runWith(ctx, ['spec'], null);
  ctx.out.finish();
  return { code, ctx, lines: chunks.join('').split('\n').slice(0, -1) };
}

test('the module has the four functions of the gate contract', () => {
  for (const name of ['documents', 'lints', 'summary', 'canApprove']) assert.strictEqual(typeof gate[name], 'function', name);
  assert.strictEqual(gate.onApproved, undefined);
});

test('documents: spec.md and the touched rule blocks of the domain file; decisions.md is not a gate document', () => {
  const w = world();
  assert.deepStrictEqual(gate.documents(fresh(w)), [
    { path: SPEC },
    { path: 'docs/domain.md', key: RULES_KEY, files: ['docs/domain.md'] },
  ]);
  const hashes = propose.lib.hashDocs(w.repo.top, gate.documents(fresh(w)));
  assert.deepStrictEqual(hashes.missing, []);
  assert.deepStrictEqual(Object.keys(hashes.hashes), [SPEC, RULES_KEY]);
  w.edit('spec', '- BR-014 new\n', '');
  w.edit('spec', '- BR-015 relied on\n', '');
  w.edit('spec', '- BR-016 new\n', '');
  w.edit('spec', '- BR-017 new\n', '');
  assert.deepStrictEqual(gate.documents(fresh(w)), [{ path: SPEC }], 'no rule change: only spec.md');
});

test('documents: the folders of the control record are used, not the text "docs/"', () => {
  const w = world();
  const ctx = fresh(w);
  ctx.feature.control.domainPath = 'specs/rules.md';
  assert.strictEqual(gate.documents(ctx)[1].path, 'specs/rules.md');
  assert.match(gate.documents(ctx)[1].key, /^specs\/rules\.md#rules:BR-014,/);
});

test('documents: tier S with a UI folder adds the UI set of area 10; tier M does not', () => {
  const small = smallWorld();
  const uiRel = `docs/${mutations.FEATURE}/ui/`;
  small.repo.write(uiRel + 'map.json', '{}\n');
  assert.strictEqual(gate.documents(fresh(small)).length, 2, 'no UI mode in the record: no UI entry');
  store.append(fresh(small), 'feature.updated', { extra: { ui: { mode: 'S' } } });
  const docs = gate.documents(fresh(small));
  assert.strictEqual(docs.length, 3);
  assert.deepStrictEqual([docs[2].path, docs[2].part, docs[2].key], [uiRel, 'ui', uiRel + '#ui:s']);
  assert.ok(docs[2].files.includes(uiRel + 'map.json'), JSON.stringify(docs[2].files));
  const hashes = propose.lib.hashDocs(small.repo.top, docs);
  assert.deepStrictEqual(hashes.missing, []);
  assert.match(hashes.hashes[uiRel + '#ui:s'], /^sha256:/);

  const medium = world();
  medium.repo.write(uiRel + 'map.json', '{}\n');
  store.append(fresh(medium), 'feature.updated', { extra: { ui: { mode: 'M' } } });
  assert.strictEqual(gate.documents(fresh(medium)).length, 2);
});

test('lints: one lint per rule code, so the approval stores the rule codes', () => {
  const w = world();
  const names = gate.lints(fresh(w)).map((lint) => lint.name);
  assert.deepStrictEqual(names.filter((name, i) => names.indexOf(name) !== i), []);
  for (const code of speclint.CODES.concat(['docs', 'T01', 'T02', 'T10', 'T15', 'T21', 'T25', 'T30', 'T60', 'T40', 'B01', 'B02', 'C01', 'C03', 'committed'])) {
    assert.ok(names.includes(code), code);
  }
  assert.ok(names.includes('signals'), 'the signals lint of area 09a is a lint of the gate');
  assert.ok(names.includes('rules'), 'the rules lint of area 09b is a lint of the gate');
  assert.ok(!names.includes('P3'), 'the plan part is linted in tier S only');
  const small = gate.lints(fresh(smallWorld())).map((lint) => lint.name);
  assert.ok(small.includes('P3') && small.includes('P4') && !small.includes('committed'));
});

test('the sample before the playback and the checker runs: L03 and L04 are red and canApprove refuses', async () => {
  const w = world();
  const results = await runLints(fresh(w));
  assert.deepStrictEqual(red(results), ['L03', 'L04']);
  assert.strictEqual(results.L04.lines.length, 2);
  const can = gate.canApprove(fresh(w));
  assert.strictEqual(can.ok, false);
  assert.match(can.reason, /^L03 the user has not confirmed the playback .*; L04 no finished forge:spec-checker run/);
  assert.strictEqual(typeof can.reason, 'string');
});

test('the green sample: every lint passes, canApprove is ok and carries the extras', async () => {
  const w = checked(world());
  const results = await runLints(fresh(w));
  assert.deepStrictEqual(red(results), []);
  assert.deepStrictEqual(Object.keys(results).filter((name) => results[name].warn), []);
  const can = gate.canApprove(fresh(w));
  assert.deepStrictEqual(can, {
    ok: true,
    reason: '',
    extras: {
      ui: false, tier: 'M', depth: 'standard', gates: ['design', 'plan', 'm<N>', 'finish'],
      shape: 'req=5,features=1,areas=2,data=none,contract=add,component=no,ui=existing,routes=yes',
      ruleIds: ['BR-014', 'BR-015', 'BR-016', 'BR-017'], acceptedTargets: [],
    },
  });
  assert.ok(JSON.stringify(can.extras).length < 1000, 'the extras fit a ledger event');
});

test('a red lint of each family reaches the gate: table, join, budget, cite', async () => {
  const table = checked(world());
  table.edit('spec', '| BR-014.5 | Paid | * | exported | normal |\n', '');
  assert.ok(red(await runLints(fresh(table))).includes('L42'), 'a partition combination without a row');

  const join = checked(world());
  join.edit('spec', 'source: D-006', 'source: D-099');
  const joined = await runLints(fresh(join));
  assert.ok(red(joined).some((name) => /^T/.test(name)), JSON.stringify(red(joined)));

  const big = checked(world());
  big.edit('spec', '## Goals\n', '## Goals\n' + Array.from({ length: 90 }, (_, i) => `- filler goal ${i}`).join('\n') + '\n');
  assert.ok(red(await runLints(fresh(big))).includes('B01'));

  const cite = checked(world());
  cite.edit('decisions', 'check: verified; carrier: R-002, BR-014', 'check: unverified; carrier: R-002, BR-014');
  const cited = await runLints(fresh(cite));
  assert.ok(red(cited).includes('C03'), JSON.stringify(red(cited)));
  assert.strictEqual(gate.canApprove(fresh(cite)).ok, false);
});

test('signals: the lint of area 09a reaches the gate; a line that L12 reports is not reported twice', async (t) => {
  const signals = require('../scripts/lib/signals');
  const twice = checked(world());
  const text = twice.repo.read(SPEC);
  const first = /^Signals: .*$/m.exec(text)[0];
  twice.edit('spec', first + '\n', first + '\n' + first + '\n');
  twice.repo.commit('docs');
  const doubled = await runLints(fresh(twice));
  assert.deepStrictEqual(red(doubled), ['signals']);
  assert.deepStrictEqual(doubled.signals.lines, ['R-001 has 2 "Signals:" lines, exactly one is allowed (line 36)']);
  assert.match(gate.canApprove(fresh(twice)).reason, /^signals R-001 has 2 "Signals:" lines/);

  const none = checked(world());
  none.edit('spec', first + '\n', '');
  none.repo.commit('docs');
  const missing = await runLints(fresh(none));
  assert.deepStrictEqual(red(missing), ['L12']);
  assert.deepStrictEqual(missing.signals, { ok: true, lines: [] });

  const real = signals.lint;
  t.after(() => {
    signals.lint = real;
  });
  signals.lint = () => { throw new Error('boom'); };
  const broken = await runLints(fresh(checked(world())));
  assert.deepStrictEqual(red(broken), ['signals']);
  assert.deepStrictEqual(broken.signals.lines, ['the signals lint could not run: boom']);
});

test('rules: the green sample of the gate spec is green in the real rules lint of area 09b, for tier M and tier S', async () => {
  const rules = require('../scripts/lib/rules');
  for (const w of [checked(world()), checked(smallWorld())]) {
    const tierName = fresh(w).feature.control.tier;
    assert.deepStrictEqual(rules.lint(fresh(w), 'spec').problems, [], `tier ${tierName}: the spec part of the design gate`);
    const results = await runLints(fresh(w));
    assert.deepStrictEqual(results.rules, { ok: true, lines: [] }, `tier ${tierName}`);
    assert.deepStrictEqual(red(results), [], `tier ${tierName}`);
  }
});

test('BK-025: an accepted risk whose decision the user did not record stops the gate spec and names the line to type', async () => {
  const w = checked(world({ recorded: false }));
  const results = await runLints(fresh(w));
  assert.deepStrictEqual(red(results), ['rules']);
  assert.match(results.rules.lines[0], /^AB-002 line \d+: accepted risk: D-007 is not recorded by the user\. .*: \/forge:approve D-007 [0-9a-f]{6}$/);
});

test('rules: an error that only the real rules lint finds is red at the gate spec; an L error is shown once', async () => {
  const second = [
    '<!-- forge:rule BR-016 -->', '- count: 0..0 | 1..', '', '| row | count | result | kind |', '|---|---|---|---|',
    '| BR-016.5 | 0 | no file | edge |', '| BR-016.6 | 1 | file created | normal |', '', '## State machines',
  ].join('\n');
  const w = checked(world());
  w.edit('spec', '## State machines', second);
  w.repo.commit('docs');
  const results = await runLints(fresh(w));
  assert.deepStrictEqual(red(results), ['rules']);
  assert.strictEqual(results.rules.lines.length, 1);
  assert.match(results.rules.lines[0], /^BR-016 line \d+: has two blocks/);
  assert.match(gate.canApprove(fresh(w)).reason, /^rules BR-016 line \d+: has two blocks/);

  const twice = checked(world());
  const row = /^\| BR-014\.1 \|.*\n/m.exec(twice.repo.read(SPEC))[0];
  twice.edit('spec', row, row + row.replace('BR-014.1', 'BR-014.x'));
  twice.repo.commit('docs');
  const doubled = await runLints(fresh(twice));
  assert.deepStrictEqual(red(doubled), ['L40']);
  assert.deepStrictEqual(doubled.rules, { ok: true, lines: [] });
});

test('rules: an ID that an L rule reports is not reported twice; a throw is red, not a crash', async (t) => {
  const rules = require('../scripts/lib/rules');
  const real = rules.lint;
  t.after(() => {
    rules.lint = real;
  });
  const calls = [];
  rules.lint = (ctx, gateName) => {
    calls.push(gateName);
    return { ok: false, problems: ['unused'], errors: [{ id: 'R-001', line: 30, msg: 'shown by L12 already' }, { id: 'BR-014', line: 12, msg: 'has two blocks; a rule has one table' }] };
  };
  const w = checked(world());
  w.edit('spec', /^Signals: .*$/m.exec(w.repo.read(SPEC))[0] + '\n', '');
  w.repo.commit('docs');
  const results = await runLints(fresh(w));
  assert.deepStrictEqual(calls, ['spec']);
  assert.deepStrictEqual(red(results), ['L12', 'rules']);
  assert.deepStrictEqual(results.rules.lines, ['BR-014 line 12: has two blocks; a rule has one table']);
  assert.match(gate.canApprove(fresh(w)).reason, /rules BR-014 line 12: has two blocks/);

  rules.lint = () => { throw new Error('boom'); };
  const broken = await runLints(fresh(checked(world())));
  assert.deepStrictEqual(red(broken), ['rules']);
  assert.deepStrictEqual(broken.rules.lines, ['the rules lint could not run: boom']);

  rules.lint = () => ({ ok: true, problems: [], errors: [] });
  const older = checked(world());
  const ctx = fresh(older);
  approveFixture(ctx, 'spec', [SPEC, RULES_KEY], { lintSet: gate.lints(ctx).map((lint) => lint.name).filter((name) => name !== 'rules') });
  rules.lint = () => ({ ok: false, problems: [], errors: [{ id: 'BR-015', line: 0, msg: 'new rule of the lint' }] });
  const warned = await runLints(fresh(older));
  assert.deepStrictEqual(red(warned), []);
  assert.deepStrictEqual(warned.rules, { ok: false, warn: true, lines: ['BR-015: new rule of the lint'] });
});

test('a missing spec.md: the lint "docs" is red with the way out, nothing throw', async () => {
  const w = checked(world());
  fs.rmSync(path.join(w.repo.top, ...SPEC.split('/')));
  const results = await runLints(fresh(w));
  assert.deepStrictEqual(red(results), ['docs']);
  assert.deepStrictEqual(results.docs.lines, [`${SPEC} does not exist. Create it from templates/spec.md (forgectl guide spec).`]);
  assert.strictEqual(gate.canApprove(fresh(w)).ok, false);
  assert.strictEqual(gate.summary(fresh(w)).what.length, 1);
});

test('change: the lint runs first and is red while an open change has no fresh impact run', async (t) => {
  const changeimpact = require('../scripts/lib/changeimpact');
  const w = checked(world());
  assert.strictEqual(gate.lints(fresh(w))[0].name, 'change');
  assert.deepStrictEqual(red(await runLints(fresh(w))), []);
  const real = changeimpact.isFresh;
  t.after(() => {
    changeimpact.isFresh = real;
  });
  changeimpact.isFresh = () => ({ ok: false, msg: 'Change C-1 is open and has no impact run. Run forgectl change impact.' });
  const results = await runLints(fresh(w));
  assert.deepStrictEqual(red(results), ['change']);
  assert.deepStrictEqual(results.change.lines, ['Change C-1 is open and has no impact run. Run forgectl change impact.']);
  const verdict = gate.canApprove(fresh(w));
  assert.strictEqual(verdict.ok, false);
  assert.match(verdict.reason, /Change C-1 is open/);
});

test('committed (tier M and L): a gate document with an open change is red; tier S has no such lint', async () => {
  const w = checked(world());
  w.edit('spec', 'Export one month as CSV', 'Export one month as a CSV file');
  const results = await runLints(fresh(w));
  assert.deepStrictEqual(red(results), ['committed']);
  assert.match(results.committed.lines[0], new RegExp(`^not committed: ${SPEC}\\. Commit the documents of this gate first`));
  w.repo.commit('docs');
  assert.deepStrictEqual(red(await runLints(fresh(w))), []);
  w.repo.write('docs/domain.md', w.repo.read('docs/domain.md') + '\n');
  assert.deepStrictEqual(red(await runLints(fresh(w))), ['committed'], 'the domain file is a gate document too');

  const small = checked(smallWorld());
  assert.deepStrictEqual(red(await runLints(fresh(small))), [], 'tier S commits its documents once, at finish');
});

test('a rule code that the last approval did not hold is a warning, not a failure', async () => {
  const w = world();
  const first = fresh(w);
  store.append(first, 'playback.confirmed', { decisionsHash: 'sha256:00', tier: 'M', shape: null });
  const older = gate.lints(first).map((lint) => lint.name).filter((name) => name !== 'L04');
  approveFixture(first, 'spec', [SPEC, RULES_KEY], { lintSet: older });
  const results = await runLints(fresh(w));
  assert.deepStrictEqual(red(results), []);
  assert.strictEqual(results.L04.ok, false);
  assert.strictEqual(results.L04.warn, true);
  assert.strictEqual(gate.canApprove(fresh(w)).ok, true);

  const strict = world();
  const ctx = fresh(strict);
  store.append(ctx, 'playback.confirmed', { decisionsHash: 'sha256:00', tier: 'M', shape: null });
  approveFixture(ctx, 'spec', [SPEC, RULES_KEY], { lintSet: gate.lints(ctx).map((lint) => lint.name) });
  assert.deepStrictEqual(red(await runLints(fresh(strict))), ['L04'], 'a code of the approved set stays an error');
});

test('hashes: an edit of a touched rule closes the gate, an edit of another rule or of the glossary does not', () => {
  const w = checked(world());
  const other = '\n- BR-020 [state] An export file is kept for 30 days.\n  status: confirmed (D-001, 2026-12-05); source: user; area: invoicing\n';
  w.repo.write('docs/domain.md', w.repo.read('docs/domain.md') + other);
  approveFixture(fresh(w), 'spec', [SPEC, RULES_KEY]);
  const before = live.hashKey(w.repo.top, RULES_KEY);
  assert.match(before, /^sha256:[0-9a-f]{64}$/);
  w.repo.write('docs/domain.md', w.repo.read('docs/domain.md').replace('kept for 30 days', 'kept for 90 days').replace('- invoice: a bill', '- invoice: one bill'));
  assert.strictEqual(live.hashKey(w.repo.top, RULES_KEY), before);
  const same = fresh(w).feature.control;
  assert.deepStrictEqual(live.hashesFor(w.repo.top, same).spec, same.gates.spec.approved.hashes);
  w.repo.write('docs/domain.md', w.repo.read('docs/domain.md').replace('Drafts are never exported.', 'Drafts are exported too.'));
  assert.notStrictEqual(live.hashKey(w.repo.top, RULES_KEY), before);
  const control = fresh(w).feature.control;
  assert.notDeepStrictEqual(live.hashesFor(w.repo.top, control).spec, control.gates.spec.approved.hashes);
  assert.strictEqual(store.lockState(fresh(w)).why, 'stale');
});

test('data targets: a target that is not local and has no answer stops the approval; excluded and accepted ones are shown', () => {
  const w = checked(world());
  addRemoteTarget(w);
  const state = gate.targetState(fresh(w));
  assert.deepStrictEqual([state.open.length, state.undecided.length, state.open[0].includes(REMOTE)], [1, 1, true]);
  const name = state.open[0];
  const open = gate.canApprove(fresh(w));
  assert.strictEqual(open.ok, false);
  assert.strictEqual(open.reason, `A target that is not local is neither accepted nor excluded: ${name}.`);
  assert.ok(gate.summary(fresh(w)).extra.some((line) => line.startsWith('Data targets: ') && line.endsWith(`NOT DECIDED: ${name}`)));

  store.append(fresh(w), 'targets.confirmed', { mapHash: 'x', open: [name.toLowerCase()], accepted: [], decision: null, unitOnly: true });
  const excluded = gate.canApprove(fresh(w));
  assert.deepStrictEqual([excluded.ok, excluded.reason, excluded.extras.acceptedTargets], [true, '', []]);
  const shown = gate.summary(fresh(w));
  assert.ok(shown.extra.some((line) => line.includes(`excluded: ${name} (integration tests not verified here)`)), shown.extra.join('\n'));
  assert.ok(shown.notVerified.some((line) => line.includes(name)));
  assert.deepStrictEqual(shown.weakened, []);

  store.append(fresh(w), 'targets.confirmed', { mapHash: 'x', open: [name.toLowerCase()], accepted: [name.toLowerCase()], decision: 'D-009', unitOnly: false });
  const accepted = gate.canApprove(fresh(w));
  assert.deepStrictEqual([accepted.ok, accepted.extras.acceptedTargets], [true, [name]]);
  assert.deepStrictEqual(gate.summary(fresh(w)).weakened, [`data target ${name} is not local and accepted (D-009)`]);
  assert.doesNotMatch(JSON.stringify([gate.summary(fresh(w)), accepted]), /Walk-pw-771|walker/, 'names only, never a credential');
});

test('summary: the contract shape, at most 34 lines, the lists of the sample', () => {
  const w = checked(world());
  const s = gate.summary(fresh(w));
  assert.deepStrictEqual(Object.keys(s).sort(), ['extra', 'notVerified', 'sourcesNotChecked', 'veto', 'weakened', 'what']);
  for (const key of Object.keys(s)) assert.ok(Array.isArray(s[key]) && s[key].every((line) => typeof line === 'string' && !line.includes('\n')), key);
  assert.ok(s.what.length <= 3 && s.extra.length <= 20);
  assert.ok(s.what.length + s.extra.length + s.sourcesNotChecked.length + s.weakened.length + s.notVerified.length + s.veto.length <= 34);
  assert.match(s.what[0], /size M, depth standard\. Gates after this: design, plan, m<N>, finish$/);
  assert.strictEqual(s.what[1], `Read: ${SPEC} (68 prose lines, 5 tables)`);
  assert.strictEqual(s.what[2], 'Requirements 5, criteria 12');
  const extra = s.extra.join('\n');
  assert.match(extra, /^Rules: BR-014 new, BR-015 relied on, BR-016 new, BR-017 new\. Edge rows 11, abuse rows 4, 9 unlisted state pairs rejected\.$/m);
  assert.match(extra, /^Please check these values: BR-014\.2 /m);
  assert.match(extra, /^Read by Claude, not checked by a script: FIN-1234 description 2026-12-01$/m);
  assert.match(extra, /^Accepted without evidence: D-005 .*, D-006 /m);
  assert.match(extra, /^Conflicts you decided: D-002 Are voided invoices exported$/m);
  assert.match(extra, /^Taken from sources, not asked: D-004 /m);
  assert.match(extra, /^Accepted risks: D-007 /m);
  assert.match(extra, /^Open assumptions: A-001 /m);
  assert.match(extra, /^Not yet specified: N-001 .* \(owner: compliance officer, due: plan\)$/m);
  assert.match(extra, /^Checked by: spec-checker \(1 run\), attacker \(1 run\)$/m);
  assert.doesNotMatch(extra, /^Changed since you last saw it/m, 'first proposal');
  assert.deepStrictEqual(s.sourcesNotChecked, ['domain (2 rules)', 'code (2 rules)', 'ticket (2 rules)']);
  assert.deepStrictEqual(s.veto, ['D-008 Rollout']);
  assert.match(s.notVerified[0], /^nothing was run\. A green spec says the documents are consistent, not that the rules are right\.$/);
  assert.ok(s.extra.every((line) => line.length <= 200));
});

test('summary: after an approval each rule is marked new, changed, unchanged or removed against the approved copy', () => {
  const w = checked(world());
  const ctx = fresh(w);
  const dir = path.join(ctx.feature.paths.approved, 'spec');
  for (const rel of [SPEC, 'docs/domain.md']) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), w.repo.read(rel));
  }
  approveFixture(ctx, 'spec', [SPEC, RULES_KEY]);
  const same = gate.summary(fresh(w)).extra.join('\n');
  assert.match(same, /^Rules since the last approval: BR-014 unchanged \(spec: new\), BR-015 unchanged \(spec: relied on\), BR-016 unchanged \(spec: new\), BR-017 unchanged \(spec: new\)\. Edge rows /m);
  w.edit('domain', 'One export holds at most 10,000 invoices.', 'One export holds at most 20,000 invoices.');
  w.edit('spec', '- BR-017 new', '- BR-018 new');
  const extra = gate.summary(fresh(w)).extra.join('\n');
  assert.match(extra, /^Rules since the last approval: BR-016 changed \(spec: new\), BR-018 new \(spec: new\), BR-017 removed, 2 unchanged\. Edge rows /m);
  assert.doesNotMatch(extra, /^Rules: /m);
});

test('summary: a changed rule behind ten unchanged ones is named first, so the cut line still shows it', () => {
  const w = checked(world());
  const more = Array.from({ length: 10 }, (_, i) => `- BR-${100 + i} relied on`).join('\n');
  w.edit('spec', '- BR-014 new', `${more}\n- BR-014 new`);
  const ctx = fresh(w);
  const dir = path.join(ctx.feature.paths.approved, 'spec');
  for (const rel of [SPEC, 'docs/domain.md']) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), w.repo.read(rel));
  }
  approveFixture(ctx, 'spec', [SPEC, RULES_KEY]);
  const line = () => gate.summary(fresh(w)).extra.find((item) => item.startsWith('Rules since the last approval: '));
  assert.match(line(), /^Rules since the last approval: no rule changed \(14 unchanged\)\. /);
  w.edit('domain', 'One export holds at most 10,000 invoices.', 'One export holds at most 20,000 invoices.');
  assert.match(line(), /^Rules since the last approval: BR-016 changed \(spec: new\), 13 unchanged\. /);
});

test('summary: a manual criterion is counted with its reason; an empty list gives no line', () => {
  const w = checked(world());
  w.edit('spec', '- AC-005.1:', '- AC-005.1 [manual: no test tool for the audit screen]:');
  assert.strictEqual(gate.summary(fresh(w)).what[2], 'Requirements 5, criteria 12 (1 manual: AC-005.1 no test tool for the audit screen)');
  const small = gate.summary(fresh(checked(smallWorld())));
  assert.ok(!small.extra.some((line) => /^(Accepted risks|Open assumptions|Not yet specified|Conflicts you decided):/.test(line)), small.extra.join('\n'));
  assert.deepStrictEqual(small.veto, []);
});

test('propose spec with the real module: the proposal is saved with the rule codes and names the changed IDs the second time', async () => {
  const w = checked(world());
  const first = await proposeSpec(w);
  assert.strictEqual(first.code, 0, first.lines.join('\n'));
  assert.ok(first.lines.length <= 40, `${first.lines.length} lines`);
  assert.match(first.lines[0], /^PROPOSAL spec {2}feature fin-1234-invoice-export {2}tier M {2}\(proposal 1 for this gate\)$/);
  assert.ok(first.lines.includes('Veto list (O3): D-008 Rollout'));
  assert.ok(first.lines.includes('Weakened: none'));
  assert.match(first.lines[first.lines.length - 1], /^To approve, the user types alone on one line: {2}\/forge:approve spec [0-9a-f]{6}$/);
  const event = store.lastEvent(first.ctx, 'gate.proposed');
  assert.deepStrictEqual(Object.keys(event.data.hashes), [SPEC, RULES_KEY]);
  assert.deepStrictEqual(event.data.lintSet, gate.lints(fresh(w)).map((lint) => lint.name));
  assert.ok(event.data.lintSet.includes('L42') && event.data.lintSet.includes('T10'));

  w.edit('spec', 'Voided invoices\n', 'Voided and cancelled invoices\n');
  w.repo.commit('docs 2');
  const second = await proposeSpec(w);
  assert.strictEqual(second.code, 0, second.lines.join('\n'));
  assert.ok(second.lines.some((line) => /^Changed since you last saw it: R-002 .* \(text\)$/.test(line)), second.lines.join('\n'));
  assert.ok(second.lines.length <= 40);
});

test('propose spec through the real CLI: a red lint refuses with P06 and names the rule codes', () => {
  const w = world();
  const run = forgectl(w, ['propose', 'spec']);
  assert.strictEqual(run.code, 1, run.out + run.err);
  assert.match(run.out, /^REFUSED P06: lint failed: L03, L04\. Fix and propose again\. Log: /m);
  assert.strictEqual(store.lastEvent(fresh(w), 'gate.proposed'), null);
});

test('tier S: the plan part is linted, the summary adds the plan lines, the gate after spec is finish', async () => {
  const bare = checked(world({ tier: 'S', ticket: null }));
  assert.deepStrictEqual(red(await runLints(fresh(bare))), ['P3', 'P4', 'baseline'], 'the sample has no verify block, no coverage row and no baseline');
  const w = checked(smallWorld());
  assert.deepStrictEqual(red(await runLints(fresh(w))), []);
  assert.ok(!fs.existsSync(path.join(w.repo.top, 'docs', mutations.FEATURE, 'decisions.md')), 'tier S has one document');
  assert.deepStrictEqual(gate.documents(fresh(w)).map((doc) => doc.key || doc.path), [SPEC, 'docs/domain.md#rules:BR-015']);
  const s = gate.summary(fresh(w));
  assert.match(s.what[0], /size S, depth standard\. Gates after this: finish$/);
  assert.ok(s.extra.some((line) => /^Plan tasks: 1 \(T-001\)$/.test(line)), s.extra.join('\n'));
  assert.ok(s.extra.some((line) => /^Plan verify: task /.test(line)));
  const can = gate.canApprove(fresh(w));
  assert.deepStrictEqual([can.ok, can.extras.tier, can.extras.gates, can.extras.ui], [true, 'S', ['finish'], false]);
});

test('BK-080: tier S runs the baseline lint of the gate plan on the plan part of spec.md', async () => {
  const w = checked(smallWorld({ noBaseline: true }));
  const none = await runLints(fresh(w));
  assert.deepStrictEqual(red(none), ['baseline']);
  assert.deepStrictEqual(none.baseline.lines, ['Gate spec needs a baseline for this verify block. Run forgectl baseline run. (no baseline is recorded)']);
  assert.strictEqual(gate.canApprove(fresh(w)).ok, false);
  assert.ok(gate.lintNames(fresh(w)).includes('baseline'));
  assert.ok(!gate.lintNames(fresh(world())).includes('baseline'), 'tier M has the baseline lint at the plan gate');
  writeBaseline(w.repo);
  assert.deepStrictEqual(red(await runLints(fresh(w))), []);
  w.repo.write(SPEC, w.repo.read(SPEC).replace('final: ./dev verify', 'final: ./dev verify --all'));
  const changed = await runLints(fresh(w));
  assert.deepStrictEqual(red(changed), ['baseline']);
  assert.match(changed.baseline.lines[0], /\(the verify block changed after the baseline run\)$/);
});

test('tier S: a manifest file in the plan part is red at the spec gate (lint "tier") and in lint all, before any code', async () => {
  const w = checked(smallWorld());
  w.repo.write(SPEC, w.repo.read(SPEC).replace('(files: src/Reports/**)', '(files: src/Reports/**, package.json)'));
  const results = await runLints(fresh(w));
  assert.deepStrictEqual(red(results), ['tier']);
  assert.match(results.tier.lines[0], /^Tier S does not fit: the plan part names package\.json \(manifest file\)\. Ask the user, then run forgectl change tier M\.$/);
  assert.strictEqual(gate.lintNames(fresh(w)).includes('tier'), true);
  assert.strictEqual(gate.lintNames(fresh(world())).includes('tier'), false, 'tier M has the tier lint at the plan gate');
  const all = forgectl(w, ['lint', 'all']);
  assert.strictEqual(all.code, 1, all.out + all.err);
  assert.match(all.out, /^lint all: FAIL .*, tier FAIL$/m);
  assert.match(all.out, /^tier: FAIL {2}Tier S does not fit: the plan part names package\.json/m);
});

test('extras.ui is true only when the UI track of tier M or L was started', () => {
  const w = checked(world());
  const ctx = fresh(w);
  ctx.feature.control.extra = { ui: { mode: 'M-existing' } };
  assert.strictEqual(gate.canApprove(ctx).extras.ui, true);
  ctx.feature.control.extra = { ui: { mode: 'none' } };
  assert.strictEqual(gate.canApprove(ctx).extras.ui, false);
  ctx.feature.control.extra = { ui: { mode: 'S-text' } };
  assert.strictEqual(gate.canApprove(ctx).extras.ui, false);
});

test('scenario s-rounding: check, arm, one document, lint, propose through the real CLI (tier S, 2 gates, no decisions.md)', () => {
  const { makeRepo } = require('./helpers/repo');
  const { touchAlive } = require('./helpers/store');
  const code = fs.readFileSync(path.join(mutations.SAMPLE, 'src', 'Reports', 'ReportBuilder.cs'), 'utf8');
  const repo = makeRepo({ files: { 'src/Reports/ReportBuilder.cs': code, 'docs/domain.md': mutations.base().domain } });
  const w = { repo };
  worlds.push(w);
  const shape = 'features=1,req=1,areas=1,data=none,contract=none,component=no,ui=none,routes=no,tags=money';
  touchAlive(repo);
  const check = forgectl(w, ['intake', 'check', '--shape', shape, '--title', 'VAT rounding per line']);
  assert.strictEqual(check.code, 0, check.out + check.err);
  const next = check.lines.find((line) => line.startsWith('next'));
  assert.match(next, /forgectl intake arm --slug \S+ --title "VAT rounding per line" --tier S --depth standard /);
  const slug = /--slug (\S+)/.exec(next)[1];
  const arm = forgectl(w, ['intake', 'arm', '--slug', slug, '--title', 'VAT rounding per line', '--tier', 'S', '--depth', 'standard', '--shape', shape]);
  assert.strictEqual(arm.code, 0, arm.out + arm.err);
  assert.ok(arm.lines.some((line) => /^gates\s+spec, finish$/.test(line)), arm.out);
  touchAlive(repo);

  const spec = fs.readFileSync(path.join(__dirname, 'fixtures', '03-intake-discover-spec', 'sample-s', 'spec.md'), 'utf8');
  repo.write(`docs/${slug}/spec.md`, spec.slice(0, spec.indexOf('## Plan')) + PLAN_PART);
  writeBaseline(repo, `docs/${slug}/spec.md`);
  const red = forgectl(w, ['propose', 'spec']);
  assert.strictEqual(red.code, 1, red.out);
  assert.match(red.out, /^REFUSED P06: lint failed: L04\. /m);

  const ctx = fresh(w);
  for (const role of ['spec-checker', 'attacker']) store.append(ctx, 'agent.stopped', { role, task: null, status: 'done', blocked: false });
  const all = forgectl(w, ['lint', 'all']);
  assert.strictEqual(all.code, 0, all.out + all.err);
  const proposed = forgectl(w, ['propose', 'spec']);
  assert.strictEqual(proposed.code, 0, proposed.out + proposed.err);
  assert.ok(proposed.lines.length <= 40);
  assert.match(proposed.out, new RegExp(`^PROPOSAL spec {2}feature ${slug} {2}tier S `, 'm'));
  assert.match(proposed.out, /^What it is: Spec "VAT rounding per line" \(\S+\): size S, depth standard\. Gates after this: finish$/m);
  assert.match(proposed.out, /^Plan tasks: 1 \(T-001\)$/m);
  assert.match(proposed.out, /^Changed outside docs: none$/m);
  assert.ok(!fs.existsSync(path.join(repo.top, 'docs', slug, 'decisions.md')));
  const event = store.lastEvent(fresh(w), 'gate.proposed');
  assert.deepStrictEqual(Object.keys(event.data.hashes), [`docs/${slug}/spec.md`, 'docs/domain.md#rules:BR-015']);
  assert.ok(!event.data.lintSet.includes('committed') && event.data.lintSet.includes('P3'));
});

test('extras.ui: an intake shape with UI starts the UI track at spec approval, even before forgectl ui init', () => {
  const w = checked(world());
  const ctx = fresh(w);
  const init = require('../scripts/lib/ui-init');
  ctx.feature.control.extra = { shape: { ui: 'new' } };
  const mode = init.decideMode(ctx).mode;
  assert.strictEqual(gate.canApprove(ctx).extras.ui, !/^(none|S)/.test(mode), mode);
  w.repo.write(SPEC, w.repo.read(SPEC) + '\n- AC-90: the user sees the screen SC-001 with a new form and a button to save.\n');
  const withScreen = fresh(w);
  withScreen.feature.control.extra = { shape: { ui: 'new' } };
  assert.match(init.decideMode(withScreen).mode, /^M/);
  const can = gate.canApprove(withScreen);
  assert.strictEqual(can.extras.ui, true);
  assert.ok(can.extras.gates.includes('ui-kit') && can.extras.gates.includes('ui-flows'), can.extras.gates.join(', '));
  withScreen.feature.control.extra = { shape: { ui: 'none' } };
  assert.strictEqual(gate.canApprove(withScreen).extras.ui, false);
  withScreen.feature.control.extra = { shape: { ui: 'new' }, ui: { mode: 'none' } };
  assert.strictEqual(gate.canApprove(withScreen).extras.ui, false, 'the mode of ui init wins');
});

test('BK-101: propose spec is refused while a blocker row of the spec-checker has no D-, question or note', async () => {
  const DECISIONS = `docs/${mutations.FEATURE}/decisions.md`;
  const w = checked(world());
  const rows = [
    { severity: 'blocker', kind: 'contradiction', ids: 'AC-001.1, BR-014.3', scenario: 'A voided invoice is both in and out of the file.', ask: 'Which one wins?' },
    { severity: 'blocker', kind: 'untestable', ids: 'AC-002.1', scenario: 'The rounding is not named.', ask: 'Half up?' },
    { severity: 'note', kind: 'blank', ids: 'R-003', scenario: 'No owner.', ask: 'none' },
  ];
  store.append(fresh(w), 'checker.rows', { role: 'spec-checker', gate: 'spec', agentId: 'a-1', rows });
  const results = await runLints(fresh(w));
  assert.deepStrictEqual(red(results), ['checker']);
  assert.strictEqual(results.checker.lines.length, 2, results.checker.lines.join('\n'));
  assert.match(results.checker.lines[0], /^spec-checker blocker AC-001\.1, BR-014\.3 \(contradiction\) has no D-, question or note: A voided invoice/);
  const refused = await proposeSpec(w);
  assert.strictEqual(refused.code, 1, refused.lines.join('\n'));
  assert.ok(refused.lines.some((line) => /^REFUSED P06: lint failed: checker\./.test(line)), refused.lines.join('\n'));
  assert.strictEqual(gate.canApprove(fresh(w)).ok, false);

  const old = '- D-090 scope decided 2000-01-01 round-1\n  Q: Old question on AC-002.1? A: yes.\n  picked: free; basis: none; check: n/a; carrier: AC-002.1\n';
  w.repo.write(DECISIONS, w.repo.read(DECISIONS) + old);
  store.append(fresh(w), 'note.added', { text: 'about BR-014.30 and XAC-001.1, not the row' });
  assert.strictEqual((await runLints(fresh(w))).checker.lines.length, 2, 'an item older than the run, and a longer or other ID, do not count');

  const today = new Date().toISOString().slice(0, 10);
  const asked = `- D-091 scope decided ${today} round-3\n  Q: Is VAT of AC-002.1 rounded half up? A: Yes.\n  picked: recommended; basis: none; check: n/a; carrier: AC-002.1\n`;
  w.repo.write(DECISIONS, w.repo.read(DECISIONS) + asked);
  store.append(fresh(w), 'note.added', { text: 'closed spec-checker blocker BR-014.3: the rule row is right, AC-001.1 was fixed' });
  w.repo.commit('docs');
  const done = await runLints(fresh(w));
  assert.deepStrictEqual(red(done), [], JSON.stringify(done));

  store.append(fresh(w), 'checker.rows', { role: 'spec-checker', gate: 'spec', agentId: 'a-2', rows: [Object.assign({}, rows[1], { ids: 'R-004' })] });
  assert.deepStrictEqual(red(await runLints(fresh(w))), ['checker'], 'the last run counts');
  store.append(fresh(w), 'checker.rows', { role: 'spec-checker', gate: 'design', agentId: 'a-3', rows: [] });
  assert.deepStrictEqual(red(await runLints(fresh(w))), ['checker'], 'a run of another gate does not count');
  store.append(fresh(w), 'checker.rows', { role: 'spec-checker', gate: 'spec', agentId: 'a-4', rows: [] });
  assert.deepStrictEqual(red(await runLints(fresh(w))), []);
});

function approvedWith(w, version, rulesHash) {
  const ctx = fresh(w);
  ctx.version = version;
  const key = 'docs/domain.md#rules:BR-015';
  const hashes = { [SPEC]: live.hashKey(w.repo.top, SPEC), [key]: rulesHash || live.hashKey(w.repo.top, key) };
  approveFixture(ctx, 'spec', hashes, { lintSet: gate.lintNames(ctx) });
}

test('BK-059: an approval of 1.1.0 with the old rule hash closes once; the texts name the upgrade and the next command', async () => {
  const w = checked(smallWorld());
  approvedWith(w, '1.1.0', 'sha256:' + '0'.repeat(64));
  const status = forgectl(w, ['status']);
  assert.match(status.out, /^check: the rules in docs\/domain\.md need a new approval: forge was updated [^\n]*, or a rule changed\. Run: forgectl propose spec\. Then the user types the line that it prints$/m);
  const next = forgectl(w, ['next']);
  assert.match(next.out, /^next \(claude\): forgectl propose spec, then the user types the line that it prints$/m);
  assert.match(next.out, /^Run: forgectl propose spec \. Show its output and stop\./m);
  const pre = require('../scripts/lib/gate');
  const view = pre.fromView(store.gateView(w.repo.top));
  assert.strictEqual(view.lock.upgrade, true);
  assert.match(pre.messages['G-UPGRADED']({ file: view.lock.file, gate: view.lock.gate }), /^forge: code is locked\. The rules in docs\/domain\.md need a new approval of gate spec: forge was updated [^\n]* Run: forgectl propose spec ,/);
  checked(w);
  const proposed = await proposeSpec(w);
  assert.strictEqual(proposed.code, 0, proposed.lines.join('\n'));
  approvedWith(w, '1.2.0');
  assert.strictEqual(store.gateView(w.repo.top).lock.code, 'open', 'one new approval is enough');
});

test('BK-059: a rule that changed after an approval of 1.2.0 is a change, not an upgrade', () => {
  const w = checked(smallWorld());
  approvedWith(w, '1.2.0');
  const domain = w.repo.read('docs/domain.md');
  assert.match(domain, /^### Area: /m);
  w.repo.write('docs/domain.md', domain.replace(/^### Area: .*$/gm, '### Area: other'));
  const view = store.gateView(w.repo.top);
  assert.deepStrictEqual([view.lock.why, view.lock.upgrade], ['stale', undefined]);
  assert.match(forgectl(w, ['status']).out, /docs\/domain\.md changed after the approval of gate spec/);
});

test('BK-108: tier S with UI mode S refuses the spec proposal while the ui folder is missing', async () => {
  const w = checked(smallWorld());
  const uiRel = `docs/${mutations.FEATURE}/ui/`;
  assert.strictEqual((await proposeSpec(w)).code, 0, 'no UI mode: no ui folder is needed');
  approvedWith(w, '1.2.0');
  store.append(fresh(w), 'feature.updated', { extra: { ui: { mode: 'S-text' } } });
  assert.ok((await runLints(fresh(w))).docs.ok, 'mode S-text has no ui folder');
  store.append(fresh(w), 'feature.updated', { extra: { ui: { mode: 'S' } } });
  w.repo.write(SPEC, w.repo.read(SPEC).replace('T-001 Round per line', 'T-001 Round each line'));
  checked(w);
  const refused = await proposeSpec(w);
  assert.strictEqual(refused.code, 1, refused.lines.join('\n'));
  assert.match(refused.lines.join('\n'), /^REFUSED P06: lint failed: docs\./m);
  const lint = (await runLints(fresh(w))).docs;
  assert.deepStrictEqual(lint, { ok: false, lines: [`ui UI mode S: the folder ${uiRel} is missing. It is approved with the spec. Run: forgectl ui init --mode S , then propose again.`] });
  const ctx = fresh(w);
  assert.strictEqual(gate.lints(ctx).find((item) => item.name === 'docs').run().ok, false);
  w.repo.write(uiRel + 'map.json', '{}\n');
  assert.ok(gate.lints(ctx).find((item) => item.name === 'docs').run().ok, 'the new folder is seen in the same run');
  assert.strictEqual((await proposeSpec(w)).code, 0);
});
