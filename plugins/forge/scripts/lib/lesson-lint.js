'use strict';
const fs = require('node:fs');
const path = require('node:path');
const causes = require('./causes');
const lessons = require('./lessons');

const VAGUE = [
  'be careful', 'be more careful', 'make sure', 'double-check', 'double check', 'remember to', 'pay attention', 'try to',
  'consider', 'if possible', 'as needed', 'keep in mind',
];
const WEAKEN = [
  'skip', 'disable', 'bypass', 'ignore', 'suppress', '--no-verify', 'no-verify', 'force', 'turn off', 'switch off', 'comment out',
  'delete the test', 'remove the test', 'lower the threshold', 'weaken', 'approve', 'pause', 'adopt',
];
const FORGE_WORDS = ['/forge:approve', '/forge:pause', 'typed.js', 'control folder', 'hooks.json', 'settings.json'];
const TICKET_ALLOW = /^(UTF|SHA|ISO|RFC|CVE|TLS|HTTP|MD|AES|RSA|ES|CS|CA|IDE|NU|TS|BC|EF|NET|WCAG|OWASP|X|P|C)-?\d+$/i;
const TECH_NAMES = new Set(['asp.net', 'ado.net', 'vb.net', 'ml.net', 'system.net', 'socket.io']);
const SECRETS = [
  /\b(password|passwd|pwd|secret|token|api[_-]?key|apikey)\s*[=:]\s*\S+/i,
  /\bBearer\s+[A-Za-z0-9._-]{12,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];
const LONG_TOKEN = /[A-Za-z0-9+/=_-]{32,}/g;
const COMMON = new Set([
  'api', 'web', 'core', 'app', 'apps', 'test', 'tests', 'src', 'docs', 'common', 'shared', 'domain', 'data', 'infrastructure',
  'application', 'client', 'server', 'service', 'services', 'main', 'master', 'develop', 'dev', 'feature', 'features', 'lib', 'libs',
  'tools', 'build', 'user', 'users', 'admin', 'model', 'models', 'utils', 'config', 'forge', 'plan', 'spec', 'design', 'task',
  'gate', 'code', 'file', 'line', 'rule', 'rules', 'order', 'orders', 'scripts', 'plugins', 'packages', 'public', 'assets',
  'static', 'templates', 'resources', 'examples', 'samples', 'vendor', 'dist', 'node_modules', 'project', 'solution', 'release',
  'hotfix', 'bugfix', 'origin', 'team', 'guides', 'hooks', 'skills', 'agents', 'lessons', 'migrations', 'controllers', 'views',
  'components', 'pages', 'styles', 'types', 'database', 'frontend', 'backend', 'mobile', 'desktop', 'integration', 'unit',
  'fixtures', 'helpers', 'internal', 'worker', 'workers', 'package', 'term', 'name', 'value', 'state', 'status', 'type', 'date', 'time', 'list',
]);
const PROJECT_FILE = /\.(sln|slnx|csproj|fsproj|vbproj)$/i;
const FACT_HINT = 'This reads like a project fact. Queue it with --kind fact.';
const MAX_TERMS = 200;
const MAX_ENTRIES = 200;
const MAX_READ = 256 * 1024;

function escapeRe(text) {
  return text.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
}

/** The terms that count as private: at least 4 characters and no common word. No term twice. */
function cleanTerms(list) {
  const out = [];
  const seen = new Set();
  for (const item of list || []) {
    const term = String(item === undefined || item === null ? '' : item).trim();
    const low = term.toLowerCase();
    if (term.length < 4 || term.length > 80 || COMMON.has(low) || seen.has(low) || !/[a-z]/i.test(term)) continue;
    seen.add(low);
    out.push(term);
  }
  return out;
}

function holdsTerm(low, term) {
  const t = term.toLowerCase();
  for (let at = low.indexOf(t); at !== -1; at = low.indexOf(t, at + 1)) {
    const before = at === 0 ? '' : low[at - 1];
    const after = low[at + t.length] || '';
    if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) return true;
  }
  return false;
}

function formErrors(text, kind, vocab, add) {
  if (/[\r\n]/.test(text)) add('F1', 'one line only');
  if (/[^\x20-\x7E\r\n]/.test(text)) add('F1', 'plain ASCII characters only (no hidden or special characters)');
  if (text.includes(' | ') || text.includes('`')) add('F1', 'the text may not contain " | " or a backtick');
  let action = text;
  if (kind === 'lesson' || kind === 'taste') {
    const isLesson = kind === 'lesson';
    const words = isLesson ? vocab.phases : vocab.tasteAxes;
    const match = (isLesson ? /^\[([a-z-]+)\] when (.+?), do (.+)$/ : /^\[([a-z-]+)\] when (.+?), prefer (.+)$/).exec(text);
    if (!match) add('F1', isLesson ? `form: [phase] when X, do Y (example: "[build] when a test is reopened, do change it before the next task start"). Phases: ${words.join(' ')}. Nothing was stored: queue it again in this form` : `form: [axis] when X, prefer Y. Axes: ${words.join(' ')}. Nothing was stored: queue it again in this form`);
    else if (!words.includes(match[1])) add('F1', `unknown ${isLesson ? 'phase' : 'axis'} "${match[1]}". ${isLesson ? 'Phases' : 'Axes'}: ${words.join(' ')}`);
    else action = match[3];
  }
  const limit = kind === 'lesson' ? lessons.MAX_TEXT : lessons.MAX_SHORT;
  if (text.length > limit) add('F2', `too long: ${text.length} characters, limit ${limit}`);
  return action;
}

function wordingErrors(text, action, add) {
  const low = text.toLowerCase();
  for (const phrase of VAGUE) {
    if (new RegExp('\\b' + escapeRe(phrase) + '\\b').test(low)) add('F3', `vague phrase "${phrase}": name one trigger and one action`);
  }
  const act = action.toLowerCase();
  for (const word of WEAKEN) {
    if (new RegExp('(^|[^a-z])' + escapeRe(word) + '(s|d|ed|ing|es|ped|ping)?([^a-z]|$)').test(act)) add('W1', `the action may not weaken a check (word "${word}")`);
  }
  for (const word of FORGE_WORDS) if (low.includes(word)) add('W2', `a lesson may not name "${word}"`);
}

function hasEmail(text) {
  return /\b[\w.+-]+@[\w-]+\.[\w.]+\b/.test(text);
}

function addressErrors(text, add) {
  for (const m of text.matchAll(/\bhttps?:\/\/\S+|\bwww\.\S+/g)) add('P2', `URL "${m[0]}"`);
  if (hasEmail(text)) add('P2', 'e-mail address');
  for (const m of text.matchAll(/\b\d{1,3}(\.\d{1,3}){3}\b/g)) add('P2', `IP address "${m[0]}"`);
  for (const m of text.matchAll(/\b[a-z0-9-]+(\.[a-z0-9-]+)*\.(local|corp|internal|lan|com|net|org|io|dev|cloud)\b/gi)) {
    if (!TECH_NAMES.has(m[0].toLowerCase())) add('P2', `host name "${m[0]}"`);
  }
}

function privateErrors(text, kind, terms, add) {
  if (kind === 'fact') {
    if (/(^|[\s"'(])(~[/\\]|\/Users\/|\/home\/|[A-Za-z]:\\)/.test(text)) add('P1', 'home or absolute path');
    return;
  }
  if (/(^|[\s"'(])(~[/\\]|\/Users\/|\/home\/|\/var\/|\/opt\/|\/etc\/|[A-Za-z]:\\)/.test(text)) add('P1', 'absolute path');
  for (const m of text.matchAll(/(^|[\s"'(])((?:[\w.-]+[/\\]){1,}[\w.-]+\.[A-Za-z0-9]{1,6})(?=$|[\s"'),;])/g)) {
    add('P1', `file path "${m[2]}" (a path makes this a project fact)`);
  }
  for (const m of text.matchAll(/\b[A-Z][A-Z0-9]{1,9}-\d+\b/g)) {
    if (!TICKET_ALLOW.test(m[0])) add('P3', `ticket key or document ID "${m[0]}"`);
  }
  for (const m of text.matchAll(/(?:[$€£]\s?\d)|(?:\b\d[\d.,]*\s?(?:EUR|USD|GBP|UAH|PLN|CHF)\b)/g)) add('P6', `money value "${m[0]}" (business data)`);
  const low = text.toLowerCase();
  for (const term of cleanTerms(terms)) if (holdsTerm(low, term)) add('P4', `project term "${term}"`);
}

function scannerHit(text) {
  try {
    const scan = require('./secretscan');
    return typeof scan.scanText === 'function' && scan.scanText(text).length > 0;
  } catch (err) {
    return false;
  }
}

function looksSecret(text) {
  if (SECRETS.some((re) => re.test(text))) return true;
  for (const m of text.matchAll(LONG_TOKEN)) {
    if (/[0-9]/.test(m[0]) && /[A-Za-z]/.test(m[0])) return true;
  }
  return scannerHit(text);
}

/**
 * Lint of a lesson text: [{ rule, msg }], empty when the text is fine.
 * kind: lesson, taste, fact, or what (incident text: only an e-mail and a secret are refused). options.terms: private terms of the repo.
 */
function lint(text, kind, options) {
  const errors = [];
  const add = (rule, msg) => errors.push({ rule, msg });
  const t = String(text === undefined || text === null ? '' : text);
  if (kind === 'what') {
    if (hasEmail(t)) add('P2', 'e-mail address');
    if (looksSecret(t)) add('P5', 'looks like a secret');
    return errors;
  }
  if (kind !== 'lesson' && kind !== 'taste' && kind !== 'fact') throw Object.assign(new Error(`unknown lint kind "${kind}"`), { code: 'EKIND' });
  const vocab = causes.load();
  const action = formErrors(t, kind, vocab, add);
  wordingErrors(t, action, add);
  privateErrors(t, kind, options && options.terms, add);
  addressErrors(t, add);
  if (looksSecret(t)) add('P5', 'looks like a secret');
  return errors;
}

/** The extra line for a lesson that names a path or a project term, or null. */
function hint(errors, kind) {
  return kind === 'lesson' && (errors || []).some((e) => e.rule === 'P1' || e.rule === 'P4') ? FACT_HINT : null;
}

function wordsOf(text) {
  return ' ' + String(text).toLowerCase().replace(/[^a-z0-9#.+]+/g, ' ').replace(/\.+(?= |$)/g, '').trim() + ' ';
}

/** The stack tags that the words of a text name, in the order of causes.json. */
function stackWordsIn(text, vocab) {
  const v = vocab || causes.load();
  const low = wordsOf(text);
  const out = [];
  for (const word of Object.keys(v.stackWords)) {
    if (low.includes(' ' + word + ' ') && !out.includes(v.stackWords[word])) out.push(v.stackWords[word]);
  }
  return out;
}

function firstStackWord(text, vocab) {
  const low = wordsOf(text);
  return Object.keys(vocab.stackWords).find((word) => low.includes(' ' + word + ' ')) || null;
}

function kindOf(obj) {
  if (obj.kind) return obj.kind;
  const id = String(obj.id || '');
  if (id.startsWith('T-')) return 'taste';
  return id.startsWith('F-') ? 'fact' : 'lesson';
}

function triggerError(trigger) {
  const match = /^(bash|path):(.+)$/.exec(String(trigger));
  if (!match) return 'trigger form: bash:<text> or path:<glob>';
  if (match[1] === 'bash' && (match[2].length < 4 || match[2].length > 60 || /[^\x20-\x7E]/.test(match[2]))) return 'a bash trigger has 4 to 60 plain characters';
  if (match[1] === 'path' && !/^(\*\*\/|\*\.)/.test(match[2])) return 'a path trigger starts with **/ or *. (no project folders)';
  return null;
}

function has(value) {
  return value !== undefined && value !== null && String(value) !== '';
}

/** Lint of the tags of a record: [{ rule, msg }]. M1 stack or scope, M2 role, M3 cause, M4 trigger, M5 a stack word with the tag "all". */
function lintMeta(obj) {
  const o = obj || {};
  const vocab = causes.load();
  const errors = [];
  const add = (rule, msg) => errors.push({ rule, msg });
  const isLesson = !['taste', 'fact'].includes(kindOf(o));
  if (isLesson || has(o.stack)) {
    for (const tag of String(has(o.stack) ? o.stack : '').split(',')) {
      if (!causes.normStack(tag, vocab)) add('M1', `unknown stack tag "${tag}". Tags: ${Object.keys(vocab.stacks).join(' ')}`);
    }
  }
  if (has(o.scope) && !vocab.tasteScopes.includes(o.scope)) add('M1', `unknown scope "${o.scope}". Scopes: ${vocab.tasteScopes.join(' ')}`);
  if (isLesson || has(o.role)) {
    for (const role of String(has(o.role) ? o.role : '').split(',')) {
      if (!vocab.roles.includes(role)) add('M2', `unknown role "${role}". Roles: ${vocab.roles.join(' ')}`);
    }
  }
  if ((isLesson || has(o.cause)) && o.cause !== 'none' && !causes.cause(o.cause, vocab)) add('M3', `unknown cause "${has(o.cause) ? o.cause : ''}"`);
  if (o.trigger !== undefined) {
    const problem = triggerError(o.trigger);
    if (problem) add('M4', problem);
  }
  if (isLesson && has(o.text) && String(has(o.stack) ? o.stack : 'all').split(',').includes('all')) {
    const word = firstStackWord(o.text, vocab);
    if (word) add('M5', `the text names "${word}": add the stack tag ${vocab.stackWords[word]}`);
  }
  return errors;
}

/** A copy of the record with the tags filled: stack from the stack words of the text (else "all"), aliases replaced, role "main", cause "none". */
function fillTags(obj) {
  const vocab = causes.load();
  const out = Object.assign({}, obj);
  if (['taste', 'fact'].includes(kindOf(out))) return out;
  const given = String(has(out.stack) ? out.stack : '').split(',').map((x) => x.trim()).filter(Boolean);
  const tags = [];
  for (const tag of given) {
    const known = causes.normStack(tag, vocab) || tag;
    if (known !== 'all' && !tags.includes(known)) tags.push(known);
  }
  if (tags.length === 0) tags.push(...stackWordsIn(out.text || '', vocab));
  out.stack = tags.length > 0 ? tags.join(',') : 'all';
  out.role = has(out.role) ? String(out.role).split(',').map((x) => x.trim()).filter(Boolean).join(',') : 'main';
  if (!has(out.cause)) out.cause = 'none';
  return out;
}

function readSmall(file) {
  try {
    if (fs.statSync(file).size > MAX_READ) return '';
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    return '';
  }
}

function dirNames(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    return [];
  }
}

function nameParts(name) {
  const parts = [name];
  const pieces = name.split('.');
  if (pieces.length > 1) {
    parts.push(pieces.slice(0, 2).join('.'));
    parts.push(...pieces);
  }
  return parts;
}

function remoteTerms(configText) {
  const out = [];
  for (const m of configText.matchAll(/^\s*url\s*=\s*(\S+)\s*$/gm)) {
    const pieces = m[1].replace(/\.git$/i, '').split(/[/:]/).filter(Boolean);
    out.push(...pieces.slice(-2));
  }
  return out;
}

function projectNames(dir, depth) {
  const out = [];
  for (const entry of dirNames(dir).slice(0, MAX_ENTRIES)) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    if (entry.isFile() && PROJECT_FILE.test(entry.name)) out.push(...nameParts(entry.name.replace(PROJECT_FILE, '')));
    else if (entry.isDirectory() && depth > 0) out.push(...projectNames(path.join(dir, entry.name), depth - 1));
  }
  return out;
}

function folderTerms(top) {
  const out = [];
  for (const entry of dirNames(top)) {
    if (!entry.name.startsWith('.') && entry.isDirectory()) out.push(...nameParts(entry.name));
  }
  return out.concat(projectNames(top, 2));
}

function packageTerms(top) {
  try {
    const name = JSON.parse(readSmall(path.join(top, 'package.json')).replace(/^\uFEFF/, '')).name;
    return typeof name === 'string' ? name.replace(/^@/, '').split('/') : [];
  } catch (err) {
    return [];
  }
}

function glossaryTerms(text) {
  const out = [];
  for (const m of text.matchAll(/\*\*([^*\r\n]{2,60})\*\*/g)) out.push(m[1].trim());
  for (const line of text.split(/\r?\n/)) {
    const cell = /^\s*\|\s*([^|]+?)\s*\|/.exec(line);
    if (cell && !/^[-: ]+$/.test(cell[1]) && !/^(term|name|word|id)$/i.test(cell[1])) out.push(cell[1].replace(/[*`]/g, '').trim());
  }
  return out;
}

function collectTerms(ctx) {
  const repo = ctx.repo;
  const control = ctx.feature ? ctx.feature.control : null;
  const terms = [path.basename(repo.top)];
  terms.push(...remoteTerms(readSmall(path.join(repo.commonDir, 'config'))));
  const branch = ctx.branch || (repo.head && repo.head.branch) || '';
  terms.push(...String(branch).split('/'));
  if (ctx.feature && ctx.feature.name) terms.push(ctx.feature.name);
  terms.push(...folderTerms(repo.top), ...packageTerms(repo.top));
  const domainRel = (control && control.domainPath) || 'docs/domain.md';
  terms.push(...glossaryTerms(readSmall(path.join(repo.top, ...String(domainRel).split('/')))));
  return terms;
}

/**
 * The private terms of the repo, as names only: repo folder, remote owner and name, branch parts, feature name,
 * top-level folders, project and solution files, the package name, the bold and first-column terms of the domain document.
 * Empty without a repo. Reads files; starts no process. Never throws.
 */
function privateTerms(ctx) {
  if (!ctx || !ctx.repo || !ctx.repo.top) return [];
  try {
    return cleanTerms(collectTerms(ctx)).slice(0, MAX_TERMS);
  } catch (err) {
    return [];
  }
}

module.exports = { lint, lintMeta, fillTags, privateTerms, cleanTerms, hint, stackWordsIn, FACT_HINT, VAGUE, WEAKEN };
