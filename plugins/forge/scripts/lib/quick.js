'use strict';
const fs = require('node:fs');
const path = require('node:path');
const diff = require('./diff');
const git = require('./git');
const gitrules = require('./gitrules');
const manifest = require('./manifest');
const store = require('./store');

const LIMIT = Object.freeze({ files: 5, lines: 150 });
const RULE_KEYS = ['manifest', 'migration', 'contract'];
const MAX_NAMES = 5;
const MAX_UNTRACKED_BYTES = 2 * 1024 * 1024;
const MAX_IDEA = 500;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function slash(rel) {
  return String(rel).replace(/\\/g, '/');
}

/** The record of a ctx when it is a quick change, else null. */
function recordOf(ctx) {
  const control = ctx && ctx.feature ? ctx.feature.control : null;
  return control && control.kind === 'quick' ? control : null;
}

/** The feature that forbids a quick change on this branch: its name, or null. A done feature blocks too: the branch is taken. */
function blocker(ctx) {
  const control = ctx && ctx.feature ? ctx.feature.control : null;
  return control && control.kind !== 'quick' ? control.feature : null;
}

/** The running round of a quick record: { n, base, dirty }. Round 1 comes from feature.armed, later rounds from extra.quick. */
function roundOf(control) {
  const extra = control.extra && control.extra.quick;
  if (extra && typeof extra.base === 'string') {
    return { n: Number(extra.n) || 1, base: extra.base, dirty: Array.isArray(extra.dirty) ? extra.dirty.map(slash) : [] };
  }
  return {
    n: 1,
    base: control.base && control.base.sha ? control.base.sha : null,
    dirty: (Array.isArray(control.dirtyAtIntake) ? control.dirtyAtIntake : []).map(slash),
  };
}

/** Paths that differ from HEAD now, with new files. */
function dirtyNow(top) {
  const out = new Set();
  for (const entry of git.statusPorcelain(top)) {
    out.add(slash(entry.path));
    if (entry.origPath) out.add(slash(entry.origPath));
  }
  return [...out].sort();
}

function stamp(date) {
  const iso = date.toISOString();
  return `${iso.slice(0, 10).replace(/-/g, '')}-quick-${iso.slice(11, 19).replace(/:/g, '')}`;
}

function freeName(ctx) {
  const base = stamp(ctx.now());
  const taken = new Set(store.listFeatures(ctx.repo).map((item) => item.feature));
  for (let i = 0; i < 100; i += 1) {
    const name = i === 0 ? base : `${base}-${i + 1}`;
    if (!taken.has(name) && !fs.existsSync(path.join(ctx.controlRoot, name))) return name;
  }
  throw fail('EEXISTS', 'no free name for the quick record');
}

function oneLine(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_IDEA);
}

/**
 * Open a quick change on the branch of ctx: { feature, round, base, dirty, opened: 'new' | 'round' | 'same' }.
 * Throws EREPO, EDETACHED, ENOCOMMIT, EFEATURE (the branch has a feature), EPROTECTED, EEXISTS.
 * @remarks base.ref stays null: the commit rule treats the base branch as protected, so the quick branch itself must not be the base.
 */
function start(ctx, options) {
  const opts = options || {};
  if (!ctx.repo) throw fail('EREPO', 'not inside a git repository');
  if (!ctx.branch) throw fail('EDETACHED', 'this checkout has no branch');
  const blocking = blocker(ctx);
  if (blocking) throw fail('EFEATURE', `this branch has the feature ${blocking}`);
  const top = ctx.repo.top;
  const head = git.headSha(top);
  if (!head) throw fail('ENOCOMMIT', 'the repository has no commit');
  const control = recordOf(ctx);
  if (control) return nextRound(ctx, control, head, opts);
  if (gitrules.isProtected(ctx.branch)) throw fail('EPROTECTED', `${ctx.branch} is a protected branch`);
  const dirty = dirtyNow(top);
  const feature = freeName(ctx);
  store.arm(ctx, {
    feature, kind: 'quick', program: null, tier: null, depth: 'standard', repoType: 'existing', docsPath: null, domainPath: null,
    base: { ref: null, sha: head }, dirtyAtIntake: dirty, idea: oneLine(opts.idea), ticket: null, extra: {},
  });
  return { feature, round: 1, base: head, dirty, opened: 'new' };
}

function nextRound(ctx, control, head, opts) {
  const round = roundOf(control);
  const same = { feature: control.feature, round: round.n, base: round.base, dirty: round.dirty, opened: 'same' };
  let now;
  try {
    now = measure(ctx);
  } catch (err) {
    if (err.code !== 'EBASE') throw err;
    now = null;
  }
  const last = store.lastEvent(ctx, 'quick.checked', (event) => (event.data.round || 1) === round.n);
  const closed = now === null || now.files === 0 || (Boolean(last) && last.data.ok === true && now.uncommitted === 0);
  if (!closed) return same;
  if (now !== null && now.files === 0 && round.base === head) return same;
  const dirty = dirtyNow(ctx.repo.top);
  const next = { n: round.n + 1, base: head, dirty };
  const extra = { quick: next };
  const idea = oneLine(opts.idea);
  if (idea) extra.quickIdea = idea;
  store.append(ctx, 'feature.updated', { extra });
  ctx.reload();
  return { feature: control.feature, round: next.n, base: head, dirty, opened: 'round' };
}

function tierRules(ctx) {
  try {
    return require('./catalogue').load(ctx.pluginRoot).tierRules || {};
  } catch (err) {
    return {};
  }
}

/** The kind of a path that a quick change may not touch: 'manifest', 'migration', 'contract' or null. */
function classify(rules, rel) {
  const file = slash(rel);
  for (const key of RULE_KEYS) {
    const globs = Array.isArray(rules[key]) ? rules[key] : [];
    if (globs.length > 0 && diff.anyGlob(globs)(file)) return key;
  }
  return manifest.isManifest(file) ? 'manifest' : null;
}

function countLines(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) return 0;
    if (st.size > MAX_UNTRACKED_BYTES) return LIMIT.lines + 1;
    const data = fs.readFileSync(file);
    if (data.includes(0)) return 0;
    const text = data.toString('utf8');
    if (text === '') return 0;
    return text.split(/\r?\n/).length - (/\n$/.test(text) ? 1 : 0);
  } catch (err) {
    return 0;
  }
}

function diffOf(top, base) {
  try {
    const range = diff.rangeArgs(base, null);
    return { names: diff.nameStatus(top, range), stat: diff.numstat(top, range), fresh: diff.untracked(top) };
  } catch (err) {
    throw fail('EBASE', `the start commit ${String(base).slice(0, 7)} cannot be compared with the work tree`);
  }
}

/**
 * Size of the running round against its start commit, with uncommitted and new files:
 * { round, base, files, lines, names, protectedFiles: [{ path, kind }], skipped, uncommitted }.
 * Files that were changed before the start are not counted (skipped). Throws ENOQUICK, EBASE.
 */
function measure(ctx) {
  const control = recordOf(ctx);
  if (!control) throw fail('ENOQUICK', 'no quick change on this branch');
  const round = roundOf(control);
  if (!round.base) throw fail('EBASE', 'the quick record has no start commit');
  const top = ctx.repo.top;
  const found = diffOf(top, round.base);
  const before = new Set(round.dirty);
  const lines = new Map();
  const also = new Map();
  for (const item of found.names) {
    const file = slash(item.path);
    const stat = found.stat.get(item.path) || { added: 0, deleted: 0 };
    lines.set(file, (stat.added || 0) + (stat.deleted || 0));
    if (item.from) also.set(file, slash(item.from));
  }
  for (const name of found.fresh) {
    const file = slash(name);
    if (!lines.has(file)) lines.set(file, countLines(path.join(top, ...file.split('/'))));
  }
  const names = [...lines.keys()].filter((file) => !before.has(file)).sort();
  const rules = tierRules(ctx);
  const protectedFiles = [];
  for (const file of names) {
    const kind = classify(rules, file) || (also.has(file) ? classify(rules, also.get(file)) : null);
    if (kind) protectedFiles.push({ path: file, kind });
  }
  const dirty = dirtyNow(top).filter((file) => !before.has(file));
  return {
    round: round.n, base: round.base, files: names.length, lines: names.reduce((sum, file) => sum + lines.get(file), 0),
    names, protectedFiles, skipped: lines.size - names.length, uncommitted: dirty.length,
  };
}

function shortList(names) {
  const shown = names.slice(0, MAX_NAMES).join(', ');
  return names.length > MAX_NAMES ? `${shown} and ${names.length - MAX_NAMES} more` : shown;
}

/** The verdict of a size: { ok, stops: [code], reasons: [text] }. Codes: files, lines, manifest, migration, contract. */
function judge(size) {
  const stops = [];
  const reasons = [];
  if (size.files > LIMIT.files) {
    stops.push('files');
    reasons.push(`${size.files} files are changed, the limit is ${LIMIT.files}`);
  }
  if (size.lines > LIMIT.lines) {
    stops.push('lines');
    reasons.push(`${size.lines} lines are changed, the limit is ${LIMIT.lines}`);
  }
  for (const kind of RULE_KEYS) {
    const hit = size.protectedFiles.filter((item) => item.kind === kind).map((item) => item.path);
    if (hit.length === 0) continue;
    stops.push(kind);
    reasons.push(`a ${kind} file is changed: ${shortList(hit)}`);
  }
  return { ok: stops.length === 0, stops, reasons };
}

function treeOf(ctx) {
  try {
    return ctx.live.tree() || null;
  } catch (err) {
    return null;
  }
}

function diffLine(item) {
  const what = [item.kind, item.rule || item.name || item.host || ''].filter(Boolean).join(' ');
  const place = item.file ? ` in ${item.file}${item.line ? ':' + item.line : ''}` : item.commit ? ` in commit ${String(item.commit).slice(0, 7)}` : '';
  return what + place;
}

/**
 * The diff check of area 09b on the work tree: { ran, ok, red: string[] }.
 * @remarks It records nothing. A plugin copy without diffcheck.js, or a check that cannot run, gives ran: false and ok: true.
 */
function diffcheck(ctx, options) {
  let lib = options && options.diffcheck;
  if (lib === undefined) {
    try {
      lib = require('./diffcheck');
    } catch (err) {
      lib = null;
    }
  }
  if (!lib || typeof lib.run !== 'function') return { ran: false, ok: true, red: [] };
  try {
    const result = lib.run(ctx, { scope: 'worktree', record: false });
    const red = Array.isArray(result.red) ? result.red.map(diffLine) : [];
    return { ran: true, ok: result.ok !== false && red.length === 0, red };
  } catch (err) {
    return { ran: false, ok: true, red: [], error: oneLine(err && err.message ? err.message : err) };
  }
}

/**
 * Measure, judge, run the diff check and append quick.checked: { ok, stops, reasons, size, diff }.
 * Throws EFEATURE when the branch has a feature, ENOQUICK, EBASE.
 * @remarks ok is false for a size stop and for a red diff check (stop code "diffcheck"). options.diffcheck replaces the module (tests).
 */
function check(ctx, options) {
  const blocking = blocker(ctx);
  if (blocking) throw fail('EFEATURE', `this branch has the feature ${blocking}`);
  const size = measure(ctx);
  const verdict = judge(size);
  const diff = diffcheck(ctx, options);
  const stops = diff.ok ? verdict.stops : verdict.stops.concat('diffcheck');
  const ok = verdict.ok && diff.ok;
  store.append(ctx, 'quick.checked', {
    ok, files: size.files, lines: size.lines, limit: { files: LIMIT.files, lines: LIMIT.lines },
    tree: treeOf(ctx), round: size.round, stops,
  });
  return Object.assign({ size }, verdict, { ok, stops, sizeOk: verdict.ok, diff });
}

module.exports = { LIMIT, start, check, measure, judge, diffcheck, classify, roundOf, recordOf, blocker };
