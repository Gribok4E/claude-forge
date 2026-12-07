'use strict';
const fs = require('node:fs');
const path = require('node:path');

const FILE = path.join('rules', 'causes.json');
const DEFAULT_ROOT = path.resolve(__dirname, '..', '..');
const SORTS = ['lesson', 'fact', 'one-off', 'taste'];
const LISTS = ['kinds', 'phases', 'roles', 'taste_axes', 'taste_scopes'];
const ANY = '*';
const HOLDS = '~';
const STARTS = '^';
const cache = new Map();

function fail(message) {
  const err = new Error('causes.json: ' + message);
  err.code = 'ECAUSES';
  return err;
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function checkLists(raw) {
  for (const name of LISTS) {
    const list = raw[name];
    if (!Array.isArray(list) || list.length === 0 || list.some((x) => typeof x !== 'string' || x === '')) throw fail(`"${name}" must be a list of words`);
    if (new Set(list).size !== list.length) throw fail(`"${name}" holds a word twice`);
  }
}

function checkStacks(raw) {
  if (!isObject(raw.stacks) || !Array.isArray(raw.stacks.all)) throw fail('"stacks" must be an object with the tag "all"');
  const seen = new Map();
  for (const tag of Object.keys(raw.stacks)) {
    const aliases = raw.stacks[tag];
    if (!Array.isArray(aliases)) throw fail(`stack "${tag}" needs a list of aliases`);
    for (const name of [tag].concat(aliases)) {
      if (typeof name !== 'string' || name === '' || name !== name.toLowerCase()) throw fail(`stack name "${name}" must be lower case text`);
      if (seen.has(name)) throw fail(`stack name "${name}" points to "${seen.get(name)}" and to "${tag}"`);
      seen.set(name, tag);
    }
  }
  if (!isObject(raw.stack_words)) throw fail('"stack_words" must be an object');
  for (const word of Object.keys(raw.stack_words)) {
    if (!Object.prototype.hasOwnProperty.call(raw.stacks, raw.stack_words[word])) throw fail(`stack word "${word}" names the unknown tag "${raw.stack_words[word]}"`);
  }
}

function checkCauses(raw) {
  if (!Array.isArray(raw.causes) || raw.causes.length === 0) throw fail('"causes" must be a list');
  const codes = new Set();
  for (const c of raw.causes) {
    if (!isObject(c) || typeof c.code !== 'string' || !/^[a-z][a-z-]*(\.[a-z][a-z-]*)?$/.test(c.code)) throw fail('a cause needs a code like "test.weak"');
    if (codes.has(c.code)) throw fail(`cause "${c.code}" is listed twice`);
    codes.add(c.code);
    if (typeof c.means !== 'string' || c.means === '') throw fail(`cause "${c.code}" needs "means"`);
    if (!raw.phases.includes(c.phase)) throw fail(`cause "${c.code}" names the unknown phase "${c.phase}"`);
    if (!SORTS.includes(c.sort)) throw fail(`cause "${c.code}" names the unknown sort "${c.sort}"`);
  }
  return codes;
}

function checkMachine(raw, codes) {
  if (!Array.isArray(raw.machine)) throw fail('"machine" must be a list');
  const names = new Set();
  for (const r of raw.machine) {
    if (!isObject(r) || typeof r.rule !== 'string' || r.rule === '') throw fail('a machine rule needs a name');
    if (names.has(r.rule)) throw fail(`machine rule "${r.rule}" is listed twice`);
    names.add(r.rule);
    if (!isObject(r.match) || typeof r.match.type !== 'string' || r.match.type === '') throw fail(`machine rule "${r.rule}" needs match.type`);
    if (!codes.has(r.cause)) throw fail(`machine rule "${r.rule}" names the unknown cause "${r.cause}"`);
    if (!raw.kinds.includes(r.kind)) throw fail(`machine rule "${r.rule}" names the unknown kind "${r.kind}"`);
    if (!Array.isArray(r.key) || r.key.some((k) => typeof k !== 'string')) throw fail(`machine rule "${r.rule}" needs a key list`);
  }
}

function validate(raw) {
  if (!isObject(raw)) throw fail('the file must hold one object');
  checkLists(raw);
  checkStacks(raw);
  checkMachine(raw, checkCauses(raw));
  return {
    causes: raw.causes,
    machine: raw.machine,
    kinds: raw.kinds,
    phases: raw.phases,
    roles: raw.roles,
    stacks: raw.stacks,
    stackWords: raw.stack_words,
    tasteAxes: raw.taste_axes,
    tasteScopes: raw.taste_scopes,
    sorts: SORTS,
  };
}

/** The vocabulary of rules/causes.json: { causes, machine, kinds, phases, roles, stacks, stackWords, tasteAxes, tasteScopes, sorts }. Throws ECAUSES. */
function load(pluginRoot) {
  const root = path.resolve(pluginRoot || DEFAULT_ROOT);
  if (cache.has(root)) return cache.get(root);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(root, FILE), 'utf8').replace(/^\uFEFF/, ''));
  } catch (cause) {
    throw fail(cause.code === 'ENOENT' ? 'the file is missing' : 'the file is not valid JSON');
  }
  const vocab = validate(raw);
  cache.set(root, vocab);
  return vocab;
}

/** The cause record of a code, or null. */
function cause(code, vocab) {
  return (vocab || load()).causes.find((c) => c.code === code) || null;
}

/** The canonical stack tag of a tag or an alias ("c#" -> "dotnet"), or null. */
function normStack(tag, vocab) {
  const stacks = (vocab || load()).stacks;
  const name = String(tag === undefined || tag === null ? '' : tag).toLowerCase().trim();
  if (name === '') return null;
  if (Object.prototype.hasOwnProperty.call(stacks, name)) return name;
  for (const key of Object.keys(stacks)) if (stacks[key].includes(name)) return key;
  return null;
}

/** Canonical tags of a comma list or an array. Unknown tags are left out. */
function normStacks(list, vocab) {
  const items = Array.isArray(list) ? list : String(list === undefined || list === null ? '' : list).split(',');
  const out = [];
  for (const item of items) {
    const tag = normStack(item, vocab);
    if (tag && !out.includes(tag)) out.push(tag);
  }
  return out;
}

/** The value of a field of a ledger event: "type" from the event, other fields from event.data first. */
function field(event, name) {
  if (!event) return undefined;
  if (name === 'type') return event.type;
  const data = event.data;
  if (data && typeof data === 'object' && data[name] !== undefined) return data[name];
  return event[name];
}

function fits(want, got) {
  if (want === ANY) return got !== undefined && got !== null && got !== '';
  if (typeof want === 'string' && want.startsWith('>=')) return typeof got === 'number' && got >= Number(want.slice(2));
  if (typeof want === 'string' && want.startsWith(HOLDS)) return typeof got === 'string' && got.includes(want.slice(1));
  if (typeof want === 'string' && want.startsWith(STARTS)) return typeof got === 'string' && got.startsWith(want.slice(1));
  if (Array.isArray(want)) return want.some((one) => !Array.isArray(one) && fits(one, got));
  return got === want;
}

/** True when every field of rule.match fits the event. Forms: a value, ">=n", "*" (any value that is not empty), "~text" (the text is in the value), "^text" (the value starts with the text), a list of these forms. */
function matchRule(rule, event) {
  if (!rule || !isObject(rule.match) || !event) return false;
  return Object.keys(rule.match).every((name) => fits(rule.match[name], field(event, name)));
}

/** The first machine rule that fits the event, or null. */
function findRule(event, vocab) {
  return (vocab || load()).machine.find((rule) => matchRule(rule, event)) || null;
}

module.exports = { load, validate, cause, normStack, normStacks, field, matchRule, findRule, SORTS, FILE };
