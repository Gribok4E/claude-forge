'use strict';
const git = require('../lib/git');
const plandoc = require('../lib/plandoc');
const specdoc = require('../lib/specdoc');
const taskloop = require('../lib/taskloop');
const shared = require('./builder');

const MAX_LINES = 120;
const CAPS = { ids: 45, rules: 30, contracts: 25 };
const MANUAL = ['manual', 'nv'];

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function milestoneOf(part) {
  const m = /^\s*[Mm]?(\d{1,2})\s*$/.exec(String(part || ''));
  return m ? `M${Number(m[1])}` : null;
}

function contractOf(ctx) {
  try {
    return plandoc.loadContract(ctx, { approved: true });
  } catch (err) {
    if (err.code !== 'EPLAN_NOFILE') throw err;
    throw refusal(1, `No approved plan: ${err.message}.`);
  }
}

function ruleIds(ctx, cards, ids) {
  const fromCards = cards.flatMap((card) => card.rules);
  const spec = shared.docText(ctx, 'spec.md') || '';
  const named = (specdoc.sections(spec).get('Rules by example') || []).map((line) => /^### (BR-\d{3})\b/.exec(line) || /forge:rule (BR-\d{3})/.exec(line)).filter(Boolean).map((m) => m[1]);
  const wanted = fromCards.length > 0 ? fromCards : ids.length > 0 ? named : [];
  return [...new Set(wanted)].filter((id) => /^BR-\d{3}$/.test(id));
}

function testGlobs(cards) {
  const out = new Set();
  for (const card of cards) {
    const words = String(card.tests || '').split(/[\s,;]+/).map((word) => word.replace(/^[`"'(]+|[`"').:]+$/g, ''));
    for (const glob of words.filter((word) => /[/*]/.test(word)).concat(card.files.filter((file) => /test|spec|e2e/i.test(file)))) out.add(glob);
  }
  return [...out];
}

/** The brief of forge:test-author: the criteria of the milestone args.part, the rule rows, the contracts. At most 120 lines. */
function build(ctx, args) {
  const name = milestoneOf(args && args.part);
  if (!name) throw refusal(2, 'forgectl brief: test-author needs --part M<n> (the milestone)');
  if (ctx.feature.control.tier === 'S') throw refusal(1, 'Tier S has no test author: the tests are written inside each task.');
  const contract = contractOf(ctx);
  const cards = taskloop.cards(ctx).filter((card) => card.milestone === name);
  const ids = Object.keys(contract.coverage).filter((id) => contract.coverage[id].milestone === name).sort();
  if (ids.length === 0) throw refusal(1, `${name} has no coverage rows in the approved plan.`);
  const texts = shared.idTexts(ctx, ids);
  const auto = ids.filter((id) => !MANUAL.includes(contract.coverage[id].level));
  const idLines = auto.map((id) => `- ${id} (${contract.coverage[id].level}): ${texts[id] || 'no text found in spec.md. List it under NOT COVERED.'}`)
    .concat(ids.filter((id) => !auto.includes(id)).map((id) => `- ${id}: no test (${contract.coverage[id].level})`));
  const rules = ruleIds(ctx, cards, auto).flatMap((id) => shared.ruleTable(ctx, id));
  const contracts = shared.designLines(ctx, ['DS-04']);
  const globs = testGlobs(cards);
  const verify = contract.verify;
  return {
    mode: 'acceptance',
    base: git.headSha(ctx.repo.top) || undefined,
    sections: {
      task: [
        `Write the acceptance tests of ${name} before the code exists. One test per criterion and per rule row. Each test name starts with its ID.`,
        `Criteria of ${name}:`,
        ...shared.plainLines(idLines, CAPS.ids),
        ...(rules.length > 0 ? ['Rules by example (one test per row):', ...shared.plainLines(rules, CAPS.rules)] : []),
      ],
      inputs: [
        'Contracts (design.md, DS-04). Use only these:',
        ...shared.plainLines(contracts, CAPS.contracts),
        `Test files go under: ${globs.length > 0 ? globs.slice(0, 10).join(', ') : 'the test folder of the repository'}`,
        `Build and run command: ${verify.task || '(the plan has no task line)'}${verify.cwd ? ` (in ${verify.cwd})` : ''}. It must write a result file. The new tests must fail.`,
      ],
      limits: [
        `Write only test files of the task cards of ${name}: ${cards.length > 0 ? cards.map((card) => card.id).join(', ') : 'no card yet'}.`,
        'Change no code file. Write no product code and no document.',
        `Do not write under ${ctx.feature.docsRel}/. Do not commit.`,
      ],
      output: shared.outputBlock(ctx, 'test-author'),
    },
  };
}

module.exports = { role: 'test-author', build, MAX_LINES };
