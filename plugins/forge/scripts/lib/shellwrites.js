'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_TARGETS = 50;
const MAX_DEPTH = 20;
const MAX_PATCH = 2000000;
const REDIRECT = /(?:\d+|\{\w+\})?(&>>|&>|>>|>\||>&|>|<<<|<<-|<<|<&|<>|<)/y;
const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', '}', 'time']);
const RUNNERS = {
  sudo: /^-[ughpCTR]$/, doas: /^-u$/, env: /^-[uCS]$/, xargs: /^-[nPILsEda]$/, timeout: /^-[ks]$/, nice: /^-n$/, stdbuf: /^-[ioe]$/,
  command: null, builtin: null, exec: null, nohup: null,
};
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const MOVES = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl']);
const COPY_VALUE = /^(?:-S|--suffix)$/;
const GIT_VALUE = /^(?:-c|--git-dir|--work-tree|--namespace|--exec-path|--super-prefix|--config-env|--attr-source)$/;

function emptyWord() {
  return { text: '', quoted: false, known: true, rooted: true };
}

function cut(text, from, mark) {
  const end = text.indexOf(mark, from);
  return end === -1 ? text.length : end;
}

/** Read the $ expansion at i into the word. Returns the next index. */
function expand(run, text, i, word, state, depth) {
  if (text.startsWith('$((', i)) {
    unknown(word, '$((…))');
    return Math.min(text.length, cut(text, i, '))') + 2);
  }
  if (text[i + 1] === '(') {
    unknown(word, '$(…)');
    return run.scan(text, i + 2, { dir: state.dir }, depth + 1, true);
  }
  const named = /\$(?:\{(\w+)\}|(\w+|[?@*#!$-]))/y;
  named.lastIndex = i;
  const found = named.exec(text);
  if (found) {
    const name = found[1] || found[2];
    const value = name === 'HOME' ? run.home : name === 'PWD' ? state.dir : null;
    if (value) word.text += value;
    else unknown(word, found[0]);
    return i + found[0].length;
  }
  if (text[i + 1] === '{') {
    unknown(word, '${…}');
    return Math.min(text.length, cut(text, i, '}') + 1);
  }
  word.text += '$';
  return i + 1;
}

function unknown(word, text) {
  if (word.text === '') word.rooted = false;
  word.known = false;
  word.text += text;
}

function backtick(run, text, i, word, state, depth) {
  const end = cut(text, i + 1, '`');
  run.scan(text.slice(i + 1, end), 0, { dir: state.dir }, depth + 1, false);
  unknown(word, '$(…)');
  return Math.min(text.length, end + 1);
}

function doubleQuoted(run, text, from, word, state, depth) {
  const escape = run.powershell ? '`' : '\\';
  let i = from;
  while (i < text.length && text[i] !== '"') {
    if (text[i] === escape && i + 1 < text.length) {
      if (run.powershell || '"\\$`\n'.includes(text[i + 1])) word.text += text[i + 1] === '\n' ? '' : text[i + 1];
      else word.text += text[i] + text[i + 1];
      i += 2;
    } else if (text[i] === '$') i = expand(run, text, i, word, state, depth);
    else if (text[i] === '`') i = backtick(run, text, i, word, state, depth);
    else word.text += text[i++];
  }
  return Math.min(text.length, i + 1);
}

/** One shell word at i: { word, end }. word.known is false when a part of it is a variable or $( ), word.rooted is false when it starts with one. */
function readWord(run, text, from, state, depth) {
  const word = emptyWord();
  const escape = run.powershell ? '`' : '\\';
  let i = from;
  while (i < text.length && !/[ \t\r\n;&|<>()]/.test(text[i])) {
    const c = text[i];
    if (c === "'") {
      const end = cut(text, i + 1, "'");
      word.text += text.slice(i + 1, end);
      word.quoted = true;
      i = Math.min(text.length, end + 1);
    } else if (c === '"') {
      word.quoted = true;
      i = doubleQuoted(run, text, i + 1, word, state, depth);
    } else if (c === escape) {
      if (text[i + 1] !== '\n') word.text += text[i + 1] || '';
      i += 2;
    } else if (c === '`') i = backtick(run, text, i, word, state, depth);
    else if (c === '$' && (text[i + 1] === "'" || text[i + 1] === '"')) i += 1;
    else if (c === '$') i = expand(run, text, i, word, state, depth);
    else if (c === '~' && i === from && /^(?:[/\\\s;&|<>()]|$)/.test(text.slice(i + 1, i + 2))) {
      word.text += run.home;
      i += 1;
    } else {
      word.text += c;
      i += 1;
    }
  }
  return { word, end: Math.min(text.length, i) };
}

/** The index after the bodies of the heredocs that start on the next line. */
function skipBodies(text, from, waiting) {
  let i = from;
  for (const doc of waiting.splice(0)) {
    for (let done = false; !done && i < text.length;) {
      const end = cut(text, i, '\n');
      const line = text.slice(i, end).replace(/\r$/, '');
      done = (doc.tabs ? line.replace(/^\t+/, '') : line) === doc.mark;
      i = Math.min(text.length, end + 1);
    }
  }
  return i;
}

function isMark(list, text) {
  return text.text === '[[' && !text.quoted && list.every((word) => !word.quoted && KEYWORDS.has(word.text));
}

/** Walk a command text and judge each simple command in order. Returns the index after the closing ")" when inSub, else the end. */
function scan(run, text, from, state, depth, inSub) {
  if (depth > MAX_DEPTH) return text.length;
  let words = [];
  let files = [];
  const waiting = [];
  const flush = () => {
    if (words.length > 0 || files.length > 0) command(run, words, files, state, depth);
    words = [];
    files = [];
  };
  let i = from;
  while (i < text.length) {
    const c = text[i];
    REDIRECT.lastIndex = i;
    const redirect = REDIRECT.exec(text);
    if (c === '\n') {
      flush();
      i = skipBodies(text, i + 1, waiting);
    } else if (c === ' ' || c === '\t' || c === '\r') i += 1;
    else if (c === '#') i = cut(text, i, '\n');
    else if (redirect) {
      i = redirectAt(run, text, i + redirect[0].length, redirect[1], { files, waiting, state, depth });
    } else if (c === ';' || c === '&' || c === '|') {
      flush();
      i += 1;
    } else if (c === '(') {
      flush();
      i = text[i + 1] === '(' ? Math.min(text.length, cut(text, i, '))') + 2) : scan(run, text, i + 1, { dir: state.dir }, depth + 1, true);
    } else if (c === ')') {
      flush();
      i += 1;
      if (inSub) return i;
    } else {
      const { word, end } = readWord(run, text, i, state, depth);
      if (isMark(words, word)) i = Math.min(text.length, cut(text, end, ']]') + 2);
      else {
        if (word.text !== '' || word.quoted) words.push(word);
        i = end;
      }
    }
  }
  flush();
  return i;
}

function redirectAt(run, text, from, sign, at) {
  if (text[from] === '(' && (sign === '<' || sign === '>')) return scan(run, text, from + 1, { dir: at.state.dir }, at.depth + 1, true);
  if ((sign === '>&' || sign === '<&') && /^(?:\d+|-)/.test(text.slice(from, from + 4))) return from + /^(?:\d+-?|-)/.exec(text.slice(from, from + 12))[0].length;
  let i = from;
  while (text[i] === ' ' || text[i] === '\t') i += 1;
  const { word, end } = readWord(run, text, i, at.state, at.depth);
  if (word.text === '') return end;
  if (sign === '<<' || sign === '<<-') at.waiting.push({ mark: word.text, tabs: sign === '<<-' });
  else if (sign.includes('>') && sign !== '<>') at.files.push(word);
  return end;
}

/** Keep one written path. A name that is not known is judged as a document of its folder: the gate then decides by the folder. */
function add(run, word, dir) {
  if (run.out.length >= MAX_TARGETS || !word.rooted || word.text === '') return;
  const text = run.powershell ? word.text.replace(/\\/g, '/') : word.text;
  if (/^\/dev\//.test(text) || (dir === null && !path.isAbsolute(text))) return;
  const cutAt = text.lastIndexOf('/') + 1;
  const open = /[$*?[{…]/.test(text.slice(cutAt)) && !/\.\w+$/.test(text);
  const folder = word.folder ? text : text.slice(0, cutAt) || '.';
  const abs = path.resolve(dir || path.sep, open || word.folder ? `${folder}/x.md` : text);
  if (!run.out.some((item) => item.path === abs)) run.out.push({ path: abs });
}

function isFolder(word, dir) {
  if (!word.known || (dir === null && !path.isAbsolute(word.text))) return false;
  try {
    return fs.statSync(path.resolve(dir || path.sep, word.text)).isDirectory();
  } catch (err) {
    return false;
  }
}

function copied(run, args, dir) {
  const items = [];
  let into = null;
  for (let i = 0, rest = false; i < args.length; i += 1) {
    const text = args[i].text;
    if (rest || !text.startsWith('-') || text === '-') items.push(args[i]);
    else if (text === '--') rest = true;
    else if (text === '-t' || text === '--target-directory') into = args[(i += 1)] || null;
    else if (text.startsWith('--target-directory=')) into = Object.assign({}, args[i], { text: text.slice('--target-directory='.length) });
    else if (COPY_VALUE.test(text)) i += 1;
  }
  const target = into || (items.length > 1 ? items.pop() : null);
  if (!target) return;
  if (!into && items.length === 1 && !/[/\\]$/.test(target.text) && !isFolder(target, dir)) {
    add(run, isFolder(items[0], dir) ? Object.assign({}, target, { folder: true }) : target, dir);
    return;
  }
  for (const item of items) {
    const base = item.text.replace(/[/\\]+$/, '').split(/[/\\]/).pop();
    const name = { text: `${target.text.replace(/[/\\]+$/, '')}/${base}`, known: target.known, rooted: target.rooted, folder: false };
    if (base === '{}' || isFolder(item, dir)) Object.assign(name, { text: target.text, folder: true });
    add(run, name, dir);
  }
}

function edited(run, args, dir) {
  const items = [];
  let inPlace = false;
  let script = false;
  for (let i = 0, rest = false; i < args.length; i += 1) {
    const text = args[i].text;
    if (rest || !text.startsWith('-') || text === '-') items.push(args[i]);
    else if (text === '--') rest = true;
    else if (/^--in-place(?:=|$)/.test(text)) inPlace = true;
    else if (/^-[nErsuz]*[iI]/.test(text)) {
      inPlace = true;
      const next = args[i + 1];
      if (/[iI]$/.test(text) && next && ((next.quoted && next.text === '') || /^\.[\w~-]+$/.test(next.text))) i += 1;
    } else if (/^--(?:expression|file)(?:=|$)/.test(text) || /^-[nErsuz]*[ef]/.test(text)) {
      script = true;
      if (/^--(?:expression|file)$|^-[nErsuz]*[ef]$/.test(text)) i += 1;
    } else if (text === '-l' || text === '--line-length') i += 1;
  }
  if (inPlace) items.slice(script ? 0 : 1).forEach((item) => add(run, item, dir));
}

/** The paths that a patch file names, or null when it cannot be read. */
function patchPaths(file, strip) {
  let text;
  try {
    if (fs.statSync(file).size > MAX_PATCH) return null;
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return null;
  }
  const found = new Set();
  for (const match of text.matchAll(/^(?:(?:---|\+\+\+) "?([^\t\r\n"]+)|(?:rename|copy) to "?([^\r\n"]+))/gm)) {
    const name = match[2] || match[1].split('/').slice(strip).join('/');
    if (name !== '' && match[1] !== '/dev/null') found.add(name);
  }
  return found.size > 0 ? [...found] : null;
}

function applied(run, args, dir) {
  const files = [];
  let strip = 1;
  let reads = false;
  let forced = false;
  let prefix = '';
  for (let i = 0; i < args.length; i += 1) {
    const text = args[i].text;
    if (!text.startsWith('-') || text === '-') files.push(args[i]);
    else if (/^--(?:check|stat|numstat|summary)$/.test(text)) reads = true;
    else if (text === '--apply') forced = true;
    else if (text === '-p') strip = Number((args[(i += 1)] || { text: '1' }).text);
    else if (/^-p\d+$/.test(text)) strip = Number(text.slice(2));
    else if (text.startsWith('--directory=')) prefix = text.slice('--directory='.length);
    else if (/^--(?:directory|exclude|include|whitespace)$/.test(text)) i += 1;
  }
  if ((reads && !forced) || dir === null) return;
  const repo = require('./gitdir').findRepo(dir);
  const top = repo ? repo.top : dir;
  const named = files.map((file) => {
    if (!file.known || file.text === '-') return null;
    const abs = path.resolve(dir, file.text);
    return run.out.some((item) => item.path === abs) ? null : patchPaths(abs, strip);
  });
  if (named.length === 0 || named.includes(null)) {
    if (!run.out.some((item) => item.whole && item.path === top)) run.out.push({ path: top, whole: true });
  }
  else named.flat().forEach((name) => add(run, { text: path.join(top, prefix, name), known: true, rooted: true }, dir));
}

function gitCall(run, args, state) {
  let dir = state.dir;
  let i = 0;
  for (; i < args.length && args[i].text.startsWith('-'); i += 1) {
    if (args[i].text === '-C') dir = moved(args[(i += 1)], dir);
    else if (GIT_VALUE.test(args[i].text)) i += 1;
  }
  if (args[i] && args[i].text === 'apply') applied(run, args.slice(i + 1), dir);
}

function moved(word, dir) {
  if (!word || !word.known || word.text === '-') return null;
  if (path.isAbsolute(word.text)) return path.resolve(word.text);
  return dir === null ? null : path.resolve(dir, word.text);
}

function found(run, args, state, depth) {
  const at = args.findIndex((word) => /^-(?:exec|execdir|ok|okdir)$/.test(word.text));
  if (at === -1) return;
  const name = args.findIndex((word) => /^-i?name$/.test(word.text));
  const root = args[0] && !args[0].text.startsWith('-') ? args[0] : Object.assign(emptyWord(), { text: '.' });
  const file = Object.assign({}, root, { text: `${root.text.replace(/\/+$/, '')}/${name !== -1 && args[name + 1] ? args[name + 1].text : 'x'}` });
  const end = args.findIndex((word, i) => i > at && (word.text === ';' || word.text === '+'));
  command(run, args.slice(at + 1, end === -1 ? undefined : end).map((word) => (word.text === '{}' ? file : word)), [], state, depth);
}

function headOf(list) {
  let i = 0;
  while (i < list.length) {
    const word = list[i];
    if (!word.quoted && KEYWORDS.has(word.text)) i += 1;
    else if (/^[A-Za-z_]\w*\+?=/.test(word.text)) i += 1;
    else {
      const name = nameOf(word);
      if (!Object.prototype.hasOwnProperty.call(RUNNERS, name)) break;
      for (i += 1; i < list.length && list[i].text.startsWith('-'); i += 1) {
        if (RUNNERS[name] && RUNNERS[name].test(list[i].text)) i += 1;
      }
      if (name === 'timeout') i += 1;
    }
  }
  return list.slice(i);
}

function nameOf(word) {
  return word.text.split(/[/\\]/).pop().replace(/\.exe$/i, '').toLowerCase();
}

function command(run, words, files, state, depth) {
  for (const file of files) add(run, file, state.dir);
  const list = headOf(words);
  if (list.length === 0) return;
  const name = nameOf(list[0]);
  const args = list.slice(1);
  if (MOVES.has(name)) {
    const target = args.find((word) => !/^-./.test(word.text));
    state.dir = target ? moved(target, state.dir) : args.length === 0 ? run.home : null;
  } else if (name === 'popd') state.dir = null;
  else if (name === 'tee') args.filter((word) => !word.text.startsWith('-')).forEach((word) => add(run, word, state.dir));
  else if (name === 'sed' || name === 'gsed') edited(run, args, state.dir);
  else if (name === 'cp' || name === 'mv') copied(run, args, state.dir);
  else if (name === 'git') gitCall(run, args, state);
  else if (name === 'find') found(run, args, state, depth);
  else if (name === 'eval') scan(run, args.map((word) => word.text).join(' '), 0, state, depth + 1, false);
  else if (SHELLS.has(name)) {
    const at = args.findIndex((word) => /^-[A-Za-z]*c$/.test(word.text));
    if (at !== -1 && args[at + 1]) scan(run, args[at + 1].text, 0, { dir: state.dir }, depth + 1, false);
  }
}

/**
 * The files that the common write forms of a shell command write: [{ path, whole }], absolute, at most 50. whole: "git apply" of a patch that is not known writes somewhere in the repo.
 * Forms: > and >>, a heredoc to a file, tee, sed -i, cp, mv, git apply. options: { cwd, home, powershell }.
 * @remarks A speed bump, not a wall: programs (node -e, python -c), other tools and a file name in a variable are not read.
 */
function targets(text, options) {
  const o = options || {};
  const run = { out: [], home: o.home || os.homedir(), powershell: o.powershell === true };
  run.scan = (...args) => scan(run, ...args);
  scan(run, typeof text === 'string' ? text : '', 0, { dir: path.resolve(o.cwd || process.cwd()) }, 0, false);
  return run.out;
}

module.exports = { targets };
