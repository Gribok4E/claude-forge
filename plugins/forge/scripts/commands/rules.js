'use strict';
const fs = require('node:fs');
const path = require('node:path');
const rules = require('../lib/rules');
const threat = require('../lib/threat');

const USAGE = 'forgectl rules lint [--draft] [--gate spec|design] [--json] | forgectl rules export [--check] | forgectl rules routes --dump <file> [--baseline]';
const MAX_ERRORS = 30;
const MAX_WARNINGS = 5;
const JSON_ERRORS = 28;
const JSON_MSG = 180;

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function usage() {
  return refusal(2, 'forgectl rules: usage: ' + USAGE);
}

// #region Lint

function lintArgs(argv) {
  const out = { draft: false, gate: 'spec', json: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--draft') out.draft = true;
    else if (argv[i] === '--json') out.json = true;
    else if (argv[i] === '--gate' && ['spec', 'design'].includes(argv[i + 1])) out.gate = argv[i += 1];
    else throw usage();
  }
  return out;
}

function readOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    return null;
  }
}

function designProblems(ctx, result) {
  const text = readOrNull(path.join(ctx.feature.docsAbs, 'design.md'));
  if (text === null) throw refusal(2, `rules lint: ${ctx.feature.docsRel}/design.md does not exist. Use --gate spec.`);
  return threat.lintSecurity(text, { specLint: result, tier: ctx.feature.control.tier, architectureText: rules.architectureText(ctx) })
    .map((item) => ({ id: item.table, line: item.line, msg: item.msg }));
}

function errorLine(error, draft) {
  const where = error.line > 0 ? ` line ${error.line}` : '';
  return `  ${error.id}${where}: ${error.msg}${draft ? '. Ask the user' : ''}`;
}

function counts(result) {
  const decision = result.rules.filter((rule) => rule.kind === 'decision').length;
  return {
    rules: result.rules.length, decision, state: result.rules.length - decision,
    rows: result.rules.reduce((sum, rule) => sum + rule.rows.length, 0),
    generated: result.rules.reduce((sum, rule) => sum + rule.generated.length, 0),
  };
}

function lintLines(args, result, errors, isSensitive) {
  const c = counts(result);
  const state = errors.length === 0 ? 'GREEN' : args.draft ? `${errors.length} open` : `RED ${errors.length}`;
  const lines = [`rules lint ${args.gate}: ${c.rules} rules (${c.decision} decision, ${c.state} state), ${c.rows} rows, ${c.generated} generated REJECT rows: ${state}`];
  for (const error of errors.slice(0, MAX_ERRORS)) lines.push(errorLine(error, args.draft));
  if (errors.length > MAX_ERRORS) lines.push(`  ... ${errors.length - MAX_ERRORS} more. Fix these first.`);
  for (const item of (result.warnings || []).slice(0, MAX_WARNINGS)) lines.push(`  warning ${item.id}${item.line > 0 ? ` line ${item.line}` : ''}: ${item.msg}`);
  if (result.markerStates > 0) lines.push(`  ${result.markerStates} state ${result.markerStates === 1 ? 'table has' : 'tables have'} no rule id (marker form): no row id and no export file`);
  const risks = result.abuse.risks.length > 0 ? result.abuse.risks.join(', ') : 'none';
  lines.push(`abuse: ${result.abuse.rows.length} rows, ${result.abuse.na.length + result.abuse.generatedNa.length} n/a, accepted risks: ${risks}`);
  const tags = result.tags.length > 0 ? result.tags.join(', ') : 'none';
  const needed = result.selected.length > 0 ? result.selected.join(', ') : 'none';
  lines.push(`tags: ${tags}. sensitive: ${isSensitive ? 'yes' : 'no'}. categories needed: ${needed}`);
  return lines;
}

function cutMessage(error) {
  const msg = error.msg.length > JSON_MSG ? error.msg.slice(0, JSON_MSG - 3) + '...' : error.msg;
  return JSON.stringify({ id: error.id, line: error.line, msg });
}

/** The result as JSON over several short lines: the output cuts a long line. */
function jsonLines(data, result, errors, isSensitive) {
  const summary = Object.assign({}, data);
  delete summary.risks;
  const shown = errors.slice(0, JSON_ERRORS);
  return [
    '{',
    `"summary": ${JSON.stringify(summary)},`,
    `"tags": ${JSON.stringify(result.tags)}, "sensitive": ${isSensitive},`,
    `"selected": ${JSON.stringify(result.selected)},`,
    `"na": ${JSON.stringify(result.abuse.na)},`,
    `"generatedNa": ${JSON.stringify(result.abuse.generatedNa)},`,
    `"risks": ${JSON.stringify(result.abuse.risks)},`,
    `"warnings": ${(result.warnings || []).length}, "markerStates": ${result.markerStates || 0},`,
    '"errors": [',
    ...shown.map((error, index) => cutMessage(error) + (index < shown.length - 1 ? ',' : '')),
    ']}',
  ];
}

function lint(ctx, argv) {
  const args = lintArgs(argv);
  const tier = ctx.feature.control.tier;
  if (args.gate === 'design' && tier === 'S') throw refusal(2, 'rules lint: no design.md in tier S. Use --gate spec.');
  const result = rules.lintFeature(ctx, { draft: args.draft });
  if (result === null) throw refusal(2, `rules lint: ${ctx.feature.docsRel}/spec.md does not exist. Create it first (forgectl guide spec).`);
  if (result.domainMissing && result.touched.length > 0) {
    throw refusal(2, `rules lint: ${result.domainRel} is missing. Every BR- needs a line there with its tags.`);
  }
  const errors = args.gate === 'design' ? result.errors.concat(designProblems(ctx, result)) : result.errors;
  const isSensitive = rules.sensitive(ctx).sensitive;
  const c = counts(result);
  const ok = errors.length === 0;
  const data = {
    gate: args.gate, ok, draft: args.draft, rules: c.rules, rows: c.rows, generated: c.generated,
    abuseRows: result.abuse.rows.length, risks: result.abuse.risks, errors: errors.length, specHash: result.specHash,
  };
  ctx.append('rules.linted', data);
  if (args.json) {
    ctx.out.lines(jsonLines(data, result, errors, isSensitive));
  } else {
    ctx.out.lines(lintLines(args, result, errors, isSensitive));
  }
  return ok || args.draft ? 0 : 1;
}

// #endregion

// #region Export and routes

function exportRules(ctx, argv) {
  if (argv.some((arg) => arg !== '--check') || argv.length > 1) throw usage();
  const result = rules.exportRun(ctx, { check: argv.length === 1 });
  ctx.out.lines(result.lines.slice(0, MAX_ERRORS));
  return result.ok ? 0 : 1;
}

function routeArgs(argv) {
  const out = { dump: null, baseline: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--baseline') out.baseline = true;
    else if (argv[i] === '--dump' && typeof argv[i + 1] === 'string' && !argv[i + 1].startsWith('--')) out.dump = argv[i += 1];
    else throw usage();
  }
  if (out.dump === null) throw usage();
  return out;
}

function dumpRel(ctx, given) {
  if (!path.isAbsolute(given)) return given;
  const rel = path.relative(ctx.repo.top, given);
  return rel.startsWith('..') || path.isAbsolute(rel) ? given : rel.split(path.sep).join('/');
}

function routes(ctx, argv) {
  const args = routeArgs(argv);
  const result = rules.routesRun(ctx, { dump: dumpRel(ctx, args.dump), baseline: args.baseline });
  ctx.out.lines(result.lines.slice(0, MAX_ERRORS));
  return result.ok ? 0 : 1;
}

// #endregion

module.exports = {
  name: 'rules',
  summary: 'Lint the rule, state and abuse tables, export the rule rows for tests, compare running routes with the matrix',
  usage: USAGE,
  run(ctx, argv) {
    if (argv[0] === 'lint') return lint(ctx, argv.slice(1));
    if (argv[0] === 'export') return exportRules(ctx, argv.slice(1));
    if (argv[0] === 'routes') return routes(ctx, argv.slice(1));
    throw usage();
  },
};
