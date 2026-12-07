'use strict';
const { git } = require('./git');

const EXCLUDE = ':(top,exclude,literal)';

function fail(code, message, extra) {
  return Object.assign(new Error(message), { code }, extra);
}

function raw(top, args) {
  const r = git(top, args);
  if (r.code !== 0) {
    throw fail('EGIT', `git ${args.join(' ')} failed (exit ${r.code}): ${String(r.stderr).trim()}`, { exitCode: r.code, stderr: r.stderr });
  }
  return r.stdout;
}

function unquote(name) {
  if (!/^".*"$/.test(name)) return name;
  const bytes = [];
  const body = name.slice(1, -1);
  const simple = { n: 10, t: 9, r: 13, '"': 34, '\\': 92 };
  for (let i = 0; i < body.length; i += 1) {
    const octal = /^\\([0-7]{3})/.exec(body.slice(i, i + 4));
    if (octal) {
      bytes.push(parseInt(octal[1], 8));
      i += 3;
    } else if (body[i] === '\\' && simple[body[i + 1]] !== undefined) {
      bytes.push(simple[body[i + 1]]);
      i += 1;
    } else {
      bytes.push(...Buffer.from(body[i], 'utf8'));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function fileOf(headerRest, prefix) {
  const name = unquote(headerRest.replace(/\r$/, '').replace(/\t$/, ''));
  if (name === '/dev/null') return null;
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

function walk(diffText, onLine) {
  const state = { oldFile: null, newFile: null, line: 0, inHunk: false };
  for (const rawLine of String(diffText).split('\n')) {
    if (rawLine.startsWith('diff --git ')) {
      state.oldFile = null;
      state.newFile = null;
      state.inHunk = false;
    } else if (!state.inHunk && rawLine.startsWith('--- ')) {
      state.oldFile = fileOf(rawLine.slice(4), 'a/');
    } else if (!state.inHunk && rawLine.startsWith('+++ ')) {
      state.newFile = fileOf(rawLine.slice(4), 'b/');
    } else if (rawLine.startsWith('@@')) {
      const start = /^@@ -\S+ \+(\d+)/.exec(rawLine);
      state.line = start ? Number(start[1]) : 0;
      state.inHunk = start !== null;
    } else if (state.inHunk && rawLine.startsWith('+')) {
      onLine('+', rawLine.slice(1).replace(/\r$/, ''), state);
      state.line += 1;
    } else if (state.inHunk && rawLine.startsWith('-')) {
      onLine('-', rawLine.slice(1).replace(/\r$/, ''), state);
    } else if (state.inHunk && rawLine.startsWith(' ')) {
      state.line += 1;
    } else if (state.inHunk && !rawLine.startsWith('\\')) {
      state.inHunk = false;
    }
  }
}

/** The added lines of a unified diff: parseAdded(diffText) -> [{ file, line, text }]. */
function parseAdded(diffText) {
  const out = [];
  walk(diffText, (sign, text, state) => {
    if (sign === '+' && state.newFile) out.push({ file: state.newFile, line: state.line, text });
  });
  return out;
}

/** The removed lines of a unified diff: parseRemoved(diffText) -> [{ file, text }]. */
function parseRemoved(diffText) {
  const out = [];
  walk(diffText, (sign, text, state) => {
    if (sign === '-' && state.oldFile) out.push({ file: state.oldFile, text });
  });
  return out;
}

function fields(text) {
  const parts = String(text).split('\0');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts;
}

/** Changed files of a range: nameStatus(top, rangeArgs) -> [{ status, path, from? }]. Renames are found (-M). */
function nameStatus(top, range) {
  const parts = fields(raw(top, ['diff', '--name-status', '-z', '-M', ...range]));
  const out = [];
  for (let i = 0; i < parts.length; i += 1) {
    const status = parts[i][0];
    if (status === 'R' || status === 'C') {
      out.push({ status, path: parts[i + 2], from: parts[i + 1] });
      i += 2;
    } else {
      out.push({ status, path: parts[i + 1] });
      i += 1;
    }
  }
  return out;
}

/**
 * Line counts per file: numstat(top, rangeArgs, ignoreWhitespace) -> Map<path, { added, deleted }>.
 * A binary file has added and deleted null. A renamed file has the key of its new path.
 */
function numstat(top, range, ignoreWhitespace) {
  const parts = fields(raw(top, ['diff', '--numstat', '-z', '-M', ...(ignoreWhitespace ? ['-w'] : []), ...range]));
  const map = new Map();
  for (let i = 0; i < parts.length; i += 1) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(parts[i]);
    if (!m) continue;
    let file = m[3];
    if (file === '') {
      file = parts[i + 2];
      i += 2;
    }
    map.set(file, { added: m[1] === '-' ? null : Number(m[1]), deleted: m[2] === '-' ? null : Number(m[2]) });
  }
  return map;
}

/** New files that git does not ignore: untracked(top) -> [path]. */
function untracked(top) {
  return fields(raw(top, ['ls-files', '--others', '--exclude-standard', '-z']));
}

/** A glob as a RegExp without case: globToRe(glob). Supports *, **, ? and {a,b}. */
function globToRe(glob) {
  const text = String(glob).replace(/\\/g, '/');
  let re = '';
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '*' && text[i + 1] === '*') {
      const dir = text[i + 2] === '/';
      re += dir ? '(?:.*/)?' : '.*';
      i += dir ? 2 : 1;
    } else if (c === '*') {
      re += '[^/]*';
    } else if (c === '?') {
      re += '[^/]';
    } else if (c === '{') {
      re += '(?:';
      depth += 1;
    } else if (c === '}' && depth > 0) {
      re += ')';
      depth -= 1;
    } else if (c === ',' && depth > 0) {
      re += '|';
    } else {
      re += c.replace(/[.+^$()|[\]\\{}]/g, '\\$&');
    }
  }
  if (depth > 0) throw fail('EGLOB', `the glob "${glob}" has an open "{"`);
  return new RegExp('^' + re + '$', 'i');
}

/** anyGlob(globs) -> (path) => boolean. The path may use "\" or "/". */
function anyGlob(globs) {
  const list = (globs || []).map(globToRe);
  return (file) => {
    const name = String(file).replace(/\\/g, '/');
    return list.some((re) => re.test(name));
  };
}

function revision(value, name) {
  if (typeof value !== 'string' || value === '' || value.startsWith('-')) throw fail('EDIFFRANGE', `the diff range needs a commit as "${name}"`);
  return value;
}

/**
 * Arguments for git diff: rangeArgs(from, to, docsPath). to: a commit, null (working tree) or '--cached' (the index).
 * The docs folder is left out when docsPath is given.
 */
function rangeArgs(from, to, docsPath) {
  const start = revision(from, 'from');
  let head = null;
  if (to === null || to === undefined) head = [start];
  else if (to === '--cached') head = ['--cached', start];
  else head = [start, revision(to, 'to')];
  const tail = ['--', ':(top)'];
  if (docsPath) tail.push(EXCLUDE + String(docsPath).replace(/\\/g, '/').replace(/\/+$/, ''));
  return head.concat(tail);
}

module.exports = { parseAdded, parseRemoved, nameStatus, numstat, untracked, globToRe, anyGlob, rangeArgs };
