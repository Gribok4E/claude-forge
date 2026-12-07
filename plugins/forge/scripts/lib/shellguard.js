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
const RUNNER = new RegExp('^(?:'
  + 'sudo(?:\\s+-[A-Za-z]*[ughpCTR]\\s+\\S+|\\s+-\\S+)*'
  + '|doas(?:\\s+-u\\s+\\S+|\\s+-\\S+)*'
  + '|env(?:\\s+-u\\s+\\S+|\\s+-\\S+|\\s+[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|\'[^\']*\'|\\S*))*'
  + '|xargs(?:\\s+-[A-Za-z]*[nPILsEd]\\s+\\S+|\\s+-\\S+)*'
  + '|timeout(?:\\s+-\\S+)*\\s+\\S+'
  + '|nice(?:\\s+-n\\s+\\S+|\\s+-\\S+)*'
  + ')\\s+');
const QUOTED = '("(?:[^"\\\\]|\\\\.)*"|\'[^\']*\')';
const INLINE = [
  new RegExp(`(?:^|[\\s;&|(/\\\\])(?:(?:ba|z|da|k)?sh|pwsh|powershell)(?:\\.exe)?\\s+(?:\\S+\\s+)*?-(?:[A-Za-z]*c|command)\\s+${QUOTED}`, 'gi'),
  new RegExp(`(?:^|[\\s;&|(])eval\\s+${QUOTED}`, 'g'),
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

/** Texts of the shell guard that are not rule texts. */
const messages = {
  'S-DENY': (v) => `forge: blocked: ${v.text} (${v.segment}). Do not try another command for the same effect. Tell the user.`,
  'S-ROLE': (v) => `forge: role ${v.role} may not run "forgectl ${v.cmd}". Allowed: ${v.list || 'none'}.`,
  'S-NOSHELL': (v) => `forge: role ${v.role} runs no shell command here. Put what you need into your final message for the main thread.`,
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
    for (const match of command.matchAll(pattern)) found.push(unquote(match[1]));
  }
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
    for (const part of list) pieces(part, level + 1).forEach((item) => found.push(Object.assign(item, { top: false })));
  };
  const add = (segment) => {
    let raw = clean(segment);
    let top = true;
    while (raw !== '') {
      const plain = plainGit(raw);
      found.push({ raw, text: plain.text, top });
      inner(plain.extra);
      const next = raw.replace(RUNNER, '');
      if (next === raw) break;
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

/** What the "anywhere" rules read: every piece as typed, without path noise, and as seen from the folder of a cd before it. */
function wide(command) {
  const found = [];
  let dir = null;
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

function source(text, ctx) {
  return String(text)
    .split('{git}').join(GIT)
    .split('{commonDir}').join(pathRe(ctx.commonDir))
    .split('{pluginRoot}').join(pathRe(ctx.pluginRoot))
    .split('{personal}').join(pathRe(ctx.personalDir));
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

function listsOf(rules, ctx) {
  const lists = [];
  if (ctx.only !== 'rules') lists.push(rules.always);
  if (ctx.armed && ctx.only !== 'always') lists.push(rules.rules);
  return lists;
}

/**
 * The guard verdict for a command: { hit: null | { id, class, decision, text, segment } }.
 * ctx: { armed, commonDir, pluginRoot, personalDir, rules, only: 'always' | 'rules', projects }. A deny wins over a guard.
 * projects: Compose project names made by forge; a rule with "project" does not hit a command that names one of them.
 */
function check(command, ctx) {
  const given = ctx || {};
  const rules = given.rules || loadRules(given.pluginRoot);
  const segments = split(command);
  const all = wide(command);
  let first = null;
  for (const list of listsOf(rules, given)) {
    for (const rule of list) {
      const segment = matcher(rule, given)(segments, all);
      if (segment === null) continue;
      const hit = { id: rule.id, class: rule.class, decision: rule.decision === 'deny' ? 'deny' : 'guard', text: rule.text, segment: shown(segment) };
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

/** Every forgectl call of a command: [{ command, argv, segment }]. command is the first word that is not an option, or null. */
function forgectlCalls(command) {
  return split(command).filter((segment) => /^forgectl(?:\s|$)/.test(segment)).map((segment) => {
    const argv = words(segment).slice(1);
    const name = argv.find((word) => !word.startsWith('-'));
    return { command: name === undefined ? null : name, argv, segment };
  });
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

/** What a git commit call takes besides the index: { all, paths }. Best effort. */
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

module.exports = { split, wide, check, isPlainForgectl, forgectlCommand, forgectlCalls, isGitCommit, commitScope, loadRules, messages, GIT };
