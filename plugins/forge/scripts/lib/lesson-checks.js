'use strict';
const diff = require('./diff');
const { git } = require('./git');
const lessons = require('./lessons');

const KINDS = ['forbid', 'require', 'together'];
const TEXT_MIN = 3;
const TEXT_MAX = 80;
const GLOB_MAX = 200;
const SAMPLE_MAX = 1000;
const NOT_PROVEN = Object.freeze({ ok: false, bad: false, good: false });

function fail(message) {
  return Object.assign(new Error(message), { code: 'ECHECKRANGE', exit: 2 });
}

function isText(value, min, max) {
  return typeof value === 'string' && value.length >= min && value.length <= max && !/[\r\n]/.test(value);
}

function isGlob(value) {
  return isText(value, 1, GLOB_MAX);
}

function wellFormed(check) {
  if (!check || typeof check !== 'object' || !KINDS.includes(check.check)) return false;
  if (!isText(check.bad, 1, SAMPLE_MAX) || !isText(check.good, 1, SAMPLE_MAX) || !isGlob(check.b)) return false;
  return check.check === 'together' ? isGlob(check.a) : isText(check.a, TEXT_MIN, TEXT_MAX);
}

function levelOf(check) {
  return check.level === 'block' ? 'block' : 'warn';
}

function hit(check, file, line, text, missing) {
  const found = { id: check.id, level: levelOf(check), file, line, text, lesson: check.text };
  if (missing !== undefined) found.missing = missing;
  return found;
}

function forbidHits(check, change) {
  return change.added
    .filter((row) => lessons.globMatch(check.b, row.file) && String(row.text).includes(check.a))
    .map((row) => hit(check, row.file, row.line, check.a));
}

function requireHits(check, change) {
  return change.addedFiles
    .filter((file) => lessons.globMatch(check.b, file))
    .filter((file) => !change.added.some((row) => row.file === file && String(row.text).includes(check.a)))
    .map((file) => hit(check, file, 0, '', check.a));
}

function togetherHits(check, change) {
  const first = change.changed.find((file) => lessons.globMatch(check.a, file));
  if (first === undefined || change.changed.some((file) => lessons.globMatch(check.b, file))) return [];
  return [hit(check, first, 0, '', check.b)];
}

const ENGINES = { forbid: forbidHits, require: requireHits, together: togetherHits };

function listOf(value) {
  return Array.isArray(value) ? value.filter((item) => item !== null && item !== undefined) : [];
}

function cleanDiff(change) {
  const source = change && typeof change === 'object' ? change : {};
  return {
    added: listOf(source.added).filter((row) => typeof row === 'object' && typeof row.file === 'string'),
    changed: listOf(source.changed).map(String),
    addedFiles: listOf(source.addedFiles).map(String),
  };
}

function hitsOf(check, change) {
  return wellFormed(check) ? ENGINES[check.check](check, change) : [];
}

/** The hits of the checks on one diff. Pure. diff = { added: [{ file, line, text }], changed: [path], addedFiles: [path] }. */
function runOn(checks, change) {
  const clean = cleanDiff(change);
  const out = [];
  for (const check of listOf(checks)) {
    if (check.state === 'check') out.push(...hitsOf(check, clean));
  }
  return out;
}

function samplePath(glob) {
  const file = glob.replace(/\\/g, '/').replace(/\*\*\//g, 'x/').replace(/\*+/g, 'x').replace(/\?/g, 'x');
  return lessons.globMatch(glob, file) ? file : null;
}

function sampleDiff(check, sample) {
  if (check.check === 'together') {
    return cleanDiff({ changed: sample.split(',').map((item) => item.trim()).filter(Boolean) });
  }
  const file = samplePath(check.b);
  if (file === null) return null;
  return cleanDiff({ added: [{ file, line: 1, text: sample }], changed: [file], addedFiles: [file] });
}

/** The own test of a check: { ok, bad, good }. bad = the bad sample hits; good = the good sample does not hit. */
function prove(check) {
  if (!wellFormed(check)) return Object.assign({}, NOT_PROVEN);
  const bad = sampleDiff(check, check.bad);
  const good = sampleDiff(check, check.good);
  if (bad === null || good === null) return Object.assign({}, NOT_PROVEN);
  const result = { ok: false, bad: hitsOf(check, bad).length > 0, good: hitsOf(check, good).length === 0 };
  result.ok = result.bad && result.good;
  return result;
}

function tagsOf(check) {
  const tags = String(check.stack || 'all').split(',').map((tag) => tag.trim()).filter(Boolean);
  return tags.length > 0 ? tags : ['all'];
}

/** The checks whose stack fits. A feature with an unknown stack gets only the checks for "all". */
function applies(checks, stack) {
  const have = listOf(stack).map(String);
  return listOf(checks).filter((check) => {
    if (check.state !== 'check') return false;
    const tags = tagsOf(check);
    return tags.includes('all') || tags.some((tag) => have.includes(tag));
  });
}

function stackOf(ctx, given) {
  if (Array.isArray(given)) return given;
  const extra = ctx.feature && ctx.feature.control ? ctx.feature.control.extra : null;
  return extra && Array.isArray(extra.stack) ? extra.stack : [];
}

function baseOf(ctx, given) {
  if (typeof given === 'string' && given !== '') return given;
  const base = ctx.feature && ctx.feature.control ? ctx.feature.control.base : null;
  if (base && typeof base.sha === 'string' && base.sha !== '') return base.sha;
  throw fail('lessons: check needs --base <sha>: this feature has no branch point');
}

function readDiff(ctx, base, head) {
  if (!ctx.repo || !ctx.repo.top) throw fail('lessons: check needs a git repository');
  const to = typeof head === 'string' && head !== '' ? head : 'HEAD';
  try {
    const range = diff.rangeArgs(base, to);
    const names = diff.nameStatus(ctx.repo.top, range);
    const text = git(ctx.repo.top, ['diff', '--unified=0', '-M', '--no-color', '--no-ext-diff', ...range]);
    if (text.code !== 0) throw fail('git diff failed');
    return {
      added: diff.parseAdded(text.stdout),
      changed: names.map((row) => row.path),
      addedFiles: names.filter((row) => row.status === 'A').map((row) => row.path),
    };
  } catch (err) {
    throw fail(`lessons: git does not know the range ${String(base).slice(0, 60)}..${String(to).slice(0, 60)}. Name two commits with --base and --head.`);
  }
}

function treeOf(ctx) {
  try {
    return ctx.live.tree();
  } catch (err) {
    return null;
  }
}

function record(ctx, checks, hits) {
  if (!ctx.feature || typeof ctx.append !== 'function' || hits.length === 0) return;
  const tree = treeOf(ctx);
  for (const check of checks) {
    const count = hits.filter((found) => found.id === check.id).length;
    if (count === 0) continue;
    const level = levelOf(check);
    try {
      ctx.append('lesson.checked', { id: check.id, level, hits: count, ok: level !== 'block', tree });
    } catch (err) {
      void err;
    }
  }
}

/**
 * Run the accepted lesson checks on the diff base..head: { ran, hits: [{ id, level, file, line, text, lesson }], broken: [ids], blocked }.
 * base: the branch point of the feature when not given. head: HEAD when not given. options.stack replaces the stack of the feature.
 * Throws ECHECKRANGE (exit 2) when git does not know the range.
 */
function run(ctx, options) {
  const opts = options || {};
  const all = lessons.readAll(ctx);
  const fitting = applies(all.personal, stackOf(ctx, opts.stack));
  const proven = fitting.filter((check) => prove(check).ok);
  const broken = fitting.filter((check) => !proven.includes(check)).map((check) => check.id);
  if (proven.length === 0) return { ran: 0, hits: [], broken, blocked: false };
  const hits = runOn(proven, readDiff(ctx, baseOf(ctx, opts.base), opts.head));
  record(ctx, proven, hits);
  return { ran: proven.length, hits, broken, blocked: hits.some((found) => found.level === 'block') };
}

module.exports = { KINDS, prove, runOn, run, applies };
