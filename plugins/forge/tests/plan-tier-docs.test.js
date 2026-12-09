'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const plandoc = require('../scripts/lib/plandoc');
const rules = require('../scripts/lib/rules');
const guides = require('../scripts/lib/guides');
const docs = require('./fixtures/04-design-plan-tiers/docs');

const PLUGIN = path.join(__dirname, '..');
const RULES_SPEC = fs.readFileSync(path.join(__dirname, 'fixtures', '09b', 'rules-spec.md'), 'utf8');

function cards(from, count, milestone) {
  const out = [];
  for (let n = from; n < from + count; n += 1) {
    const id = `T-${String(n).padStart(3, '0')}`;
    out.push(`### ${id} Extra card ${n}`, `- milestone: ${milestone}`, '- covers: AC-001.1', '- files: src/**', '- tests: one test', '- size: S', '- risk: low', '- parallel-safe: no', '');
  }
  return out.join('\n');
}

function guide(name, tier) {
  return guides.read({ pluginRoot: PLUGIN }, name, { tier, depth: 'standard', repo: 'new', ui: 'no' }).lines;
}

test('BK-060: finish cards added after the plan approval do not count against the tier M size cap', () => {
  assert.strictEqual(plandoc.parseTasks(docs.PLAN).length, 3);
  const finish = docs.PLAN + '\n' + cards(4, 13, 'finish');
  assert.strictEqual(plandoc.parseTasks(finish).length, 16);
  assert.strictEqual(plandoc.sizeProblem(finish, () => false), null);
  const planned = docs.PLAN + '\n' + cards(4, 13, 'M1');
  assert.match(plandoc.sizeProblem(planned, () => false), /the plan has 2 milestones and 16 tasks \(limits: 4 and 15\)/);
});

test('BK-111: a self-loop on a final state is allowed; a row to another state is still an error', () => {
  const lint = (text) => rules.lint(text, { domainTags: { 'BR-001': ['money'], 'BR-002': ['state'], 'BR-003': [] }, answered: new Set(['D-014']) });
  const loop = RULES_SPEC.replace('| BR-002.3 | draft | close | REJECT | - | abuse |', '| BR-002.3 | draft | close | REJECT | - | abuse |\n| BR-002.4 | closed | close | closed | - | edge |');
  assert.notStrictEqual(loop, RULES_SPEC);
  const result = lint(loop);
  assert.deepStrictEqual(result.errors.map((item) => item.msg).filter((msg) => /final state/.test(msg)), []);
  assert.deepStrictEqual(result.warnings.filter((item) => /dead end/.test(item.msg)), []);
  const out = RULES_SPEC.replace('| BR-002.3 | draft | close | REJECT | - | abuse |', '| BR-002.3 | closed | send | sent | - | abuse |');
  assert.ok(lint(out).errors.some((item) => /final state "closed" has an outgoing row/.test(item.msg)));
  const text = fs.readFileSync(path.join(PLUGIN, 'guides', 'rules-by-example.md'), 'utf8');
  assert.match(text, /A row back to the same state is allowed/);
});

test('BK-099: finish step 2 runs the test trace in every tier, and small.md asks for IDs in test names', () => {
  for (const tier of ['S', 'M']) {
    const step = guide('finish', tier).find((line) => line.startsWith('2. Gaps.'));
    assert.ok(step && step.includes('`forgectl trace --tests --all`'), `tier ${tier}: ${step}`);
  }
  const small = guide('small', 'S');
  assert.ok(small.some((line) => /^6\. /.test(line) && line.includes('rule row ID') && line.includes('name of a test')));
});

test('BK-124: tier S runs verify --final only in finish, not in a step of small.md before it', () => {
  const small = guide('small', 'S');
  const steps = small.filter((line) => /^\d+\. /.test(line));
  assert.ok(!steps.some((line) => /run `forgectl verify --final`|: `forgectl verify --final`/.test(line)), steps.join('\n'));
  assert.ok(steps.some((line) => line.includes('Finish runs `forgectl verify --final`; do not run it before')));
  const finish = guide('finish', 'S');
  assert.ok(finish.some((line) => line.startsWith('4. Start `forgectl verify --final`')));
});

test('BK-123: the tier S plan part shows a junit results line for Node that the verify parser accepts', () => {
  const text = fs.readFileSync(path.join(PLUGIN, 'templates', 'plan-part-s.md'), 'utf8');
  const node = /Node: each command is (node --test [^<]*?) and results is (\S+ junit)\./.exec(text);
  assert.ok(node, 'the template names a Node command and a junit results line');
  const block = ['```forge-verify', `task: ${node[1]}`, `milestone: ${node[1]}`, `final: ${node[1]}`, `results: ${node[2]}`, '```', ''].join('\n');
  const parsed = plandoc.parseVerify(block);
  assert.deepStrictEqual(parsed.errors, []);
  assert.deepStrictEqual(parsed.verify.results, ['TestResults/*.xml junit']);
  assert.match(text, /"none" is refused at the baseline/);
  assert.ok(guide('small', 'S').some((line) => line.includes('never `none`')));
});
