'use strict';
const fs = require('node:fs');
const path = require('node:path');

const COUNT = 32;
const TIERS = ['S', 'M', 'L'];
const MODES = ['yes', 'touched', 'report'];
const WHEN = /^(gates|task|commit|milestone|finish|after-finish|attack-run|spec|design|plan|(first|change|milestone):[a-z0-9-]+)$/;
const EVENT = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/;
const NEEDS = ['ok', 'any'];
const BINDS = ['tree', 'spec', 'protected', 'none'];
const RULES = ['weakened-covered', 'each-gate'];
const MISSING = ['open', 'not-verified'];
const ORDER = ['open', 'stale', 'not-verified', 'proven'];

function fail(message) {
  return Object.assign(new Error('donelist: ' + message), { code: 'EDONELIST' });
}

function isList(value, test) {
  return Array.isArray(value) && value.every(test);
}

function isPlain(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkTier(item, name, value, conditions) {
  const where = `item ${item.key}: tier ${name}`;
  if (typeof value === 'string') {
    if (value !== 'no' && !MODES.includes(value) && !conditions.includes(value)) throw fail(`${where} has the unknown value "${value}"`);
    return;
  }
  if (!isPlain(value) || !MODES.includes(value.mode)) throw fail(`${where} needs a mode: ${MODES.join(', ')}`);
  if (value.if !== undefined && !isList(value.if, (key) => conditions.includes(key))) throw fail(`${where} has an unknown condition`);
  if (value.when !== undefined && !isList(value.when, (token) => WHEN.test(token))) throw fail(`${where} has an unknown "when"`);
}

function checkProof(item, part, conditions) {
  const where = `item ${item.key}: proof`;
  if (!isPlain(part) || typeof part.event !== 'string' || !EVENT.test(part.event)) throw fail(`${where} needs an event type`);
  if (part.need !== undefined && !NEEDS.includes(part.need)) throw fail(`${where} ${part.event} has an unknown "need"`);
  if (part.bind !== undefined && !BINDS.includes(part.bind)) throw fail(`${where} ${part.event} has an unknown "bind"`);
  if (part.missing !== undefined && !MISSING.includes(part.missing)) throw fail(`${where} ${part.event} has an unknown "missing"`);
  if (part.rule !== undefined && !RULES.includes(part.rule)) throw fail(`${where} ${part.event} has an unknown "rule"`);
  if (part.tiers !== undefined && !isList(part.tiers, (tier) => TIERS.includes(tier))) throw fail(`${where} ${part.event} has an unknown tier`);
  if (part.when !== undefined && !isList(part.when, (token) => WHEN.test(token))) throw fail(`${where} ${part.event} has an unknown "when"`);
  if (part.if !== undefined && !isList(part.if, (key) => conditions.includes(key))) throw fail(`${where} ${part.event} has an unknown condition`);
  if (part.stage !== undefined && !isStage(part.stage)) throw fail(`${where} ${part.event} has a bad stage`);
  if (part.has !== undefined && !isList(part.has, (name) => typeof name === 'string' && name !== '')) throw fail(`${where} ${part.event}: "has" must be a list of field names`);
  for (const name of ['where', 'expect']) {
    if (part[name] !== undefined && !isPlain(part[name])) throw fail(`${where} ${part.event}: "${name}" must be an object`);
  }
}

function isStage(value) {
  return Number.isInteger(value) && value >= 1 && value <= 4;
}

function checkItem(item, index, data) {
  if (!isPlain(item)) throw fail(`item ${index + 1} is not an object`);
  if (item.id !== index + 1) throw fail(`item ${index + 1} has the id ${item.id}`);
  if (typeof item.key !== 'string' || !/^[a-z][a-z0-9-]*$/.test(item.key)) throw fail(`item ${item.id} has no valid key`);
  if (typeof item.title !== 'string' || item.title.trim() === '') throw fail(`item ${item.key} has no title`);
  if (typeof item.mechanical !== 'boolean') throw fail(`item ${item.key}: "mechanical" must be true or false`);
  if (!isPlain(item.tiers)) throw fail(`item ${item.key} has no tiers`);
  for (const tier of TIERS) {
    if (item.tiers[tier] === undefined) throw fail(`item ${item.key} has no value for tier ${tier}`);
  }
  for (const name of Object.keys(item.tiers)) {
    if (!TIERS.includes(name) && name !== 'quick') throw fail(`item ${item.key} has the unknown tier ${name}`);
    checkTier(item, name, item.tiers[name], data.conditions);
  }
  if (!isList(item.when, (token) => WHEN.test(token)) || item.when.length === 0) throw fail(`item ${item.key} has an unknown "when"`);
  if (!Array.isArray(item.proof) || item.proof.length === 0) throw fail(`item ${item.key} has no proof`);
  for (const part of item.proof) checkProof(item, part, data.conditions);
  if (!isList(item.skipWhen, (key) => data.conditions.includes(key))) throw fail(`item ${item.key}: "skipWhen" has an unknown key`);
  if (!isList(item.notVerifiedWhen, (key) => data.notVerifiedKeys.includes(key))) throw fail(`item ${item.key}: "notVerifiedWhen" has an unknown key`);
  if (!isStage(item.stage)) throw fail(`item ${item.key} has a bad stage`);
}

/** The definition-of-done list: load(pluginRoot) -> [item]. Throws EDONELIST when rules/done.json breaks the schema. */
function load(pluginRoot) {
  const file = path.join(pluginRoot, 'rules', 'done.json');
  let data = null;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (cause) {
    throw fail('rules/done.json cannot be read: ' + (cause.code || 'it is not JSON'));
  }
  const isText = (value) => typeof value === 'string';
  if (!isPlain(data) || !isList(data.conditions, isText) || !isList(data.notVerifiedKeys, isText) || !Array.isArray(data.items)) {
    throw fail('rules/done.json needs "conditions", "notVerifiedKeys" and "items"');
  }
  if (data.items.length !== COUNT) throw fail(`rules/done.json has ${data.items.length} items, not ${COUNT}`);
  const keys = new Set();
  data.items.forEach((item, index) => {
    checkItem(item, index, data);
    if (keys.has(item.key)) throw fail(`the key ${item.key} is used twice`);
    keys.add(item.key);
  });
  return data.items;
}

function holds(facts, key) {
  return !facts || facts[key] !== false;
}

function gateMatches(tokens, gate, facts) {
  if (gate === undefined || gate === null) return true;
  const name = String(gate).toLowerCase();
  const due = facts && Array.isArray(facts.due) ? facts.due : [];
  const codeGate = name === 'finish' || name === 'milestone' || /^m\d+$/.test(name);
  if (codeGate && tokens.some((token) => due.includes(token))) return true;
  if (name === 'finish') return tokens.includes('finish');
  if (codeGate) return tokens.includes('milestone');
  return tokens.includes('gates') || tokens.includes(name);
}

function tierRule(item, tier) {
  const value = item.tiers[tier] === undefined ? 'no' : item.tiers[tier];
  if (isPlain(value)) return { mode: value.mode, conditions: value.if || [], when: value.when || item.when };
  if (value === 'no') return null;
  if (MODES.includes(value)) return { mode: value, conditions: [], when: item.when };
  return { mode: 'yes', conditions: [value], when: item.when };
}

/**
 * The items that apply: itemsFor(list, { tier, depth, facts, gate }) -> [{ item, mode }]. mode: 'yes', 'touched' or 'report'.
 * facts holds the condition keys as booleans; a missing fact keeps the item. gate: a gate name, 'milestone', or nothing for all.
 * An item with "first:", "change:" or "milestone:<what>" joins a milestone or finish gate only when facts.due names that word.
 */
function itemsFor(list, options) {
  const opts = options || {};
  if (!TIERS.includes(opts.tier) && opts.tier !== 'quick') throw fail(`unknown tier "${opts.tier}"`);
  const out = [];
  for (const item of list) {
    const rule = tierRule(item, opts.tier);
    if (!rule) continue;
    if (!rule.conditions.every((key) => holds(opts.facts, key))) continue;
    if ((item.skipWhen || []).some((key) => opts.facts && opts.facts[key] === true)) continue;
    if (!gateMatches(rule.when, opts.gate, opts.facts)) continue;
    out.push({ item, mode: rule.mode });
  }
  return out;
}

function dataOf(event) {
  return isPlain(event.data) ? event.data : event;
}

function notRun(data) {
  return data.mode === 'none' || data.result === 'skipped' || data.notVerified === true;
}

function latest(events, type, where, has, skip) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i].type !== type) continue;
    const data = dataOf(events[i]);
    if (data.source === 'manual' || (skip && skip(data))) continue;
    if ((has || []).some((key) => data[key] === undefined || data[key] === null)) continue;
    if (Object.keys(where || {}).every((key) => data[key] === where[key])) return data;
  }
  return null;
}

function specHash(hashes) {
  if (!isPlain(hashes)) return null;
  if (typeof hashes.spec === 'string') return hashes.spec;
  const key = Object.keys(hashes).find((name) => /(^|[\\/])spec\.md$/i.test(name));
  return key ? hashes[key] : null;
}

function weakenedCovered(events) {
  const check = latest(events, 'diffcheck.run');
  const keys = check && Array.isArray(check.weakenedKeys) ? check.weakenedKeys : [];
  const covered = new Set();
  for (const event of events) {
    if (event.type !== 'gate.approved') continue;
    const list = dataOf(event).weakenedKeys;
    if (Array.isArray(list)) list.forEach((key) => covered.add(key));
  }
  const missing = keys.filter((key) => !covered.has(key));
  if (missing.length === 0) return { state: 'proven', reason: null };
  return { state: 'open', reason: 'weakened without an approval: ' + missing.join(', ') };
}

function eachGate(events, opts) {
  const approved = Array.isArray(opts.approvedGates)
    ? opts.approvedGates
    : events.filter((event) => event.type === 'gate.approved').map((event) => dataOf(event).gate);
  if (!Array.isArray(opts.gates)) {
    return approved.length > 0 ? { state: 'proven', reason: null } : { state: 'open', reason: 'no gate is approved' };
  }
  const missing = opts.gates.filter((gate) => !approved.includes(gate));
  if (missing.length === 0) return { state: 'proven', reason: null };
  return { state: 'open', reason: missing.map((gate) => `gate ${gate} is not approved`).join('; ') };
}

function bound(part, data, opts) {
  const bind = part.bind || 'tree';
  if (bind === 'none') return null;
  if (bind === 'tree') {
    return typeof opts.tree === 'string' && opts.tree !== '' && data.tree === opts.tree ? null : `${part.event} is for another code tree`;
  }
  if (bind === 'spec') {
    const hash = specHash(opts.approvedHashes);
    return hash !== null && data.specHash === hash ? null : `${part.event} is for another text of spec.md`;
  }
  const hash = opts.protectedHash;
  return typeof hash === 'string' && hash !== '' && data.protectedHash === hash ? null : `${part.event} is for other protected files`;
}

function partState(item, part, events, opts) {
  const stage = part.stage || item.stage;
  if (typeof opts.stage === 'number' && stage > opts.stage) return { state: 'not-verified', reason: `not verified (forge stage ${stage})` };
  if (part.rule === 'weakened-covered') return weakenedCovered(events);
  if (part.rule === 'each-gate') return eachGate(events, opts);
  const filters = Object.keys(part.where || {}).map((key) => `${key} ${part.where[key]}`).concat((part.has || []).map((key) => `a value for ${key}`));
  const scope = filters.length > 0 ? ' with ' + filters.join(', ') : '';
  const found = latest(events, part.event, part.where, part.has);
  const measured = found && notRun(found) && typeof found.tree === 'string'
    ? latest(events, part.event, part.where, part.has, (item) => notRun(item) || item.tree !== found.tree)
    : null;
  const data = measured || found;
  if (!data && part.missing === 'not-verified') return { state: 'not-verified', reason: `no ${part.event}${scope}: the check did not measure` };
  if (!data) return { state: 'open', reason: `no ${part.event}${scope}` };
  if (notRun(data)) {
    return { state: 'not-verified', reason: `${part.event} did not run the check` };
  }
  if ((part.need || 'ok') === 'ok' && data.ok !== true) return { state: 'open', reason: `${part.event}${scope} is red` };
  const wrong = Object.keys(part.expect || {}).find((key) => data[key] !== part.expect[key]);
  if (wrong) return { state: 'open', reason: `${part.event}: ${wrong} is not ${part.expect[wrong]}` };
  const staleReason = bound(part, data, opts);
  return staleReason ? { state: 'stale', reason: staleReason } : { state: 'proven', reason: null };
}

function applies(part, opts) {
  if (part.tiers && opts.tier && !part.tiers.includes(opts.tier)) return false;
  if (part.if && !part.if.every((key) => holds(opts.facts, key))) return false;
  return !part.when || gateMatches(part.when, opts.gate, opts.facts);
}

/**
 * proofDetail(item, events, options) -> { state, parts: [{ event, state, reason }] }. events: oldest first, as store.events gives them.
 * options: { tree, approvedHashes } and, when known, { tier, gate, facts, stage, gates, approvedGates, protectedHash }.
 * stage is the built stage of forge: a proof of a later stage is "not verified". The worst part gives the state.
 * A proof part with "missing": "not-verified" is "not verified" while its event does not exist (the check writes no event when it cannot measure).
 * A proof part with "has": [field] reads the latest event that holds a value for each field.
 * @remarks An event with source 'manual' is never proof. A skipped event never hides an older measured event of the same code tree.
 */
function proofDetail(item, events, options) {
  const opts = options || {};
  const list = Array.isArray(events) ? events : [];
  const parts = (item.proof || []).filter((part) => applies(part, opts)).map((part) => Object.assign({ event: part.event }, partState(item, part, list, opts)));
  const flagged = (item.notVerifiedWhen || []).filter((key) => opts.facts && opts.facts[key] === true);
  for (const key of flagged) parts.push({ event: null, state: 'not-verified', reason: 'not verified: ' + key });
  if (parts.length === 0) parts.push({ event: null, state: 'not-verified', reason: 'no proof applies here' });
  const state = ORDER.find((name) => parts.some((part) => part.state === name));
  return { state, parts };
}

/** proofState(item, events, { tree, approvedHashes }) -> 'proven' | 'open' | 'stale' | 'not-verified'. See proofDetail for the options. */
function proofState(item, events, options) {
  return proofDetail(item, events, options).state;
}

module.exports = { load, itemsFor, proofState, proofDetail };
