'use strict';
const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');
const findings = require('./findings');
const gitlib = require('./git');

const CI_LINE = 'CI was not run before this push.';
const PROGRAM_LINE = 'not verified together with the other features of the program';
const NO_FINAL = 'no green final verify for the current code. Claude runs: forgectl verify --final';
const OTHER_CONTRACT = 'the green final verify is for another approved plan or baseline. Claude runs: forgectl verify --final';
const MAX_CELL = 80;
const MAX_EXTRA = 20;
const MAX_KEPT = 7;
const MAX_ROWS = 60;
const FALLBACK = [
  '## Findings', '{{findings}}', '', '{{practices}}', '',
  '## Final report',
  '- Ready for a pull request: {{verdict}}', '- Requirements: {{requirements}}', '- Final verify: {{finalVerify}}', '- Review: {{review}}',
  '- Attack: {{attack}}', '- Weakened: {{weakened}}', '- Not verified: {{notVerified}}', '- Cleanup: {{cleanup}}', '- Base: {{base}}', '- Size: {{size}}',
];

/** Test seam: a module set here is used in place of scripts/lib/<name>.js (done, coldstart, cleaner, evidence, notverified, diffcheck, targets). */
const deps = {};

// #region Helpers

/** A library of this plugin copy, or null when it is not built yet or does not load. */
function lib(ctx, name) {
  if (Object.prototype.hasOwnProperty.call(deps, name)) return deps[name];
  const file = path.join(ctx && ctx.pluginRoot ? ctx.pluginRoot : path.join(__dirname, '..', '..'), 'scripts', 'lib', name + '.js');
  try {
    return fs.existsSync(file) ? require(file) : null;
  } catch (err) {
    return null;
  }
}

function quiet(fn, fallback) {
  try {
    const value = fn();
    return value === undefined ? fallback : value;
  } catch (err) {
    return fallback;
  }
}

function oneLine(text, max) {
  const clean = String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim().replace(/100\s*%/g, 'all');
  return max && clean.length > max ? clean.slice(0, max - 3) + '...' : clean;
}

function cell(text) {
  return oneLine(text, MAX_CELL).replace(/\|/g, '/') || '-';
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** The first 7 characters of a tree id, without a "sha256:" or "tree:" prefix. */
function shortTree(tree) {
  return String(tree || '').replace(/^[a-z0-9]+:/i, '').slice(0, 7);
}

function treeOf(ctx) {
  return quiet(() => ctx.live.tree(), null);
}

// #endregion

// #region Facts

/**
 * The green final record of the current code tree, the approved contract and the baseline, or null.
 * <remarks>The same rule as the milestone gate: a record of another contract hash or baseline hash is no proof.</remarks>
 */
function finalRecord(ctx) {
  const evidence = require('./evidence');
  let contract = null;
  try {
    contract = require('./plandoc').loadContract(ctx, { approved: true });
  } catch (err) {
    if (err.code !== 'EPLAN_NOFILE') throw err;
    return null;
  }
  const baseline = require('./baseline');
  const base = baseline.read(ctx);
  return evidence.findGreen(ctx, {
    scope: 'final', tree: ctx.live.tree(), contract: contract.hash, baseline: base ? require('./hash').fileDocHash(baseline.file(ctx)) : null,
  });
}

/** The state of the final evidence as the gate finish reads it: 'none', 'red', 'stale', 'other-contract' or 'fresh'. */
function finalEvidence(ctx) {
  const state = store.evidenceState(ctx, { final: true });
  if (state !== 'fresh') return state;
  return quiet(() => finalRecord(ctx), null) ? 'fresh' : 'other-contract';
}

/** The open fix of the feature: { n, kind, ref, seq } or null. */
function openFix(ctx) {
  const list = quiet(() => store.events(ctx, { type: ['fix.opened', 'fix.closed'] }), []);
  const last = list[list.length - 1];
  return last && last.type === 'fix.opened' ? { n: last.data.n, kind: last.data.kind || null, ref: last.data.ref || null, seq: last.seq } : null;
}

/**
 * The cold start as a gate reads it, when the done list holds the item as proven: { id, n, text } for a record that is not good, else null.
 * <remarks>The event alone is not proof: the record must be for this code, not dirty, of mode full and without a lower level.</remarks>
 */
function coldStartOpen(ctx, done) {
  const coldstart = lib(ctx, 'coldstart');
  if (!coldstart || typeof coldstart.coldstartVerdict !== 'function' || typeof done.items !== 'function') return null;
  const row = done.items(ctx, 'finish').find((item) => item.key === 'cold-start');
  if (!row || row.mode === 'report' || row.state !== 'proven') return null;
  const verdict = coldstart.coldstartVerdict(ctx, ctx.live.tree()) || {};
  return verdict.ok === true ? null : { id: 'cold-start', n: String(row.id), text: oneLine(verdict.reason || 'the cold start record is not green') };
}

/** Open items of the definition of done, without the approval of finish itself: [{ id, text }], or null when the module is not installed. */
function doneOpen(ctx) {
  const done = lib(ctx, 'done');
  if (!done || typeof done.verdict !== 'function') return null;
  const verdict = done.verdict(ctx) || {};
  const open = Array.isArray(verdict.open) ? verdict.open : [];
  const gates = quiet(() => ctx.state().gates, []);
  const othersApproved = gates.filter((row) => row.gate !== 'finish').every((row) => row.own === 'approved');
  const cold = coldStartOpen(ctx, done);
  return open
    .map((item) => (item !== null && typeof item === 'object' ? { id: String(item.key || item.id), n: String(item.id), text: oneLine(item.text || item.title || '') } : { id: String(item), n: String(item), text: '' }))
    .concat(cold ? [cold] : [])
    .filter((item) => !(othersApproved && (item.id === 'gates-approved' || item.n === '27')))
    .filter((item) => !(othersApproved && (item.id === 'nothing-weakened' || item.n === '18') && /^weakened without an approval/.test(item.text)))
    .filter((item) => item.id !== 'workspace-clean' && item.n !== '30')
    .map((item) => ({ id: item.id, text: item.text }));
}

function cleanState(ctx) {
  const cleaner = lib(ctx, 'cleaner');
  if (!cleaner || typeof cleaner.check !== 'function') return { ok: false, leftovers: [], error: 'the cleanup check is not installed' };
  try {
    const found = cleaner.check(ctx) || {};
    return { ok: found.ok === true, leftovers: Array.isArray(found.leftovers) ? found.leftovers : [], error: null };
  } catch (err) {
    return { ok: false, leftovers: [], error: oneLine(err.message) };
  }
}

/** What the user keeps for later, see kept() in cleaner.js. */
function keptState(ctx) {
  const none = { items: [], steps: [], other: 0 };
  const cleaner = lib(ctx, 'cleaner');
  return cleaner && typeof cleaner.kept === 'function' ? quiet(() => cleaner.kept(ctx), none) : none;
}

function forkOf(ctx) {
  const base = ctx.feature.control.base || {};
  for (const ref of [base.ref, base.sha]) {
    if (typeof ref !== 'string' || ref === '') continue;
    const fork = quiet(() => gitlib.mergeBase(ctx.repo.top, ref, 'HEAD'), null);
    if (fork) return fork;
  }
  return null;
}

function sizeOf(ctx) {
  const fork = forkOf(ctx);
  if (!fork) return null;
  const top = ctx.repo.top;
  const count = gitlib.git(top, ['rev-list', '--count', `${fork}..HEAD`]);
  const stat = gitlib.git(top, ['diff', '--shortstat', `${fork}..HEAD`, '--', '.', `:(exclude)${ctx.feature.docsRel}`]);
  if (count.code !== 0 || stat.code !== 0) return null;
  const pick = (re) => Number((re.exec(stat.stdout) || [0, 0])[1]);
  return { commits: Number(count.stdout.trim()), files: pick(/(\d+) files? changed/), added: pick(/(\d+) insertions?/), removed: pick(/(\d+) deletions?/) };
}

function requirements(ctx) {
  const evidence = lib(ctx, 'evidence');
  if (!evidence || typeof evidence.acStatus !== 'function' || typeof evidence.counts !== 'function') return null;
  return quiet(() => {
    const rows = evidence.acStatus(ctx, { upTo: 'all' });
    return Object.assign({ total: rows.length }, evidence.counts(rows));
  }, null);
}

function notVerifiedTexts(ctx) {
  const notverified = lib(ctx, 'notverified');
  const rows = notverified && typeof notverified.list === 'function' ? quiet(() => notverified.list(ctx), []) : [];
  const out = [];
  for (const row of rows) {
    const text = oneLine(row && row.text !== undefined ? row.text : row, 200);
    if (text !== '' && !out.includes(text)) out.push(text);
  }
  if (!out.some((text) => /\bCI\b/.test(text))) out.push(CI_LINE);
  if (ctx.feature.control.program && !out.includes(PROGRAM_LINE)) out.push(PROGRAM_LINE);
  return out;
}

function weakenedTexts(ctx, all) {
  const out = [];
  const sandbox = lib(ctx, 'protected-sandbox');
  const item = sandbox && typeof sandbox.weakenedItem === 'function' ? quiet(() => sandbox.weakenedItem(ctx), null) : null;
  if (item) out.push(item);
  const diffcheck = lib(ctx, 'diffcheck');
  const open = diffcheck && typeof diffcheck.weakenedOpen === 'function' ? quiet(() => diffcheck.weakenedOpen(ctx), []) : [];
  for (const item of Array.isArray(open) ? open : []) out.push(oneLine(typeof item === 'string' ? item : `${item.key || ''} ${item.text || item.reason || ''}`, 200));
  for (const line of quiet(() => require('./gateparts').qualityOff(ctx), [])) out.push(line);
  for (const line of quiet(() => require('./gateparts').lateProof(ctx, null), [])) out.push(oneLine(line));
  const targets = lib(ctx, 'targets');
  const accepted = targets && typeof targets.guard === 'function' ? quiet(() => targets.guard(ctx, 'integration').accepted, []) : [];
  for (const name of Array.isArray(accepted) ? accepted : []) out.push(`data target ${name} is not local (accepted by the user)`);
  for (const f of all) {
    if (f.end === 'fixed' && f.closed && f.closed.noTest) out.push(`${f.id} (${f.severity}) fixed without a test: ${oneLine(f.closed.noTest, 120)}`);
    if (f.end === 'accepted' || f.end === 'deferred') out.push(`${f.id} (${f.severity}) ${f.end} by the user${f.closed && f.closed.decision ? ', ' + f.closed.decision : ''}: ${oneLine(f.title, 80)}`);
  }
  return out.filter(Boolean);
}

/** Everything the report needs, read once. */
function facts(ctx) {
  if (!ctx || !ctx.feature) throw Object.assign(new Error('no forge feature on this branch'), { code: 'ENOFEATURE' });
  const fix = openFix(ctx);
  const all = findings.list(ctx);
  const tree = treeOf(ctx);
  const base = quiet(() => store.lastEvent(ctx, 'base.checked'), null);
  const attack = quiet(() => store.lastEvent(ctx, 'attack.passed'), null);
  const found = {
    fix,
    all,
    shown: fix ? all.filter((f) => f.fix === fix.n) : all,
    tree,
    evidence: quiet(() => finalEvidence(ctx), 'none'),
    round: quiet(() => findings.roundState(ctx, { scope: fix ? 'fix' : 'branch' }), null),
    clean: cleanState(ctx),
    kept: keptState(ctx),
    done: quiet(() => doneOpen(ctx), null),
    base: base ? Object.assign({ current: base.data.tree === undefined || base.data.tree === tree }, base.data) : null,
    attack: attack ? { current: attack.data.tree === undefined || attack.data.tree === tree, ok: attack.data.ok !== false, run: quiet(() => lib(ctx, 'attack').runText(ctx, attack), '') } : null,
    requirements: requirements(ctx),
    size: quiet(() => sizeOf(ctx), null),
    practices: quiet(() => findings.practices(ctx), []),
  };
  found.weakened = weakenedTexts(ctx, found.shown);
  found.notVerified = notVerifiedTexts(ctx);
  found.ready = found.evidence === 'fresh' && Boolean(found.round) && found.round.decision === 'READY' && found.clean.ok
    && found.shown.every((f) => Boolean(f.end)) && (found.done === null || found.done.length === 0);
  return found;
}

// #endregion

// #region Lines

function verifyText(f) {
  const tree = shortTree(f.tree);
  if (f.evidence === 'fresh') return `green for tree ${tree}`;
  if (f.evidence === 'stale') return 'stale: the code changed after the last green run';
  if (f.evidence === 'other-contract') return 'stale: the approved plan or the baseline changed after the last green run';
  if (f.evidence === 'red') return `red for tree ${tree}`;
  return 'missing';
}

function requirementsText(f) {
  const r = f.requirements;
  if (!r) return 'not counted (no trace data)';
  const rest = [];
  if (r.manual > 0) rest.push(`${r.manual} manual`);
  if (r.nv > 0) rest.push(`${r.nv} not verified`);
  if (r.withoutProof > 0) rest.push(`${r.withoutProof} without proof`);
  return `${r.automatedGreen} of ${r.total} IDs have a passed test${rest.length > 0 ? '; ' + rest.join(', ') : ''}`;
}

const BY_VERIFIER = 'rejected by a verifier';
const BY_CLAUDE = 'rejected by Claude';

/** The end of a finding in words that say who decided it. The stored end "refuted" also stands for a minor finding that Claude closed alone. */
function endWord(finding) {
  if (finding.end === 'refuted') return finding.verdict === 'refuted' ? BY_VERIFIER : BY_CLAUDE;
  if (finding.end === 'accepted' || finding.end === 'deferred') return `${finding.end} by the user`;
  return finding.end || 'open';
}

function endCounts(list) {
  const ends = {};
  for (const item of list) ends[endWord(item)] = (ends[endWord(item)] || 0) + 1;
  return ['fixed', BY_VERIFIER, BY_CLAUDE, 'accepted by the user', 'deferred by the user', 'duplicate', 'open'].filter((end) => ends[end] > 0).map((end) => `${ends[end]} ${end}`).join(', ');
}

function reviewText(f) {
  const r = f.round;
  if (!r || r.round === 0) return 'no review round yet';
  const counts = endCounts(f.shown) + (f.shown.some((item) => item.end === 'refuted') ? '; reasons: verify.md, "Findings"' : '');
  return `round ${r.round} of ${r.max}, ${r.decision}; open ${r.open.blocker} blocker, ${r.open.major} major, ${r.open.minor} minor; ${plural(f.shown.length, 'finding')}${counts ? ' (' + counts + ')' : ''}`;
}

/**
 * Who ran the review: the forge:reviewer runs (agent.stopped) since the first review round of the shown scope.
 * <remarks>The round state is built from JSON files the main thread adds. Only this line shows that an agent wrote them.</remarks>
 */
function reviewerText(ctx, f) {
  if (!f.round || f.round.round === 0) return null;
  const scope = f.fix ? 'fix' : 'branch';
  const started = quiet(() => store.events(ctx, { type: 'review.started' }), []).find((event) => event.data && event.data.scope === scope);
  if (!started) return null;
  const runs = quiet(() => store.events(ctx, { type: 'agent.stopped' }), [])
    .filter((event) => event.seq > started.seq && event.data && event.data.blocked !== true && (event.data.role === 'reviewer' || event.data.role === 'forge:reviewer')).length;
  return runs > 0 ? `Reviewed by: forge:reviewer (${plural(runs, 'run')})` : 'Reviewed by: no reviewer run is recorded';
}

function attackText(f) {
  if (!f.attack) return 'no attack pass recorded';
  if (!f.attack.ok) return 'the last attack pass was not green';
  const run = f.attack.run ? ` (${f.attack.run})` : '';
  return (f.attack.current ? 'passed for this tree' : 'passed for an older tree') + run;
}

function keptNames(f, reasons) {
  return f.kept.items.map((item) => `${item.kind} ${oneLine(item.ref, 100)}${reasons ? ` (${oneLine(item.reason, 60)})` : ''}`).join(', ');
}

function cleanupHead(f) {
  return cleanupState(f) + (f.kept.items.length > 0 ? `; ${f.kept.items.length} kept by the user` : '');
}

/** The cleanup line of verify.md: the state, what the user keeps and one command for each kept thing, with the reason of the user. */
function cleanupText(f) {
  if (f.kept.items.length === 0) return cleanupState(f);
  const code = (losing) => f.kept.steps.filter((step) => step.losing === losing).map((step) => '`' + step.command + '` (' + oneLine(step.reason, 60) + ')').join(', ');
  const out = [`${cleanupHead(f)} (${keptNames(f, false)})`];
  if (f.kept.steps.length > 0) out.push('The user keeps these. Each command deletes one of them, only for when it is no longer needed, in a terminal outside Claude Code');
  if (code(false)) out.push(code(false));
  if (code(true)) out.push(`Deletes work that is not merged or not committed: ${code(true)}`);
  if (f.kept.other > 0) out.push('The other items: `forgectl clean --drop <ids>`');
  return out.join('. ');
}

/** The same for the summary of the gate, one step for each line. */
function keptLines(f) {
  if (f.kept.items.length === 0) return [];
  const out = ['  kept: ' + keptNames(f, true)];
  out.push(...require('./cleaner').keptLines(f.kept, MAX_KEPT).map((line) => '  ' + line));
  if (f.kept.other > 0) out.push('  the other items: forgectl clean --drop <ids>');
  return out;
}

function cleanupState(f) {
  if (f.clean.error) return `not checked (${f.clean.error})`;
  if (f.clean.ok) return 'clean';
  const first = f.clean.leftovers[0];
  return `${plural(f.clean.leftovers.length, 'leftover')}${first ? ` (first: ${first.kind} ${oneLine(first.ref, 60)}: ${oneLine(first.reason, 60)})` : ''}`;
}

function baseText(f) {
  if (!f.base) return 'not checked. Run forgectl base';
  const behind = Number.isInteger(f.base.behind) ? `behind ${f.base.behind}` : 'position unknown';
  return `${oneLine(f.base.ref)}, ${behind}${f.base.current ? '' : ' (checked for an older tree)'}`;
}

function sizeText(f) {
  if (!f.size) return 'not counted (no base commit)';
  return `${plural(f.size.commits, 'commit')}, ${plural(f.size.files, 'file')}, +${f.size.added} -${f.size.removed} code lines`;
}

function countText(list) {
  return list.length === 0 ? 'none' : `${list.length} (${oneLine(list[0], 100)}${list.length > 1 ? `; +${list.length - 1} more` : ''})`;
}

function proofOf(finding) {
  const closed = finding.closed || {};
  if (finding.end === 'fixed') return closed.test ? `test ${closed.test}` : closed.noTest ? `no test: ${closed.noTest}` : `commit ${closed.commit || '?'}`;
  if (finding.end === 'refuted') return (finding.judged && finding.judged.note) || closed.reason || 'no reason is recorded';
  if (finding.end === 'accepted' || finding.end === 'deferred') return closed.decision || '-';
  if (finding.end === 'duplicate') return closed.duplicateOf ? `same as ${closed.duplicateOf}` : 'duplicate';
  return finding.verdict ? `verdict: ${finding.verdict}` : '-';
}

function findingLines(list) {
  if (list.length === 0) return ['No findings were recorded.'];
  const rows = list.slice(0, MAX_ROWS).map((f) => `| ${f.id} | ${f.severity} | ${f.source} | ${cell(f.title)} | ${endWord(f)} | ${cell(proofOf(f))} |`);
  const more = list.length > MAX_ROWS ? [`${list.length - MAX_ROWS} more findings: forgectl review-check list`] : [];
  return ['| ID | Severity | Source | Title | End | Proof or reason |', '|---|---|---|---|---|---|'].concat(rows, more);
}

function practiceLines(rows) {
  if (rows.length === 0) return ['No practice table was reported.'];
  const place = (row) => (row.status === 'ok' && row.file ? `${row.file}:${row.line}` : row.reason || (row.file ? `${row.file}:${row.line}` : '-'));
  return ['| Practice | Status | Place or reason |', '|---|---|---|'].concat(rows.map((row) => `| ${row.id} | ${row.status} | ${cell(place(row))} |`));
}

// #endregion

// #region Report

/**
 * The summary of the gate finish: { what, extra, sourcesNotChecked, weakened, notVerified, veto }.
 * <remarks>While a fix is open, the findings are only those of the fix.</remarks>
 */
function summary(ctx) {
  const f = facts(ctx);
  const what = [`Ready for a pull request: ${f.ready ? 'yes' : 'no'}`];
  if (f.fix) what.push(`Fix F${f.fix.n}${f.fix.kind ? ' (' + f.fix.kind + ')' : ''}: ${plural(f.shown.length, 'finding')}${endCounts(f.shown) ? ', ' + endCounts(f.shown) : ''}`);
  what.push(`Requirements: ${requirementsText(f)}`);
  const extra = [
    `Final verify: ${verifyText(f)}`, `Review: ${reviewText(f)}`, reviewerText(ctx, f), `Attack: ${attackText(f)}`,
    `Cleanup: ${cleanupHead(f)}`, `Base: ${baseText(f)}`, `Size: ${sizeText(f)}`,
  ].filter(Boolean);
  if (f.done && f.done.length > 0) extra.push(`Open items: ${f.done.slice(0, 5).map((item) => item.id).join(', ')}. Run forgectl done`);
  extra.push(...keptLines(f));
  const sources = quiet(() => require('./gateparts').sourcesNotChecked(ctx), []);
  return { what: what.slice(0, 3), extra: extra.slice(0, MAX_EXTRA), sourcesNotChecked: sources, weakened: f.weakened, notVerified: f.notVerified, veto: [] };
}

function templateLines(ctx) {
  const file = path.join(ctx.pluginRoot || path.join(__dirname, '..', '..'), 'templates', 'final-report.md');
  const text = quiet(() => fs.readFileSync(file, 'utf8'), null);
  const lines = text === null ? [] : text.split(/\r?\n/);
  return lines.some((line) => /^## Final report\s*$/.test(line)) && lines.some((line) => /^## Findings\s*$/.test(line)) ? lines : FALLBACK;
}

function fill(lines, values) {
  const out = [];
  for (const line of lines) {
    const whole = /^\{\{(\w+)\}\}\s*$/.exec(line);
    if (whole && Array.isArray(values[whole[1]])) out.push(...values[whole[1]]);
    else out.push(line.replace(/\{\{(\w+)\}\}/g, (all, key) => (values[key] === undefined ? '' : Array.isArray(values[key]) ? values[key].join('; ') : String(values[key]))));
  }
  return out;
}

function trimBlank(lines) {
  const out = lines.slice();
  while (out.length > 0 && out[0].trim() === '') out.shift();
  while (out.length > 0 && out[out.length - 1].trim() === '') out.pop();
  return out;
}

/** The sections "Findings" and "Final report" for verify.md: [{ heading, lines }]. */
function sections(ctx) {
  const f = facts(ctx);
  const filled = fill(templateLines(ctx), {
    findings: findingLines(f.all),
    practices: practiceLines(f.practices),
    verdict: f.ready ? 'yes' : 'no',
    requirements: requirementsText(f),
    finalVerify: verifyText(f),
    review: reviewText(f),
    attack: attackText(f),
    weakened: countText(f.weakened),
    notVerified: countText(f.notVerified),
    cleanup: cleanupText(f),
    base: baseText(f),
    size: sizeText(f),
  });
  const out = [];
  for (const line of filled) {
    const head = /^##\s+(.+?)\s*$/.exec(line);
    if (head) out.push({ heading: head[1], lines: [] });
    else if (out.length > 0) out[out.length - 1].lines.push(line.replace(/100\s*%/g, 'all'));
  }
  return out.map((section) => ({ heading: section.heading, lines: trimBlank(section.lines) }));
}

// #endregion

module.exports = { summary, sections, facts, openFix, doneOpen, finalEvidence, finalRecord, forkOf, lib, shortTree, deps, CI_LINE, PROGRAM_LINE, NO_FINAL, OTHER_CONTRACT };
