'use strict';
const fs = require('node:fs');
const path = require('node:path');
const budget = require('../lib/budget');
const specdoc = require('../lib/specdoc');
const tier = require('../lib/tier');
const { git } = require('../lib/git');

const USAGE = 'forgectl budget';
const NAMES = { S: ['spec.md'], M: ['spec.md', 'design.md', 'plan.md'], L: ['spec.md', 'design.md', 'plan.md'] };
const SHAPE_KEYS = ['features', 'areas', 'data', 'contract', 'component', 'ui', 'routes'];

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    return null;
  }
}

function docsRootOf(control) {
  const extra = control.extra || {};
  return typeof extra.docsRoot === 'string' && extra.docsRoot !== '' ? extra.docsRoot : String(control.docsPath).split('/')[0];
}

function changedCodeLines(ctx) {
  const control = ctx.feature.control;
  const base = control.base && control.base.sha;
  if (!base) return null;
  const result = git(ctx.repo.top, ['diff', '--numstat', `${base}..HEAD`, '--', '.', `:(exclude)${docsRootOf(control)}`]);
  if (result.code !== 0) return null;
  let sum = 0;
  for (const line of result.stdout.split(/\r?\n/)) {
    const m = /^(\d+)\t(\d+)\t/.exec(line);
    if (m) sum += Number(m[1]) + Number(m[2]);
  }
  return sum;
}

function shapeOf(docs) {
  const spec = docs.spec;
  const touched = new Set(spec.changes.filter((change) => change.id && change.how !== 'relied on').map((change) => change.id));
  const tags = new Set(docs.domain.rules.filter((rule) => touched.has(rule.id)).flatMap((rule) => rule.tags).filter((tag) => tier.TAGS.includes(tag)));
  const parts = [`req=${spec.reqs.filter((req) => !req.withdrawn).length}`];
  for (const key of SHAPE_KEYS) if (spec.shape[key] !== undefined) parts.push(`${key}=${spec.shape[key]}`);
  if (tags.size > 0) parts.push('tags=' + [...tags].join('+'));
  return tier.parseShape(parts.join(','));
}

function tierProblem(ctx, docs) {
  const control = ctx.feature.control;
  const shape = shapeOf(docs);
  if (shape.error) return { skipped: shape.error[0] };
  const rule = tier.proposeTier(shape, control.repoType === 'new' ? 'new' : 'existing');
  if (tier.tierRank(rule.tier) <= tier.tierRank(control.tier)) return {};
  const text = control.tier === 'S' && shape.req > 3
    ? `The spec has ${shape.req} requirements; tier S allows 3.`
    : `The numbers of the spec give size ${rule.tier} (${rule.why[0]}); the record says ${control.tier}.`;
  return { problem: { code: 'B02', id: 'spec.md', level: 'error', msg: `${text} Run forgectl intake retier --shape ${tier.formatShape(shape)} and tell the user.` } };
}

function nonEmptyLines(text) {
  return specdoc.linesOf(text).filter((line) => line.trim() !== '').length;
}

/** Count the documents of the feature against the budgets: { ok, lines, problems }. */
function measure(ctx) {
  const control = ctx.feature.control;
  const docs = specdoc.loadDocs(ctx);
  if (docs.missing.includes('spec')) {
    throw refusal(1, `${docs.rel.spec} does not exist. Create it from templates/${control.tier === 'S' ? 'spec-s.md' : 'spec.md'} (forgectl guide spec).`);
  }
  const lines = [];
  const problems = [];
  let tables = 0;
  let largest = 0;
  let docLines = 0;
  for (const name of NAMES[control.tier] || NAMES.M) {
    const text = name === 'spec.md' ? docs.texts.spec : readText(path.join(ctx.feature.docsAbs, name));
    if (text === null) {
      lines.push(`${name.padEnd(11)} (not written)`);
      continue;
    }
    const row = budget.checkDoc(name, text, control.tier);
    tables += row.tables;
    largest = Math.max(largest, row.largest);
    docLines += nonEmptyLines(text);
    lines.push(`${name.padEnd(11)} ${row.prose} prose lines, budget ${row.limit}${row.problem ? '   B01' : ''}`);
    if (row.problem) problems.push(row.problem);
  }
  if (docs.decisionsIn === 'decisions' && !docs.missing.includes('decisions')) docLines += nonEmptyLines(docs.texts.decisions);
  lines.push(`${'tables'.padEnd(11)} ${tables}, largest ${largest} rows (limit ${budget.TABLE_ROWS})${largest > budget.TABLE_ROWS ? '   over the limit: split the table' : ''}`);
  const code = changedCodeLines(ctx);
  lines.push(`${'ratio'.padEnd(11)} document lines ${docLines} : changed code lines ${code === null ? '(unknown)' : code} (report only)`);
  const byTier = tierProblem(ctx, docs);
  if (byTier.skipped) lines.push(`${'size'.padEnd(11)} not checked: the "Shape:" line of spec.md is not complete (${byTier.skipped})`);
  if (byTier.problem) problems.push(byTier.problem);
  const entries = docs.decisions.items.filter((item) => item.id && /^D-/.test(item.id)).length;
  if (entries > budget.DECISIONS_MAX) {
    problems.push({ code: 'B03', id: 'decisions', level: 'warn', msg: `the decisions log has ${entries} entries (more than ${budget.DECISIONS_MAX}). The feature may be too large.` });
  }
  return { ok: !problems.some((item) => item.level === 'error'), lines, problems };
}

module.exports = {
  name: 'budget',
  summary: 'Count the prose lines of the documents against the budget of the tier',
  usage: USAGE,
  measure,
  run(ctx, argv) {
    if (argv.length > 0) throw refusal(2, 'forgectl budget: usage: ' + USAGE);
    const result = measure(ctx);
    ctx.out.line(`budget: ${result.ok ? 'OK' : 'FAIL'}`);
    ctx.out.lines(result.lines);
    for (const item of result.problems) ctx.out.line(`${item.code}${item.level === 'warn' ? ' (warning)' : ''} ${item.msg}`);
    return result.ok ? 0 : 1;
  },
};
