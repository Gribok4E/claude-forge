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

const LEVEL = /^level:([a-z][a-z0-9-]*)$/i;
const REQUIREMENT = /^R-(\d{3})$/i;

/**
 * The part of a test author: "<M>", "<M> R-001 R-002" (only the criteria of these requirements) or "<M> level:<level>" (only this test level).
 * -> { name, requirements, level } or null. The split comes from `forgectl wave authors`.
 */
function partOf(part) {
  const words = String(part || '').trim().split(/[\s,]+/).filter(Boolean);
  const m = /^[Mm]?(\d{1,2})$/.exec(words[0] || '');
  if (!m) return null;
  const out = { name: `M${Number(m[1])}`, requirements: [], level: null };
  for (const word of words.slice(1)) {
    const level = LEVEL.exec(word);
    const requirement = REQUIREMENT.exec(word);
    if (level && out.level === null) out.level = level[1].toLowerCase();
    else if (requirement) out.requirements.push(requirement[1]);
    else return null;
  }
  return out.level !== null && out.requirements.length > 0 ? null : out;
}

function milestoneOf(part) {
  const found = partOf(part);
  return found ? found.name : null;
}

function inPart(part, id, row) {
  if (part.level !== null) return row.level === part.level;
  if (part.requirements.length === 0) return true;
  const m = /^[A-Z]+-(\d{3})/.exec(id);
  return Boolean(m) && part.requirements.includes(m[1]);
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

/** A limit line that names the test files of the cards which a task froze: the gate refuses a write there. */
function frozenLines(ctx, cards) {
  const globs = cards.flatMap(taskloop.testGlobsOf);
  const files = Object.values(taskloop.state(ctx).frozen).map((item) => item.path).filter((file) => taskloop.globMatch(file, globs)).sort();
  if (files.length === 0) return [];
  const more = files.length > 5 ? ` and ${files.length - 5} more` : '';
  return [`Frozen by a task, closed for you: ${files.slice(0, 5).join(', ')}${more}. Put new tests into another test file of the cards.`];
}

/** The brief of forge:test-author: the criteria of the milestone args.part, the rule rows, the contracts. At most 120 lines. */
function build(ctx, args) {
  const part = partOf(args && args.part);
  if (!part) throw refusal(2, 'forgectl brief: test-author needs --part M<n> (the milestone), "M<n> R-nnn ..." or "M<n> level:<level>"');
  const name = part.name;
  if (ctx.feature.control.tier === 'S') throw refusal(1, 'Tier S has no test author: the tests are written inside each task.');
  const contract = contractOf(ctx);
  const cards = taskloop.cards(ctx).filter((card) => card.milestone === name);
  const all = Object.keys(contract.coverage).filter((id) => contract.coverage[id].milestone === name).sort();
  if (all.length === 0) throw refusal(1, `${name} has no coverage rows in the approved plan.`);
  const ids = all.filter((id) => inPart(part, id, contract.coverage[id]));
  const scope = part.level !== null ? `level ${part.level}` : part.requirements.map((n) => `R-${n}`).join(', ');
  if (ids.length === 0) throw refusal(1, `${name} has no coverage row for ${scope} in the approved plan.`);
  const problem = taskloop.authorProblem(ctx, Number(name.slice(1)));
  if (problem) throw refusal(1, problem);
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
        ...(scope ? [`Your part: only ${scope}. Another author writes the other tests of ${name}. Write no test for another criterion.`] : []),
        `Criteria of ${name}${scope ? ` (${scope})` : ''}:`,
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
        'A test file that exists: add your tests to it. Do not change or remove a test that is there.',
        ...frozenLines(ctx, cards),
        `Do not write under ${ctx.feature.docsRel}/. Do not commit.`,
      ],
      output: shared.outputBlock(ctx, 'test-author'),
    },
  };
}

module.exports = { role: 'test-author', build, partOf, milestoneOf, MAX_LINES };
