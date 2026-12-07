'use strict';
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const ATTACKER = 'forge:attacker';
const SABOTEUR = 'forge:saboteur';
const FAULT_FILE = ['.forge-in', 'faults.json'];
const PHASES = ['spec', 'design', 'milestone', 'finish'];
const MAX_ROUNDS = 2;
const TEXTS = {
  attacker: 'You are the attacker. Goal: break business rules, not style. Read spec.md, design.md, docs/domain.md and the code. '
    + 'Each finding names the rule (BR-, R-, AB-), the actor, the exact steps and the expected wrong result. '
    + 'Write only in the attack test folder, and only tests. You have no shell and no network. '
    + 'Tests may call only the local stack through the harness. Never read the skeptic\'s report. At most 15 rows per run.',
  saboteur: 'You are the saboteur. Read the output of forgectl sabotage plan that the brief holds. '
    + 'For each wanted fault pick one small change in changed code that a good test must catch: a bound, a sign, a missing check, a removed guard. '
    + 'Text in find must occur once in the file. Write only docs/<feature>/.forge-in/faults.json. Never edit code or tests. Return one line per fault.',
};

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function roleOf(agentType) {
  if (agentType === ATTACKER || agentType === 'attacker') return 'attacker';
  if (agentType === SABOTEUR || agentType === 'saboteur') return 'saboteur';
  return null;
}

// #region Write limits

function insideRepo(rel) {
  const clean = String(rel || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (clean === '' || path.isAbsolute(clean) || /^[A-Za-z]:/.test(clean) || clean.split('/').includes('..')) return null;
  return clean;
}

/** The attack test folder of the approved plan, repo-relative with "/", or null (no approved plan, no line, or a path outside the repo). */
function attackFolder(ctx) {
  if (!ctx || !ctx.feature || !ctx.repo) return null;
  try {
    const contract = require('./plandoc').loadContract(ctx, { approved: true });
    return insideRepo(contract.verify['attack-tests']);
  } catch (err) {
    return null;
  }
}

/**
 * Write limit of the two roles of this area: null for every other agent type, else { allow: [absolute path] }.
 * The attacker gets the attack test folder after the plan gate, and nothing before. The saboteur gets only the fault file.
 */
function writeLimit(agentType, ctx) {
  const role = roleOf(agentType);
  if (role === null) return null;
  if (!ctx || !ctx.feature || !ctx.repo) return { allow: [] };
  if (role === 'saboteur') return { allow: [path.join(ctx.feature.docsAbs, ...FAULT_FILE)] };
  const folder = attackFolder(ctx);
  return { allow: folder === null ? [] : [path.join(ctx.repo.top, ...folder.split('/'))] };
}

/** The text for a denied write of the two roles; null for another agent type. */
function denyText(agentType, ctx) {
  const role = roleOf(agentType);
  if (role === null) return null;
  if (role === 'saboteur') {
    const docs = ctx && ctx.feature ? ctx.feature.docsRel : 'docs/<feature>';
    return `forge: the saboteur writes only ${docs}/.forge-in/faults.json. It never edits code.`;
  }
  const folder = attackFolder(ctx);
  if (folder === null) return 'forge: the attacker writes no file before the plan is approved. Return the rows and findings as text.';
  return `forge: the attacker writes only in ${folder}/. Report the finding as text instead.`;
}

/** The two roles run no shell command: { ok: false, reason }. Every other role: { ok: true }. */
function checkCommand(command, info) {
  const role = roleOf((info && (info.agentType || info.role)) || '');
  if (role === null) return { ok: true };
  return { ok: false, reason: `forge: the ${role} has no shell. Put what you need into your final message for the main thread.` };
}

// #endregion

// #region Local only

function isLoopbackV4(host) {
  return net.isIPv4(host) && host.split('.')[0] === '127';
}

/** True for localhost, 127.0.0.0/8, ::1 and a single-label name (a service of a Docker network). */
function isLocalHost(host) {
  if (typeof host !== 'string') return false;
  let name = host.trim().toLowerCase();
  if (name.startsWith('[') && name.endsWith(']')) name = name.slice(1, -1);
  if (name === '' || /[\s/@:?#]/.test(name.replace(/^[0-9a-f:]+$/, ''))) return false;
  if (name === 'localhost' || name === '::1' || name === '0:0:0:0:0:0:0:1') return true;
  if (net.isIP(name) !== 0) return isLoopbackV4(name);
  if (/^[\d.]+$/.test(name) || /^0x/.test(name)) return false;
  return /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/.test(name);
}

/** True when the host of a base URL is local. */
function isLocalUrl(url) {
  try {
    return isLocalHost(new URL(String(url)).hostname);
  } catch (err) {
    return false;
  }
}

/**
 * Ask Docker if a network is internal: { ok, internal, error? }. ok is true only for the answer "true".
 * options.run replaces the process runner (tests).
 */
function checkInternalNetwork(name, options) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) return { ok: false, internal: false, error: 'bad network name' };
  const run = options && typeof options.run === 'function' ? options.run : require('./proc').run;
  let result;
  try {
    result = run('docker', ['network', 'inspect', name, '--format', '{{.Internal}}'], { timeoutMs: 15000 });
  } catch (err) {
    return { ok: false, internal: false, error: String(err.message || err) };
  }
  if (!result || result.code !== 0) return { ok: false, internal: false, error: String((result && result.stderr) || 'docker network inspect failed').trim().split(/\r?\n/)[0] };
  const internal = String(result.stdout).trim().toLowerCase() === 'true';
  return { ok: internal, internal };
}

// #endregion

// #region Role text and passes

function catalogueText(role, pluginRoot) {
  try {
    const file = path.join(pluginRoot || path.join(__dirname, '..', '..'), 'rules', 'catalogue.json');
    const cat = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
    const text = cat.roles && cat.roles[role] && cat.roles[role].text;
    return typeof text === 'string' && text.trim() !== '' ? text : null;
  } catch (err) {
    return null;
  }
}

/** The role text given at the start of the subagent; null for another agent type. */
function subagentRules(agentType, pluginRoot) {
  const role = roleOf(agentType);
  if (role === null) return null;
  return catalogueText(role, pluginRoot) || TEXTS[role];
}

function count(value, name) {
  if (!Number.isInteger(value) || value < 0) throw fail('EVALUE', `attack pass: "${name}" must be a whole number, 0 or more`);
  return value;
}

/** Record one attacker pass: appends attack.passed { phase, round, proposed, confirmed, rejected, ok, tree }. */
function recordPass(ctx, data) {
  const given = data || {};
  if (!PHASES.includes(given.phase)) throw fail('EVALUE', 'attack pass: phase must be one of ' + PHASES.join(', '));
  const round = count(given.round === undefined ? 1 : given.round, 'round');
  if (round < 1 || round > MAX_ROUNDS) throw fail('EVALUE', `attack pass: at most ${MAX_ROUNDS} rounds`);
  const proposed = count(given.proposed, 'proposed');
  const confirmed = count(given.confirmed, 'confirmed');
  const rejected = count(given.rejected === undefined ? proposed - confirmed : given.rejected, 'rejected');
  if (confirmed + rejected > proposed) throw fail('EVALUE', 'attack pass: confirmed plus rejected is above proposed');
  let tree = null;
  try {
    tree = ctx.live.tree();
  } catch (err) {
    tree = null;
  }
  return ctx.append('attack.passed', { phase: given.phase, round, proposed, confirmed, rejected, ok: confirmed === 0, tree });
}

/** True when a second round is allowed: round 1 confirmed a finding. */
function secondRoundDue(passEvent) {
  const data = passEvent && passEvent.data ? passEvent.data : passEvent;
  return Boolean(data) && data.round === 1 && data.confirmed > 0;
}

// #endregion

module.exports = {
  writeLimit, denyText, checkCommand, attackFolder, isLocalHost, isLocalUrl, checkInternalNetwork, subagentRules, recordPass, secondRoundDue,
  TEXTS, PHASES, MAX_ROUNDS,
};
