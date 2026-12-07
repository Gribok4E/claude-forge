'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const incidents = require('./incidents');

const FILE = 'metrics.jsonl';
const MIN_TREND = 5;
const TREND_STEP = 0.15;
const PAUSE_MS = 30 * 60 * 1000;
const NEVER_LOADED_AFTER = 6;
const TOMBSTONE_RETROS = 2;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const PHASE_OF_GATE = { spec: 'spec', 'ui-kit': 'ui', 'ui-flows': 'ui', design: 'design', plan: 'plan', product: 'plan', finish: 'finish' };
const HEX8 = /^[0-9a-f]{8}$/;

function sha8(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 8);
}

function dataOf(event) {
  return event && event.data && typeof event.data === 'object' ? event.data : {};
}

/** The repo as 8 hex: the hash of the root commit id (one git call), or of the common dir path when there is no commit. null without a repo. */
function repoHash(ctx) {
  if (!ctx || !ctx.repo) return null;
  try {
    const result = require('./git').git(ctx.repo.top, ['rev-list', '--max-parents=0', 'HEAD']);
    const root = result.code === 0 ? String(result.stdout).split(/\r?\n/).filter(Boolean).sort()[0] : null;
    if (root) return sha8(root);
  } catch (err) {
    void err;
  }
  return sha8(require('./paths').repoHash(ctx.repo));
}

/** The feature as 8 hex: the hash of the repo hash and the feature name. */
function featureHash(repo, name) {
  return sha8(String(repo) + String(name));
}

function gateCounts(events) {
  const open = {};
  const out = { proposed: 0, first_pass: 0, rejected: 0 };
  for (const event of events) {
    const gate = dataOf(event).gate;
    if (typeof gate !== 'string') continue;
    if (event.type === 'gate.proposed') {
      out.proposed += 1;
      open[gate] = (open[gate] || 0) + 1;
    } else if (event.type === 'gate.approved') {
      if (open[gate] === 1) out.first_pass += 1;
      else if (open[gate] > 1) out.rejected += open[gate] - 1;
      open[gate] = 0;
    }
  }
  for (const gate of Object.keys(open)) if (open[gate] > 1) out.rejected += open[gate] - 1;
  return out;
}

function findingCounts(events) {
  const source = {};
  const counted = new Set();
  const out = { review: 0, attack: 0, human: 0, escape: 0 };
  for (const event of events) {
    const d = dataOf(event);
    if (event.type === 'finding.added') source[d.id] = d.source;
    const from = source[d.id];
    const judged = event.type === 'finding.judged' && d.verdict === 'confirmed';
    const missed = event.type === 'finding.closed' && Boolean(d.missedBy) && ['human', 'bug', 'ci'].includes(from);
    if ((!judged && !missed) || counted.has(d.id)) continue;
    counted.add(d.id);
    if (from === 'bug' || from === 'ci') out.escape += 1;
    else if (Object.prototype.hasOwnProperty.call(out, from)) out[from] += 1;
  }
  return out;
}

function phaseAfter(gates, approved, milestones) {
  if (approved.has('finish')) return 'fix';
  const next = gates.find((gate) => !approved.has(gate));
  if (next) return PHASE_OF_GATE[next] || 'build';
  const done = Array.from(approved).filter((gate) => /^m\d+$/.test(gate)).length;
  return Number.isInteger(milestones) && milestones > 0 && done >= milestones ? 'finish' : 'build';
}

/** Clock minutes per phase. A gap of more than 30 minutes between two events is a pause and does not count. */
function minutesOf(events, gates, milestones) {
  const ms = {};
  const approved = new Set();
  let phase = 'discover';
  let before = null;
  for (const event of events) {
    const at = Date.parse(event.t);
    if (Number.isFinite(at) && before !== null && at - before > 0 && at - before <= PAUSE_MS) ms[phase] = (ms[phase] || 0) + (at - before);
    if (Number.isFinite(at)) before = at;
    const d = dataOf(event);
    if (event.type === 'playback.confirmed' && phase === 'discover') phase = phaseAfter(gates, approved, milestones);
    if (event.type === 'gate.approved' && typeof d.gate === 'string') {
      approved.add(d.gate);
      phase = phaseAfter(gates, approved, milestones);
    }
  }
  const out = {};
  for (const name of Object.keys(ms)) out[name] = Math.round(ms[name] / 60000);
  return out;
}

function distinct(list) {
  return Array.from(new Set(list.filter((item) => item !== undefined && item !== null)));
}

/**
 * The "feature" record from the ledger events of one feature. Pure.
 * info = { t, repo, feature, tier, depth, stack, forge, origin, milestones, gates, lessonCauses }.
 * lessonCauses: the causes of the lessons that were loaded (for "repeat").
 */
function recordOf(events, info) {
  const of = (type, where) => events.filter((event) => event.type === type && (!where || where(dataOf(event))));
  const found = incidents.build(events, events);
  const loadedIds = distinct([].concat(...incidents.loadedOf(events).map((item) => item.ids)));
  const repeatCauses = new Set(info.lessonCauses || []);
  const idle = incidents.idleStep(events);
  return {
    v: 1, rec: 'feature', t: info.t, repo: info.repo, feature: info.feature, tier: info.tier || null, depth: info.depth || 'standard',
    stack: info.stack || [], forge: info.forge || null, origin: info.origin || 'idea',
    tasks: distinct(of('task.started').map((event) => dataOf(event).task)).length,
    milestones: Number.isInteger(info.milestones) ? info.milestones : distinct(of('gate.approved', (d) => /^m\d+$/.test(String(d.gate))).map((event) => dataOf(event).gate)).length,
    gates: gateCounts(events),
    rework: of('rework.started').length,
    verify_red: of('verify.recorded', (d) => d.verdict === 'red' && (d.scope === 'milestone' || d.scope === 'final')).length,
    denies: of('gate.denied').length + of('guard.denied').length,
    reopened: of('test.reopened').length,
    findings: findingCounts(events),
    survivors: of('sabotage.run').reduce((sum, event) => sum + (Number(dataOf(event).survived) || 0), 0),
    agents: of('agent.started').length,
    corrections: found.filter((incident) => incident.kind === 'user' || incident.kind === 'reject').length,
    incidents: {
      total: found.length,
      unexplained: found.filter((incident) => !incident.explained).length,
      repeat: found.filter((incident) => repeatCauses.has(incident.cause)).length,
    },
    lessons: { loaded: loadedIds.length, recurred: of('lesson.recurred').length, queued: of('lesson.queued').length },
    idle: idle ? [idle.step] : [],
    minutes: minutesOf(events, info.gates || [], info.milestones),
  };
}

function lessonCauses(ctx, events) {
  try {
    const lessons = require('./lessons');
    const all = lessons.readAll(ctx);
    const ids = new Set([].concat(...incidents.loadedOf(events).map((item) => item.ids)));
    return all.personal.concat(all.seed).filter((lesson) => ids.has(lesson.id) && lesson.cause && lesson.cause !== 'none' && lesson.cause !== 'other')
      .map((lesson) => lesson.cause);
  } catch (err) {
    return [];
  }
}

/** The "feature" record of the feature of a ctx, counted from its ledger. */
function featureRecord(ctx) {
  const store = require('./store');
  const control = ctx.feature.control;
  const events = store.events(ctx);
  const repo = repoHash(ctx);
  return recordOf(events, {
    t: ctx.now().toISOString(), repo, feature: featureHash(repo, ctx.feature.name), tier: control.tier, depth: control.depth,
    stack: (control.extra && control.extra.stack) || [], forge: ctx.version, origin: (control.extra && control.extra.origin) || 'idea',
    milestones: control.milestones, gates: store.gatesFor(control), lessonCauses: lessonCauses(ctx, events),
  });
}

function fileOf(personal) {
  return path.join(personal, FILE);
}

/** Append one record as one line. Never throws: returns null, or one warning line. */
function append(ctx, record) {
  try {
    const personal = ctx.personal || ctx.personalDir;
    fs.mkdirSync(personal, { recursive: true, mode: 0o700 });
    fs.appendFileSync(fileOf(personal), JSON.stringify(record) + '\n', { mode: 0o600 });
    return null;
  } catch (err) {
    return `forge: the metrics record was not saved (${err.code || String(err.message).split('\n')[0].slice(0, 80)})`;
  }
}

function isRecord(rec) {
  return Boolean(rec) && typeof rec === 'object' && !Array.isArray(rec) && rec.v === 1 && typeof rec.rec === 'string';
}

function emptyData() {
  return { features: [], slots: [], lessonEvents: [], bad: 0, missing: true };
}

function readText(file) {
  try {
    if (fs.statSync(file).size > MAX_FILE_BYTES) return null;
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    return null;
  }
}

/** The records of metrics.jsonl: { features, slots, lessonEvents, bad, missing }. A later feature record replaces the older one. Never throws. */
function read(personalDir) {
  const out = emptyData();
  const text = readText(fileOf(personalDir));
  if (text === null) return out;
  out.missing = false;
  const features = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    let rec = null;
    try {
      rec = JSON.parse(line);
    } catch (err) {
      rec = null;
    }
    if (!isRecord(rec)) out.bad += 1;
    else if (rec.rec === 'feature' && HEX8.test(String(rec.feature))) {
      const key = rec.repo + '/' + rec.feature;
      features.delete(key);
      features.set(key, rec);
    } else if (rec.rec === 'slot') out.slots.push(rec);
    else if (rec.rec === 'lesson') out.lessonEvents.push(rec);
    else out.bad += 1;
  }
  out.features = Array.from(features.values());
  return out;
}

/** The causes the user dropped that are still silent: fewer than 2 later retrospectives had the cause. Read from the raw file order. */
function tombstones(personalDir) {
  const text = readText(fileOf(personalDir));
  if (text === null) return [];
  const later = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('"dropped"') && !line.includes('"slot"')) continue;
    let rec = null;
    try {
      rec = JSON.parse(line);
    } catch (err) {
      continue;
    }
    if (!isRecord(rec) || typeof rec.cause !== 'string') continue;
    if (rec.rec === 'lesson' && rec.ev === 'dropped') later.set(rec.cause, 0);
    else if (rec.rec === 'slot' && later.has(rec.cause)) later.set(rec.cause, later.get(rec.cause) + 1);
  }
  return Array.from(later.keys()).filter((cause) => later.get(cause) < TOMBSTONE_RETROS);
}

function mean(values) {
  return values.length === 0 ? 0 : values.reduce((sum, x) => sum + x, 0) / values.length;
}

/** 'up', 'down' or 'flat' for the newer half against the older half; '' below 5 values. */
function trendWord(values) {
  const list = (values || []).filter((x) => typeof x === 'number' && Number.isFinite(x));
  if (list.length < MIN_TREND) return '';
  const half = Math.floor(list.length / 2);
  const older = mean(list.slice(0, half));
  const newer = mean(list.slice(list.length - half));
  if (older === 0 && newer === 0) return 'flat';
  const change = (newer - older) / (Math.abs(older) || 1);
  if (change > TREND_STEP) return 'up';
  return change < -TREND_STEP ? 'down' : 'flat';
}

function ratio(a, b) {
  return b > 0 ? a / b : null;
}

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function totalMinutes(f) {
  return Object.keys(f.minutes || {}).reduce((sum, key) => sum + num(f.minutes[key]), 0);
}

function findingsOf(f) {
  const x = f.findings || {};
  return num(x.review) + num(x.attack) + num(x.human) + num(x.escape);
}

const ROWS = [
  { label: 'gates approved at first try', form: 'pct', of: (f) => ratio(num((f.gates || {}).first_pass), num((f.gates || {}).first_pass) + num((f.gates || {}).rejected)) },
  { label: 'user corrections per task', form: 'two', of: (f) => ratio(num(f.corrections), num(f.tasks)) },
  { label: 'red milestone verifies per milestone', form: 'two', of: (f) => ratio(num(f.verify_red), num(f.milestones)) },
  { label: 'repeat rate (cause had a lesson)', form: 'pct', of: (f) => ratio(num((f.incidents || {}).repeat), num((f.incidents || {}).total)) },
  { label: 'escaped defects per feature', form: 'one', of: (f) => num((f.findings || {}).escape) },
  { label: 'valid findings per task', form: 'one', of: (f) => ratio(findingsOf(f), num(f.tasks)) },
  { label: 'agent starts per task', form: 'one', of: (f) => ratio(num(f.agents), num(f.tasks)) },
  { label: 'minutes per task (clock)', form: 'int', of: (f) => ratio(totalMinutes(f), num(f.tasks)) },
];

function show(value, form) {
  if (value === null) return '-';
  if (form === 'pct') return Math.round(value * 100) + '%';
  if (form === 'int') return String(Math.round(value));
  return value.toFixed(form === 'two' ? 2 : 1);
}

function valuesOf(features, row) {
  return features.map(row.of).filter((x) => x !== null);
}

function tierTable(tier, features) {
  const n = features.length;
  const recent = features.slice(-3);
  const lines = [`tier ${tier}, n=${n}`.padEnd(37) + 'last 3'.padEnd(12) + `all ${n}`.padEnd(9) + 'trend'];
  for (const row of ROWS) {
    const all = valuesOf(features, row);
    const last = valuesOf(recent, row);
    const cells = [show(last.length > 0 ? mean(last) : null, row.form).padEnd(12), show(all.length > 0 ? mean(all) : null, row.form).padEnd(9)];
    lines.push((row.label.padEnd(37) + cells.join('') + trendWord(all)).trimEnd());
  }
  return lines;
}

function tierLine(tier, features) {
  const sum = (of) => features.reduce((total, f) => total + of(f), 0);
  const rejected = sum((f) => num((f.gates || {}).rejected));
  return `tier ${tier}, n=${features.length}: ${rejected} gate rejection${rejected === 1 ? '' : 's'}, ${sum((f) => num(f.rework))} rework, `
    + `${sum((f) => num((f.findings || {}).escape))} escapes (no trend below ${MIN_TREND} features)`;
}

function idleLine(features) {
  const counts = new Map();
  for (const f of features) for (const step of Array.isArray(f.idle) ? f.idle : []) counts.set(step, (counts.get(step) || 0) + 1);
  const top = Array.from(counts.entries()).sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0])).slice(0, 2);
  if (top.length === 0) return null;
  return 'steps with no result most often: ' + top.map(([step, n]) => `${step} ${n} of ${features.length}`).join(', ');
}

function neverLoadedLine(data, features, ids) {
  if (!Array.isArray(ids) || features.length < NEVER_LOADED_AFTER) return null;
  const loaded = new Set(data.lessonEvents.filter((rec) => rec.ev === 'loaded').map((rec) => rec.id));
  const never = ids.filter((id) => !loaded.has(id));
  if (never.length === 0) return null;
  const shown = never.slice(0, 3).join(', ') + (never.length > 3 ? ', ...' : '');
  return `lessons: ${never.length} never loaded in ${features.length} features (${shown}): narrow the tags or retire`;
}

/** The lines of the metrics view. options = { tier, last, ids: active personal lesson ids }. Pure. */
function view(data, options) {
  const opts = options || {};
  let features = (data && data.features) || [];
  if (opts.tier) features = features.filter((f) => f.tier === opts.tier);
  if (Number.isInteger(opts.last) && opts.last > 0) features = features.slice(-opts.last);
  const bad = data && data.bad > 0 ? [`skipped ${data.bad} bad line${data.bad === 1 ? '' : 's'}`] : [];
  if (features.length === 0) return ['forge metrics: no finished feature yet'].concat(bad);
  const tiers = ['M', 'L', 'S'].filter((tier) => features.some((f) => f.tier === tier));
  const count = (tier) => features.filter((f) => f.tier === tier).length;
  const split = tiers.map((tier) => `tier ${tier}: ${count(tier)}`).join(', ');
  const lines = [`forge metrics: ${features.length} feature${features.length === 1 ? '' : 's'}${split ? ` (${split})` : ''}. Numbers come from scripts, not from the model.`];
  for (const tier of tiers) {
    const own = features.filter((f) => f.tier === tier);
    lines.push(...(own.length >= MIN_TREND ? tierTable(tier, own) : [tierLine(tier, own)]));
  }
  const idle = idleLine(features);
  if (idle) lines.push(idle);
  const never = neverLoadedLine(data, features, opts.ids);
  if (never) lines.push(never);
  return lines.concat(bad);
}

module.exports = {
  FILE, repoHash, featureHash, recordOf, featureRecord, append, read, tombstones, trendWord, view, minutesOf, sha8,
};
