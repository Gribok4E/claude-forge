'use strict';
const fs = require('node:fs');
const path = require('node:path');
const gate = require('../lib/gate');
const shellguard = require('../lib/shellguard');

const EVENT = { asked: 'guard.asked', denied: 'guard.denied', secret: 'secret.found' };
const NO_SHELL_ROLES = new Set(['attacker', 'saboteur']);
const ALLOW_TEXT = 'forge: plain forgectl call';
const MAX_SECRET_EVENTS = 5;
const MAY_WRITE = />|\b(?:tee|sed|cp|mv|apply)\b/;
const LOCK_CODES = new Set(['G-LOCKED', 'G-CHANGED', 'G-ERROR']);

function optional(name) {
  const file = path.join(__dirname, '..', 'lib', name + '.js');
  try {
    require.resolve(file);
  } catch (err) {
    return null;
  }
  return require(file);
}

function verdict(kind, text) {
  return { kind, text: text || '' };
}

function gateError(message) {
  return verdict('deny', gate.messages['G-ERROR']({ message }));
}

function commandOf(input) {
  const command = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input.command : '';
  return typeof command === 'string' ? command : '';
}

function versionOf(pluginRoot) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, '.claude-plugin', 'plugin.json'), 'utf8').replace(/^\uFEFF/, ''));
    return typeof manifest.version === 'string' ? manifest.version : '0.0.0';
  } catch (err) {
    return '0.0.0';
  }
}

function touch(h, cwd) {
  const info = {
    event: 'PreToolUse',
    session: typeof h.input.session_id === 'string' ? h.input.session_id : null,
    permission_mode: h.actor.mode,
    forge: versionOf(h.pluginRoot),
  };
  require('../lib/alive').touch(h.armed.repo || null, cwd, h.personalDir, info);
}

function sessionEnv(h) {
  const env = Object.assign({}, process.env);
  if (typeof h.input.session_id === 'string' && h.input.session_id !== '') env.CLAUDE_CODE_SESSION_ID = h.input.session_id;
  return env;
}

function ctxFor(h) {
  const { createCtx } = require('../lib/ctx');
  return createCtx({ cwd: h.armed.repo.top, origin: 'hook', command: 'pre-shell', pluginRoot: h.pluginRoot, env: sessionEnv(h), now: () => new Date(h.now) });
}

/** Append a ledger event of the guard. A failure here never changes the decision. */
function record(state, type, data) {
  try {
    const ctx = state.ctx();
    if (ctx.feature) require('../lib/store').append(ctx, type, data, { waitMs: 2000 });
  } catch (err) {
    void err;
  }
}

function guardCtx(h, rules, only, projects) {
  const repo = h.armed.repo || null;
  const cwd = h.input.cwd || process.cwd();
  const startDir = only === 'always' || (repo && require('../lib/paths').isInside(cwd, repo.commonDir)) ? cwd : null;
  return { armed: true, only, rules, commonDir: repo ? repo.commonDir : null, pluginRoot: h.pluginRoot, personalDir: h.personalDir, projects, startDir };
}

function forgeDeps(h) {
  return { pluginRoot: h.pluginRoot, personalDir: h.personalDir, check: require('../lib/armed').check };
}

/** Deny every command while the shell is inside a folder of forge, except one plain cd out of it. */
function insideForge(h, command, cwd) {
  if (!gate.isForgePath(cwd, cwd, forgeDeps(h))) return null;
  const segments = shellguard.split(command);
  const moved = segments.length === 1 && /^(?:cd|pushd)\s/i.test(segments[0]) ? shellguard.movedDirs(command, cwd) : null;
  if (moved && !moved.unknown && moved.dirs.length === 1 && !gate.isForgePath(moved.dirs[0], cwd, forgeDeps(h))) return verdict('pass');
  return verdict('deny', shellguard.messages['S-INSIDE']());
}

/** Compose project names that forge made for this feature (created.jsonl of area 07). A failure gives none. */
function ownProjects(state, load) {
  try {
    const created = load('created');
    if (!created || typeof created.list !== 'function') return [];
    return created.list(state.ctx(), { live: true })
      .filter((item) => item && item.kind === 'compose' && typeof item.ref === 'string' && !item.removed)
      .map((item) => item.ref);
  } catch (err) {
    return [];
  }
}

function allowedList(roles, role) {
  return roles.cliAllowed(role).map((name) => (roles.cliNeeds(role, name) ? `${name} ${roles.cliNeeds(role, name)}` : name)).join(', ');
}

function roleCheck(h, command, load) {
  if (!h.actor.isSubagent || !h.actor.agentType) return null;
  const roles = require('../lib/roles');
  const config = h.actor.agentType.startsWith('forge:') ? null : require('../lib/config').load(h.personalDir);
  const role = roles.roleOf(h.actor.agentType, config);
  const allowed = role ? roles.cliAllowed(role) : null;
  if (allowed === null) return null;
  const dynamic = shellguard.dynamicHead(command);
  if (dynamic) return verdict('deny', shellguard.messages['S-DYNAMIC']({ role, segment: dynamic, list: allowedList(roles, role) }));
  if (NO_SHELL_ROLES.has(role)) {
    const attack = load('attack');
    if (!attack || typeof attack.checkCommand !== 'function') return verdict('deny', shellguard.messages['S-NOSHELL']({ role }));
    const result = attack.checkCommand(command, { role, agentType: h.actor.agentType, cwd: h.input.cwd || process.cwd() });
    if (!result || result.ok !== true) return verdict('deny', String((result && result.reason) || shellguard.messages['S-NOSHELL']({ role })));
  }
  const writes = roles.ROLES[role] && roles.ROLES[role].write === 'none' ? shellguard.writeForm(command) : null;
  if (writes) return verdict('deny', shellguard.messages['S-NOWRITE']({ role, segment: writes }));
  const uiRole = load('ui-role');
  for (const call of shellguard.forgectlCalls(command)) {
    if (call.command === null) continue;
    const needs = roles.cliNeeds(role, call.command);
    if (!allowed.includes(call.command) || (needs && !call.argv.includes(needs))) {
      return verdict('deny', shellguard.messages['S-ROLE']({ role, cmd: call.command, list: allowedList(roles, role) }));
    }
    if (uiRole && typeof uiRole.cliCheck === 'function') {
      const result = uiRole.cliCheck(role, call.argv);
      if (result && result.ok === false) return verdict('deny', String(result.reason || shellguard.messages['S-ROLE']({ role, cmd: call.command, list: allowedList(roles, role) })));
    }
  }
  return null;
}

function guardRules(h, command, rules, state, load) {
  const projects = /\bcompose\b/.test(command) ? ownProjects(state, load) : [];
  const hit = shellguard.check(command, guardCtx(h, rules, 'rules', projects)).hit;
  if (hit === null) return null;
  const values = { text: hit.text, segment: hit.segment, route: hit.route };
  const data = { rule: hit.id, class: hit.class, agent: h.actor.agentType, mode: h.actor.mode };
  if (hit.decision === 'deny') {
    record(state, EVENT.denied, data);
    return verdict('deny', shellguard.messages['S-DENY'](values));
  }
  if (h.actor.strict) {
    record(state, EVENT.denied, data);
    return verdict('deny', gate.messages['S-STRICT'](values));
  }
  record(state, EVENT.asked, data);
  return verdict('ask', gate.messages['S-ASK'](values));
}

/**
 * Deny a shell write to a code file while code is locked, in the main thread and in a subagent.
 * <remarks>The gate of the write tools judges each file (D11: a speed bump, not a wall). A subagent is judged like the main thread: only the lock counts here, not its role.</remarks>
 */
function lockedWrite(h, command, load) {
  if (!MAY_WRITE.test(command)) return null;
  const cwd = h.input.cwd || process.cwd();
  const writes = require('../lib/shellwrites').targets(command, { cwd, powershell: h.input.tool_name === 'PowerShell' });
  if (writes.length === 0) return null;
  const preWrite = require('./pre-write');
  const deps = preWrite.depsFor(h, load);
  const states = new Map();
  const loadState = (found) => {
    if (!states.has(found.repo.top)) states.set(found.repo.top, deps.loadState(found));
    return states.get(found.repo.top);
  };
  for (const item of writes) {
    const req = { tool: 'Bash', targets: [item.path], cwd, agentType: h.actor.isSubagent ? null : h.actor.agentType, isSubagent: false };
    const result = gate.decide(req, Object.assign({}, deps, { loadState }));
    const state = states.get(result.top);
    const frozen = result.code === 'G-FROZEN' && Boolean(state) && !state.lock.open;
    if (result.decision !== 'deny' || !(LOCK_CODES.has(result.code) || frozen)) continue;
    const why = preWrite.lockText(h, result, load);
    const text = shellguard.messages['S-LOCKED']({ file: item.whole ? 'files of the repo' : result.rel || item.path, why });
    return verdict('deny', text + gate.denyTail(preWrite.record(h, result)));
  }
  return null;
}

function headPublished(top) {
  const r = require('../lib/git').git(top, ['for-each-ref', '--count=1', '--contains', 'HEAD', 'refs/remotes'], { timeoutMs: 5000 });
  return r.code === 0 && r.stdout.trim() !== '';
}

function commitRules(h, command, state, load) {
  const gitrules = load('gitrules');
  if (!gitrules || typeof gitrules.checkCommitCommand !== 'function') return null;
  const ctx = state.ctx();
  const control = ctx.feature && ctx.feature.control ? ctx.feature.control : null;
  const base = control && control.kind !== 'quick' ? control.base || null : null;
  const found = gitrules.checkCommitCommand(command, { branch: ctx.branch, base, headPublished: headPublished(h.armed.repo.top) });
  return found ? verdict('deny', String(found.message || `forge: this commit breaks the git rule ${found.rule}.`)) : null;
}

function taskCheck(state, files, load) {
  const taskloop = load('taskloop');
  if (!taskloop || typeof taskloop.commitCheck !== 'function') return null;
  const result = taskloop.commitCheck(state.ctx(), files);
  if (!result || result.ok !== false) return null;
  return verdict('deny', String(result.message || 'forge: the open task is not green. Only green code is committed.'));
}

function real(dir) {
  try {
    return fs.realpathSync(dir);
  } catch (err) {
    return path.resolve(dir);
  }
}

/** What the commit takes besides the index, with each path made relative to the repo top. null: the folder of the commit is not known. */
function topScope(h, command) {
  const top = real(h.armed.repo.top);
  const scope = { all: false, paths: [] };
  for (const call of shellguard.commitCalls(command)) {
    scope.all = scope.all || call.all;
    if (call.paths.length === 0) continue;
    if (call.unknown) return null;
    const steps = call.dirs.map((dir) => (/^~(?=[/\\]|$)/.test(dir) ? require('node:os').homedir() + dir.slice(1) : dir));
    const folder = real(steps.reduce((dir, step) => path.resolve(dir, step), h.input.cwd || process.cwd()));
    for (const item of call.paths) {
      if (/[$`]|^~[+-]/.test(item)) return null;
      const rel = item.startsWith(':') ? item : path.relative(top, path.resolve(folder, item)).split(path.sep).join('/') || '.';
      if (!scope.paths.includes(rel)) scope.paths.push(rel);
    }
  }
  return scope;
}

function commitCheck(h, command, segments, state, load) {
  const early = commitRules(h, command, state, load);
  if (early) return early;
  const secretscan = load('secretscan');
  if (!secretscan) return gateError('the secret scan is not installed');
  const scope = topScope(h, command);
  if (scope === null) return gateError('the folder of this commit is not known (a cd, git -C or path with a variable). Commit from the repo top and name plain paths from the top');
  const scan = secretscan.scanStaged(h.armed.repo.top, scope);
  const task = scan.ok && Array.isArray(scan.files) ? taskCheck(state, scan.files, load) : null;
  if (task) return task;
  if (scan.tooLarge) return gateError('the staged changes are too large for the secret scan. Commit them in smaller parts, or the user commits by hand');
  if (!scan.ok) return gateError('the secret scan failed: ' + (scan.error || 'unknown error'));
  if (scan.hits.length > 0) {
    for (const hit of scan.hits.slice(0, MAX_SECRET_EVENTS)) record(state, EVENT.secret, { rule: hit.rule, file: hit.file, line: hit.line });
    return verdict('deny', secretscan.denyText(scan));
  }
  return null;
}

function hasForeign(h, load) {
  const env = h.env || process.env;
  const bin = path.join(h.pluginRoot, 'bin');
  const pathcheck = load('pathcheck');
  if (pathcheck && typeof pathcheck.findForeign === 'function') return pathcheck.findForeign('forgectl', env, bin).length > 0;
  const first = require('../doctor/path-shadow').firstOnPath(env, process.platform);
  return first !== null && !require('../lib/paths').same(path.dirname(first), bin);
}

function selfApproved(h, command, load) {
  if (!shellguard.isPlainForgectl(command)) return false;
  if (require('../lib/config').load(h.personalDir).selfApprove !== true) return false;
  try {
    return !hasForeign(h, load);
  } catch (err) {
    return false;
  }
}

function isGated(found) {
  return Boolean(found) && Boolean(found.repo) && (found.state === 'armed' || found.state === 'unregistered');
}

/** A rule hit of a command that moves to a folder that is not known (a variable): the folder may be an armed repo. Ask, or deny in strict mode. */
function unknownFolder(h, command, rules) {
  if (!h.moved || !h.moved.unknown) return null;
  const hit = shellguard.check(command, guardCtx(h, rules, 'rules')).hit;
  if (hit === null) return null;
  const values = { text: `${hit.text}; the folder of this command is not known, it can be a forge feature`, segment: hit.segment };
  return h.actor.strict ? verdict('deny', gate.messages['S-STRICT'](values)) : verdict('ask', gate.messages['S-ASK'](values));
}

/**
 * The decision for one shell command: { kind: 'pass' | 'deny' | 'ask' | 'allow', text }. load(name) gives an optional lib module or null.
 * h.armed is the armed result of the cwd, else of a folder the command moves to (h.moved: shellguard.movedDirs).
 */
function decide(h, load) {
  const get = load || optional;
  const command = commandOf(h.input);
  const cwd = h.input.cwd || process.cwd();
  if (/\bforgectl\b/.test(command)) touch(h, cwd);
  if (command.trim() === '') return verdict('pass');
  const inside = insideForge(h, command, cwd);
  if (inside) return inside;
  const rules = shellguard.loadRules(h.pluginRoot);
  const always = shellguard.check(command, guardCtx(h, rules, 'always')).hit;
  if (always) return verdict('deny', always.text);
  if (!isGated(h.armed)) {
    const unknown = unknownFolder(h, command, rules);
    if (unknown) return unknown;
  } else {
    let ctx = null;
    const state = { ctx: () => (ctx = ctx || ctxFor(h)) };
    const segments = shellguard.split(command);
    const found = roleCheck(h, command, get) || lockedWrite(h, command, get) || guardRules(h, command, rules, state, get)
      || (shellguard.isGitCommit(segments) ? commitCheck(h, command, segments, state, get) : null);
    if (found) return found;
  }
  return selfApproved(h, command, get) ? verdict('allow', ALLOW_TEXT) : verdict('pass');
}

/** PreToolUse for Bash, PowerShell and Monitor (a Monitor with ws and no command passes): the shell guard, the liveness file, the secret scan, self-approval. */
function run(h, load) {
  const result = decide(h, load);
  if (result.kind !== 'pass' && result.kind !== 'allow') return h.out[result.kind](result.text);
  const lesson = isGated(h.armed) ? require('../lib/resume').jitText(h, load || optional) : '';
  if (result.kind === 'allow') return h.out.allow(result.text, lesson);
  return lesson === '' ? h.out.pass() : h.out.context('PreToolUse', lesson);
}

module.exports = { blocking: true, scope: 'always', run, decide, EVENT };
