'use strict';
const fs = require('node:fs');
const path = require('node:path');

const VALUE = '(?:"[^"]*"|\'[^\']*\'|\\S+)';
const GIT_VALUE_FLAGS = '-C|-c|--git-dir|--work-tree|--namespace|--exec-path|--super-prefix|--config-env|--attr-source';
const GIT = `(?:git(?:\\s+(?:${GIT_VALUE_FLAGS})\\s+${VALUE}|\\s+--[a-z-]+(?:=\\S+)?|\\s+-[pP])*)`;
const GIT_WORD = /^(?:"(?:[^"]*[/\\])?git(?:\.exe)?"|'(?:[^']*[/\\])?git(?:\.exe)?'|(?:\S*[/\\])?git(?:\.exe)?)(?=\s|$)/i;
const GIT_GLOBAL = new RegExp(`^\\s+(?:(${GIT_VALUE_FLAGS})\\s+(${VALUE})|--[a-z-]+(?:=\\S+)?|-[pP])(?=\\s|$)`);
const NEVER = '(?!)';
const SEPARATORS = /\r?\n|;|&&|\|\||\||&/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/;
const WRAPPER = /^(?:command|time|nohup|exec|eval|builtin|then|do|else|elif|if|while|until)\s+/;
const OPENER = /^(?:[({!]\s*|\\(?=[A-Za-z]))/;
const HEAD_WORD = /^(?:"[^"$`\\]*"|'[^']*'|\\[^\s]|[^\s"'\\$`;&|<>(){}])+(?=\s|$)/;
const HOME_WORD = /(^|[\s"'=:>(])(?:~|\$HOME\b|\$\{HOME\})(?=[/\\\s"']|$)/g;
const GIT_ENV_DIR = /(?:^|[\s(])GIT_(?:DIR|WORK_TREE)=("[^"]*"|'[^']*'|[^\s;&|)]*)/g;
const RUNNER = new RegExp('^(?:'
  + 'sudo(?:\\s+-[A-Za-z]*[ughpCTR]\\s+\\S+|\\s+-\\S+)*'
  + '|doas(?:\\s+-u\\s+\\S+|\\s+-\\S+)*'
  + '|env(?:\\s+-u\\s+\\S+|\\s+-\\S+|\\s+[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|\'[^\']*\'|\\S*))*'
  + '|xargs(?:\\s+-[A-Za-z]*[nPILsEd]\\s+\\S+|\\s+-\\S+)*'
  + '|timeout(?:\\s+-\\S+)*\\s+\\S+'
  + '|nice(?:\\s+-n\\s+\\S+|\\s+-\\S+)*'
  + '|stdbuf(?:\\s+-[ioe]\\s+\\S+|\\s+-\\S+)*'
  + '|caffeinate(?:\\s+-[wt]\\s+\\S+|\\s+-\\S+)*'
  + '|arch(?:\\s+-\\S+)*'
  + '|watch(?:\\s+-[nd]\\s+\\S+|\\s+-\\S+)*'
  + '|unbuffer(?:\\s+-\\S+)*'
  + '|chronic(?:\\s+-\\S+)*'
  + '|script(?:\\s+-[A-Za-z]*[tTEF]\\s+\\S+|\\s+-\\S+)*\\s+\\S+'
  + '|parallel(?:\\s+-[jPSL]\\s+\\S+|\\s+-\\S+)*'
  + ')\\s+');
const FIND_EXEC = /\s-(?:exec|execdir|ok|okdir)\s+(.+?)\s+(?:\\;|';'|";"|\+)(?=\s|$|[;&|)])/g;
const WORD = String.raw`((?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s;&|"'\\]|\\.)+)`;
const WORD_PART = /"(?:[^"\\]|\\.)*"|'[^']*'|(?:[^\s;&|"'\\]|\\.)+/g;
const INLINE = [
  new RegExp(`(?:^|[\\s;&|(/\\\\])(?:(?:ba|z|da|k)?sh|pwsh|powershell)(?:\\.exe)?\\s+(?:\\S+\\s+)*?-(?:[A-Za-z]*c|command)\\s+${WORD}`, 'gi'),
  new RegExp(`(?:^|[\\s;&|(])eval\\s+(${WORD}(?:[ \\t]+${WORD})*)`, 'g'),
];
const CD = /^(?:cd|pushd|chdir|Set-Location|sl)\s+(?:--\s+)?(\S.*)$/i;
const ROOTED = /^(?:[/~$-]|[A-Za-z]:)/;
const GLOB_NAMES = ['forge', '.git', '.claude'];
const MAX_DEPTH = 4;
const NOT_PLAIN = /[;&|`$<>(){}\\\r\n]/;
const MAX_SHOWN = 120;
const COMMIT_VALUE_FLAGS = new Set([
  '-m', '-F', '-C', '-c', '-t', '--message', '--file', '--author', '--date', '--template', '--reuse-message',
  '--reedit-message', '--fixup', '--squash', '--cleanup', '--pathspec-from-file', '--trailer',
]);

/** Texts of the shell guard that are not rule texts. S-DENY with route: the rule text itself names the allowed way (rules/danger.json, "route": true). */
const messages = {
  'S-DENY': (v) => `forge: blocked: ${v.text} (${v.segment}). ${v.route ? 'Nothing ran. Do it now the way this text says.' : 'Do not try another command for the same effect. Tell the user.'}`,
  'S-ROLE': (v) => `forge: role ${v.role} may not run "forgectl ${v.cmd}". Allowed: ${v.list || 'none'}.`,
  'S-LOCKED': (v) => `forge: blocked: this shell command writes ${v.file}. ${v.why.replace(/^forge: ([a-z])/, (all, c) => c.toUpperCase())} Nothing ran. A log or scratch file goes to a folder outside the repo.`,
  'S-NOWRITE': (v) => `forge: role ${v.role} writes no file (${v.segment}). Put what you found into your final message for the main thread.`,
  'S-NOSHELL': (v) => `forge: role ${v.role} runs no shell command here. Put what you need into your final message for the main thread.`,
  'S-INSIDE': () => 'forge: this shell is inside a folder of forge (control folder, personal folder or plugin files). Only forgectl reads and writes it. First run only: cd <the repo top>',
  'S-PLUGIN': (v) => `forge: the shell does not read or change the plugin files. Nothing changed. To read a plugin file, use the Read tool with its full path, for example ${v.root}/templates/design.md . Guides: forgectl guide <name>`,
  'S-DYNAMIC': (v) => `forge: role ${v.role} runs a command only by its plain name, not by a variable or $( ) (${v.segment}). Allowed forgectl commands: ${v.list || 'none'}.`,
};

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

/** The parsed rules/danger.json; throws ERULES. */
function loadRules(pluginRoot) {
  const file = path.join(pluginRoot || path.resolve(__dirname, '../..'), 'rules', 'danger.json');
  let rules;
  try {
    rules = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    throw fail('ERULES', 'rules/danger.json cannot be read: ' + err.message);
  }
  if (!rules || !Array.isArray(rules.always) || !Array.isArray(rules.rules) || !Array.isArray(rules.secrets)) {
    throw fail('ERULES', 'rules/danger.json has a wrong shape');
  }
  return rules;
}

function clean(segment) {
  let text = String(segment).trim();
  let before;
  do {
    before = text;
    text = text.replace(OPENER, '').replace(ASSIGNMENT, '').replace(WRAPPER, '');
  } while (text !== before);
  return text;
}

/** A segment with its command word in plain form: no quotes, no backslashes, no folder and no .exe. /bin/rm gives rm, "rm" gives rm. */
function plainHead(segment) {
  const head = HEAD_WORD.exec(segment);
  if (!head || !/["'\\/]/.test(head[0])) return segment;
  const windows = /^["']?[A-Za-z]:\\/.test(head[0]);
  const joined = head[0].replace(/"([^"]*)"|'([^']*)'/g, (all, a, b) => (a !== undefined ? a : b));
  const name = (windows ? joined.split(/[\\/]/).pop() : joined.split('/').pop().replace(/\\(.)/g, '$1')).replace(/\.exe$/i, '');
  return name === '' ? segment : name + segment.slice(head[0].length);
}

function closing(text, from) {
  let depth = 1;
  for (let i = from; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    if (text[i] === ')') depth -= 1;
    if (depth === 0) return i;
  }
  return text.length;
}

function unquote(text) {
  return text[0] === '"' ? text.slice(1, -1).replace(/\\(["\\$`])/g, '$1') : text.slice(1, -1);
}

/** Shell words of adjacent quoted and bare parts, without the quotes and joined by one space: "a b"'c'd "e" gives a bcd e. */
function unquoteWords(text) {
  let out = '';
  let end = 0;
  for (const match of text.matchAll(WORD_PART)) {
    const part = match[0];
    if (match.index > end && out !== '') out += ' ';
    out += part[0] === '"' || part[0] === "'" ? unquote(part) : part.replace(/\\(.)/g, '$1');
    end = match.index + part.length;
  }
  return out;
}

function nested(command) {
  const found = [];
  for (let i = 0; i < command.length; i += 1) {
    if (command[i] === '$' && command[i + 1] === '(') {
      const end = closing(command, i + 2);
      found.push(command.slice(i + 2, end));
    } else if (command[i] === '`') {
      const end = command.indexOf('`', i + 1);
      if (end === -1) break;
      found.push(command.slice(i + 1, end));
      i = end;
    }
  }
  for (const pattern of INLINE) {
    for (const match of command.matchAll(pattern)) found.push(unquoteWords(match[1]));
  }
  for (const match of command.matchAll(FIND_EXEC)) found.push(match[1].replace(/\s*\{\}/g, ''));
  return found;
}

/** A git call in its plain form: the word "git", the command word without quotes and in lower case. extra: what an alias of -c stands for. */
function plainGit(segment) {
  const first = /^\S+/.exec(segment);
  const head = GIT_WORD.exec(segment) || (first && /^git(?:\.exe)?$/i.test(first[0].replace(/["'\\]/g, '')) ? first : null);
  if (!head) return { text: segment, extra: [] };
  let text = 'git';
  let rest = segment.slice(head[0].length);
  const alias = {};
  for (let found = GIT_GLOBAL.exec(rest); found !== null; found = GIT_GLOBAL.exec(rest)) {
    const named = found[1] === '-c' ? /^alias\.([\w-]+)=([\s\S]*)$/.exec(found[2].replace(/^(["'])([\s\S]*)\1$/, '$2')) : null;
    if (named) alias[named[1]] = named[2].replace(/^(["'])([\s\S]*)\1$/, '$2');
    text += found[0];
    rest = rest.slice(found[0].length);
  }
  const word = /^(\s+)(\S+)/.exec(rest);
  const name = word && !word[2].startsWith('-') ? word[2].replace(/["'\\]/g, '') : '';
  if (!/^[\w-]+$/.test(name)) return { text: text + rest, extra: [] };
  const tail = rest.slice(word[0].length);
  const aliased = Object.prototype.hasOwnProperty.call(alias, name);
  const extra = aliased ? [alias[name].startsWith('!') ? alias[name].slice(1) : `git ${alias[name]}${tail}`] : [];
  return { text: text + word[1] + (aliased ? name : name.toLowerCase()) + tail, extra };
}

/** Every piece of a command, in order: { raw, text, top }. raw is the cleaned piece, text its plain form, top is false for nested text. */
function pieces(command, depth) {
  const text = typeof command === 'string' ? command : '';
  const level = depth || 0;
  const found = [];
  const inner = (list) => {
    if (level >= MAX_DEPTH) return;
    for (const part of list) pieces(part, level + 1).forEach((item) => found.push(Object.assign(item, { top: false, nested: true })));
  };
  const add = (segment) => {
    let raw = clean(segment);
    let top = true;
    let source = segment;
    while (raw !== '') {
      const head = plainHead(raw);
      const plain = plainGit(head);
      found.push({ raw, text: plain.text, top, source });
      inner(plain.extra);
      source = '';
      const next = head.replace(RUNNER, '');
      if (next === head) break;
      raw = clean(next);
      top = false;
    }
  };
  text.split(SEPARATORS).forEach(add);
  inner(nested(text));
  return found;
}

function unique(list) {
  return list.filter((value, i) => value !== '' && list.indexOf(value) === i);
}

/**
 * The segments of a command: split on ; && || | & and newline; wrappers, shell keywords and VAR=x removed;
 * the text of $( ), backticks, sh -c "..." and eval "..." added; a call behind sudo, env, xargs, timeout or nice added.
 */
function split(command) {
  return unique(pieces(command).map((item) => item.text));
}

function globRe(part) {
  let body = '';
  for (let i = 0; i < part.length; i += 1) {
    const c = part[i];
    if (c === '*') body += '.*';
    else if (c === '?') body += '.';
    else if (c === '[') {
      const end = part.indexOf(']', i + 2);
      if (end === -1) return null;
      body += '[' + part.slice(i + 1, end).replace(/\\/g, '\\\\').replace(/^!/, '^') + ']';
      i = end;
    } else if (c === '{') {
      const end = part.indexOf('}', i);
      if (end === -1) return null;
      body += '(?:' + part.slice(i + 1, end).split(',').map(escapeRe).join('|') + ')';
      i = end;
    } else body += escapeRe(c);
  }
  try {
    return new RegExp(`^${body}$`, 'i');
  } catch (err) {
    return null;
  }
}

function unglob(part) {
  const lead = /^[^.\w*?[{]*/.exec(part)[0];
  const re = globRe(part.slice(lead.length));
  const name = re ? GLOB_NAMES.find((item) => re.test(item)) : undefined;
  return name === undefined ? part : lead + name;
}

/** A text with the path noise removed: doubled separators, "/./", "x/..", and a glob that fits a forge folder name. */
function tidy(text) {
  let out = text.replace(/\/+/g, '/').replace(/[^\s/]*[*?[{][^\s/]*/g, unglob);
  let before;
  do {
    before = out;
    out = out.replace(/\/\.(?=\/|\s|$)/g, '').replace(/\/(?!\.\.?\/)[^\s/]+\/\.\.(?=\/|\s|$)/g, '');
  } while (out !== before);
  return out;
}

function canon(raw) {
  const bare = raw.replace(/["']/g, '').replace(/\$(?:\(\)|\{[^}]*\}|[@*])/g, '');
  return [tidy(bare.replace(/\\+/g, '/')), tidy(bare.replace(/\\/g, ''))];
}

function under(dir, raw) {
  const [head, ...rest] = canon(raw)[0].split(/(\s+)/);
  return tidy(head + rest.map((token) => {
    if (/^\s*$/.test(token)) return token;
    const lead = /^(?:\d*[<>]+&?|--?[\w-]+=)?/.exec(token)[0];
    const value = token.slice(lead.length);
    return value === '' || ROOTED.test(value) ? token : `${lead}${dir}/${value}`;
  }).join(''));
}

/**
 * What the "anywhere" rules read: the whole command, every piece as typed, without path noise, and as seen from the folder of a cd before it.
 * startDir: the folder the command starts in, when it must be read as a cd prefix (a cwd inside the git folder).
 */
function wide(command, startDir) {
  const whole = typeof command === 'string' ? command : '';
  const found = [whole, ...canon(whole)];
  let dir = typeof startDir === 'string' && startDir !== '' ? startDir.replace(/\\/g, '/').replace(/\/+$/, '') : null;
  for (const item of pieces(command)) {
    found.push(item.raw, item.text, ...canon(item.raw));
    if (!item.top) continue;
    if (dir !== null) found.push(under(dir, item.raw));
    const moved = CD.exec(item.raw);
    if (!moved) continue;
    const target = canon(moved[1])[0].trim().replace(/[)}]+$/, '').replace(/\/+$/, '');
    if (target === '' || target === '-') dir = null;
    else dir = dir === null || /^(?:[/~$]|[A-Za-z]:)/.test(target) ? target : `${dir}/${target}`;
  }
  return unique(found);
}

function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function pathRe(value) {
  if (typeof value !== 'string' || value.trim() === '') return NEVER;
  const parts = value.replace(/[\\/]+$/, '').split(/[\\/]+/).map(escapeRe);
  return parts.length === 0 ? NEVER : parts.join('[/\\\\]');
}

/** A folder of forge as it can be spelled: as given, its real path, and /tmp for /private/tmp (and back). */
function spellings(value) {
  if (typeof value !== 'string' || value.trim() === '') return [];
  const found = [value];
  try {
    found.push(fs.realpathSync(value));
  } catch (err) {
    void err;
  }
  for (const item of found.slice()) {
    const slashed = item.replace(/\\/g, '/');
    const moved = /^\/private\/(?:tmp|var|etc)(?=\/|$)/.test(slashed) ? slashed.slice('/private'.length) : /^\/(?:tmp|var|etc)(?=\/|$)/.test(slashed) ? '/private' + slashed : null;
    if (moved) found.push(moved);
  }
  return unique(found);
}

function placeRe(value) {
  const list = spellings(value).map(pathRe);
  return list.length === 0 ? NEVER : `(?:${list.join('|')})`;
}

function source(text, ctx) {
  return String(text)
    .split('{git}').join(GIT)
    .split('{commonDir}').join(placeRe(ctx.commonDir))
    .split('{pluginRoot}').join(placeRe(ctx.pluginRoot))
    .split('{personal}').join(placeRe(ctx.personalDir));
}

/** A text with ~, $HOME and ${HOME} at the start of a word replaced by the home folder. */
function homeForm(text, home) {
  return typeof home === 'string' && home !== '' ? text.replace(HOME_WORD, (all, lead) => lead + home.replace(/[\\/]+$/, '')) : text;
}

/** A text where each absolute glob word that fits a folder of forge, part by part, is replaced by that folder. */
function globForm(text, places) {
  return text.replace(/(^|[\s"'=>])(\/[^\s"']*[*?[{][^\s"']*)/g, (all, lead, word) => {
    const parts = word.split('/');
    for (const place of places) {
      const want = place.replace(/\\/g, '/').replace(/\/+$/, '').split('/');
      if (parts.length < want.length) continue;
      const fits = want.every((part, i) => {
        if (parts[i] === part) return true;
        const re = /[*?[{]/.test(parts[i]) ? globRe(parts[i]) : null;
        return re !== null && re.test(part);
      });
      if (fits) return lead + want.concat(parts.slice(want.length)).join('/');
    }
    return all;
  });
}

/** More spellings for the "anywhere" rules: the home folder written out, and glob words that fit a folder of forge. */
function placeForms(list, ctx) {
  const home = typeof ctx.home === 'string' ? ctx.home : require('node:os').homedir();
  const places = [ctx.pluginRoot, ctx.personalDir, ctx.commonDir].flatMap(spellings);
  const found = list.slice();
  for (const item of list) {
    const homed = homeForm(item, home);
    const globbed = globForm(homed, places);
    for (const form of [homed, globbed]) {
      if (form !== item) found.push(form, ...canon(form));
    }
  }
  return unique(found);
}

function regex(text, ctx, flags, anchored) {
  const body = source(text, ctx);
  try {
    return new RegExp(anchored ? `^(?:${body})` : body, flags || '');
  } catch (err) {
    throw fail('ERULES', 'rules/danger.json has a bad pattern: ' + err.message);
  }
}

function words(text) {
  const found = [];
  const pattern = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  let match = pattern.exec(text);
  while (match !== null) {
    found.push(match[1] !== undefined ? match[1] : match[2] !== undefined ? match[2] : match[3]);
    match = pattern.exec(text);
  }
  return found;
}

function hasArg(segment, pattern) {
  return words(segment).slice(1).some((word) => !word.startsWith('-') && pattern.test(word));
}

function matcher(rule, ctx) {
  const anchored = rule.where !== 'anywhere';
  if (Array.isArray(rule.whole)) {
    const all = rule.whole.map((text) => regex(text, ctx, rule.flags, true));
    return (segments) => {
      const hits = all.map((re) => segments.find((segment) => re.test(segment)));
      return hits.every((segment) => segment !== undefined) ? hits[hits.length - 1] : null;
    };
  }
  const re = regex(rule.re, ctx, rule.flags, anchored);
  const unless = rule.unless ? regex(rule.unless, ctx, rule.flags, false) : null;
  const args = rule.args ? regex(rule.args, ctx, rule.flags, false) : null;
  const project = rule.project ? regex(rule.project, ctx, rule.flags, false) : null;
  const own = (segment) => {
    const named = project ? project.exec(segment) : null;
    return Boolean(named && named[1]) && Array.isArray(ctx.projects) && ctx.projects.includes(named[1]);
  };
  return (segments, all) => (anchored ? segments : all).find((segment) => re.test(segment) && !(unless && unless.test(segment)) && !(args && !hasArg(segment, args)) && !own(segment)) || null;
}

function shown(segment) {
  const line = String(segment).replace(/\s+/g, ' ').trim();
  return line.length > MAX_SHOWN ? line.slice(0, MAX_SHOWN - 3) + '...' : line;
}

function pluginShown(root) {
  return typeof root === 'string' && root.trim() !== '' ? root.replace(/[\\/]+$/, '') : '<plugin root>';
}

/** The words of one simple command, with the quotes noted: [{ text, quoted }]. null when the command has any shell syntax besides plain words and literal quotes. */
function literalWords(command) {
  const found = [];
  let word = null;
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i];
    if (c === '"' || c === "'") {
      const end = command.indexOf(c, i + 1);
      if (end === -1) return null;
      const text = command.slice(i + 1, end);
      if (c === '"' && /[\\$`!]/.test(text)) return null;
      word = word || { text: '', quoted: true };
      word.text += text;
      i = end;
    } else if (c === ' ' || c === '\t') {
      if (word) found.push(word);
      word = null;
    } else if (/[;&|`$<>(){}\\#\r\n]/.test(c) || c.charCodeAt(0) > 126) {
      return null;
    } else {
      word = word || { text: '', quoted: false };
      word.quoted = false;
      word.text += c;
    }
  }
  return word ? found.concat(word) : found;
}

const TEXT_GREP_FLAG = /^-[nrRiEFGHhlLcwoqsvx]+$/;
const TEXT_COMMIT_FLAG = /^(?:-q|--quiet|--amend|--allow-empty)$/;

/**
 * The command with its pure text arguments emptied: the message of "git commit -m", the quoted pattern of "grep" and the quoted text of "forgectl note".
 * @remarks The rules that look for a folder of forge read this form, so a text that only names such a folder is no hit. These commands never open their
 * text argument as a path and never run it. Any other flag, an operator, an expansion, a comment sign or a quote that is not ASCII gives the command back unchanged.
 */
function withoutText(command) {
  if (typeof command !== 'string' || /[\u2018-\u201f]/.test(command)) return command;
  const list = literalWords(command);
  if (list === null || list.length < 3 || list[0].quoted) return command;
  const out = list.map((item) => item.text);
  const plainWord = (i, text) => list[i] && !list[i].quoted && list[i].text === text;
  if (plainWord(0, 'git') && plainWord(1, 'commit')) {
    for (let i = 2; i < list.length; i += 1) {
      if (!list[i].quoted && /^(?:-m|-qm|--message)$/.test(out[i]) && list[i + 1] && list[i + 1].quoted) out[(i += 1)] = '""';
      else if (out[i].startsWith('-') && !TEXT_COMMIT_FLAG.test(out[i])) return command;
    }
    return out.join(' ');
  }
  if (plainWord(0, 'forgectl') && plainWord(1, 'note')) {
    const at = plainWord(2, '--') ? 3 : 2;
    return list.length === at + 1 && list[at].quoted ? out.slice(0, at).concat('""').join(' ') : command;
  }
  if (plainWord(0, 'grep')) {
    let at = 1;
    while (at < list.length && !list[at].quoted && TEXT_GREP_FLAG.test(out[at])) at += 1;
    if (at >= list.length || !list[at].quoted || out[at].startsWith('-') || out.slice(at + 1).some((word) => word.startsWith('-'))) return command;
    out[at] = '""';
    return out.join(' ');
  }
  return command;
}

function listsOf(rules, ctx) {
  const lists = [];
  if (ctx.only !== 'rules') lists.push(rules.always);
  if (ctx.armed && ctx.only !== 'always') lists.push(rules.rules);
  return lists;
}

/**
 * The guard verdict for a command: { hit: null | { id, class, decision, text, segment } }.
 * ctx: { armed, commonDir, pluginRoot, personalDir, rules, only: 'always' | 'rules', projects, startDir, cwd, home }. A deny wins over a guard.
 * cwd: the folder of the shell; relative paths are read from it too. home: the home folder for ~ and $HOME (default: os.homedir()).
 * A rule with "plain": true reads the segments of the command without its pure text arguments (withoutText).
 * projects: Compose project names made by forge; a rule with "project" does not hit a command that names one of them.
 */
function check(command, ctx) {
  const given = ctx || {};
  const rules = given.rules || loadRules(given.pluginRoot);
  const segments = split(command);
  const all = placeForms(wide(command, given.startDir || given.cwd), given);
  const plain = withoutText(command);
  const bare = plain === command ? segments : split(plain);
  const places = plain === command ? all : placeForms(wide(plain, given.startDir || given.cwd), given);
  let first = null;
  for (const list of listsOf(rules, given)) {
    for (const rule of list) {
      const segment = matcher(rule, given)(rule.plain === true ? bare : segments, list === rules.always ? places : all);
      if (segment === null) continue;
      const text = rule.id === 'plugin-folder' ? messages['S-PLUGIN']({ root: pluginShown(given.pluginRoot) }) : rule.text;
      const hit = { id: rule.id, class: rule.class, decision: rule.decision === 'deny' ? 'deny' : 'guard', text, segment: shown(segment) };
      if (rule.route === true) hit.route = true;
      if (hit.decision === 'deny') return { hit };
      first = first || hit;
    }
  }
  return { hit: first };
}

/** True only for one plain "forgectl <args>" call with no shell syntax around it. */
function isPlainForgectl(command) {
  return typeof command === 'string' && /^forgectl(?: |$)/.test(command) && !NOT_PLAIN.test(command);
}

const FORGECTL_WORD = /^(?:[^\s]*[/\\])?forgectl(?:\.cmd|\.exe|\.ps1)?$/i;
const NODE_WORD = /^(?:[^\s]*[/\\])?(?:node|nodejs|bun|deno)(?:\.exe)?$/i;
const CLI_FILE = /(?:^|[/\\])(?:scripts[/\\]cli\.js|bin[/\\]forgectl)$/i;
const DYNAMIC_HEAD = /^["']?(?:\$|`)/;

/** The text of a leading $( ) or backtick and what follows it: { inner, rest }, or null. */
function leadingSub(segment) {
  const text = segment.replace(/^["']/, '');
  if (text.startsWith('$(')) {
    const end = closing(text, 2);
    return { inner: text.slice(2, end), rest: text.slice(end + 1).replace(/^["']/, '') };
  }
  if (text.startsWith('`')) {
    const end = text.indexOf('`', 1);
    return end === -1 ? null : { inner: text.slice(1, end), rest: text.slice(end + 1).replace(/^["']/, '') };
  }
  return null;
}

function forgectlArgv(segment) {
  const sub = leadingSub(segment);
  if (sub) return /\bforgectl\b/.test(sub.inner) ? words(sub.rest) : null;
  const list = words(segment);
  if (list.length === 0) return null;
  if (FORGECTL_WORD.test(list[0])) return list.slice(1);
  if (!NODE_WORD.test(list[0])) return null;
  let i = 1;
  while (i < list.length && list[i].startsWith('-')) i += 1;
  const file = list[i];
  if (typeof file !== 'string') return null;
  const named = CLI_FILE.test(file) || (DYNAMIC_HEAD.test(file) && /\bforgectl\b/.test(file));
  return named ? list.slice(i + 1) : null;
}

/**
 * Every forgectl call of a command: [{ command, argv, segment }]. command is the first word that is not an option, or null.
 * A call is the bare word, a path that ends in forgectl, $(command -v forgectl), or node with scripts/cli.js or bin/forgectl.
 */
function forgectlCalls(command) {
  const calls = [];
  for (const segment of split(command)) {
    const argv = forgectlArgv(segment);
    if (argv === null) continue;
    const name = argv.find((word) => !word.startsWith('-'));
    calls.push({ command: name === undefined ? null : name, argv, segment });
  }
  return calls;
}

/** The first piece of a command whose command word is a variable or a $( ), or null. */
function dynamicHead(command) {
  const found = split(command).find((segment) => DYNAMIC_HEAD.test(segment));
  return found === undefined ? null : shown(found);
}

/** The top-level command word of the first forgectl call, or null. */
function forgectlCommand(command) {
  const calls = forgectlCalls(command);
  return calls.length > 0 ? calls[0].command : null;
}

const COMMIT = new RegExp(`^${GIT}\\s+commit(?:\\s|$)`);

/** True when a segment is a git commit call. */
function isGitCommit(segments) {
  return Array.isArray(segments) && segments.some((segment) => COMMIT.test(segment));
}

/** What a git commit call takes besides the index: { all, paths }. Best effort. --pathspec-from-file sets all: the file list is not read. */
function commitScope(segments) {
  const scope = { all: false, paths: [] };
  for (const segment of (segments || []).filter((item) => COMMIT.test(item))) {
    const list = words(segment);
    let rest = false;
    for (let i = list.indexOf('commit') + 1; i < list.length; i += 1) {
      const word = list[i];
      if (rest || !word.startsWith('-')) {
        if (!scope.paths.includes(word)) scope.paths.push(word);
      } else if (word === '--') {
        rest = true;
      } else if (word === '--pathspec-nul' || word.startsWith('--pathspec-from-file')) {
        scope.all = true;
        if (word === '--pathspec-from-file') i += 1;
      } else if (word === '--all' || /^-[a-zA-Z]*a[a-zA-Z]*$/.test(word)) {
        scope.all = true;
        if (/[mFCct]$/.test(word)) i += 1;
      } else if (COMMIT_VALUE_FLAGS.has(word) || /^-[a-zA-Z]*[mFCct]$/.test(word)) {
        i += 1;
      }
    }
  }
  return scope;
}

const MOVES = /^(?:cd|pushd|popd|chdir|Set-Location|sl|Push-Location|Pop-Location)(?:\s|$)/i;
const GIT_FOLDER = /^--(?:git-dir|work-tree)(?:=|$)/;

function knownDir(value) {
  return typeof value === 'string' && value !== '' && value !== '-' && !/[$`]/.test(value);
}

function gitFolders(segment) {
  const list = words(segment);
  const dirs = [];
  let unknown = false;
  for (let i = 1; i < list.length && list[i] !== 'commit'; i += 1) {
    if (list[i] === '-C') {
      if (knownDir(list[i + 1])) dirs.push(list[i + 1]);
      else unknown = true;
      i += 1;
    } else if (GIT_FOLDER.test(list[i])) {
      unknown = true;
      if (!list[i].includes('=')) i += 1;
    } else if (/^-(?:c|-namespace|-exec-path|-super-prefix|-config-env|-attr-source)$/.test(list[i])) {
      i += 1;
    }
  }
  return { dirs, unknown };
}

/**
 * Every git commit call of a command with the folder it runs in: [{ dirs, unknown, all, paths }].
 * dirs: the folders of a cd before it and of git -C, in order, to resolve from the cwd of the hook.
 * unknown: true when the folder cannot be known (a cd to a variable, cd -, popd, --work-tree, a nested call after a cd).
 */
function commitCalls(command) {
  const list = pieces(command);
  const movedAnywhere = list.some((item) => MOVES.test(item.raw));
  const calls = [];
  let dirs = [];
  let lost = false;
  for (const item of list) {
    if (item.top && MOVES.test(item.raw)) {
      const moved = CD.exec(item.raw);
      const target = moved ? words(moved[1].trim())[0] : undefined;
      if (moved && !/^(?:popd|Pop-Location)/i.test(item.raw) && knownDir(target)) dirs = dirs.concat([target]);
      else lost = true;
    }
    if (!COMMIT.test(item.text)) continue;
    const own = gitFolders(item.text);
    const scope = commitScope([item.text]);
    const unknown = own.unknown || (item.nested ? movedAnywhere : lost);
    calls.push({ dirs: (item.nested ? [] : dirs).concat(own.dirs), unknown, all: scope.all, paths: scope.paths });
  }
  return calls;
}

function expandHome(dir, home) {
  return /^~(?=[/\\]|$)/.test(dir) ? home + dir.slice(1) : dir;
}

function gitTargets(segment) {
  const list = words(segment);
  const found = { dirs: [], unknown: false };
  for (let i = 1; i < list.length && list[i].startsWith('-'); i += 1) {
    const flag = /^(-C|--git-dir|--work-tree)(?:=([\s\S]*))?$/.exec(list[i]);
    if (!flag) {
      if (/^-(?:c|-namespace|-exec-path|-super-prefix|-config-env|-attr-source)$/.test(list[i])) i += 1;
      continue;
    }
    const value = flag[2] !== undefined ? flag[2].replace(/^(["'])([\s\S]*)\1$/, '$2') : list[(i += 1)];
    if (knownDir(value)) found.dirs.push(value);
    else found.unknown = true;
  }
  return found;
}

/**
 * The folders a command works in besides the cwd: { dirs: [absolute], unknown }.
 * dirs: cd and pushd targets (in order), the values of git -C, --git-dir and --work-tree, and of GIT_DIR= and GIT_WORK_TREE=. unknown: a folder that is a variable or $( ).
 */
function movedDirs(command, cwd, home) {
  const user = home || require('node:os').homedir();
  const out = { dirs: [], unknown: false };
  let current = path.resolve(cwd || process.cwd());
  for (const item of pieces(command)) {
    if (item.top && MOVES.test(item.raw) && !/^(?:popd|Pop-Location)/i.test(item.raw)) {
      const moved = CD.exec(item.raw);
      const target = moved ? words(moved[1].trim())[0] : undefined;
      if (knownDir(target)) {
        current = path.resolve(current, expandHome(target, user));
        out.dirs.push(current);
      } else if (moved) {
        out.unknown = true;
      }
    }
    for (const match of (item.source || '').matchAll(GIT_ENV_DIR)) {
      const value = /^["']/.test(match[1]) ? match[1].slice(1, -1) : match[1];
      if (knownDir(value)) out.dirs.push(path.resolve(current, expandHome(value, user)));
      else out.unknown = true;
    }
    if (!GIT_WORD.test(item.text)) continue;
    const own = gitTargets(item.text);
    out.unknown = out.unknown || own.unknown;
    for (const dir of own.dirs) out.dirs.push(path.resolve(current, expandHome(dir, user)));
  }
  out.dirs = unique(out.dirs);
  return out;
}

const WRITE_WORD = new RegExp('^(?:(?:tee|cp|mv|rm|rmdir|mkdir|touch|ln|truncate|install|patch|unlink|rsync|chmod|chown|sponge|unzip|wget|ex|ed)(?:\\s|$)'
  + '|(?:sed|perl|ruby)\\s+(?:\\S+\\s+)*?-[a-zA-Z]*i|dd\\b.*\\bof=|(?:g?awk)\\s+(?:\\S+\\s+)*?-i\\s*inplace'
  + '|(?:vi|vim|nvim)\\s+(?:\\S+\\s+)*?-[a-zA-Z]*[esc]|sort\\s+(?:\\S+\\s+)*?(?:-[a-zA-Z]*o|--output)'
  + '|curl\\s+(?:\\S+\\s+)*?(?:-[a-zA-Z]*[oO]|--output|--remote-name)|tar\\s+(?:\\S+\\s+)*?(?:-?[a-zA-Z]*x[a-zA-Z]*|--extract|--get)(?:\\s|$)'
  + `|${GIT}\\s+(?:apply|checkout|restore|reset|stash(?!\\s+(?:list|show)(?:\\s|$))|commit|add|rm|mv|clean|switch|merge|rebase|cherry-pick|revert|am|pull|update-index|init|worktree\\s+add)(?:\\s|$))`);
const WRITE_API = /(?:writeFileSync|appendFileSync|writeFile|appendFile|createWriteStream|copyFileSync|renameSync|unlinkSync|rmSync|mkdirSync|write_text|write_bytes|\bopen\s*\([^)]*["'](?:w|a|r\+|wb|ab)["']|Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Copy-Item|Move-Item|Rename-Item|\bshutil\.|\bos\.(?:rename|replace|remove|unlink|makedirs|mkdir|rmdir)\b|\.(?:touch|unlink|rename|write_text|mkdir)\s*\()/;
const CLOBBER = /(?:^|[^<>&\d])\d*>\|/;
const REDIRECT = /(?:^|[^<>&\d])\d*>>?(?!&)\s*(?!\/dev\/null(?:\s|$)|&)\S|&>>?\s*(?!\/dev\/null(?:\s|$))\S/;

function bare(text) {
  return String(text).replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""');
}

/** The first piece of a command that writes a file (redirect, tee, sed -i, cp, mv, rm, a git command that changes files, an inline write API), or null. */
function writeForm(command) {
  const text = typeof command === 'string' ? command : '';
  for (const item of pieces(text)) {
    if (WRITE_WORD.test(item.text) || REDIRECT.test(bare(item.raw))) return shown(item.raw);
  }
  if (CLOBBER.test(bare(text))) return shown(text);
  return WRITE_API.test(text) ? shown(text) : null;
}

module.exports = {
  writeForm, commitCalls, movedDirs, split, wide, check, isPlainForgectl, forgectlCommand, forgectlCalls, dynamicHead, isGitCommit, commitScope, loadRules, messages, GIT,
};
