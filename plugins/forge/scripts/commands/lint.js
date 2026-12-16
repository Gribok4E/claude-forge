'use strict';
const fs = require('node:fs');
const path = require('node:path');
const cites = require('../lib/cites');
const specdoc = require('../lib/specdoc');
const speclint = require('../lib/speclint');
const store = require('../lib/store');
const { git } = require('../lib/git');

const USAGE = 'forgectl lint spec [--draft] | forgectl lint decisions | forgectl lint domain [--area <name>] | forgectl lint all | forgectl lint design | forgectl lint quality | forgectl lint plan | forgectl lint next <prefix>';
const AREA = /^[\p{L}\p{N} ._-]{1,40}$/u;
const PREFIX = /^[A-Z]{1,3}$/;
const CODE = /^[A-Z]\d{2}$/;
const DEFAULT_PREFIXES = ['R', 'BR', 'A', 'N', 'D', 'AB'];
const SUB_NUMBERED = new Set(['AC']);
const MAX_REFS = 300;
const RUN_EVENTS = ['playback.confirmed', 'agent.stopped'];

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function usage(why) {
  return refusal(2, `forgectl lint: ${why ? why + '. ' : ''}usage: ${USAGE}`);
}

function count(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

// #region Inputs

function catalogueOf(ctx) {
  try {
    return JSON.parse(fs.readFileSync(path.join(ctx.pluginRoot, 'rules', 'catalogue.json'), 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    return {};
  }
}

function loadDocs(ctx, need) {
  const docs = specdoc.loadDocs(ctx);
  const tierS = ctx.feature.control.tier === 'S';
  if (need.includes('spec') && docs.missing.includes('spec')) {
    throw refusal(1, `${docs.rel.spec} does not exist. Create it from templates/${tierS ? 'spec-s.md' : 'spec.md'} (forgectl guide spec).`);
  }
  if (need.includes('decisions') && docs.missing.includes('decisions')) {
    throw refusal(1, tierS
      ? `${docs.rel.spec} has no "## Decisions" part. Create it from templates/spec-s.md (forgectl guide discover).`
      : `${docs.rel.decisions} does not exist. Create it from templates/decisions.md (forgectl guide discover).`);
  }
  if (need.includes('domain') && docs.missing.includes('domain')) {
    throw refusal(1, `${docs.rel.domain} does not exist. Create it from templates/domain.md (forgectl guide discover).`);
  }
  return docs;
}

function approvedSpec(ctx, rel) {
  const file = path.join(ctx.pluginRoot, 'scripts', 'lib', 'approved.js');
  if (!fs.existsSync(file)) return null;
  const text = require(file).text(ctx, 'spec', rel);
  return typeof text === 'string' ? text : null;
}

function approvedCodes(ctx) {
  const record = ctx.feature.control.gates && ctx.feature.control.gates.spec;
  const set = record && record.approved ? record.approved.lintSet : null;
  return Array.isArray(set) && set.some((item) => CODE.test(String(item))) ? set : null;
}

function isRed(problems) {
  return problems.some((item) => item.level !== 'warn');
}

function problemLines(problems) {
  return problems.map((item) => `${item.code}${item.level === 'warn' ? ' (warning)' : ''} ${item.msg}`);
}

// #endregion

// #region Checks

/** All L rules on the documents of the feature: { ok, head, problems, stats, docs, computed, cite }. Writes nothing. */
function checkSpec(ctx, options) {
  const opts = options || {};
  const control = ctx.feature.control;
  const docs = opts.docs || loadDocs(ctx, ['spec']);
  const cite = opts.cite || cites.computeAll(ctx, docs);
  const abuse = speclint.loadAbuse(ctx.pluginRoot);
  const result = speclint.lintSpec({
    docs, tier: control.tier, gate: opts.gate || 'spec', ticket: control.ticket || null, computed: cite.computed, hints: cite.hints,
    categories: abuse.categories, actors: abuse.actors, coverageLines: catalogueOf(ctx).coverageLines || null,
    events: store.events(ctx, { type: RUN_EVENTS }), lintSet: approvedCodes(ctx), previousSpec: approvedSpec(ctx, docs.rel.spec),
  });
  const stale = opts.cite ? [] : cite.problems.filter((item) => item.code === 'L26');
  const problems = result.problems.concat(stale);
  const s = result.stats;
  const ok = !isRed(problems);
  const shape = `(${s.reqs} R, ${s.acs} AC, ${count(s.tables, 'table')}, ${count(s.rows, 'row')}, ${count(s.states, 'state table')}, ${count(s.abuse, 'abuse row')}, ${count(s.prose, 'prose line')})`;
  const head = `lint spec: ${ok ? 'OK' : 'FAIL'}  ${problems.length > 0 ? count(problems.length, 'problem') + '  ' : ''}${shape}`;
  return { ok, head, problems, stats: s, docs, computed: cite.computed, cite };
}

function runSpec(ctx, argv) {
  if (argv.length > 1 || (argv.length === 1 && argv[0] !== '--draft')) throw usage();
  if (argv[0] === '--draft') {
    const problems = speclint.lintDraft(loadDocs(ctx, ['spec']));
    ctx.out.line(`lint spec --draft: ${problems.length === 0 ? 'OK  no table gap' : 'FAIL  ' + count(problems.length, 'question')}`);
    ctx.out.lines(problemLines(problems));
    return problems.length === 0 ? 0 : 1;
  }
  const result = checkSpec(ctx);
  const verify = verifyProblems(ctx, result.docs);
  const problems = result.problems.concat(verify);
  const ok = result.ok && !isRed(verify);
  const shape = result.head.replace(/^lint spec: (OK|FAIL) {2}(\d+ problems? {2})?/, '');
  ctx.out.line(`lint spec: ${ok ? 'OK' : 'FAIL'}  ${problems.length > 0 ? count(problems.length, 'problem') + '  ' : ''}${shape}`);
  ctx.out.lines(problemLines(problems));
  return ok ? 0 : 1;
}

/** Tier S: the verify block of the plan part of spec.md, as problems P3. Other tiers: none (the gate plan checks plan.md). */
function verifyProblems(ctx, docs) {
  if (ctx.feature.control.tier !== 'S') return [];
  const plandoc = require('../lib/plandoc');
  const part = typeof docs.spec.planText === 'string' ? docs.spec.planText : '';
  const head = String(docs.texts.spec || '').split(/\r?\n/).findIndex((line) => /^## Plan\s*$/.test(line));
  const offset = head < 0 ? 0 : head + 1;
  return plandoc.parseVerify(part).errors.map((error) => ({
    code: 'P3', level: 'error', msg: error.line > 0 ? `plan part, verify block at spec.md line ${error.line + offset}: ${error.msg}` : `plan part, verify block: ${error.msg}`,
  }));
}

function runDecisions(ctx, argv) {
  if (argv.length > 0) throw usage();
  const docs = loadDocs(ctx, ['decisions']);
  const control = ctx.feature.control;
  const lines = catalogueOf(ctx).coverageLines || null;
  const cite = cites.computeAll(ctx, docs);
  const result = speclint.lintDecisions({ docs, tier: control.tier, coverageLines: lines, computed: cite.computed, hints: cite.hints });
  const closed = docs.decisions.coverage.filter((item) => /^(answered|not relevant|assumed) \(.+\)$/.test(item.end)).length;
  const wanted = (lines && lines[control.tier]) || speclint.COVERAGE[control.tier] || speclint.COVERAGE.M;
  const ok = !isRed(result.problems);
  ctx.out.line(`lint decisions: ${ok ? 'OK' : 'FAIL'}  ${result.problems.length > 0 ? count(result.problems.length, 'problem') + '  ' : ''}(coverage: ${closed} of ${wanted.length} lines closed)`);
  ctx.out.lines(problemLines(result.problems));
  for (const item of docs.decisions.coverage) if (/^open\b/.test(item.end) || item.end === '') ctx.out.line(`open: ${item.line}${item.end ? ' ' + item.end : ''}`);
  return ok ? 0 : 1;
}

function areaLines(docs, area) {
  const want = area.toLowerCase();
  const rules = docs.domain.rules.filter((rule) => String(rule.area || '').toLowerCase() === want);
  const areas = [...new Set(docs.domain.rules.map((rule) => rule.area).filter(Boolean))];
  if (rules.length === 0) return [`no rule in the area "${area}". Areas: ${areas.join(', ') || 'none'}`];
  const out = [`Rules of the area "${area}" (${rules.length}):`];
  for (const rule of rules) out.push(...rule.block);
  out.push(`Glossary (${docs.domain.glossary.length}):`);
  for (const item of docs.domain.glossary) out.push(`- ${item.term}: ${item.text}`);
  return out;
}

function runDomain(ctx, argv) {
  const area = argv[0] === '--area' ? argv.slice(1).join(' ').trim() : null;
  if ((argv.length > 0 && argv[0] !== '--area') || (area !== null && !AREA.test(area))) throw usage('--area needs a name');
  const docs = loadDocs(ctx, ['domain']);
  const result = speclint.lintDomain(docs);
  const ok = !isRed(result.problems);
  ctx.out.line(`lint domain: ${ok ? 'OK' : 'FAIL'}  ${result.problems.length > 0 ? count(result.problems.length, 'problem') + '  ' : ''}(${count(docs.domain.rules.length, 'rule')}, ${count(docs.domain.glossary.length, 'glossary line')})`);
  ctx.out.lines(problemLines(result.problems));
  if (area !== null) ctx.out.lines(areaLines(docs, area));
  return ok ? 0 : 1;
}

function runAll(ctx, argv) {
  if (argv.length > 0) throw usage();
  const docs = loadDocs(ctx, ['spec', 'decisions']);
  const cite = cites.syncCites(ctx, docs);
  const spec = checkSpec(ctx, { docs, cite });
  const trace = require('./trace').check(ctx, { docs });
  const budget = require('./budget').measure(ctx);
  const c = cite.counts;
  const citeOk = cite.problems.length === 0 && c.conflict === 0;
  ctx.append('cites.checked', {
    rules: c.rules, verified: c.verified, unverified: c.unverified, conflict: c.conflict, stale: c.stale,
    notChecked: cite.notChecked.map((item) => item.source),
  });
  const tier = ctx.feature.control.tier === 'S' ? require('../lib/tiercheck').recheck(ctx) : null;
  const rules = rulesCheck(ctx, spec.problems);
  const ok = spec.ok && trace.ok && budget.ok && citeOk && (!tier || tier.ok) && (!rules || rules.ok);
  const tierPart = tier ? `, tier ${tier.ok ? 'ok' : 'FAIL'}` : '';
  const rulesPart = rules ? `, rules ${rules.ok ? 'ok' : 'FAIL'}` : '';
  ctx.out.line(`lint all: ${ok ? 'OK' : 'FAIL'}  spec ${spec.ok ? 'ok' : 'FAIL'}, trace ${trace.ok ? 'ok' : 'FAIL'}, budget ${budget.ok ? 'ok' : 'FAIL'}, cite ${citeOk ? 'ok' : 'FAIL'}${rulesPart}${tierPart}`);
  if (tier && !tier.ok) ctx.out.line(`tier: FAIL  ${tier.message}`);
  ctx.out.line(spec.head);
  ctx.out.lines(problemLines(spec.problems));
  ctx.out.line(trace.head);
  ctx.out.lines(problemLines(trace.problems));
  ctx.out.line(`budget: ${budget.ok ? 'OK' : 'FAIL'}`);
  ctx.out.lines(problemLines(budget.problems));
  ctx.out.line(`cite: ${citeOk ? 'OK' : 'FAIL'}  ${c.rules} rules: ${c.verified} verified, ${c.unverified} unverified, ${c.conflict} conflict`);
  ctx.out.lines(problemLines(cite.problems));
  for (const id of Object.keys(cite.computed)) if (cite.computed[id] === 'conflict') ctx.out.line(`${id} conflict: ${cite.reasons[id]}. Ask the user.`);
  ctx.out.lines(cite.notes);
  if (rules) {
    ctx.out.line(`rules: ${rules.ok ? 'OK' : 'FAIL'}`);
    ctx.out.lines(rules.problems.map((item) => item.msg));
  }
  if (ctx.feature.control.tier !== 'S' && fs.existsSync(path.join(ctx.feature.docsAbs, 'design.md'))) {
    ctx.out.line('not run here: the lints of the gates design and plan (quality, plan and more). Run: forgectl lint design  or  forgectl lint plan');
  }
  return ok ? 0 : 1;
}

/** The rules lint that the gate spec runs: { ok, problems } or null when the rules module is not built. */
function rulesCheck(ctx, specProblems) {
  const gate = require('../gates/spec');
  if (!gate.rulesLib(ctx)) return null;
  const problems = gate.ruleProblems(ctx, specProblems);
  return { ok: problems.every((item) => item.level === 'warn'), problems };
}

// #endregion

// #region Gate lints

/** The lints that forgectl propose runs for the gate design or plan, without a proposal. only: the name of one lint. */
async function runGate(ctx, argv, gate, only) {
  if (argv.length > 0) throw usage(`${only || gate} takes no more words`);
  if (ctx.feature.control.tier === 'S') throw refusal(1, `tier S has no gate ${gate}. Run: forgectl lint all`);
  const file = `${gate}.md`;
  if (!fs.existsSync(path.join(ctx.feature.docsAbs, file))) throw refusal(1, `${ctx.feature.docsRel}/${file} does not exist. Create it first: forgectl guide ${gate}`);
  let ok = true;
  for (const lint of require(`../gates/${gate}`).lints(ctx).filter((item) => !only || item.name === only)) {
    const result = (await lint.run()) || {};
    const red = !result.ok && result.warn !== true;
    if (red) ok = false;
    ctx.out.line(`${lint.name}: ${red ? 'FAIL' : 'OK'}`);
    ctx.out.lines((result.lines || []).slice(0, 10).map((line) => '  ' + line));
  }
  ctx.out.line(`lint ${only || gate}: ${ok ? 'OK' : 'FAIL'}`);
  return ok ? 0 : 1;
}

// #endregion

// #region Next ID

function knownPrefixes(ctx) {
  const rows = Array.isArray(catalogueOf(ctx).prefixes) ? catalogueOf(ctx).prefixes : [];
  const ids = rows.filter((row) => typeof row.pattern === 'string' && row.pattern.startsWith(row.id + '-')).map((row) => row.id);
  return (ids.length > 0 ? ids : DEFAULT_PREFIXES).filter((id) => !SUB_NUMBERED.has(id));
}

function readOrEmpty(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    return '';
  }
}

function docTexts(ctx) {
  const out = [];
  let names = [];
  try {
    names = fs.readdirSync(ctx.feature.docsAbs);
  } catch (err) {
    names = [];
  }
  for (const name of names.filter((item) => /\.md$/i.test(item))) out.push(readOrEmpty(path.join(ctx.feature.docsAbs, name)));
  return out;
}

function refTexts(ctx, rel) {
  const listed = git(ctx.repo.top, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes']);
  if (listed.code !== 0) return { texts: [], refs: 0 };
  const refs = listed.stdout.split(/\r?\n/).filter(Boolean).slice(0, MAX_REFS);
  const texts = [];
  for (const ref of refs) {
    const shown = git(ctx.repo.top, ['show', `${ref}:${rel}`]);
    if (shown.code === 0) texts.push(shown.stdout);
  }
  return { texts, refs: refs.length };
}

function runNext(ctx, argv) {
  const known = knownPrefixes(ctx);
  if (argv.length !== 1 || !PREFIX.test(argv[0])) throw usage('next needs one prefix');
  const prefix = argv[0];
  if (!known.includes(prefix)) throw usage(`unknown prefix "${prefix}". Prefixes: ${known.join(', ')}`);
  const domainRel = ctx.feature.control.domainPath || 'docs/domain.md';
  const texts = docTexts(ctx).concat(readOrEmpty(path.join(ctx.repo.top, ...domainRel.split('/'))));
  let note = '';
  if (prefix === 'BR') {
    const other = refTexts(ctx, domainRel);
    texts.push(...other.texts);
    note = `  (read ${domainRel} of ${count(other.refs, 'local ref')}; no network)`;
  }
  ctx.out.line(speclint.nextId(prefix, texts) + note);
  return 0;
}

// #endregion

const TARGETS = { spec: runSpec, decisions: runDecisions, domain: runDomain, all: runAll, next: runNext,
  design: (ctx, argv) => runGate(ctx, argv, 'design'), plan: (ctx, argv) => runGate(ctx, argv, 'plan'), quality: (ctx, argv) => runGate(ctx, argv, 'design', 'quality') };

module.exports = {
  name: 'lint',
  summary: 'Run the lint rules on spec.md, the decisions, the domain file, design.md and plan.md; print the next free ID',
  usage: USAGE,
  checkSpec,
  problemLines,
  run(ctx, argv) {
    const args = Array.isArray(argv) ? argv : [];
    const target = TARGETS[args[0]];
    if (!target || !Object.prototype.hasOwnProperty.call(TARGETS, args[0])) {
      throw usage(args.length === 0 ? null : `unknown target "${String(args[0]).slice(0, 40)}"`);
    }
    return target(ctx, args.slice(1));
  },
};
