'use strict';
const fs = require('node:fs');
const path = require('node:path');
const results = require('../lib/results');
const specdoc = require('../lib/specdoc');
const tracelib = require('../lib/tracelib');

const USAGE = 'forgectl trace [--gate spec|design|plan] | forgectl trace --tests [--results <file>...] (--ids <list> | --all) | forgectl trace --ids <list> | forgectl trace --impact <ID>...';
const ID = /^[A-Z]{1,3}-\d{2,3}(\.\d+)?$/;
const PREFIX = /^[A-Z]{1,3}$/;
const GATES = ['spec', 'design', 'plan'];
const TEXT_CHARS = 120;
const MISSING_MAX = 50;

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function usage(why) {
  return refusal(2, `forgectl trace: ${why ? why + '. ' : ''}usage: ${USAGE}`);
}

function cut(text) {
  return text.length > TEXT_CHARS ? text.slice(0, TEXT_CHARS - 3) + '...' : text;
}

// #region Arguments

function words(argv, at) {
  const out = [];
  for (let i = at + 1; i < argv.length && !argv[i].startsWith('--'); i += 1) out.push(argv[i]);
  return out;
}

/** Parse the arguments: { tests, all, gate, results, ids, impact }. Throws a refusal with exit 2. */
function parseArgs(argv) {
  const args = { tests: false, all: false, gate: null, results: null, ids: null, impact: null };
  for (let i = 0; i < argv.length; i += 1) {
    const name = argv[i];
    if (name === '--tests') args.tests = true;
    else if (name === '--all') args.all = true;
    else if (name === '--gate' || name === '--results' || name === '--ids' || name === '--impact') {
      const list = words(argv, i);
      if (list.length === 0) throw usage(`${name} needs a value`);
      i += list.length;
      if (name === '--gate') {
        if (list.length !== 1 || !GATES.includes(list[0])) throw usage(`--gate is one of ${GATES.join(', ')}`);
        args.gate = list[0];
      } else if (name === '--results') {
        args.results = (args.results || []).concat(list);
      } else {
        const key = name.slice(2);
        args[key] = (args[key] || []).concat(list.flatMap((word) => word.split(',')).filter(Boolean));
      }
    } else {
      throw usage(`unknown option "${String(name).slice(0, 40)}"`);
    }
  }
  const bad = (args.impact || []).concat(args.tests ? args.ids || [] : []).find((id) => !ID.test(id));
  if (bad !== undefined) throw usage(`"${bad.slice(0, 40)}" is not an ID`);
  const badItem = (args.ids || []).find((id) => !ID.test(id) && !PREFIX.test(id));
  if (badItem !== undefined) throw usage(`"${badItem.slice(0, 40)}" is not an ID or a prefix`);
  if (args.impact && (args.tests || args.ids || args.all || args.results || args.gate)) throw usage('--impact stands alone');
  if (!args.tests && (args.all || args.results)) throw usage('--all and --results need --tests');
  if (args.tests && args.gate) throw usage('--gate does not fit --tests');
  if (args.tests && Boolean(args.ids) === args.all) throw usage('--tests needs --ids <list> or --all');
  return args;
}

// #endregion

// #region Documents

function loadDocs(ctx) {
  const docs = specdoc.loadDocs(ctx);
  if (docs.missing.includes('spec')) {
    const template = ctx.feature.control.tier === 'S' ? 'spec-s.md' : 'spec.md';
    throw refusal(1, `${docs.rel.spec} does not exist. Create it from templates/${template} (forgectl guide spec).`);
  }
  return docs;
}

/** The joins of the documents of the feature: { ok, head, problems, defined, references }. */
function check(ctx, options) {
  const gate = (options && options.gate) || 'spec';
  const docs = (options && options.docs) || loadDocs(ctx);
  const all = tracelib.traceDocs(ctx, { gate });
  const problems = tracelib.traceSpec(docs, { ticket: ctx.feature.control.ticket || null }).concat(all.problems);
  const ok = !problems.some((item) => item.level === 'error');
  const count = problems.length === 1 ? '1 problem' : `${problems.length} problems`;
  const head = `trace: ${ok ? 'OK' : 'FAIL'}  ${ok && problems.length === 0 ? '' : count + '  '}(defined ${all.defined} IDs, ${all.references} references)`;
  return { ok, head, problems, defined: all.defined, references: all.references };
}

function runDocs(ctx, args) {
  const result = check(ctx, { gate: args.gate });
  ctx.out.line(result.head);
  for (const item of result.problems) ctx.out.line(`${item.code} ${item.msg}`);
  return result.ok ? 0 : 1;
}

function docFiles(ctx) {
  const domain = ctx.feature.control.domainPath || 'docs/domain.md';
  const list = ['spec.md', 'decisions.md', 'design.md', 'plan.md'].map((name) => ({
    rel: `${ctx.feature.docsRel}/${name}`, file: path.join(ctx.feature.docsAbs, name), only: null,
  }));
  list.push({ rel: domain, file: path.join(ctx.repo.top, ...domain.split('/')), only: 'BR' });
  return list;
}

function prefixRows(ctx) {
  try {
    const cat = JSON.parse(fs.readFileSync(path.join(ctx.pluginRoot, 'rules', 'catalogue.json'), 'utf8').replace(/^\uFEFF/, ''));
    const rows = (cat.prefixes || []).filter((row) => typeof row.pattern === 'string' && row.pattern.startsWith(row.id + '-'));
    return rows.length > 0 ? rows.map((row) => ({ id: row.id, pattern: row.pattern, file: row.file })) : undefined;
  } catch (err) {
    return undefined;
  }
}

function definitions(ctx) {
  const out = [];
  const seen = new Set();
  const rows = prefixRows(ctx);
  for (const doc of docFiles(ctx)) {
    let text;
    try {
      text = fs.readFileSync(doc.file, 'utf8');
    } catch (err) {
      continue;
    }
    const lines = specdoc.linesOf(text);
    for (const def of tracelib.scanIds(text, rows).defs) {
      if ((doc.only && def.prefix !== doc.only) || seen.has(def.id)) continue;
      if (!doc.only && def.prefix === 'BR') continue;
      seen.add(def.id);
      out.push({ id: def.id, prefix: def.id.replace(/-.*$/, ''), where: `${doc.rel}:${def.line}`, text: lines[def.line - 1].trim() });
    }
  }
  return out;
}

function runIds(ctx, args) {
  const all = definitions(ctx);
  const rows = [];
  const unknown = [];
  for (const want of args.ids) {
    const hits = all.filter((def) => (PREFIX.test(want) ? def.prefix === want : def.id === want));
    if (hits.length === 0) unknown.push(want);
    for (const hit of hits) if (!rows.includes(hit)) rows.push(hit);
  }
  ctx.out.line(`trace ids: ${rows.length} found${unknown.length > 0 ? `, not defined: ${unknown.join(', ')}` : ''}`);
  for (const row of rows) ctx.out.line(`${row.id}  ${row.where}  ${cut(row.text)}`);
  return unknown.some((want) => !PREFIX.test(want)) ? 1 : 0;
}

function runImpact(ctx, args) {
  const rows = tracelib.impact(ctx, args.impact);
  const files = new Set(rows.map((row) => row.file));
  ctx.out.line(`trace impact: ${rows.length} ${rows.length === 1 ? 'line' : 'lines'} in ${files.size} ${files.size === 1 ? 'file' : 'files'} for ${args.impact.join(', ')}`);
  for (const row of rows) ctx.out.line(`${row.id}  ${row.file}:${row.line}  ${cut(row.text)}`);
  return 0;
}

// #endregion

// #region Tests

function testIds(docs) {
  const ids = [];
  for (const req of docs.spec.reqs.filter((item) => !item.withdrawn)) {
    for (const ac of req.acs) {
      if (!ac.withdrawn && !ac.tags.some((tag) => tag.startsWith('manual'))) ids.push(ac.id);
    }
  }
  for (const table of docs.spec.rules) for (const row of table.rows) ids.push(row[0]);
  return ids;
}

function readResults(ctx, files) {
  const list = [];
  for (const name of files) {
    const file = path.resolve(ctx.cwd || ctx.repo.top, name);
    try {
      list.push(results.parseResultFile(file));
    } catch (err) {
      throw refusal(1, `Cannot read ${name} as TRX or JUnit XML.`);
    }
  }
  return results.mergeResults(list);
}

/**
 * Append trace.run.
 * @remarks With --results the files come from the command line, not from a verify run: the record has source 'manual', and the done list never takes it as proof.
 */
function record(ctx, ok, missing, source) {
  const data = { ok, tree: ctx.live.tree(), upTo: 'all', missing: missing.slice(0, MISSING_MAX) };
  if (source) data.source = source;
  ctx.append('trace.run', data);
}

function evidenceLib(ctx) {
  const file = path.join(ctx.pluginRoot, 'scripts', 'lib', 'evidence.js');
  if (!fs.existsSync(file)) return null;
  const mod = require(file);
  return mod && typeof mod.acStatus === 'function' && typeof mod.formatTrace === 'function' ? mod : null;
}

function runEvidence(ctx, args) {
  const evidence = evidenceLib(ctx);
  if (!evidence) throw usage('--tests needs --results <file>... in this plugin version');
  const wanted = args.all ? null : new Set(args.ids);
  let all;
  try {
    all = evidence.acStatus(ctx, { upTo: 'all' });
  } catch (err) {
    if (!err || err.code !== 'ENOPLAN') throw err;
    throw refusal(1, 'forgectl trace: --tests without --results needs an approved plan. The plan gate is not approved yet.');
  }
  const rows = all.filter((row) => wanted === null || wanted.has(row.ac));
  const missing = rows.filter((row) => row.state === 'red' || row.state === 'no-test').map((row) => row.ac);
  const absent = wanted === null ? [] : [...wanted].filter((id) => !rows.some((row) => row.ac === id));
  const ok = missing.length === 0 && absent.length === 0 && rows.length > 0;
  if (!ok && typeof evidence.list === 'function' && !evidence.list(ctx, { tree: ctx.live.tree() }).some((run) => ['milestone', 'final'].includes(run.scope))) {
    ctx.out.line('trace tests: no milestone or final verify ran on this code yet, so no test counts. Run forgectl verify --final, then this command again.');
  }
  ctx.out.lines(evidence.formatTrace(rows));
  for (const id of absent) ctx.out.line(`${id}: not in the coverage map of the plan`);
  if (rows.length === 0) ctx.out.line('trace tests: FAIL  no criterion to check');
  const note = !ok && typeof evidence.planNote === 'function' ? evidence.planNote(ctx) : null;
  if (note) ctx.out.line(note);
  record(ctx, ok, missing.concat(absent));
  return ok ? 0 : 1;
}

function runTests(ctx, args) {
  if (!args.results) return runEvidence(ctx, args);
  const ids = args.all ? testIds(loadDocs(ctx)) : args.ids;
  const merged = readResults(ctx, args.results);
  const joined = tracelib.traceTests(ids, merged);
  const bad = joined.failed.concat(joined.missing);
  const ok = bad.length === 0 && joined.matchedTests > 0;
  ctx.out.line(`trace tests: ${ok ? 'OK' : 'FAIL'}  ${ids.length} IDs: ${joined.passed.length} passed, ${joined.failed.length} failed, ${joined.missing.length} without a passed test  (${joined.matchedTests} matched tests of ${merged.total})`);
  for (const id of joined.failed) ctx.out.line(`${id}: a test with this ID failed`);
  for (const id of joined.missing) ctx.out.line(`${id}: no passed test holds this ID (name forms: ${tracelib.idPatterns(id).join(', ')})`);
  if (joined.matchedTests === 0) ctx.out.line('No test name holds one of the IDs. Zero matched tests is never green.');
  record(ctx, ok, bad, 'manual');
  return ok ? 0 : 1;
}

// #endregion

module.exports = {
  name: 'trace',
  summary: 'Check the joins between the IDs of the documents, or join IDs with test results',
  usage: USAGE,
  check,
  parseArgs,
  testIds,
  run(ctx, argv) {
    const args = parseArgs(Array.isArray(argv) ? argv : []);
    if (args.impact) return runImpact(ctx, args);
    if (args.tests) return runTests(ctx, args);
    if (args.ids) return runIds(ctx, args);
    return runDocs(ctx, args);
  },
};
