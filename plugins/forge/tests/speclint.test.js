'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const specdoc = require('../scripts/lib/specdoc');
const speclint = require('../scripts/lib/speclint');
const tracelib = require('../scripts/lib/tracelib');
const mutations = require('./fixtures/03-intake-discover-spec/mutations');
const forms = require('./fixtures/03-intake-discover-spec/forms');
const sabotage = require('./fixtures/03-intake-discover-spec/sabotage');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge speclint test ')));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const base = mutations.base();
const abuse = speclint.loadAbuse(mutations.PLUGIN);
const specS = fs.readFileSync(path.join(__dirname, 'fixtures', '03-intake-discover-spec', 'sample-s', 'spec.md'), 'utf8');
const RAN = [
  { type: 'playback.confirmed', data: {} },
  { type: 'agent.stopped', data: { role: 'spec-checker', status: 'ok' } },
  { type: 'agent.stopped', data: { role: 'attacker', status: 'ok' } },
];

function lint(texts, extra, tier) {
  const docs = specdoc.fromTexts(Object.assign({}, base, texts), tier || 'M');
  return speclint.lintSpec(Object.assign({ docs, categories: abuse.categories, actors: abuse.actors }, mutations.OPTIONS, { tier: tier || 'M' }, extra));
}

function codes(result) {
  return result.problems.filter((item) => item.level === 'error').map((item) => item.code);
}

test('rules/abuse.json gives the categories and the actors', () => {
  assert.ok(abuse.categories.length >= 10 && abuse.categories.every((item) => typeof item.id === 'string' && Array.isArray(item.tags)));
  assert.deepStrictEqual(abuse.actors, ['user', 'careless-user', 'insider', 'competitor']);
  assert.deepStrictEqual(speclint.loadAbuse(path.join(root, 'no-plugin')), { categories: null, actors: null });
});

test('mutation table: each rule fires on its mutation and the clean sample is green', () => {
  assert.ok(mutations.CASES.length >= 38);
  assert.deepStrictEqual(mutations.runTable(sabotage.LIB), []);
});

test('sabotage: every broken copy of the lint modules fails at least one case of the table', () => {
  const libDir = sabotage.copyLib(path.join(root, 'copy'));
  const fails = (dir) => mutations.runTable(dir).length > 0;
  assert.strictEqual(fails(libDir), false, 'the clean copy passes');
  assert.strictEqual(sabotage.SPECLINT.length, 14);
  for (const variant of sabotage.SPECLINT) assert.ok(sabotage.caught(libDir, variant, fails), 'not caught: ' + variant[1]);
});

test('every problem has code, id, msg and level; stats of the clean sample', () => {
  const clean = lint({});
  assert.deepStrictEqual(clean.problems, []);
  assert.deepStrictEqual(clean.stats, {
    reqs: 5, acs: 12, tables: 4, rows: 18, edge: 11, reject: 9, states: 1, abuse: 4, prose: specdoc.proseLines(base.spec),
    noEvidence: ['D-005', 'D-006'], unverified: ['D-005', 'D-006'], fromSources: ['D-004'], defaults: ['D-008'], delegated: [], attackerDue: true,
  });
  const red = lint({ spec: '# Spec\n' });
  assert.ok(red.problems.length > 5);
  for (const item of red.problems) {
    assert.match(item.code, /^L\d\d$/);
    assert.ok(typeof item.id === 'string' && typeof item.msg === 'string' && item.msg.length > 10);
    assert.strictEqual(item.level, 'error');
    assert.ok(speclint.CODES.includes(item.code));
  }
});

test('the heading form of the rule and abuse sections is green; its mutations are red', () => {
  const heading = forms.headingSpec(base.spec);
  assert.deepStrictEqual(lint({ spec: heading }).problems.concat(tracelib.traceSpec(specdoc.fromTexts(Object.assign({}, base, { spec: heading }), 'M'), { ticket: 'FIN-1234' })), []);
  const change = (from, to) => {
    assert.ok(heading.includes(from), from);
    return codes(lint({ spec: heading.replace(from, to) }));
  };
  assert.ok(change('| BR-014.5 | Paid | * | exported | normal |\n', '').includes('L42'));
  assert.ok(change('| BR-016.2 | 10001 |', '| BR-016.2 | 10500 |').includes('L44'));
  assert.ok(change('| BR-017.2 | Accountant | other |', '| BR-017.2 | Clerk | other |').includes('L41'));
  assert.ok(change('no table: BR-015 (a calculation: the values are in AC-003.1)\n', '').length === 0, 'a relied-on rule needs no table');
  assert.ok(change('n/a: state-skip (the export changes no invoice state)\n', '').includes('L61'));
  assert.ok(change('| id | category | actor | case | touches | ends as |', '| id | category | who | case | touches | ends as |').includes('L60'));
  assert.ok(change('| condition | type | partitions |\n|---|---|---|\n| count |', '| condition | type | partitions |\n|---|---|---|\n| amount |').includes('L40'));
});

test('lintStates: the heading form with REJECT rows and marked states', () => {
  const st = specdoc.parseSpec(forms.STATES).states[0];
  assert.deepStrictEqual(speclint.lintStates(st), []);
  assert.strictEqual(st.reject, 9, '4 states x 3 events - 3 moves');
  const noInitial = specdoc.parseSpec(forms.STATES.replace('Requested (initial)', 'Requested')).states[0];
  assert.deepStrictEqual(speclint.lintStates(noInitial).map((item) => item.code).slice(0, 1), ['L50']);
  const twice = specdoc.parseSpec(forms.STATES.replace('| BR-020.4 | Done | start | REJECT |', '| BR-020.4 | Running | fail | Done |')).states[0];
  assert.match(speclint.lintStates(twice)[0].msg, /\(Running, fail\) is listed twice/);
  const event = specdoc.parseSpec(forms.STATES.replace('| Running | finish | Done |', '| Running | stop | Done |')).states[0];
  assert.match(speclint.lintStates(event)[0].msg, /event "stop" is not in the events list/);
});

test('lintRule: header, row ids, kinds and the calc exception', () => {
  const table = () => JSON.parse(JSON.stringify(specdoc.parseSpec(base.spec).rules[0]));
  assert.deepStrictEqual(speclint.lintRule(table()), []);
  const head = table();
  head.head = ['row', 'status', 'result', 'kind'];
  assert.deepStrictEqual(speclint.lintRule(head).map((item) => [item.code, item.id]), [['L40', 'BR-014']]);
  const ids = table();
  ids.rows[1][0] = 'BR-014.1';
  ids.rows[2][4] = 'special';
  assert.deepStrictEqual(speclint.lintRule(ids).map((item) => item.code), ['L40', 'L40']);
  const calc = JSON.parse(JSON.stringify(specdoc.parseSpec(base.spec).rules[1]));
  assert.deepStrictEqual(speclint.lintRule(calc), [], 'a calc table may hold several results in one partition');
  calc.calc = false;
  assert.deepStrictEqual(speclint.lintRule(calc).map((item) => item.code), ['L43']);
});

test('L02: an ID that was used before and is gone must stay as (withdrawn)', () => {
  const gone = base.spec.replace(/### R-005 [\s\S]*?(?=\n## Rule changes)/, '');
  const dec = base.decisions.replace('carrier: R-005', 'carrier: no effect (removed)').replace('- AB-003', '- AB-003');
  const spec = gone.replace('| R-005 |', '| R-001 |');
  const result = lint({ spec, decisions: dec }, { previousSpec: base.spec });
  assert.deepStrictEqual(result.problems.filter((item) => item.code === 'L02').map((item) => item.id), ['AC-005.1', 'R-005']);
  assert.match(result.problems.find((item) => item.id === 'R-005').msg, /was used before and is gone/);
  const kept = base.spec.replace(/### R-005 [\s\S]*?(?=\n## Rule changes)/, '### R-005 (withdrawn)\n- AC-005.1 (withdrawn)\n').replace('| R-005 |', '| R-001 |');
  assert.deepStrictEqual(codes(lint({ spec: kept, decisions: dec }, { previousSpec: base.spec })), []);
  assert.ok(codes(lint({ spec: base.spec.replace('- AC-005.1:', '- AC-004.9:') })).includes('L02'), 'an AC under the wrong R');
});

test('L02: a rule row moved away is kept by a line "- BR-nnn.n (withdrawn)" below the table (run 2: rule split)', () => {
  const row = '| BR-014.5 | Paid | * | exported | normal |\n';
  assert.ok(base.spec.includes(row));
  const before = codes(lint({ spec: base.spec.replace(row, '') }, { previousSpec: base.spec }));
  assert.ok(before.includes('L02'));
  const marked = base.spec.replace(row, '').replace(/(\| BR-014\.4 [^\n]*\n)/, '$1\n- BR-014.5 (withdrawn)\n');
  const after = lint({ spec: marked }, { previousSpec: base.spec }).problems.filter((item) => item.code === 'L02');
  assert.deepStrictEqual(after, []);
});

test('L03 and L04: playback and checker runs are read from the events', () => {
  assert.deepStrictEqual(codes(lint({}, { events: RAN })), []);
  assert.deepStrictEqual(codes(lint({}, { events: [] })), ['L03', 'L04', 'L04']);
  assert.deepStrictEqual(codes(lint({}, { events: RAN.slice(1) })), ['L03']);
  assert.deepStrictEqual(lint({}, { events: [RAN[0], RAN[2]] }).problems.map((item) => item.id), ['spec-checker']);
  const noAttacker = lint({}, { events: RAN.slice(0, 2) }).problems;
  assert.deepStrictEqual(noAttacker.map((item) => item.id), ['attacker']);
  assert.match(noAttacker[0].msg, /^attacker: due/);
  const named = [RAN[0], { type: 'agent.stopped', data: { role: 'forge:spec-checker' } }, { type: 'agent.started', data: { role: 'attacker' } }];
  assert.deepStrictEqual(lint({}, { events: named }).problems.map((item) => item.id), ['attacker'], 'a started attacker is not a finished one');
});

test('tier S: one document, 4 coverage lines, no playback; the attacker is due only for a sensitive change', () => {
  const s = (spec, extra) => lint({ spec, decisions: null }, Object.assign({ computed: { 'D-001': 'verified' } }, extra), 'S');
  assert.deepStrictEqual(s(specS).problems, []);
  assert.strictEqual(s(specS).stats.attackerDue, true, 'BR-015 is tagged money');
  assert.deepStrictEqual(s(specS, { events: [RAN[1], RAN[2]] }).problems, [], 'no L03 at tier S');
  assert.deepStrictEqual(codes(s(specS, { events: [RAN[1]] })), ['L04']);
  const plain = specS.replace('- BR-015 changed', '- BR-015 relied on').replace(/<!-- forge:rule[\s\S]*?(?=\n## Abuse)/, 'none\n').replace(' Example: rows BR-015.1-3.', ' Example: 0.03 gives 0.01.');
  assert.strictEqual(s(plain).stats.attackerDue, false);
  assert.deepStrictEqual(s(plain, { events: [RAN[1]] }).problems, []);
  assert.strictEqual(s(plain.replace('routes=no', 'routes=yes')).stats.attackerDue, true);
  assert.ok(codes(s(specS.replace('- errors: answered (D-001)\n', ''))).includes('L24'));
  assert.ok(codes(s(specS.replace('## Plan', '## Later'))).includes('L01'));
  assert.ok(codes(s(specS.replace('| AB-001 | value-tamper | user | n/a (the amounts are read from stored invoices) | n/a |\n', ''))).includes('L61'));
});

test('L17: personal data lines; L16: manual needs a reason; L14: unknown tag', () => {
  const personal = (to) => codes(lint({ spec: base.spec.replace('- customer name: pii (in the file; never in logs)\n- tax number: pii (in the file; never in logs)\n', to) }));
  assert.deepStrictEqual(personal('none\n'), []);
  assert.deepStrictEqual(personal(''), ['L17']);
  assert.deepStrictEqual(personal('- token: secret (never stored)\n- name: public (x)\n'), ['L17']);
  assert.deepStrictEqual(codes(lint({ spec: base.spec.replace('- AC-005.1:', '- AC-005.1 [manual]:') })), ['L16']);
  assert.deepStrictEqual(codes(lint({ spec: base.spec.replace('- AC-005.1:', '- AC-005.1 [manual: audit screen has no test tool]:') })), []);
  assert.deepStrictEqual(codes(lint({ spec: base.spec.replace('- AC-005.1:', '- AC-005.1 [slow]:') })), ['L14']);
});

test('lintSet: a code that is not in the lint set of the approval is a warning', () => {
  const spec = base.spec.replace('| BR-016.2 | 10001 |', '| BR-016.2 | 10500 |').replace('- AC-001.2 [fail]:', '- AC-001.2:');
  assert.deepStrictEqual(lint({ spec }).problems.map((item) => [item.code, item.level]), [['L13', 'error'], ['L44', 'error']]);
  assert.deepStrictEqual(lint({ spec }, { lintSet: ['L13', 'L40'] }).problems.map((item) => [item.code, item.level]), [['L13', 'error'], ['L44', 'warn']]);
  assert.deepStrictEqual(lint({ spec }, { lintSet: [] }).problems.map((item) => item.level), ['warn', 'warn']);
});

test('lintDraft: only the table rules, each message ends with a question', () => {
  const spec = base.spec.replace('| BR-014.5 | Paid | * | exported | normal |\n', '').replace('| BR-016.2 | 10001 |', '| BR-016.2 | 10500 |')
    .replace('source: D-006\n', '').replace('| Running | fail | Failed |\n', '');
  const problems = speclint.lintDraft(specdoc.fromTexts(Object.assign({}, base, { spec }), 'M'));
  assert.deepStrictEqual(problems.map((item) => item.code), ['L42', 'L42', 'L44', 'L51']);
  for (const item of problems) {
    assert.ok(speclint.DRAFT_CODES.includes(item.code));
    assert.match(item.msg, /Ask: .+\?$/);
  }
  assert.deepStrictEqual(speclint.lintDraft(specdoc.fromTexts(base, 'M')), []);
});

test('lintDecisions and lintDomain', () => {
  const docs = (texts) => specdoc.fromTexts(Object.assign({}, base, texts), 'M');
  assert.deepStrictEqual(speclint.lintDecisions({ docs: docs({}), tier: 'M', computed: mutations.OPTIONS.computed }).problems, []);
  const dec = base.decisions.replace('- rollout: answered (D-008)', '- rollout:').replace('- D-006 rule decided', '- D-006 rule open')
    .replace('<!-- forge:doc decisions v1 -->\n', '').replace('2026-12-05 round-1\n  Q: PDF', '2026-12-05 lunch\n  Q: PDF');
  const result = speclint.lintDecisions({ docs: docs({ decisions: dec }), tier: 'M', computed: mutations.OPTIONS.computed }).problems;
  assert.deepStrictEqual(result.map((item) => [item.code, item.id]), [['L20', 'decisions'], ['L20', 'D-003'], ['L22', 'D-006'], ['L24', 'rollout']]);
  assert.deepStrictEqual(speclint.lintDecisions({ docs: docs({}), tier: 'L' }).problems.filter((item) => item.code === 'L24').length > 0, true, 'tier L has its own coverage list');
  assert.deepStrictEqual(speclint.lintDomain(docs({})).problems, []);
  const dom = base.domain.replace('[state] Voided', '[status] Voided').replace('<!-- forge:doc domain v1 -->', '').replace('status: confirmed (D-001', 'status: agreed (D-001');
  assert.deepStrictEqual(speclint.lintDomain(docs({ domain: dom })).problems.map((item) => [item.code, item.id]), [['L30', 'domain.md'], ['L30', 'BR-014'], ['L30', 'BR-016']]);
});

test('L22 names the real place of the decisions: decisions.md at tier M, the part "Decisions" of spec.md at tier S', () => {
  const s = lint({ spec: specS, decisions: null }, { computed: { 'D-001': 'unverified' } }, 'S').problems.find((item) => item.code === 'L22');
  assert.match(s.msg, /^D-001: the part "Decisions" of spec\.md says "verified"/);
  const m = lint({}, { computed: Object.assign({}, mutations.OPTIONS.computed, { 'D-006': 'conflict' }) }).problems.find((item) => item.code === 'L22' && item.id === 'D-006');
  assert.match(m.msg, /^D-006: decisions\.md says /);
});

test('nextId: the highest number over all texts plus one', () => {
  assert.strictEqual(speclint.nextId('BR', [base.domain, 'see BR-020 and BR-0199', null]), 'BR-021');
  assert.strictEqual(speclint.nextId('BR', []), 'BR-001');
  assert.strictEqual(speclint.nextId('D', [base.decisions]), 'D-009');
  assert.strictEqual(speclint.nextId('R', [base.spec]), 'R-006', 'BR-017 is not an R');
  assert.strictEqual(speclint.nextId('DS', ['## DS-04 Data']), 'DS-05');
});

test('nextId: IDs inside HTML comments do not count, for every prefix', () => {
  const template = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'templates', 'domain.md'), 'utf8');
  assert.strictEqual(speclint.nextId('BR', [template]), 'BR-001', 'the example rule of the template is not a rule');
  assert.strictEqual(speclint.nextId('BR', ['<!-- BR-009 -->\n- BR-002 [money] x\n<!--\nBR-007\n-->']), 'BR-003');
  assert.strictEqual(speclint.nextId('D', ['<!-- D-050 --> D-004']), 'D-005');
  assert.strictEqual(speclint.nextId('DS', ['<!-- DS-09 -->## DS-01 Data']), 'DS-02');
  assert.strictEqual(speclint.nextId('AC', ['AC-002 <!-- not closed AC-040']), 'AC-003', 'an open comment hides the rest');
});
