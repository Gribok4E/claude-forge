'use strict';
const fs = require('node:fs');
const path = require('node:path');

const GIT = '(?:git(?:\\.exe)?(?:\\s+(?:-C|-c)\\s+(?:"[^"]*"|\'[^\']*\'|\\S+)|\\s+--[a-z-]+(?:=\\S+)?)*)';
const NEVER = '(?!)';
const SEPARATORS = /\r?\n|;|&&|\|\||\||&/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/;
const WRAPPER = /^(?:command|time|nohup|exec)\s+/;
const OPENER = /^[({!]\s*/;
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
  return found;
}

/** The segments of a command: split on ; && || | & and newline, wrappers removed, text of $( ) and backticks added. */
function split(command) {
  const text = typeof command === 'string' ? command : '';
  const segments = [];
  const add = (segment) => {
    const value = clean(segment);
    if (value !== '' && !segments.includes(value)) segments.push(value);
  };
  text.split(SEPARATORS).forEach(add);
  for (const inner of nested(text)) split(inner).forEach(add);
  return segments;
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
  return (segments) => segments.find((segment) => re.test(segment) && !(unless && unless.test(segment)) && !(args && !hasArg(segment, args)) && !own(segment)) || null;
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
  let first = null;
  for (const list of listsOf(rules, given)) {
    for (const rule of list) {
      const segment = matcher(rule, given)(segments);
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

module.exports = { split, check, isPlainForgectl, forgectlCommand, forgectlCalls, isGitCommit, commitScope, loadRules, messages, GIT };
