'use strict';
const fs = require('node:fs');
const path = require('node:path');
const proc = require('./proc');
const treeid = require('./treeid');

const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000;
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
const MAX_WALK = 50000;
const MAX_DEPTH = 12;
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const LAUNCHER = /^dev(\.(cmd|bat|sh|ps1))?$/i;
const FORMAT_BY_EXT = { '.trx': 'trx', '.xml': 'junit' };
const FUTURE_SLACK_MS = 2000;
const MAX_SNAPSHOTS = 32;
const snapshots = new Map();

// #region Run

function programOf(word, cwd) {
  const relative = /[\\/]/.test(word) && !path.isAbsolute(word);
  return relative ? path.resolve(cwd, word) : word;
}

function lineEnv(opts) {
  return Object.assign({}, opts.env, {
    FORGE: '1',
    FORGE_SCOPE: opts.scope || '',
    FORGE_TASK: opts.task || '',
    FORGE_RESULTS_DIR: opts.resultsDir || '',
  });
}

function notStarted(startedMs, message) {
  return { exit: 127, signal: null, timedOut: false, seconds: 0, startedMs, error: message };
}

function lastLine(text) {
  const lines = String(text || '').trim().split(/\r?\n/);
  return lines[lines.length - 1] || '';
}

function errorOf(r, timeoutMs) {
  if (r.timedOut) return `timeout after ${Math.round(timeoutMs / 1000)} s`;
  if (r.code === 127) return lastLine(r.stderr) || 'the command could not start';
  return null;
}

/** Create the fixed start folder of every "results" glob under cwd, so a test reporter can write its file there. */
function makeResultFolders(contract, cwd) {
  const verify = (contract && contract.verify) || contract || {};
  for (const line of Array.isArray(verify.results) ? verify.results : []) {
    const rule = parseResultsLine(line);
    const fixed = rule ? staticPrefix(rule.glob) : [];
    if (fixed.length > 0) fs.mkdirSync(path.join(cwd, ...fixed), { recursive: true });
  }
}

/**
 * Run one verify line without a shell: runLine(argv, { cwd, env, resultsDir, logFile, scope, task, timeoutMs, contract })
 * -> { exit, signal, timedOut, seconds, startedMs, endedMs, error }. With contract, the start folders of its "results" globs are made first. Never throws. exit 124 = timeout, 127 = could not start.
 * @remarks With contract, it also notes the result files that exist before the line starts. collectResults never counts them while they stay unchanged.
 */
async function runLine(argv, options) {
  const opts = options || {};
  const startedMs = Date.now();
  try {
    if (!Array.isArray(argv) || argv.length === 0 || typeof argv[0] !== 'string' || argv[0] === '') return notStarted(startedMs, 'empty command');
    const cwd = opts.cwd || process.cwd();
    const timeoutMs = opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
    if (opts.resultsDir) fs.mkdirSync(opts.resultsDir, { recursive: true });
    makeResultFolders(opts.contract, cwd);
    if (opts.contract) remember(cwd, startedMs, snapshotResults(opts.contract, { cwd, resultsDir: opts.resultsDir }));
    if (opts.logFile) {
      fs.mkdirSync(path.dirname(opts.logFile), { recursive: true });
      fs.appendFileSync(opts.logFile, `$ ${argv.join(' ')}\n`);
    }
    const r = await proc.runAsync(programOf(argv[0], cwd), argv.slice(1), {
      cwd, env: lineEnv(opts), logFile: opts.logFile, timeoutMs, maxBuffer: MAX_OUTPUT_BYTES,
    });
    const error = errorOf(r, timeoutMs);
    if (opts.logFile) fs.appendFileSync(opts.logFile, `\n[exit ${r.code}${error ? ': ' + error : ''}]\n`);
    return { exit: r.code, signal: r.signal, timedOut: r.timedOut, seconds: Math.round(r.durationMs / 100) / 10, startedMs, endedMs: Date.now(), error };
  } catch (err) {
    return notStarted(startedMs, err.message);
  }
}

/** The launcher verb of a line ('./dev e2e --repeat 3' -> 'e2e'), or null when the line does not start the launcher. */
function verbOf(argv) {
  if (!Array.isArray(argv) || argv.length < 2) return null;
  if (!LAUNCHER.test(path.basename(String(argv[0]).replace(/\\/g, '/')))) return null;
  const verb = argv.slice(1).find((word) => !String(word).startsWith('-'));
  return verb === undefined ? null : String(verb);
}

// #endregion

// #region Result files

/** A glob as a RegExp over a '/' path: '**' crosses folders, '*' and '?' stay inside one name. */
function globToRegExp(glob) {
  let source = '';
  const text = String(glob).replace(/\\/g, '/').replace(/^\.\//, '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '*' && text[i + 1] === '*') {
      const slash = text[i + 2] === '/';
      source += slash ? '(?:.*/)?' : '.*';
      i += slash ? 2 : 1;
    } else if (ch === '*') {
      source += '[^/]*';
    } else if (ch === '?') {
      source += '[^/]';
    } else {
      source += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`, process.platform === 'win32' ? 'i' : '');
}

function staticPrefix(glob) {
  const parts = String(glob).replace(/\\/g, '/').replace(/^\.\//, '').split('/');
  const fixed = [];
  for (const part of parts.slice(0, -1)) {
    if (/[*?]/.test(part)) break;
    fixed.push(part);
  }
  return fixed;
}

function skipDir(dir, rel) {
  if (treeid.ALWAYS_EXCLUDED.includes(rel)) return true;
  try {
    return fs.existsSync(path.join(dir, '.git'));
  } catch (err) {
    return true;
  }
}

function walk(root, relPrefix, depth, state, out) {
  if (depth > MAX_DEPTH || state.seen > MAX_WALK) return;
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (err) {
    return;
  }
  for (const entry of entries) {
    state.seen += 1;
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      const dir = path.join(root, entry.name);
      if (!SKIP_DIRS.has(entry.name) && !skipDir(dir, rel)) walk(dir, rel, depth + 1, state, out);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
}

function filesUnder(root, relPrefix) {
  const out = [];
  walk(root, relPrefix, 0, { seen: 0 }, out);
  return out;
}

function parseResultsLine(line) {
  const m = /^(.*\S)\s+(trx|junit)$/.exec(String(line).trim());
  if (!m) return null;
  const glob = m[1].replace(/\\/g, '/');
  if (path.isAbsolute(glob) || /^[A-Za-z]:/.test(glob) || glob.split('/').includes('..')) return null;
  return { glob, format: m[2] };
}

function stamp(stat) {
  return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
}

function remember(cwd, startedMs, snapshot) {
  snapshots.set(`${path.resolve(cwd)}\0${startedMs}`, snapshot);
  while (snapshots.size > MAX_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value);
}

function recalled(cwd, sinceMs) {
  return cwd ? snapshots.get(`${path.resolve(cwd)}\0${sinceMs}`) || null : null;
}

/**
 * True when the line wrote the file: changed since the snapshot before the line, and the time is inside the run.
 * @remarks Without a snapshot the lower bound is exact (no rounding), so a file written just before the run never counts.
 */
function writtenSince(file, opts) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return false;
    const since = opts.sinceMs || 0;
    const until = (opts.untilMs || Date.now()) + FUTURE_SLACK_MS;
    if (stat.mtimeMs > until) return false;
    const before = opts.before;
    if (!before) return stat.mtimeMs >= since;
    if (before.get(real(file)) === stamp(stat)) return false;
    return stat.mtimeMs >= Math.floor(since / 1000) * 1000;
  } catch (err) {
    return false;
  }
}

function real(file) {
  try {
    return fs.realpathSync(file);
  } catch (err) {
    return path.resolve(file);
  }
}

function matchingFiles(contract, opts, add) {
  const verify = (contract && contract.verify) || contract || {};
  if (opts.resultsDir) {
    for (const rel of filesUnder(opts.resultsDir, '')) {
      const format = FORMAT_BY_EXT[path.extname(rel).toLowerCase()];
      if (format) add(path.join(opts.resultsDir, ...rel.split('/')), format);
    }
  }
  for (const line of Array.isArray(verify.results) ? verify.results : []) {
    const rule = parseResultsLine(line);
    if (!rule || !opts.cwd) continue;
    const fixed = staticPrefix(rule.glob);
    const test = globToRegExp(rule.glob);
    for (const rel of filesUnder(path.join(opts.cwd, ...fixed), fixed.join('/'))) {
      if (test.test(rel)) add(path.join(opts.cwd, ...rel.split('/')), rule.format);
    }
  }
}

/** The result files that exist now, as a Map of real path -> stamp: snapshotResults(contract, { cwd, resultsDir }). */
function snapshotResults(contract, options) {
  const opts = options || {};
  const out = new Map();
  matchingFiles(contract, opts, (file) => {
    try {
      out.set(real(file), stamp(fs.statSync(file)));
    } catch (err) {
      out.set(real(file), null);
    }
  });
  return out;
}

/**
 * Result files of one line: collectResults(contract, { cwd, resultsDir, sinceMs, untilMs, before }) -> [{ path, format }].
 * A file counts when it matches a "results" glob of the contract (under cwd) or lies in resultsDir (.trx, .xml), and the line wrote it.
 * before: the snapshot of snapshotResults; when it is not given, the one runLine took for the same cwd and sinceMs is used.
 * @remarks Nested git checkouts (agent worktrees) and .claude/worktrees are never searched: their results belong to other code.
 */
function collectResults(contract, options) {
  const opts = options || {};
  const check = Object.assign({}, opts, { before: opts.before || recalled(opts.cwd, opts.sinceMs) });
  const found = new Map();
  matchingFiles(contract, opts, (file, format) => {
    if (!writtenSince(file, check)) return;
    const key = real(file);
    if (!found.has(key)) found.set(key, { path: file, format });
  });
  return [...found.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * Make the result files of the "results" globs git-ignored: ignoreResults(repo, verify) -> { added: [pattern], ok }.
 * @remarks A run writes these files. When git sees them, the code tree id and the scope check change with every run.
 * It adds one anchored line per glob to the info/exclude file of the repo (local, never committed).
 */
function ignoreResults(repo, verify) {
  const v = (verify && verify.verify) || verify || {};
  if (!repo || !repo.commonDir) return { added: [], ok: true };
  const cwdRel = String(v.cwd || '.').replace(/\\/g, '/').replace(/^\.\/?/, '').replace(/\/+$/, '');
  const wanted = [];
  for (const line of Array.isArray(v.results) ? v.results : []) {
    const rule = parseResultsLine(line);
    if (!rule || cwdRel.split('/').includes('..')) continue;
    wanted.push('/' + (cwdRel ? cwdRel + '/' : '') + rule.glob.replace(/^\.\//, ''));
  }
  if (wanted.length === 0) return { added: [], ok: true };
  const file = path.join(repo.commonDir, 'info', 'exclude');
  try {
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const have = new Set(text.split(/\r?\n/).map((item) => item.trim()));
    const added = [...new Set(wanted)].filter((item) => !have.has(item));
    if (added.length === 0) return { added, ok: true };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, (text === '' || text.endsWith('\n') ? '' : '\n') + added.join('\n') + '\n');
    return { added, ok: true };
  } catch (err) {
    return { added: [], ok: false };
  }
}

// #endregion

module.exports = { runLine, makeResultFolders, verbOf, collectResults, snapshotResults, globToRegExp, ignoreResults, DEFAULT_TIMEOUT_MS };
