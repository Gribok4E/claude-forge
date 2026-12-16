'use strict';
const fs = require('node:fs');
const path = require('node:path');
const baselineLib = require('../lib/baseline');
const done = require('../lib/done');
const evidence = require('../lib/evidence');
const git = require('../lib/git');
const hash = require('../lib/hash');
const notverified = require('../lib/notverified');
const parts = require('../lib/gateparts');
const plandoc = require('../lib/plandoc');
const store = require('../lib/store');
const taskloop = require('../lib/taskloop');
const testguide = require('../lib/testguide');

const MAX_NOT_VERIFIED = 8;
const MAX_STEP_LINES = 12;
const MAX_LESSON_HITS = 4;
const TEXT_CHARS = 110;
const REASON_CHARS = 220;
const REST_CHARS = 45;
const COMMANDS = {
  'second-author': 'forgectl guide build',
  'coverage-and-faults': 'forgectl guide sabotage',
  'cold-start': 'forgectl coldstart',
  review: 'forgectl guide review',
  'nothing-weakened': 'forgectl diffcheck --milestone',
};
const EVENT_COMMANDS = {
  'signals.linted': 'forgectl signals lint',
  'rules.linted': 'forgectl rules lint',
  'sabotage.run': 'forgectl guide sabotage',
  'review.checked': 'forgectl guide review',
  'acceptance.held': 'forgectl guide build',
};

/** Test seam: { stage, modules } replace the built stage and the libraries of other areas in the done-list check. */
const deps = {};

function cut(text, max) {
  const one = String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim();
  return one.length > max ? one.slice(0, max - 3) + '...' : one;
}

function numberOf(ctx) {
  const n = ctx.gate && Number.isInteger(ctx.gate.n) ? ctx.gate.n : ctx.state().milestone;
  if (!Number.isInteger(n)) throw Object.assign(new Error('the milestone gate has no milestone number'), { code: 'EGATE' });
  return n;
}

function guideRel(ctx) {
  return `${ctx.feature.docsRel}/test-guide.md`;
}

function httpFiles(ctx) {
  try {
    return fs.readdirSync(path.join(ctx.feature.docsAbs, 'http')).filter((name) => name.toLowerCase().endsWith('.http')).sort();
  } catch (err) {
    return [];
  }
}

function contractOf(ctx) {
  try {
    return plandoc.loadContract(ctx, { approved: true });
  } catch (err) {
    if (err.code === 'EPLAN_NOFILE') return null;
    throw err;
  }
}

// #region Checks

/** The green, not stale milestone record of the current code tree and contract, or null. */
function greenRecord(ctx, n) {
  const contract = contractOf(ctx);
  if (!contract) return null;
  const base = baselineLib.read(ctx);
  return evidence.findGreen(ctx, {
    scope: 'milestone', milestone: n, tree: ctx.live.tree(), contract: contract.hash, baseline: base ? hash.fileDocHash(baselineLib.file(ctx)) : null,
  });
}

function evidenceCheck(ctx, n) {
  const rework = taskloop.state(ctx).openRework[String(n)];
  if (rework && rework.head && rework.head === git.headSha(ctx.repo.top)) {
    return { ok: false, lines: [`rework ${rework.count} of M${n}: no commit since the feedback of the user ("${cut(rework.reason, 80)}"). Fix it first. Run: forgectl next`] };
  }
  const fresh = store.evidenceState(ctx, { milestone: n }) === 'fresh';
  if (fresh && greenRecord(ctx, n)) return { ok: true, lines: [] };
  return { ok: false, lines: [`no green verify for the current code. Run: forgectl verify --milestone M${n}`] };
}

/** Done-list items of the milestone gate that are open or stale: check lines "<key>: <open|stale>. Run: <command>". options: { stage, modules } (tests). */
function standardsCheck(ctx, n, options) {
  const found = standardLines(ctx, n, options);
  return { ok: found.ok, lines: found.lines };
}

function standardLines(ctx, n, options) {
  let rows;
  try {
    rows = done.items(ctx, 'm' + n, options || deps);
  } catch (err) {
    if (err.code !== 'EDONELIST') throw err;
    return { ok: false, lines: [`standards: ${err.message}`], short: [`standards: ${err.message}`] };
  }
  const bad = rows.filter((row) => row.mode !== 'report' && (row.state === 'open' || row.state === 'stale') && !shownWeakened(ctx, row, options || deps));
  const lines = bad.map((row) => `${row.key}: ${row.state}${row.reason ? ` (${cut(row.reason, 80)})` : ''}. Run: ${commandFor(ctx, row, n, options || deps)}`);
  const short = bad.map((row) => `${row.key}: ${row.state}. Run: ${commandFor(ctx, row, n, options || deps)}`);
  const cold = coldStartLine(ctx, rows, options || deps);
  if (cold) lines.push(cold);
  if (cold) short.push(cold);
  const empty = require('../lib/sabotage').emptyProof(ctx);
  if (empty) lines.push(empty);
  if (empty) short.push(empty);
  return { ok: lines.length === 0, lines, short };
}

/**
 * True when the only problem of the row "nothing-weakened" is keys without an approval that the proposal shows (diffcheck.weakenedOpen).
 * <remarks>The typed /forge:approve m<N> then records these keys, like the approval of finish. A key the proposal does not show still refuses.</remarks>
 */
function shownWeakened(ctx, row, options) {
  const m = /^weakened without an approval: (.+)$/.exec(String(row.reason || ''));
  if (row.key !== 'nothing-weakened' || row.state !== 'open' || !m) return false;
  const modules = options && options.modules;
  const diffcheck = modules && Object.prototype.hasOwnProperty.call(modules, 'diffcheck') ? modules.diffcheck : parts.optionalLib(ctx, 'diffcheck');
  if (!diffcheck || typeof diffcheck.weakenedOpen !== 'function') return false;
  let open = [];
  try {
    open = (diffcheck.weakenedOpen(ctx) || []).map((item) => item && item.key);
  } catch (err) {
    return false;
  }
  return m[1].split(', ').every((key) => open.includes(key));
}

function coldCommand(ctx, options) {
  const facts = done.facts(ctx, options && options.modules);
  return facts['existing-repo'] && !facts['has-launcher'] ? 'forgectl coldstart --if-needed' : COMMANDS['cold-start'];
}

/** The command that gives the missing proof of a done-list row. The reason names the event that is missing, red or stale. */
function commandFor(ctx, row, n, options) {
  const reason = String(row.reason || '');
  if (reason.includes('coldstart.run') || row.key === 'cold-start') return coldCommand(ctx, options);
  const event = Object.keys(EVENT_COMMANDS).find((name) => reason.includes(name));
  if (event) return EVENT_COMMANDS[event];
  return COMMANDS[row.key] || `forgectl verify --milestone M${n}`;
}

/** The reasons as one text of at most REASON_CHARS characters: whole reasons only, then the count of the rest. */
function joinReasons(reasons, n) {
  const shown = [];
  for (const reason of reasons) {
    if (shown.length > 0 && shown.concat(reason).join('; ').length > REASON_CHARS - REST_CHARS) break;
    shown.push(shown.length === 0 ? cut(reason, REASON_CHARS - REST_CHARS) : reason);
  }
  const rest = reasons.length - shown.length;
  return shown.join('; ') + (rest > 0 ? `; and ${rest} more (then: forgectl propose m${n})` : '');
}

/** A cold start event alone is no proof: the record of area 09a must be green, not dirty and not below the stored level. The line, or null. */
function coldStartLine(ctx, rows, options) {
  const row = rows.find((item) => item.key === 'cold-start');
  if (!row || row.mode === 'report' || row.state !== 'proven') return null;
  const modules = options && options.modules;
  const coldstart = modules && Object.prototype.hasOwnProperty.call(modules, 'coldstart') ? modules.coldstart : parts.optionalLib(ctx, 'coldstart');
  if (!coldstart || typeof coldstart.coldstartVerdict !== 'function') return null;
  const verdict = coldstart.coldstartVerdict(ctx, ctx.live.tree()) || {};
  return verdict.ok === true ? null : `cold-start: ${cut(verdict.reason || 'no green cold start record for this code', 80)}. Run: ${coldCommand(ctx, options)}`;
}

function guideCheck(ctx, n) {
  let text;
  try {
    text = fs.readFileSync(path.join(ctx.feature.docsAbs, 'test-guide.md'), 'utf8');
  } catch (err) {
    return { ok: false, lines: [`${guideRel(ctx)} does not exist. Write the part of M${n} from templates/test-guide.md`] };
  }
  const result = testguide.check(text, `M${n}`, { httpFiles: httpFiles(ctx) });
  return { ok: result.ok, lines: result.problems.map((problem) => `test guide: ${problem}`) };
}

function openFindings(ctx, n) {
  const findings = parts.optionalLib(ctx, 'findings');
  if (!findings || typeof findings.open !== 'function') return [];
  return findings.open(ctx, { milestone: n }) || [];
}

function findingsCheck(ctx, n) {
  const open = openFindings(ctx, n);
  if (open.length === 0) return { ok: true, lines: [] };
  return { ok: false, lines: open.slice(0, 10).map((item) => `open ${item.severity} finding ${item.id}: ${cut(item.title, 90)}. Fix it as a task, or judge it: forgectl guide review`) };
}

function retroCheck(ctx, n) {
  const first = store.events(ctx, { type: 'task.started', where: (event) => event.data.milestone === n })[0];
  const retro = store.lastEvent(ctx, 'retro.done');
  if (retro && (!first || retro.seq > first.seq)) return { ok: true, lines: [] };
  return { ok: false, warn: true, lines: [`no retro since the start of M${n}. Run: forgectl retro`] };
}

function lint(name, check) {
  return {
    name,
    run() {
      try {
        return check();
      } catch (err) {
        return { ok: false, lines: [`${name}: ${cut(err && err.message ? err.message : err, 160)}`] };
      }
    },
  };
}

// #endregion

// #region Summary

function stepLines(record) {
  if (!record) return ['verify: no green run for the current code'];
  const shown = record.steps.filter((step) => step.status !== 'not-run');
  const lines = shown.slice(0, MAX_STEP_LINES).map((step) => {
    const counts = step.counts ? `   ${step.counts.total} tests, ${step.counts.failed} failed, ${step.counts.skipped} skipped` : '';
    return `${step.id.padEnd(12)} ${step.status === 'green' ? 'ok' : step.status}${counts}`;
  });
  if (shown.length > MAX_STEP_LINES) lines.push(`... and ${shown.length - MAX_STEP_LINES} more steps (verify.md)`);
  return lines;
}

/** The lesson check hits of the verify run, one line each. */
function lessonLines(record) {
  const step = record ? record.steps.find((item) => item.id === 'lessons') : null;
  const hits = step && Array.isArray(step.hitLines) ? step.hitLines : [];
  const total = step && step.data && Number.isInteger(step.data.hits) ? step.data.hits : hits.length;
  const lines = hits.slice(0, MAX_LESSON_HITS).map((line) => `lesson check: ${cut(line, TEXT_CHARS)}`);
  if (total > lines.length) lines.push(`lesson check: ... and ${total - lines.length} more hits (forgectl lessons check)`);
  return lines;
}

function severityLine(ctx, n) {
  const findings = parts.optionalLib(ctx, 'findings');
  if (!findings || typeof findings.list !== 'function') return 'findings: the review check is not part of this version';
  let all = [];
  try {
    all = findings.list(ctx, { open: true, milestone: n }) || [];
  } catch (err) {
    return 'findings: could not be read';
  }
  const count = {};
  for (const item of all) count[item.severity] = (count[item.severity] || 0) + 1;
  const text = Object.keys(count).sort().map((key) => `${count[key]} ${key}`).join(', ');
  return `open findings: ${text || 'none'}`;
}

function weakenedLines(ctx, n, record) {
  const st = taskloop.state(ctx);
  const out = [];
  for (const item of st.reopened.filter((row) => row.milestone === n || row.milestone === null)) {
    out.push(`reopened test ${item.file} (${item.task || '-'}): ${cut(item.reason, 80)}${item.decision ? ` [${item.decision}]` : ''}`);
  }
  for (const item of (st.unchanged || []).filter((row) => row.milestone === n)) {
    out.push(`IDs without a new failing test, unchanged by decision${item.decision ? ' ' + item.decision : ''} (${item.task}): ${item.ids.join(', ')}`);
  }
  out.push(...parts.lateProof(ctx, n));
  for (const name of (record && record.flaky) || []) out.push(`flaky test (failed, then passed twice on the same code): ${cut(name, 90)}`);
  const skipped = record ? record.steps.filter((step) => step.status === 'skipped').map((step) => step.id) : [];
  if (skipped.length > 0) out.push(`verify steps that did not run: ${skipped.join(', ')}`);
  const reworks = st.reworks[String(n)] || 0;
  if (reworks > 0) out.push(`rework rounds of M${n}: ${reworks}`);
  const sabotage = parts.optionalLib(ctx, 'sabotage');
  let faults = [];
  try {
    faults = sabotage && typeof sabotage.survivors === 'function' ? sabotage.survivors(ctx) : [];
  } catch (err) {
    faults = [];
  }
  for (const f of faults) out.push(`planted fault ${f.id} survived in ${f.file || '-'}: ${f.reason ? cut(f.reason, 90) : 'no reason yet (forgectl diffcheck reason ' + f.id + ' <why>)'}`);
  return out.concat(require('./plan').cardWeakened(ctx), parts.qualityOff(ctx), parts.acceptedTargets(ctx));
}

/** The task ids the plan still holds, without withdrawn cards. Null when plan.md cannot be read or has no cards. */
function liveTasks(ctx) {
  let text;
  try {
    text = fs.readFileSync(path.join(ctx.feature.docsAbs, 'plan.md'), 'utf8');
  } catch (err) {
    return null;
  }
  const cards = plandoc.parseTasks(text);
  if (cards.length === 0) return null;
  return new Set(cards.map((card) => card.id));
}

/**
 * The tasks of milestone n that are green or done without a red run.
 * <remarks>A task that the plan withdrew or no longer holds is left out.</remarks>
 */
function noRedProof(ctx, n) {
  const tasks = taskloop.state(ctx).tasks;
  const live = liveTasks(ctx);
  return Object.keys(tasks).filter((id) => tasks[id].milestone === n && ['green', 'done'].includes(tasks[id].state) && (tasks[id].enabling || !tasks[id].redRun))
    .filter((id) => live === null || live.has(id)).sort();
}

function acLine(ctx, n) {
  try {
    return evidence.formatTrace(evidence.acStatus(ctx, { upTo: n })).pop();
  } catch (err) {
    return 'ACs: the coverage map could not be read';
  }
}

function notVerifiedLines(ctx) {
  let list = [];
  try {
    list = notverified.list(ctx);
  } catch (err) {
    return ['the "not verified" list could not be built'];
  }
  const lines = list.slice(0, MAX_NOT_VERIFIED).map((item) => cut(item.text, TEXT_CHARS));
  if (list.length > MAX_NOT_VERIFIED) lines.push(`... and ${list.length - MAX_NOT_VERIFIED} more (verify.md, part "Not verified")`);
  return lines;
}

// #endregion

/**
 * Gate "m<N>": one milestone. It needs a green verify record for the current code tree, the done-list proofs and a test guide.
 * <remarks>The approval hashes only the part "## M<N>" of test-guide.md: a later part or "## Final" does not undo it.</remarks>
 */
module.exports = {
  documents(ctx) {
    return [{ path: guideRel(ctx), key: `${guideRel(ctx)}#guide-part:M${numberOf(ctx)}` }].concat(httpFiles(ctx).map((name) => ({ path: `${ctx.feature.docsRel}/http/${name}` })));
  },

  lints(ctx) {
    const n = numberOf(ctx);
    const docs = module.exports.documents(ctx).map((doc) => doc.path);
    const list = [
      parts.changeLint(ctx),
      parts.committedLint(ctx, docs),
      lint('evidence', () => evidenceCheck(ctx, n)),
      lint('standards', () => standardsCheck(ctx, n)),
      lint('testguide', () => guideCheck(ctx, n)),
      lint('findings', () => findingsCheck(ctx, n)),
      lint('retro', () => retroCheck(ctx, n)),
    ];
    if (ctx.feature.control.ui === true) list.push(...parts.optionalLints(ctx, [{ lib: 'ui-compare', fn: 'milestoneLint', args: [] }]));
    return list;
  },

  summary(ctx) {
    const n = numberOf(ctx);
    const contract = contractOf(ctx);
    const row = contract ? contract.milestones.find((item) => item.id === `M${n}`) : null;
    const record = greenRecord(ctx, n);
    const what = [
      `M${n}: ${row && row.goal ? cut(row.goal, TEXT_CHARS) : 'milestone'}`,
      `demo: ${row && row.demo ? cut(`via ${row.demo.via}: ${row.demo.text}`, TEXT_CHARS) : 'none in the plan'}`,
      `code tree ${String(ctx.live.tree()).slice(0, 7)}${record ? `, verify run ${record.run}` : ''}`,
      acLine(ctx, n),
    ];
    const extra = stepLines(record);
    const noRed = noRedProof(ctx, n);
    if (noRed.length > 0) extra.push(`Tasks without a red proof: ${noRed.join(', ')}`);
    extra.push(...lessonLines(record));
    extra.push(severityLine(ctx, n));
    const noFault = require('../lib/sabotage').gateLine(ctx);
    if (noFault) extra.push(noFault);
    extra.push(`Test it: ${guideRel(ctx)}, part M${n}`);
    extra.push(`Then type the last line of this proposal (/forge:approve m${n} and its id), or write what is wrong.`);
    return {
      what,
      extra: extra.slice(0, 20),
      sourcesNotChecked: [],
      weakened: weakenedLines(ctx, n, record),
      notVerified: notVerifiedLines(ctx),
      veto: [],
    };
  },

  /** `reason` is one short text (whole reasons, at most 220 characters); `lines` holds every reason in full, one per line. */
  canApprove(ctx) {
    const n = numberOf(ctx);
    const reasons = [];
    const lines = [];
    for (const check of [evidenceCheck(ctx, n), standardLines(ctx, n), findingsCheck(ctx, n)]) {
      if (check.ok) continue;
      reasons.push(...(check.short || check.lines));
      lines.push(...check.lines);
    }
    if (reasons.length === 0) return { ok: true, reason: '' };
    return { ok: false, reason: joinReasons(reasons, n), lines };
  },

  deps,
  evidenceCheck,
  standardsCheck,
  guideCheck,
  greenRecord,
};
