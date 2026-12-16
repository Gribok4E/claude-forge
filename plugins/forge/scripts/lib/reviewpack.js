'use strict';
const path = require('node:path');
const gitlib = require('./git');
const store = require('./store');
const created = require('./created');
const findings = require('./findings');

const SCOPES = ['branch', 'milestone', 'fix', 'plain'];
const REVIEWER = 'forge:reviewer';
const UI_REVIEWER = 'forge:ui-reviewer';
const WORKFLOW = 'workflow:review';
const ROUND_ONE = ['correctness+tests', 'security+design', 'maintainability'];
const SPLIT_LINES = 2500;
const MAX_SPLIT = 3;
const PLAIN_BASES = ['origin/HEAD', 'origin/main', 'origin/master', 'origin/develop', 'main', 'master', 'develop'];
const RANGE = /^([A-Za-z0-9_][\w./@^~-]*)\.\.([A-Za-z0-9_][\w./@^~-]*)$/;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

/** The agents of one review round: [{ agent, lens }]. input: { tier, depth, round, hasUi, codeLines, scope }. */
function lensPlan(input) {
  const o = input || {};
  const one = [{ agent: REVIEWER, lens: 'all' }];
  if (o.scope !== 'branch' && o.scope !== undefined) return one;
  if (o.tier === 'S') return one;
  if (o.depth === 'deep') return [{ agent: WORKFLOW, lens: 'deep' }];
  if ((o.round || 1) > 1) return one;
  const parts = Math.min(MAX_SPLIT, Math.ceil((o.codeLines || 0) / SPLIT_LINES));
  const plan = [];
  if (parts > 1) for (let n = 1; n <= parts; n += 1) plan.push({ agent: REVIEWER, lens: `${ROUND_ONE[0]}/${n}` });
  else plan.push({ agent: REVIEWER, lens: ROUND_ONE[0] });
  plan.push({ agent: REVIEWER, lens: ROUND_ONE[1] }, { agent: REVIEWER, lens: ROUND_ONE[2] });
  if (o.hasUi) plan.push({ agent: UI_REVIEWER, lens: 'ui' });
  return plan;
}

/** Who rules on the blocker and major findings of a round: 'agent', 'workflow' or 'main' (the main thread writes the failing test). */
function verifier(input) {
  const o = input || {};
  if (o.scope !== 'branch' || o.tier === 'S') return 'main';
  return o.depth === 'deep' ? 'workflow' : 'agent';
}

/** True when the lens carries the practice table in this round. */
function carriesPractices(lens, scope, round) {
  if (scope === 'milestone') return lens === 'all';
  if (scope !== 'branch' || round !== 1) return false;
  return lens === 'all' || lens === 'maintainability';
}

function short(top, ref) {
  const r = gitlib.git(top, ['rev-parse', '--short', '--verify', '--quiet', ref + '^{commit}']);
  return r.code === 0 ? r.stdout.trim() : null;
}

function parseRange(top, text) {
  const found = RANGE.exec(String(text));
  if (!found) throw fail('ERANGE', `"${text}" is not a range. Give <from>..<to>.`);
  const from = short(top, found[1]);
  const to = short(top, found[2]);
  if (!from || !to) throw fail('ERANGE', `${from ? found[2] : found[1]} is not a commit of this repository.`);
  return { from, to };
}

function mergeBaseWith(top, ref) {
  if (!ref || !short(top, ref)) return null;
  try {
    const sha = gitlib.mergeBase(top, 'HEAD', ref);
    return sha ? short(top, sha) : null;
  } catch (err) {
    return null;
  }
}

function plainFrom(ctx) {
  for (const ref of PLAIN_BASES) {
    if (ref === ctx.branch) continue;
    const from = mergeBaseWith(ctx.repo.top, ref);
    if (from) return from;
  }
  return null;
}

function headOfEvent(ctx, event) {
  return event && typeof event.head === 'string' && event.head !== '' ? short(ctx.repo.top, event.head) : null;
}

function milestoneNumber(value) {
  const found = /^[mM]?(\d+)$/.exec(String(value === undefined || value === null ? '' : value));
  return found ? Number(found[1]) : null;
}

function firstFrom(ctx, scope, milestone) {
  const control = ctx.feature.control;
  const base = control.base || {};
  const branchFrom = mergeBaseWith(ctx.repo.top, base.sha) || mergeBaseWith(ctx.repo.top, base.ref);
  if (scope === 'fix') {
    return headOfEvent(ctx, store.lastEvent(ctx, 'fix.opened')) || branchFrom;
  }
  if (scope === 'milestone') {
    const before = milestone > 1 ? 'm' + (milestone - 1) : 'plan';
    return headOfEvent(ctx, store.lastEvent(ctx, 'gate.approved', (e) => e.data.gate === before)) || branchFrom;
  }
  return branchFrom;
}

/** Changed code of a range without the documents folder: { codeLines, files }. */
function diffSize(top, range, docsRel) {
  const args = ['diff', '--numstat', `${range.from}..${range.to}`, '--', '.'];
  if (docsRel) args.push(`:(exclude)${docsRel}`);
  const r = gitlib.git(top, args);
  if (r.code !== 0) return { codeLines: 0, files: 0 };
  let codeLines = 0;
  let files = 0;
  for (const line of r.stdout.split(/\r?\n/)) {
    const cells = line.split('\t');
    if (cells.length < 3) continue;
    files += 1;
    codeLines += (Number(cells[0]) || 0) + (Number(cells[1]) || 0);
  }
  return { codeLines, files };
}

function fileName(lens) {
  return lens.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '') + '.json';
}

function agentsOf(plan, dir, round) {
  return plan.map((item) => {
    const outPath = path.join(dir, 'r' + round, fileName(item.lens));
    if (item.agent === WORKFLOW) return Object.assign({}, item, { briefArgs: null, command: 'forgectl deep start review', outPath });
    const role = item.agent.replace(/^forge:/, '');
    const briefArgs = role === 'reviewer' ? ['reviewer', '--part', item.lens] : [role];
    return Object.assign({}, item, { briefArgs, command: 'forgectl brief ' + briefArgs.join(' '), outPath });
  });
}

function hasUi(ctx) {
  const control = ctx.feature.control;
  return control.ui === true || (typeof control.ui === 'string' && control.ui !== '' && control.ui !== 'none');
}

function seriesOf(ctx, scope, milestone, fix) {
  return store.events(ctx, { type: 'review.started' }).filter((event) => {
    const d = event.data;
    if (d.scope !== scope) return false;
    if (scope === 'milestone') return String(d.milestone) === String(milestone);
    return scope !== 'fix' || d.fix === fix;
  });
}

/** The newest review.started event of the loop that is running now, or null. A fix opened after it ends the loop. */
function current(ctx) {
  if (!ctx.feature) return null;
  const last = store.lastEvent(ctx, 'review.started');
  if (!last) return null;
  const fixes = store.events(ctx, { type: ['fix.opened', 'fix.closed'] });
  const fix = fixes[fixes.length - 1];
  return fix && fix.type === 'fix.opened' && fix.seq > last.seq ? null : last;
}

function openPlain(ctx, options) {
  const top = ctx.repo.top;
  const from = options.range ? null : plainFrom(ctx);
  const range = options.range ? parseRange(top, options.range) : from ? { from, to: short(top, 'HEAD') } : null;
  const size = range ? diffSize(top, range, null) : { codeLines: 0, files: 0 };
  const dir = created.makeTemp(ctx, { purpose: 'review', scope: 'run' }).path;
  const plan = lensPlan({ scope: 'plain' });
  const agents = plan.map((item) => Object.assign({}, item, { briefArgs: null, command: null, outPath: path.join(dir, 'r1', fileName(item.lens)) }));
  return { round: 1, max: 1, scope: 'plain', milestone: null, fix: null, dir, agents, range, codeLines: size.codeLines, files: size.files, reopen: [], recorded: false };
}

/**
 * Open a review round: { round, max, scope, dir, agents, range, codeLines, files, reopen, recorded }.
 * Appends review.started, except for scope plain. Throws EOPEN, ELIMIT, ESCOPE, ERANGE, ENOFIX.
 */
function open(ctx, options) {
  const o = options || {};
  const scope = !ctx.feature ? 'plain' : o.scope || 'branch';
  if (!SCOPES.includes(scope)) throw fail('ESCOPE', `"${scope}" is not a review scope. Scopes: ${SCOPES.join(', ')}.`);
  if (scope === 'plain') return openPlain(ctx, o);
  const milestone = scope === 'milestone' ? milestoneNumber(o.milestone) : null;
  if (scope === 'milestone' && milestone === null) throw fail('ESCOPE', 'scope milestone needs --milestone M<n>.');
  const state = findings.roundState(ctx, { scope, milestone });
  if (scope === 'fix' && state.fix === null) throw fail('ENOFIX', 'no fix is open. Run forgectl fix open <ci|comments|bug> first.');
  if (state.round > 0 && state.lensesMissing.length > 0) {
    throw fail('EOPEN', `round ${state.round} is open, lens ${state.lensesMissing[0]} has not reported.`);
  }
  if (state.round > 0 && state.reviewer.missing) throw fail('EOPEN', `round ${state.round} is open, no run of forge:reviewer is recorded. Run forgectl review-check round.`);
  if (state.round >= state.max) throw fail('ELIMIT', `round limit ${state.max} reached. Run forgectl review-check round.`);
  const top = ctx.repo.top;
  const series = seriesOf(ctx, scope, milestone, state.fix);
  const last = series[series.length - 1] || null;
  const round = state.round + 1;
  let range;
  if (o.range) range = parseRange(top, o.range);
  else {
    const from = last ? short(top, last.data.range.to) : firstFrom(ctx, scope, milestone);
    if (!from) throw fail('ERANGE', 'the start of the range is not known. Give --range <from>..<to>.');
    range = { from, to: short(top, 'HEAD') };
  }
  const control = ctx.feature.control;
  const size = diffSize(top, range, ctx.feature.docsRel);
  const plan = lensPlan({ tier: control.tier, depth: control.depth, round, hasUi: hasUi(ctx), codeLines: size.codeLines, scope });
  const dir = created.makeTemp(ctx, { purpose: 'review', scope: 'run' }).path;
  const reopen = findings.list(ctx, { open: true })
    .filter((finding) => scope !== 'milestone' || String(finding.milestone) === String(milestone))
    .map((finding) => finding.id);
  ctx.append('review.started', {
    round, scope, milestone, fix: state.fix, range, tree: ctx.live.tree(), lenses: plan.map((item) => item.lens), max: state.max, dir,
  });
  return {
    round, max: state.max, scope, milestone, fix: state.fix, dir, agents: agentsOf(plan, dir, round), range,
    codeLines: size.codeLines, files: size.files, reopen, recorded: true,
  };
}

module.exports = {
  open, lensPlan, verifier, carriesPractices, current, diffSize, parseRange, milestoneNumber, fileName,
  SCOPES, REVIEWER, UI_REVIEWER, WORKFLOW,
};
