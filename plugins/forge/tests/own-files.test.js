'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, approveFixture, ctxFor, isolateGit } = require('./helpers/store');
const diffcheck = require('../scripts/lib/diffcheck');
const rules = require('../scripts/lib/rules');
const specdoc = require('../scripts/lib/specdoc');
const tracelib = require('../scripts/lib/tracelib');

isolateGit();

const DOMAIN = [
  '# Domain', '', '<!-- forge:doc domain v1 -->', '', '## Glossary', '', '- quantity: how many items (code: qty)', '', '## Rules', '', '### Area: orders', '',
  '- BR-001 Quantity is a whole number of at least 1.', '  status: confirmed (D-001, 2026-12-15); source: user; area: orders',
  '- BR-002 A line has one currency.', '  status: confirmed (D-001, 2026-12-15); source: user; area: orders', '',
].join('\n');
const OLD_DOMAIN = DOMAIN.replace(/- BR-001 .*\n.*\n/, '').replace('- quantity: how many items (code: qty)\n', '');

function specText(cards) {
  return [
    '# Spec: order line', '', '<!-- forge:doc spec v1 -->', '', '## Requirements', '', '### R-001 The quantity is checked', 'source: D-001',
    '- AC-001.1 [calc]: Given a line, when it is read, then the quantity is checked. Example: rows BR-001.1-2.', '',
    '## Rule changes', '', '- BR-001 new', '', '## Rules by example', '', '<!-- forge:rule BR-001 -->', '- qty: ..0 | 1..', '',
    '| row | qty | result | kind |', '|---|---|---|---|', '| BR-001.1 | 0 | REJECT | edge |', '| BR-001.2 | 1 | ok | edge |', '',
    '## Abuse cases', '', '| id | category | actor | scenario | end |', '|---|---|---|---|---|', '| AB-001 | value-tamper | user | types a quantity of 0 | BR-001.1 |', '',
    '## Decisions', '', '### Log', '', '- D-001 rule decided 2026-12-15 round-1', '  Q: Which quantity? A: at least 1.', '  picked: recommended; rec: a; basis: none; check: n/a; carrier: BR-001', '',
    '## Plan', '', '```forge-verify', 'task: node --test test/', 'milestone: node --test test/', 'final: node --test test/', 'results: TestResults/*.xml junit', '```', '',
    cards || '- [ ] T-001 check the quantity (files: src/**, test/**)', '',
  ].join('\n');
}

/** A tier S feature with an approved spec and its first export, as the run final-e2e-tier-s made it: everything committed, the card names src and test only. */
function world(t, options) {
  const opts = options || {};
  const repo = makeRepo({ files: Object.assign({ 'README.md': 'node --test test/\n', 'src/index.js': 'module.exports = {};\n' }, opts.files) });
  t.after(() => repo.cleanup());
  const ctx = armFixture(repo, { feature: 'feat', tier: 'S' });
  repo.write('docs/feat/spec.md', specText(opts.cards));
  repo.write('docs/domain.md', DOMAIN);
  repo.commit('docs: spec');
  approveFixture(ctx, 'spec', ['docs/feat/spec.md', 'docs/domain.md#rules:BR-001']);
  for (const rel of ['docs/feat/spec.md', 'docs/domain.md']) {
    const to = path.join(ctx.feature.paths.approved, 'spec', ...rel.split('/'));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(repo.top, ...rel.split('/')), to);
  }
  const made = rules.exportRun(ctxFor(repo));
  assert.ok(made.ok, made.lines.join('\n'));
  repo.write('src/index.js', 'module.exports = { qty: 1 };\n');
  repo.commit('feat: quantity');
  return { repo, scope: (name) => diffcheck.run(ctxFor(repo), { scope: name || 'final' }).red.filter((item) => item.kind === 'out-of-scope') };
}

test('final diffcheck: the fresh rules export and the approved domain file are no scope problem', (t) => {
  const w = world(t, { files: { 'docs/domain.md': OLD_DOMAIN } });
  assert.ok(fs.existsSync(path.join(w.repo.top, 'tests', 'rules', 'BR-001.json')));
  assert.deepStrictEqual(w.scope(), []);
});

test('final diffcheck: a new domain file is no scope problem when its rules are the approved ones', (t) => {
  const w = world(t, { files: {} });
  const red = w.scope();
  assert.deepStrictEqual(red.map((item) => item.file), ['docs/domain.md'], 'BR-002 is new and was never shown at the gate');
  w.repo.write('docs/domain.md', DOMAIN.replace(/- BR-002 .*\n.*\n/, ''));
  w.repo.commit('docs: only the approved rule');
  assert.deepStrictEqual(w.scope(), []);
});

test('final diffcheck: a rule file changed by hand is red, also when a card names the folder', (t) => {
  for (const cards of [undefined, '- [ ] T-001 check the quantity (files: src/**, test/**, tests/rules/**)']) {
    const w = world(t, { cards, files: { 'docs/domain.md': OLD_DOMAIN } });
    w.repo.write('tests/rules/BR-001.json', w.repo.read('tests/rules/BR-001.json').replace('REJECT', 'ok'));
    w.repo.commit('test: weaker rule');
    const red = w.scope();
    assert.deepStrictEqual(red.map((item) => item.file), ['tests/rules/BR-001.json']);
    assert.match(diffcheck.itemLine(red[0]), /differs from a fresh "forgectl rules export"/);
  }
});

test('final diffcheck: other files in the export folder, and rule files of no approved rule, stay out of scope', (t) => {
  const w = world(t, { files: { 'docs/domain.md': OLD_DOMAIN } });
  w.repo.write('tests/rules/helper.js', 'module.exports = 1;\n');
  w.repo.write('tests/rules/BR-009.json', '{}\n');
  w.repo.write('other/BR-001.json', w.repo.read('tests/rules/BR-001.json'));
  w.repo.commit('test: more files');
  assert.deepStrictEqual(w.scope().map((item) => item.file).sort(), ['other/BR-001.json', 'tests/rules/BR-009.json', 'tests/rules/helper.js']);
});

test('final diffcheck: a rule file that the export removed is no scope problem, a removed file of an approved rule is', (t) => {
  const w = world(t, { files: { 'docs/domain.md': OLD_DOMAIN, 'tests/rules/BR-007.json': '{"old": true}\n', 'tests/rules/BR-001.json': '{"old": true}\n' } });
  assert.ok(!fs.existsSync(path.join(w.repo.top, 'tests', 'rules', 'BR-007.json')), 'the export removes it');
  assert.deepStrictEqual(w.scope(), []);
  w.repo.git(['rm', '-q', 'tests/rules/BR-001.json']);
  w.repo.commit('test: drop the rule file');
  assert.deepStrictEqual(w.scope().map((item) => item.file), ['tests/rules/BR-001.json']);
});

test('final diffcheck: a domain rule changed after the approval, or one the gate did not cover, is red; the glossary is free', (t) => {
  const w = world(t, { files: { 'docs/domain.md': OLD_DOMAIN } });
  const cases = [
    ['the approved rule', DOMAIN.replace('at least 1', 'at least 0')],
    ['a rule outside the spec', DOMAIN.replace('one currency', 'two currencies')],
    ['a rule outside the spec is removed', DOMAIN.replace(/- BR-002 .*\n.*\n/, '')],
  ];
  for (const [name, text] of cases) {
    w.repo.write('docs/domain.md', text);
    w.repo.commit('docs: ' + name);
    const red = w.scope();
    assert.deepStrictEqual(red.map((item) => item.file), ['docs/domain.md'], name);
    assert.match(diffcheck.itemLine(red[0]), /not the text approved at gate spec/);
  }
  w.repo.write('docs/domain.md', DOMAIN.replace('how many items', 'the number of items'));
  w.repo.commit('docs: glossary');
  assert.deepStrictEqual(w.scope(), []);
});

test('trace T21 at tier S: a task card of spec.md carries a scope decision, not a rule decision, and a card that is not there carries nothing', () => {
  const run = (kind, carrier, tier) => {
    const entry = `- D-029 ${kind} decided 2026-12-15 change\n  Q: Which files? A: src.\n  picked: free; rec: none; basis: none; check: n/a; carrier: ${carrier}\n\n## Plan`;
    const spec = specText().replace('## Plan', entry);
    const texts = tier === 'M' ? { spec, decisions: spec.slice(spec.indexOf('### Log')).replace('### Log', '## Log'), domain: DOMAIN } : { spec, domain: DOMAIN };
    return tracelib.traceSpec(specdoc.fromTexts(texts, tier || 'S'), {}).filter((item) => item.id === 'D-029').map((item) => item.msg);
  };
  assert.deepStrictEqual(run('scope', 'T-001'), []);
  assert.deepStrictEqual(run('scope', 'T-001, R-001'), []);
  assert.deepStrictEqual(run('scope', 'T-009'), ['D-029: carrier T-009 does not exist']);
  assert.deepStrictEqual(run('rule', 'T-001'), ['D-029: carrier T-001 is a task card. A rule decision needs an R, AC, BR or A']);
  assert.deepStrictEqual(run('scope', 'T-001', 'M'), ['D-029: carrier T-001 does not exist'], 'tier M before plan.md is written');
});

test('trace T21 at tier M and L: a task card of plan.md carries a scope decision; a missing, a withdrawn and a fenced card carry nothing', (t) => {
  const docs04 = require('./fixtures/04-design-plan-tiers/docs');
  const { makeWorld } = require('./fixtures/04-design-plan-tiers/world');
  const row = (kind, carrier) => `${docs04.DECISIONS}- D-029 ${kind} decided 2026-12-15 change\n  Q: Which files? A: src.\n  picked: free; rec: none; basis: none; check: n/a; carrier: ${carrier}\n`;
  const w = makeWorld({ texts: { plan: docs04.PLAN + '\n### T-004 (withdrawn)\n- merged-into: T-003\n\n```\n### T-005 An example\n```\n' } });
  t.after(() => w.repo.cleanup());
  const run = (kind, carrier, tier) => {
    w.write('decisions', row(kind, carrier));
    const docs = specdoc.loadDocs(w.ctx);
    return tracelib.traceSpec(Object.assign(docs, { tier: tier || 'M' }), {}).filter((item) => item.id === 'D-029').map((item) => item.msg);
  };
  for (const tier of ['M', 'L']) {
    assert.deepStrictEqual(run('scope', 'T-003', tier), [], tier);
    assert.deepStrictEqual(run('scope', 'T-003, R-001', tier), []);
    assert.deepStrictEqual(run('scope', 'T-009', tier), ['D-029: carrier T-009 does not exist']);
    assert.deepStrictEqual(run('scope', 'T-005', tier), ['D-029: carrier T-005 does not exist']);
    assert.deepStrictEqual(run('scope', 'T-004', tier), ['D-029: carrier T-004 is withdrawn']);
    assert.deepStrictEqual(run('rule', 'T-003', tier), ['D-029: carrier T-003 is a task card. A rule decision needs an R, AC, BR or A']);
  }
});

test('task diffcheck: a fresh rule file written while a task is open passes, a file of nobody does not', (t) => {
  const w = world(t, { files: { 'docs/domain.md': OLD_DOMAIN } });
  const run = () => diffcheck.run(ctxFor(w.repo), { scope: 'task', task: 'T-001' }).red.filter((item) => item.kind === 'out-of-scope').map((item) => item.file);
  const good = w.repo.read('tests/rules/BR-001.json');
  w.repo.write('tests/rules/BR-001.json', '{}\n');
  w.repo.commit('test: an old rule file');
  assert.deepStrictEqual(run(), []);
  w.repo.write('tests/rules/BR-001.json', good);
  assert.deepStrictEqual(run(), []);
  w.repo.write('tests/rules/BR-001.json', good.replace('REJECT', 'ok'));
  w.repo.write('lib/other.js', 'module.exports = 1;\n');
  assert.deepStrictEqual(run().sort(), ['lib/other.js', 'tests/rules/BR-001.json']);
});
