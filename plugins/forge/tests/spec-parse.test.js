'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { isolateGit } = require('./helpers/store');
const specdoc = require('../scripts/lib/specdoc');
const speclint = require('../scripts/lib/speclint');
const tracelib = require('../scripts/lib/tracelib');
const cites = require('../scripts/lib/cites');
const live = require('../scripts/lib/live');
const mutations = require('./fixtures/03-intake-discover-spec/mutations');
const { makeWorld } = require('./fixtures/03-intake-discover-spec/world');

isolateGit();

const worlds = [];
test.after(() => worlds.forEach((world) => world.repo.cleanup()));

const base = mutations.base();
const LS = '\u2028';
const lint = (spec) => speclint.lintSpec(Object.assign({ docs: specdoc.fromTexts(Object.assign({}, base, { spec }), 'M') }, mutations.OPTIONS));

function domainOf(ruleLines) {
  return ['# Domain', '', specdoc.MARKERS.domain, '', '## Rules', '', '### Area: billing', ...ruleLines, ''].join('\n');
}

const RULE = ['- BR-015 [money] VAT is rounded per line, half up, to 2 decimals.', '  status: confirmed (D-001, 2026-12-05); source: user; area: billing'];

test('BK-059: a lazy continuation line under a rule changes the rule hash', () => {
  const before = specdoc.rulesHash(domainOf(RULE), ['BR-015']);
  for (const extra of ['Exception: lines of credit notes are rounded down.', '\tException: tab.', ' Exception: one space.', '  - nested exception']) {
    assert.notStrictEqual(specdoc.rulesHash(domainOf([...RULE, extra]), ['BR-015']), before, JSON.stringify(extra));
  }
  assert.strictEqual(specdoc.rulesHash(domainOf([...RULE, '', 'Text after a blank line.']), ['BR-015']), before, 'a blank line ends the rule');
  assert.strictEqual(specdoc.rulesHash(domainOf([...RULE, '- BR-016 [state] Another rule.']), ['BR-015']), before, 'a new list item ends the rule');
  assert.strictEqual(specdoc.rulesHash(domainOf([...RULE, '<!-- a note -->']), ['BR-015']), before, 'a comment line ends the rule');
  const lazy = specdoc.parseDomain(domainOf([...RULE.slice(0, 1), 'status: confirmed (D-001, 2026-12-05)'])).rules[0];
  assert.strictEqual(lazy.status, 'confirmed');
});

test('BK-059: a rule inside a code fence is not a rule', () => {
  const fenced = domainOf(['```', ...RULE, '```']);
  assert.deepStrictEqual(specdoc.parseDomain(fenced).rules, []);
  const both = specdoc.parseDomain(domainOf([...RULE, '', '```', '- BR-099 [money] Example only.', '```']));
  assert.deepStrictEqual(both.rules.map((rule) => rule.id), ['BR-015']);
});

test('BK-112: the one-line N- and A- forms of the template parse', () => {
  const log = (lines) => ['## Log', '', ...lines, ''].join('\n');
  const one = specdoc.parseDecisions(log(['- N-001 open 2026-12-09 attacker       then: must load apply BR-008 to stored titles? state: open']));
  assert.deepStrictEqual(one.items.map((item) => [item.id, item.state, item.origin, item.f.state, item.text, Boolean(item.bad)]),
    [['N-001', 'open', 'attacker', 'open', 'then: must load apply BR-008 to stored titles? state: open', false]]);
  const a = specdoc.parseDecisions(log(['- A-002 assumed 2026-12-09 chat then: dates are UTC by: forge; state: open'])).items[0];
  assert.deepStrictEqual([a.id, a.f.by, a.f.state], ['A-002', 'forge', 'open']);
  const two = specdoc.parseDecisions(log(['- N-001 open 2026-12-09 attacker', '  then: why? state: answered'])).items[0];
  assert.deepStrictEqual([two.id, two.origin, two.f.state], ['N-001', 'attacker', 'answered']);
  const template = fs.readFileSync(path.join(__dirname, '..', 'templates', 'decisions.md'), 'utf8');
  for (const line of template.split('\n').filter((item) => /^<!-- - [AN]-001 /.test(item))) {
    const text = line.replace(/^<!-- /, '').replace(/ -->$/, '').replace('<YYYY-MM-DD>', '2026-12-09').replace('<origin>', 'chat');
    assert.ok(!specdoc.parseDecisions(log([text])).items[0].bad, text);
  }
});

test('BK-061: an AC line with a raw U+2028 is still read, and lint names an AC line it cannot read', () => {
  const ac = `- AC-001.2 [fail]: Given a title, when add("Pay${LS}rent") runs, then it throws.`;
  const spec = base.spec.replace(/^- AC-001\.2 .*$/m, ac);
  assert.ok(spec.includes(LS));
  const parsed = specdoc.parseSpec(spec);
  assert.deepStrictEqual(parsed.reqs[0].acs.map((item) => item.id), ['AC-001.1', 'AC-001.2', 'AC-001.3']);
  const clean = lint(spec);
  assert.deepStrictEqual(clean.problems.filter((item) => item.id === 'AC-001.2'), []);
  const broken = base.spec.replace(/^- AC-001\.2 .*$/m, '- AC-001.2 [fail] Given no colon, when x, then y.');
  assert.deepStrictEqual(specdoc.parseSpec(broken).reqs[0].bad, ['- AC-001.2 [fail] Given no colon, when x, then y.']);
  const bad = lint(broken);
  assert.ok(bad.problems.some((item) => item.code === 'L14' && /bad criterion line/.test(item.msg)), JSON.stringify(bad.problems));
});

test('BK-062: trace knows the row ids of a state table', () => {
  const machine = [
    '## State machines', '',
    '### BR-020 complete marks an item done', 'field: item.done', 'states: false (initial), true', 'events: complete',
    '| id | from | event | to | guard | kind |', '|---|---|---|---|---|---|', '| BR-020.1 | false | complete | true | - | normal |', '',
  ].join('\n');
  let spec = base.spec.replace(/## State machines[\s\S]*?(?=## Abuse cases)/, machine + '\n');
  spec = spec.replace('Example: row BR-014.1.', 'Example: row BR-020.1.');
  spec = spec.replace('| authz-horizontal | insider | An accountant changes the office parameter to another office. | BR-017.2 |',
    '| authz-horizontal | insider | An accountant changes the office parameter to another office. | BR-020.1 |');
  const docs = specdoc.fromTexts(Object.assign({}, base, { spec }), 'M');
  assert.deepStrictEqual(docs.spec.states[0].ids, ['BR-020.1']);
  const problems = tracelib.traceSpec(docs, { ticket: 'FIN-1234' }).filter((item) => /BR-020/.test(item.msg));
  assert.deepStrictEqual(problems, []);
  const wrong = specdoc.fromTexts(Object.assign({}, base, { spec: spec.replace('Example: row BR-020.1.', 'Example: row BR-020.9.') }), 'M');
  assert.ok(tracelib.traceSpec(wrong, { ticket: 'FIN-1234' }).some((item) => item.code === 'T15' && /BR-020\.9/.test(item.msg)));
});

test('BK-122: a code cite changed after the spec approval keeps the approved check; an edited decision is stale', () => {
  const w = makeWorld();
  worlds.push(w);
  const CODE = 'src/Reports/ReportBuilder.cs';
  cites.syncCites(w.ctx);
  const rel = w.docPath('decisions');
  const copy = path.join(w.ctx.feature.paths.approved, 'spec', ...rel.split('/'));
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.writeFileSync(copy, w.repo.read(rel));
  const approvedAt = path.join(w.ctx.feature.paths.approved, 'spec');
  w.ctx.feature.control.gates = Object.assign({}, w.ctx.feature.control.gates, { spec: { approved: { hashes: { [rel]: live.hashKey(approvedAt, rel) } }, proposed: null, proposals: 0 } });
  w.repo.write(CODE, w.repo.read(CODE).replace('MidpointRounding.AwayFromZero', 'MidpointRounding.ToEven'));
  const after = cites.syncCites(w.ctx);
  assert.deepStrictEqual(after.problems, []);
  assert.strictEqual(after.computed['D-004'], 'verified');
  assert.ok(after.notes.some((note) => /D-004: code cite .* changed after the spec approval/.test(note)), JSON.stringify(after.notes));
  w.edit('decisions', `code ${CODE}:5 agrees`, `code ${CODE}:5 agrees; ticket none (reread)`);
  const edited = cites.syncCites(w.ctx);
  assert.ok(edited.problems.some((item) => item.code === 'L26' && item.id === 'D-004'), JSON.stringify(edited.problems));
});
