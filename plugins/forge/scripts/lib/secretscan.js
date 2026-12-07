'use strict';
const fs = require('node:fs');
const path = require('node:path');
const proc = require('./proc');

const MAX_LINE = 4000;
const MAX_BYTES = 2000000;
const TIMEOUT_MS = 5000;
const MAX_SHOWN = 5;
const ALLOW_MARKER = 'forge:allow-secret';
const PLACEHOLDER_PARTS = ['{{', '<', '${', '%'];
const PLACEHOLDER_WORDS = new Set(['example', 'changeme']);
const PLACEHOLDER_STARTS = ['LOCALSECRET-', 'PIICANARY-'];
const ENV_FILE = /^\.env(?:\.(.+))?$/i;
const ENV_SAFE = /(?:example|sample|template|dist)$/i;
const DIFF_OPTIONS = ['-U0', '--no-color', '--no-ext-diff', '--no-textconv'];

let builtIn = null;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function toRegex(text, extra) {
  const insensitive = text.startsWith('(?i)');
  return new RegExp(insensitive ? text.slice(4) : text, (insensitive ? 'i' : '') + extra);
}

/** Compile secret patterns ({ id, re, context }) of rules/danger.json; throws ERULES. */
function compile(patterns) {
  try {
    return patterns.map((item) => ({ id: String(item.id), re: toRegex(String(item.re), 'g'), context: item.context ? toRegex(String(item.context), '') : null }));
  } catch (err) {
    throw fail('ERULES', 'rules/danger.json has a bad secret pattern: ' + err.message);
  }
}

function readPatterns() {
  const file = path.resolve(__dirname, '../../rules/danger.json');
  try {
    const rules = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\ufeff/, ''));
    if (!Array.isArray(rules.secrets) || rules.secrets.length === 0) throw new Error('no "secrets" list');
    return rules.secrets;
  } catch (err) {
    throw fail('ERULES', 'rules/danger.json cannot be read: ' + err.message);
  }
}

function patternsOf(given) {
  if (Array.isArray(given)) return given.length > 0 && given[0].re instanceof RegExp ? given : compile(given);
  if (builtIn === null) builtIn = compile(readPatterns());
  return builtIn;
}

function isPlaceholder(value) {
  const text = String(value);
  if (PLACEHOLDER_PARTS.some((part) => text.includes(part))) return true;
  if (PLACEHOLDER_STARTS.some((start) => text.startsWith(start))) return true;
  return PLACEHOLDER_WORDS.has(text.toLowerCase());
}

function ruleOf(text, patterns) {
  const line = text.length > MAX_LINE ? text.slice(0, MAX_LINE) : text;
  for (const pattern of patterns) {
    if (pattern.context && !pattern.context.test(line)) continue;
    pattern.re.lastIndex = 0;
    let match = pattern.re.exec(line);
    while (match !== null) {
      if (!isPlaceholder(match[1] !== undefined ? match[1] : match[0])) return pattern.id;
      if (match[0] === '') pattern.re.lastIndex += 1;
      match = pattern.re.exec(line);
    }
  }
  return null;
}

/** Scan lines ({ file, line, text }): { hits, allowed }, each [{ file, line, rule }]. A line with the allow marker goes to allowed. */
function scanLines(lines, patterns) {
  const list = patternsOf(patterns);
  const result = { hits: [], allowed: [] };
  for (const item of lines) {
    const rule = ruleOf(String(item.text), list);
    if (rule === null) continue;
    const entry = { file: item.file, line: item.line, rule };
    if (String(item.text).includes(ALLOW_MARKER)) result.allowed.push(entry);
    else result.hits.push(entry);
  }
  return result;
}

function fileOf(header) {
  let name = header.replace(/[\t\r]+$/, '');
  if (name.startsWith('"') && name.endsWith('"')) name = name.slice(1, -1).replace(/\\(["\\])/g, '$1');
  if (name === '/dev/null') return null;
  return name.startsWith('b/') ? name.slice(2) : name;
}

/** The added lines of a unified diff: [{ file, line, text }]. */
function parseAdded(diffText) {
  const added = [];
  let file = null;
  let line = 0;
  let inHunk = false;
  for (const raw of String(diffText).split('\n')) {
    if (raw.startsWith('diff --git ')) {
      file = null;
      inHunk = false;
    } else if (!inHunk && raw.startsWith('+++ ')) {
      file = fileOf(raw.slice(4));
    } else if (raw.startsWith('@@')) {
      const start = /^@@ -\S+ \+(\d+)/.exec(raw);
      line = start ? Number(start[1]) : 0;
      inHunk = start !== null;
    } else if (inHunk && raw.startsWith('+')) {
      added.push({ file, line, text: raw.slice(1).replace(/\r$/, '') });
      line += 1;
    } else if (inHunk && raw.startsWith(' ')) {
      line += 1;
    } else if (inHunk && !raw.startsWith('-') && !raw.startsWith('\\')) {
      inHunk = false;
    }
  }
  return added;
}

/** Scan a text: [{ line, rule }]. The value is never returned. */
function scanText(text, patterns) {
  const lines = String(text).split(/\r?\n/).map((item, i) => ({ file: null, line: i + 1, text: item }));
  return scanLines(lines, patterns).hits.map((hit) => ({ line: hit.line, rule: hit.rule }));
}

/** Scan the added lines of a diff: { hits: [{ file, line, rule }], allowed }. The value is never returned. */
function scanDiff(diffText, patterns) {
  return scanLines(parseAdded(diffText), patterns);
}

/** Hits with the rule env-file for .env and .env.<name>, unless the name ends with example, sample, template or dist. */
function scanPaths(paths) {
  const hits = [];
  for (const file of paths || []) {
    const match = ENV_FILE.exec(String(file).replace(/\\/g, '/').split('/').pop());
    if (match && !(match[1] && ENV_SAFE.test(match[1]))) hits.push({ file: String(file), line: 0, rule: 'env-file' });
  }
  return hits;
}

function runGit(top, args, limits) {
  const r = proc.run('git', ['--no-optional-locks', '-c', 'core.quotepath=false', '-C', top, ...args], {
    timeoutMs: limits.timeoutMs,
    maxBuffer: limits.maxBytes + 1,
    env: { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  });
  if (/ENOBUFS/.test(r.stderr) || Buffer.byteLength(r.stdout) > limits.maxBytes) return { tooLarge: true, stdout: '' };
  if (r.timedOut) return { error: `git ${args[0]} ran longer than ${limits.timeoutMs} ms` };
  if (r.code !== 0) return { error: `git ${args[0]} failed (exit ${r.code}): ${r.stderr.trim().split('\n')[0]}` };
  return { stdout: r.stdout };
}

function empty(extra) {
  return Object.assign({ ok: true, hits: [], allowed: [], files: [], tooLarge: false }, extra);
}

function collect(top, calls, limits, patterns) {
  const result = empty();
  for (const call of calls) {
    const out = runGit(top, call.args, limits);
    if (out.tooLarge) return empty({ ok: false, tooLarge: true, error: `the diff is larger than ${limits.maxBytes} bytes` });
    if (out.error) return empty({ ok: false, error: out.error });
    if (call.names) {
      for (const name of out.stdout.split('\0').filter(Boolean)) {
        if (!result.files.includes(name)) result.files.push(name);
      }
    } else {
      const found = scanDiff(out.stdout, patterns);
      result.hits.push(...found.hits);
      result.allowed.push(...found.allowed);
    }
  }
  result.hits.push(...scanPaths(result.files));
  return result;
}

function limitsOf(options) {
  const opts = options || {};
  return {
    maxBytes: opts.maxBytes > 0 ? opts.maxBytes : MAX_BYTES,
    timeoutMs: opts.timeoutMs > 0 ? opts.timeoutMs : TIMEOUT_MS,
  };
}

/**
 * Scan what a commit would take: { ok, hits, allowed, files, tooLarge, error? }. Never throws.
 * options: { all, paths, maxBytes, timeoutMs, patterns }. all or paths add the changes of tracked files that are not staged.
 */
function scanStaged(top, options) {
  const opts = options || {};
  try {
    const paths = Array.isArray(opts.paths) ? opts.paths.filter((item) => typeof item === 'string' && item !== '') : [];
    const calls = [{ args: ['diff', '--cached', ...DIFF_OPTIONS] }, { args: ['diff', '--cached', '--name-only', '-z'], names: true }];
    if (opts.all || paths.length > 0) {
      const tail = opts.all ? [] : ['--', ...paths];
      calls.push({ args: ['diff', ...DIFF_OPTIONS, ...tail] }, { args: ['diff', '--name-only', '-z', ...tail], names: true });
    }
    return collect(top, calls, limitsOf(opts), patternsOf(opts.patterns));
  } catch (err) {
    return empty({ ok: false, error: err && err.message ? err.message : String(err) });
  }
}

/** Scan the commits of from..to (to: HEAD): same shape as scanStaged. Never throws. */
function scanHistory(top, from, to, options) {
  try {
    const range = `${from}..${to || 'HEAD'}`;
    if (typeof from !== 'string' || from === '' || range.startsWith('-') || /\s/.test(range)) return empty({ ok: false, error: 'bad commit range' });
    const calls = [{ args: ['log', '-p', '--format=commit %H', ...DIFF_OPTIONS, range] }, { args: ['diff', '--name-only', '-z', range], names: true }];
    return collect(top, calls, limitsOf(options), patternsOf(options && options.patterns));
  } catch (err) {
    return empty({ ok: false, error: err && err.message ? err.message : String(err) });
  }
}

/** The deny text S-SECRET for a scan result. It names files, lines and rules, never a value. */
function denyText(result) {
  const hits = (result && result.hits) || [];
  const list = hits.slice(0, MAX_SHOWN).map((hit) => (hit.line > 0 ? `${hit.file}:${hit.line} (${hit.rule})` : `${hit.file} (${hit.rule})`));
  const more = hits.length > MAX_SHOWN ? `, and ${hits.length - MAX_SHOWN} more` : '';
  return `forge: commit blocked. Possible secret in the staged changes: ${list.join(', ')}${more}. Values are not shown. Replace the value by a name (variable, user-secret, {{token}}), stage again, commit again. False positive: stop and tell the user. Do not use --no-verify or another way.`;
}

module.exports = {
  scanText, scanDiff, scanLines, scanPaths, scanStaged, scanHistory, parseAdded, denyText, compile, isPlaceholder,
  ALLOW_MARKER, MAX_BYTES,
  /** The rule ids of the built-in patterns: [{ id }]. */
  get RULES() {
    return patternsOf(null).map((item) => ({ id: item.id })).concat([{ id: 'env-file' }]);
  },
};
