'use strict';
const fs = require('node:fs');
const path = require('node:path');
const findings = require('../lib/findings');
const reviewpack = require('../lib/reviewpack');
const causes = require('../lib/causes');
const gitlib = require('../lib/git');
const store = require('../lib/store');
const attack = require('../lib/attack');

const USAGE = 'forgectl review-check pack|add|verdict|close|round|list [arguments]';
const SUBS = ['pack', 'add', 'verdict', 'close', 'round', 'list'];
const NO_FEATURE = 'review-check: this branch has no forge feature. Findings are not recorded.';
const NO_ROUND = 'review-check: no open round. Run forgectl review-check pack first.';
const LENS_LIMIT = 10;
const ROUND_SOURCES = new Set(['review', 'ui']);
const RANK = { blocker: 0, major: 1, minor: 2 };
const ENDS = { fixed: 'fixed', rejected: 'refuted', accepted: 'accepted', deferred: 'deferred', duplicate: 'duplicate' };
const LIST_MAX = 34;
const MAX_FILE_BYTES = 1024 * 1024;
const DOC_ID = /^[A-Z]{1,3}-\d{1,4}(?:\.\d{1,3})?$/;

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function usage(text) {
  return refusal(2, `forgectl review-check: ${text}`);
}

// #region Arguments

/** Split argv into positional words and options. spec: { name: 'value' | 'flag' | 'text' }. */
function parse(argv, spec) {
  const out = { words: [], opts: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      out.words.push(arg);
      continue;
    }
    const name = arg.slice(2);
    const kind = spec[name];
    if (!kind) throw usage(`unknown option "${arg}". usage: ${USAGE}`);
    if (kind === 'flag') {
      out.opts[name] = true;
      continue;
    }
    const words = [];
    while (i + 1 < argv.length && !argv[i + 1].startsWith('--') && (kind === 'text' || words.length === 0)) {
      i += 1;
      words.push(argv[i]);
    }
    if (words.length === 0) throw usage(`--${name} needs a value.`);
    out.opts[name] = words.join(' ').trim();
  }
  return out;
}

function readJson(ctx, file) {
  if (typeof file !== 'string' || file === '') throw usage('give the JSON file. usage: forgectl review-check add <file.json>');
  const abs = path.resolve(ctx.cwd, file);
  let text;
  try {
    if (fs.statSync(abs).size > MAX_FILE_BYTES) throw refusal(1, `review-check: ${file} is larger than 1 MB.`);
    text = fs.readFileSync(abs, 'utf8').replace(/^﻿/, '');
  } catch (err) {
    if (Number.isInteger(err.exit)) throw err;
    throw refusal(1, `review-check: cannot read ${file}.`);
  }
  try {
    const data = JSON.parse(text);
    if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new Error('not an object');
    return data;
  } catch (err) {
    throw refusal(1, `review-check: ${file} is not a JSON object. Write only the JSON of the agent into the file.`);
  }
}

// #endregion

// #region pack

function scopeText(pack) {
  return pack.scope + (pack.milestone ? ` M${pack.milestone}` : '') + (pack.fix ? ` F${pack.fix}` : '');
}

function packLines(ctx, pack) {
  const range = pack.range ? `range ${pack.range.from}..${pack.range.to}` : 'the working diff';
  const lines = [`review round ${pack.round} (max ${pack.max}), scope ${scopeText(pack)}, ${range} (${pack.codeLines} code lines, ${pack.files} files)`];
  if (!pack.recorded) {
    lines.push('no forge feature on this branch: nothing is recorded');
    lines.push('agent to start: forge:reviewer with the diff, the repo CLAUDE.md and the text of the user');
    lines.push(`  -> write the answer to ${pack.agents[0].outPath}`);
    lines.push('next: forgectl review-check add <path>   (it checks the findings and prints them)');
    return lines;
  }
  const workflow = pack.agents.find((item) => item.agent === reviewpack.WORKFLOW);
  if (workflow) {
    lines.push('depth deep: the workflow "review" runs the reviewers and the verifiers');
    lines.push(`  ${workflow.command}   -> write its result file to ${workflow.outPath}`);
  } else {
    lines.push('you run each brief command; then start all agents in one message, each with its printed "brief: <path>" prompt:');
    for (const item of pack.agents) lines.push(`  ${item.agent}  ${item.command}   -> write the answer to ${item.outPath}`);
  }
  if (pack.reopen.length > 0) lines.push('open findings to re-check: ' + pack.reopen.slice(0, 12).join(' ') + (pack.reopen.length > 12 ? ' ...' : ''));
  lines.push('next: write each JSON answer to its path; forgectl review-check add <path>');
  return lines;
}

function pack(ctx, argv) {
  const { words, opts } = parse(argv, { scope: 'value', milestone: 'value', range: 'value' });
  if (words.length > 0) throw usage('usage: forgectl review-check pack --scope branch|milestone|fix|plain [--milestone M2] [--range a..b]');
  if (opts.scope !== undefined && !reviewpack.SCOPES.includes(opts.scope)) throw usage(`--scope must be one of ${reviewpack.SCOPES.join(', ')}.`);
  let result;
  try {
    result = reviewpack.open(ctx, { scope: opts.scope, milestone: opts.milestone, range: opts.range });
  } catch (err) {
    if (['EOPEN', 'ELIMIT', 'ENOFIX'].includes(err.code)) throw refusal(1, 'review-check: ' + err.message);
    if (['ESCOPE', 'ERANGE'].includes(err.code)) throw usage(err.message);
    throw err;
  }
  ctx.out.lines(packLines(ctx, result));
  return 0;
}

// #endregion

// #region add

/** True for the result of the deep attack run. Only --source attack is read this way: a review item with "steps" stays a review item. */
function isAttack(data, source) {
  if (source !== 'attack') return false;
  const list = Array.isArray(data.findings) ? data.findings : [];
  return list.some((item) => item && (item.ab !== undefined || item.actor !== undefined || Array.isArray(item.steps)));
}

function isDeep(data, source) {
  const list = Array.isArray(data.findings) ? data.findings : [];
  return data.counts !== undefined || isAttack(data, source) || list.some((item) => item && (item.claim !== undefined || item.ids !== undefined));
}

/** True when the items of the file may carry a verdict: the deep review workflow (it has "counts") or the deep attack run. A plain reviewer never judges its own finding. */
function mayJudge(data, source) {
  return data.counts !== undefined || isAttack(data, source);
}

function atHead(ctx, file) {
  if (!ctx.repo || /^[\/]|^[a-z]:|(^|\/)\.\.(\/|$)/i.test(file)) return false;
  return gitlib.git(ctx.repo.top, ['cat-file', '-e', 'HEAD:' + file]).code === 0;
}

/**
 * One finding of the deep attack run ({ actor, ab, title, steps, test, severity, verdict }) as a finding of 4.4.
 * <remarks>The AB ID becomes the ref; a category goes into the evidence. The test file is the place only when it is committed. A verdict is kept only as "confirmed" with a test.</remarks>
 */
function fromAttack(ctx, item) {
  const f = item || {};
  const ab = typeof f.ab === 'string' ? f.ab.trim() : '';
  const isId = DOC_ID.test(ab);
  const steps = (Array.isArray(f.steps) ? f.steps : []).map((step) => String(step).trim()).filter(Boolean).join(' | ');
  const test = typeof f.test === 'string' && f.test.trim() !== '' ? f.test.trim().replace(/\\/g, '/') : null;
  const placed = test !== null && atHead(ctx, test);
  const evidence = [f.actor ? `actor ${f.actor}` : null, !isId && ab !== '' && ab !== 'none' ? `category ${ab}` : null, steps !== '' ? `steps: ${steps}` : null];
  return {
    severity: f.severity, lens: 'security', title: f.title, file: placed ? test : null, line: placed ? 1 : null, refs: isId ? [ab] : [],
    evidence: evidence.filter(Boolean).join('; '), failing: test !== null && !placed ? `attack test, not committed: ${test}` : undefined,
    verdict: f.verdict === 'confirmed' && test !== null ? 'confirmed' : undefined, proof: 'test', test: test === null ? undefined : test,
  };
}

function fromDeep(item) {
  const f = item || {};
  return {
    severity: f.severity, lens: f.lens, title: f.title !== undefined ? f.title : f.claim, file: f.file, line: f.line,
    refs: f.refs !== undefined ? f.refs : f.ids, evidence: f.evidence, failing: f.failing, verdict: f.verdict, note: f.note, proof: f.proof, test: f.test,
  };
}

function numbered(ctx, data, source) {
  const deep = isDeep(data, source);
  const attack = isAttack(data, source);
  const list = Array.isArray(data.findings) ? data.findings : [];
  return list.map((item, index) => {
    const n = index + 1;
    if (item && item.error !== undefined && item.title === undefined && item.claim === undefined) return { n, error: String(item.error).replace(/\s+/g, ' ').trim().slice(0, 200) };
    if (attack) return { n, finding: fromAttack(ctx, item), loose: true };
    return { n, finding: deep ? fromDeep(item) : item || {} };
  });
}

function errorLine(item) {
  return `finding ${item.n}: the run gave no result: ${item.error}`;
}

/**
 * Keeps at most LENS_LIMIT new findings, the most severe first: { kept, dropped: [items] }.
 * <remarks>A repeat of a recorded finding, or of an earlier item of the same file, does not count against the limit: it is folded, not added.</remarks>
 */
function limit(ctx, items) {
  const known = ctx.feature ? findings.list(ctx) : [];
  const seen = [];
  const repeats = [];
  const fresh = [];
  for (const item of items) {
    if (item.error !== undefined) {
      repeats.push(item);
      continue;
    }
    const f = item.finding;
    const again = findings.match(ctx, f, known.concat(seen)) !== null;
    seen.push(Object.assign({}, f, { fingerprint: findings.fingerprint(f), end: null }));
    (again ? repeats : fresh).push(item);
  }
  if (fresh.length <= LENS_LIMIT) return { kept: items, dropped: [] };
  const sorted = fresh.slice().sort((a, b) => {
    const ra = RANK[a.finding.severity] === undefined ? 3 : RANK[a.finding.severity];
    const rb = RANK[b.finding.severity] === undefined ? 3 : RANK[b.finding.severity];
    return ra - rb || a.n - b.n;
  });
  const keep = new Set(sorted.slice(0, LENS_LIMIT).concat(repeats));
  return { kept: items.filter((item) => keep.has(item)), dropped: sorted.slice(LENS_LIMIT) };
}

function droppedLines(dropped) {
  if (dropped.length === 0) return [];
  const lines = [`dropped ${dropped.length} findings above the limit of ${LENS_LIMIT} per lens.`];
  for (const item of dropped.slice(0, 12)) lines.push(`  dropped: finding ${item.n} ${item.finding.severity} ${String(item.finding.title || '').replace(/\s+/g, ' ').trim().slice(0, 70)}`);
  if (dropped.length > 12) lines.push(`  ... ${dropped.length - 12} more dropped`);
  return lines;
}

function row(id, finding) {
  const where = finding.file ? `${finding.file}:${finding.line}` : '-';
  return `  ${id} ${finding.severity} ${where} ${(finding.refs || []).join(',') || '-'} ${String(finding.title || '').replace(/\s+/g, ' ').trim().slice(0, 70)}`;
}

function addPlain(ctx, data, source) {
  const { kept, dropped } = isDeep(data, source) ? { kept: numbered(ctx, data, source), dropped: [] } : limit(ctx, numbered(ctx, data, source));
  const lines = [];
  let bad = 0;
  const ok = [];
  for (const item of kept) {
    if (item.error !== undefined) {
      lines.push(errorLine(item));
      bad += 1;
      continue;
    }
    const faults = findings.validate(item.finding, ctx, { source, n: item.n, loose: item.loose })
      .filter((text) => !/no ID in "refs"|is not in the documents/.test(text));
    if (faults.length > 0) {
      bad += 1;
      lines.push(...faults);
    } else {
      ok.push(row('#' + item.n, item.finding));
    }
  }
  lines.push(...droppedLines(dropped));
  lines.push(`checked ${ok.length} findings, rejected ${bad}. Nothing is recorded: this branch has no forge feature.`);
  lines.push(...ok);
  lines.push('next: show the findings to the user. Fix only what the user asks for.');
  ctx.out.lines(lines);
  return bad > 0 ? 1 : 0;
}

function inlineVerdict(ctx, id, finding, lines) {
  if (!findings.VERDICTS.includes(finding.verdict)) return;
  try {
    findings.verdict(ctx, { id, verdict: finding.verdict, proof: finding.proof || (finding.test ? 'test' : 'trace'), test: finding.test, note: finding.note });
  } catch (err) {
    if (err.code !== 'EBADVERDICT' && err.code !== 'ENOFINDING') throw err;
    lines.push(err.message);
  }
}

function recordOne(ctx, item, source, lines, done, judge) {
  if (item.error !== undefined) {
    lines.push(errorLine(item));
    done.rejected += 1;
    return;
  }
  if (!judge && item.finding && item.finding.verdict !== undefined) {
    item.finding = Object.assign({}, item.finding, { verdict: undefined });
    lines.push(`finding ${item.n}: its "verdict" is ignored. Only the verifier judges a finding.`);
  }
  let result;
  try {
    result = findings.add(ctx, item.finding, { source, n: item.n, loose: item.loose });
  } catch (err) {
    if (err.code !== 'EINVALID') throw err;
    lines.push(...err.messages);
    done.rejected += 1;
    return;
  }
  if (result.known) {
    lines.push(`finding ${item.n}: same as ${result.duplicateOf} (still open). Not recorded again.`);
    done.count += 1;
    done.known += 1;
    return;
  }
  if (result.duplicateOf && !result.reopened) {
    lines.push(`finding ${item.n}: same as ${result.duplicateOf} (closed: ${result.end}). Not reopened${result.stale ? `: ${result.stale}` : ''}.`);
    done.count += 1;
    return;
  }
  done.count += 1;
  if (result.reopened) {
    lines.push(`finding ${item.n}: same as ${result.id} (closed: ${result.end}). Reopened: the fix did not hold.`);
    done.reopened += 1;
  }
  done.added.push({ id: result.id, finding: result.reopened ? findings.list(ctx).find((f) => f.id === result.id) : item.finding });
  inlineVerdict(ctx, result.id, item.finding, lines);
}

function practiceFaults(ctx, data, started, lens, kept) {
  const d = started.data;
  if (!reviewpack.carriesPractices(String(lens).split('/')[0], d.scope, d.round)) return [];
  return findings.validatePractices(data.practices, { findings: kept.filter((item) => item.finding).map((item) => item.finding), ids: findings.practiceIds(ctx), required: true });
}

function addNext(ctx, started, added) {
  const heavy = added.filter((item) => item.finding.severity !== 'minor' && !findings.VERDICTS.includes(item.finding.verdict)).map((item) => item.id);
  const control = ctx.feature.control;
  const scope = started ? started.data.scope : 'branch';
  if (heavy.length === 0) return started ? 'next: forgectl review-check round   (after every lens of the round was added)' : 'next: judge each item, then fix it with a task card (forgectl guide fix)';
  if (!started) return 'next: judge each item (valid or not), then fix the valid ones with task cards (forgectl guide fix)';
  if (reviewpack.verifier({ scope, tier: control.tier, depth: control.depth }) === 'agent') {
    return `next: run forgectl brief reviewer --mode refute --part ${heavy.join(',')}, then start a fresh forge:reviewer with the printed "brief: <path>" prompt`;
  }
  return `next: write the failing test for ${heavy.join(', ')} (forgectl task start <T>), fix, then forgectl review-check close <FD> --fixed <sha> --test <name>`;
}

function attackPhase(ctx) {
  const phase = ctx.state().phase;
  if (['discover', 'spec', 'ui'].includes(phase)) return 'spec';
  if (['design', 'plan'].includes(phase)) return 'design';
  return phase === 'build' && ctx.feature.control.tier !== 'S' ? 'milestone' : 'finish';
}

/**
 * Records the attacker pass of one answer file as the event attack.passed and gives its line.
 * <remarks>A finding that is new or still open counts as confirmed, so the pass is green only when none is open. No pass is recorded while an item was rejected or a run gave no result.</remarks>
 */
function attackPass(ctx, kept, done) {
  const errors = kept.filter((item) => item.error !== undefined).length;
  if (done.rejected > 0) return { ok: false, line: `attack pass not recorded: ${done.rejected - errors} rejected, ${errors} without a result. Repair the file and add it again.` };
  const phase = attackPhase(ctx);
  const last = store.lastEvent(ctx, 'attack.passed', (event) => event.data && event.data.phase === phase);
  const round = last && last.data.ok === false ? attack.MAX_ROUNDS : 1;
  const confirmed = done.added.length + done.known;
  try {
    attack.recordPass(ctx, { phase, round, proposed: kept.length, confirmed, rejected: kept.length - confirmed });
  } catch (err) {
    if (err.code !== 'EVALUE') throw err;
    return { ok: false, line: `attack pass not recorded: ${err.message}` };
  }
  const head = `attack pass recorded: phase ${phase}, round ${round}, ${kept.length} proposed, ${confirmed} open`;
  if (confirmed === 0) return { ok: true, line: `${head}: green for this code` };
  return { ok: false, line: `${head}: not green. Close each finding, then add the file again for the fixed code.` };
}

function add(ctx, argv) {
  const { words, opts } = parse(argv, { source: 'value', from: 'value', file: 'value' });
  const file = words[0] || opts.from || opts.file;
  const source = opts.source || 'review';
  if (!findings.SOURCES.includes(source)) throw usage(`--source must be one of ${findings.SOURCES.join(', ')}.`);
  const data = readJson(ctx, file);
  if (!Array.isArray(data.findings)) throw refusal(1, 'review-check: the file has no "findings" list. An empty list is valid: "findings": [].');
  if (!ctx.feature) return addPlain(ctx, data, source);
  const started = reviewpack.current(ctx);
  if (!started && ROUND_SOURCES.has(source)) throw refusal(1, NO_ROUND);
  const deep = isDeep(data, source);
  const { kept, dropped } = deep ? { kept: numbered(ctx, data, source), dropped: [] } : limit(ctx, numbered(ctx, data, source));
  const lines = [];
  const done = { count: 0, rejected: 0, known: 0, reopened: 0, added: [] };
  const judge = mayJudge(data, source);
  for (const item of kept) recordOne(ctx, item, source, lines, done, judge);
  lines.push(...droppedLines(dropped));
  let faults = [];
  if (started && ROUND_SOURCES.has(source)) {
    const lens = typeof data.lens === 'string' && data.lens !== '' ? data.lens : deep ? 'deep' : source === 'ui' ? 'ui' : 'all';
    faults = source === 'review' && !deep ? practiceFaults(ctx, data, started, lens, kept) : [];
    const rows = (Array.isArray(data.practices) ? data.practices : []).filter((item) => item && typeof item.id === 'string' && ['ok', 'finding', 'na'].includes(item.status));
    findings.report(ctx, { lens, count: done.count, rejected: done.rejected + faults.length, practices: rows });
    lines.push(...faults);
  }
  lines.push(`recorded ${done.added.length - done.reopened} new findings,${done.reopened > 0 ? ` ${done.reopened} reopened,` : ''} rejected ${done.rejected}${faults.length > 0 ? `, ${faults.length} practice rows to repair` : ''} (source ${source})`);
  lines.push(...done.added.slice(0, 12).map((item) => row(item.id, item.finding)));
  if (done.rejected + faults.length > 0) lines.push('rejected items: send them back to the same reviewer once. Do not repair them yourself.');
  const pass = source === 'attack' ? attackPass(ctx, kept, done) : null;
  if (pass) lines.push(pass.line);
  const resend = done.rejected + faults.length > 0 && started && ROUND_SOURCES.has(source);
  lines.push(pass && pass.ok ? 'next: forgectl done' : resend ? 'next: send the rejected items back, then forgectl review-check add <path> with the repaired answer. The lens counts as reported only then.' : addNext(ctx, started, done.added));
  ctx.out.lines(lines);
  return done.rejected + faults.length > 0 ? 1 : 0;
}

// #endregion

// #region verdict, close

function needFeature(ctx) {
  if (!ctx.feature) throw refusal(1, NO_FEATURE);
}

function verdict(ctx, argv) {
  needFeature(ctx);
  const { words, opts } = parse(argv, { from: 'value', file: 'value' });
  const data = readJson(ctx, words[0] || opts.from || opts.file);
  if (!Array.isArray(data.verdicts)) throw refusal(1, 'review-check: the file has no "verdicts" list.');
  const lines = [];
  let bad = 0;
  const counts = { confirmed: 0, refuted: 0, unclear: 0 };
  const unclear = [];
  const ids = data.verdicts.map((item) => item && item.id);
  const all = findings.list(ctx);
  for (const item of data.verdicts) {
    const v = item || {};
    try {
      if (ids.filter((id) => id === v.id).length > 1) throw Object.assign(new Error(`${v.id}: the file has more than one verdict for it. Give one verdict per finding.`), { code: 'EBADVERDICT' });
      if (v.verdict === 'refuted' && /[^\s:]+:\d+/.test(String(v.note || ''))) refuteAsked(ctx, all, v.id);
      findings.verdict(ctx, { id: v.id, verdict: v.verdict, proof: v.proof, test: v.test, note: v.note });
      counts[v.verdict] += 1;
      if (v.verdict === 'unclear') unclear.push(v.id);
    } catch (err) {
      if (err.code !== 'EBADVERDICT' && err.code !== 'ENOFINDING') throw err;
      bad += 1;
      lines.push(err.message);
    }
  }
  lines.push(`verdicts: ${counts.confirmed} confirmed, ${counts.refuted} refuted, ${counts.unclear} unclear, ${bad} rejected`);
  if (unclear.length > 0) lines.push(`unclear: ${unclear.join(' ')} -> ask the user`);
  lines.push('next: close refuted findings (forgectl review-check close <FD> --rejected "<reason>"); fix confirmed ones with task cards');
  ctx.out.lines(lines);
  return bad > 0 ? 1 : 0;
}

/**
 * Throws EBADVERDICT when a blocker or major is refuted without a refute brief that names it.
 * <remarks>The brief is the event brief.written with "refute" ids, written after the finding was added.</remarks>
 */
function refuteAsked(ctx, all, id) {
  const finding = all.find((item) => item.id === id);
  if (!finding || finding.severity === 'minor') return;
  const asked = store.events(ctx, { type: 'brief.written' })
    .some((event) => event.seq > finding.seq && Array.isArray(event.data.refute) && event.data.refute.includes(id));
  if (!asked) {
    throw Object.assign(new Error(`${id}: no refute brief names it. Run forgectl brief reviewer --mode refute --part ${id} and start a fresh forge:reviewer.`), { code: 'EBADVERDICT' });
  }
}

function closeOptions(opts) {
  const given = Object.keys(ENDS).filter((name) => opts[name] !== undefined);
  if (given.length !== 1) {
    throw usage('give one of --fixed <sha>, --rejected "<reason>", --accepted <D-nnn>, --deferred <D-nnn>, --duplicate <FD-nnn>.');
  }
  const name = given[0];
  const c = { end: ENDS[name], missedBy: opts['missed-by'], cause: opts.cause };
  if (name === 'fixed') Object.assign(c, { commit: opts.fixed, test: opts.test, noTest: opts['no-test'] });
  else if (name === 'rejected') c.reason = opts.rejected;
  else if (name === 'duplicate') c.duplicateOf = opts.duplicate;
  else c.decision = opts[name];
  return c;
}

/** Refuses a --cause that is no code of rules/causes.json. A list that cannot be read is not a reason to refuse. */
function checkCause(ctx, code) {
  if (code === undefined) return;
  let vocab;
  try {
    vocab = causes.load(ctx.pluginRoot);
  } catch (err) {
    return;
  }
  if (causes.cause(code, vocab) === null) {
    throw usage(`--cause "${code}" is not a cause code of rules/causes.json. For a defect that reached a person or CI: review.missed.`);
  }
}

/** The next step after a close: the verify of the open round (milestone or final) is named only when its evidence is not fresh. */
function closeNext(ctx, left) {
  if (left > 0) return 'next: the next open finding (forgectl review-check list --open)';
  const started = reviewpack.current(ctx);
  const milestone = started && started.data.scope === 'milestone' && started.data.milestone ? started.data.milestone : null;
  const verify = milestone ? `forgectl verify --milestone M${milestone}` : 'forgectl verify --final';
  const fresh = started && store.evidenceState(ctx, milestone ? { milestone } : { final: true }) === 'fresh';
  return fresh ? 'next: forgectl review-check round' : `next: ${verify}, then forgectl review-check round`;
}

function close(ctx, argv) {
  needFeature(ctx);
  const { words, opts } = parse(argv, {
    fixed: 'value', test: 'text', 'no-test': 'text', rejected: 'text', accepted: 'value', deferred: 'value', duplicate: 'value', 'missed-by': 'value', cause: 'value',
  });
  const id = words[0];
  if (!/^FD-\d{3,}$/.test(String(id)) || words.length !== 1) throw usage('usage: forgectl review-check close <FD-nnn> --fixed <sha> [--test <name> | --no-test <reason>] | --rejected <reason> | --accepted <D-nnn> | --deferred <D-nnn> | --duplicate <FD-nnn>');
  const c = closeOptions(opts);
  checkCause(ctx, c.cause);
  try {
    findings.close(ctx, id, c);
  } catch (err) {
    if (err.code === 'ECLOSE' || err.code === 'ENOFINDING') throw refusal(1, err.message);
    throw err;
  }
  const finding = findings.list(ctx).find((item) => item.id === id);
  const waits = finding && finding.open ? ' It counts as open until its test is passed in a green verify of this tree.' : '';
  ctx.out.line(`${id} closed: ${c.end}.${waits}`);
  if (c.end === 'fixed' && typeof c.test === 'string' && findings.testSeen(ctx, c.test) === false) {
    ctx.out.line(`warning: test "${c.test}" is not in the last test run of this code. Check the name, then close again with the exact name, or with --no-test "<reason>".`);
  }
  const left = findings.open(ctx).length;
  ctx.out.line(left > 0 ? `open blocker and major: ${left}` : 'no open blocker or major');
  ctx.out.line(closeNext(ctx, left));
  return 0;
}

// #endregion

// #region round, list

function tallyText(t, withMinor) {
  return `${t.blocker} blocker, ${t.major} major` + (withMinor ? `, ${t.minor} minor` : '');
}

function evidenceText(state) {
  return state === 'none' ? 'missing' : state;
}

function roundNext(ctx, state) {
  const verify = state.scope === 'milestone' ? `forgectl verify --milestone M${state.milestone}` : 'forgectl verify --final';
  const again = `forgectl review-check pack --scope ${state.scope}` + (state.scope === 'milestone' ? ` --milestone M${state.milestone}` : '');
  if (state.decision === 'READY') return 'next: the review is done: back to the guide that called it (forgectl next)';
  const open = findings.open(ctx, state.scope === 'milestone' ? { scope: 'milestone', milestone: state.milestone } : {});
  const heavy = open.map((item) => item.id);
  if (state.decision === 'ASK') {
    return `next: stop and ask the user about ${heavy.slice(0, 6).join(' ')}: close each with --accepted <D-nnn> or --deferred <D-nnn>, or one more round: forgectl review-check round --more <D-nnn>`;
  }
  const unclear = open.filter((item) => !item.end && item.verdict === 'unclear').map((item) => item.id);
  if (unclear.length > 0) {
    return `next: stop and ask the user about ${unclear.slice(0, 6).join(' ')} (verdict unclear: the documents do not decide it). Close each with --accepted <D-nnn> or --deferred <D-nnn>, or fix it after the user answered`;
  }
  if (heavy.length === 0 && state.evidence === 'fresh' && state.next) return `next: the fixes of this round need one more round on the new diff: ${again}`;
  if (heavy.length === 0) return `next: ${verify}, then forgectl review-check round`;
  const waiting = open.filter((item) => item.end === 'fixed');
  if (waiting.length === open.length && state.evidence !== 'fresh') return `next: ${verify}, then forgectl review-check round`;
  if (waiting.length === open.length) {
    const first = waiting[0];
    const more = waiting.length > 1 ? ` (and ${waiting.length - 1} more)` : '';
    return `next: ${first.id}${more}: test "${String((first.closed && first.closed.test) || '').replace(/\s+/g, ' ').trim().slice(0, 200)}" was not green in this verify. Wrong name: close again with the exact name or --no-test "<reason>". Red test: fix it, then ${verify}`;
  }
  return `next: fix ${heavy.slice(0, 6).join(' ')} with a task card (forgectl task start <T>), then ${verify}, then ${again}`;
}

function round(ctx, argv) {
  needFeature(ctx);
  const { words, opts } = parse(argv, { more: 'value' });
  if (words.length > 0) throw usage('usage: forgectl review-check round [--more <D-nnn>]');
  const started = reviewpack.current(ctx);
  if (!started) throw refusal(1, NO_ROUND);
  if (opts.more !== undefined) {
    try {
      findings.extend(ctx, opts.more);
    } catch (err) {
      if (err.code === 'EDECISION') throw refusal(1, err.message);
      throw err;
    }
    ctx.out.line(`one more round granted by ${opts.more}`);
  }
  const state = findings.roundState(ctx, { scope: started.data.scope, milestone: started.data.milestone });
  if (state.decision === 'NONE') {
    if (state.round === 0) throw refusal(1, NO_ROUND);
    const lens = state.lensesMissing[0];
    if (lens === undefined) {
      throw refusal(1, `review-check: round ${state.round} has no recorded run of forge:reviewer. Start the reviewers with the briefs of the round, write their answers to the printed paths and add them again.`);
    }
    if ((state.lensesRejected || []).includes(lens)) {
      throw refusal(1, `review-check: round ${state.round} is open, lens ${lens} had rejected items. Send them back to the reviewer, then add the repaired answer.`);
    }
    throw refusal(1, `review-check: round ${state.round} is open, lens ${lens} has not reported.`);
  }
  findings.recordRound(ctx, state);
  const what = state.scope === 'milestone' ? `verify of M${state.milestone}` : 'final verify';
  ctx.out.lines([
    `round ${state.round} of ${state.max}: new ${tallyText(state.fresh, true)}; open ${tallyText(state.open, false)}`,
    `${what} for this tree: ${evidenceText(state.evidence)}`,
    `decision: ${state.decision}`,
    roundNext(ctx, state),
  ]);
  return state.decision === 'READY' ? 0 : 1;
}

function list(ctx, argv) {
  const { words, opts } = parse(argv, { open: 'flag', round: 'value' });
  if (words.length > 0 || (opts.round !== undefined && !/^\d+$/.test(opts.round))) throw usage('usage: forgectl review-check list [--open] [--round N]');
  if (!ctx.feature) {
    ctx.out.line('no forge feature on this branch: no findings are recorded');
    return 0;
  }
  const filter = {};
  if (opts.open) filter.open = true;
  if (opts.round !== undefined) filter.round = Number(opts.round);
  const all = findings.list(ctx, filter);
  ctx.out.line(`findings: ${all.length}${opts.open ? ' open' : ''}${opts.round !== undefined ? ` of round ${opts.round}` : ''}`);
  for (const f of all.slice(0, LIST_MAX)) {
    const state = f.end ? (f.open ? `${f.end}, test not green yet` : f.end) : f.verdict ? `open, ${f.verdict}` : 'open';
    ctx.out.line(`${row(f.id, f)} [${f.source}, round ${f.round}, ${state}${f.reopened > 0 ? `, reopened ${f.reopened} time${f.reopened === 1 ? '' : 's'}` : ''}]`);
  }
  if (all.length > LIST_MAX) ctx.out.line(`  ... ${all.length - LIST_MAX} more: narrow with --open or --round N`);
  return 0;
}

// #endregion

const RUN = { pack, add, verdict, close, round, list };

module.exports = {
  name: 'review-check',
  summary: 'Run the review loop: open a round, record findings and verdicts, close findings, apply the stop rule',
  usage: USAGE,
  needs: { repo: true, feature: false, alive: 'armed' },
  run(ctx, argv) {
    const sub = argv[0];
    if (!SUBS.includes(sub)) throw usage('usage: ' + USAGE);
    return RUN[sub](ctx, argv.slice(1));
  },
  parse,
};
