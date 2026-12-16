#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const BLOCKING = {
  'pre-write': true, 'pre-shell': true, 'pre-skill-shell': true, 'pre-skill': true,
  'session-start': false, 'pre-compact': false, 'subagent-start': false, 'subagent-stop': false, stop: false, 'post-agent': false,
};
const NO_REPO_EVENTS = new Set(['pre-skill-shell', 'pre-skill']);
const TYPED_SHORT = new Set(['approve', 'pause', 'lessons']);
const BUDGET_MS = 8000;
const TYPED_BUDGET_MS = 55000;
const pluginRoot = path.resolve(__dirname, '..');

const MAX_MESSAGE = 200;

const run = { event: null, closed: false, timer: null, cwd: null, session: null, recorded: false };

function quiet() {
  process.exit(0);
}

function io() {
  return require('./lib/hookio');
}

function deny(text) {
  io().out.deny(text);
}

function gateError(err) {
  const message = err && err.message ? String(err.message) : String(err);
  deny(require('./lib/gate').messages['G-ERROR']({ message }));
}

function shortMessage(err) {
  const home = require('node:os').homedir();
  let text = String(err && err.message ? err.message : err).replace(/\s+/g, ' ').trim();
  if (home && home.length > 1) text = text.split(home).join('~');
  return text.length > MAX_MESSAGE ? text.slice(0, MAX_MESSAGE - 3) + '...' : text;
}

/** Best effort: append hook.failed to the ledger of the feature of the cwd. A failure here never changes the decision. */
function recordFailure(err) {
  if (run.recorded || !run.cwd) return;
  run.recorded = true;
  try {
    const env = Object.assign({}, process.env);
    if (run.session) env.CLAUDE_CODE_SESSION_ID = run.session;
    const ctx = require('./lib/ctx').createCtx({ cwd: run.cwd, origin: 'hook', command: run.event, pluginRoot, env });
    if (!ctx.feature || ctx.feature.control.damaged) return;
    require('./lib/store').append(ctx, 'hook.failed', { event: run.event, message: shortMessage(err) }, { waitMs: 500 });
  } catch (inner) {
    void inner;
  }
}

function failed(err) {
  if (!run.closed) return quiet();
  recordFailure(err);
  return gateError(err);
}

function timedOut() {
  if (run.closed) deny(require('./lib/gate').messages['G-TIMEOUT']({ seconds: limitOf(run.event) / 1000 }));
  else quiet();
}

function limitOf(event) {
  return event === 'pre-skill-shell' ? TYPED_BUDGET_MS : BUDGET_MS;
}

function budgetMs(event) {
  const limit = limitOf(event);
  const wanted = Number(process.env.FORGE_HOOK_BUDGET_MS);
  return Number.isFinite(wanted) && wanted > 0 && wanted < limit ? wanted : limit;
}

function eventOf(name, input) {
  if (name !== 'PreToolUse') return name;
  const tool = String((input && input.tool_name) || '');
  if (tool === 'Bash' || tool === 'PowerShell' || tool === 'Monitor') return 'pre-shell';
  return tool === 'Skill' ? 'pre-skill' : 'pre-write';
}

function readInput() {
  let text = '';
  try {
    text = fs.readFileSync(0, 'utf8');
    const value = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('the hook input is not a JSON object');
    return { input: value, error: null };
  } catch (err) {
    return { input: { cwd: process.cwd() }, error: new Error('the hook input cannot be parsed: ' + err.message) };
  }
}

function slashed(text) {
  return String(text).replace(/\\/g, '/');
}

function commandOf(input) {
  const command = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input.command : '';
  return typeof command === 'string' ? command : '';
}

/** True only for the plain repair call that forge lets through while the registry is damaged. */
function isRepairCall(command) {
  const text = command.trim();
  return /^forgectl doctor(?: --(?:repair|quick|report|json))*$/.test(text) && text.split(' ').includes('--repair');
}

function isSpecial(command) {
  const text = slashed(command);
  return ['forge', 'typed.js', '.git', '.claude', slashed(pluginRoot)].some((part) => text.includes(part)) || /forge/i.test(command.replace(/["'\\]/g, ''));
}

function skillExit(event, input) {
  if (event === 'pre-skill-shell') {
    return !slashed(commandOf(input)).includes('/scripts/typed.js') && !String(input.command_name || '').startsWith('forge:');
  }
  const skill = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input.skill : '';
  const name = String(skill || '').trim().replace(/^\/+/, '').toLowerCase();
  return !name.startsWith('forge:') && !TYPED_SHORT.has(name);
}

function writeScope(input, cwd, personalDir) {
  const gate = require('./lib/gate');
  const armed = require('./lib/armed');
  const rules = gate.loadRules(pluginRoot);
  if (gate.classOf(input.tool_name, rules) === 'shell') return { event: 'pre-shell' };
  const targets = gate.targetsOf(input.tool_input, rules)
    .flatMap((target) => gate.targetPaths(target, input.tool_name, cwd, armed.check))
    .map((target) => gate.followLinks(target));
  const deps = { pluginRoot, personalDir, check: armed.check };
  if (targets.some((target) => gate.isForgePath(target, cwd, deps))) return { protected: true };
  const values = targets.length === 0 ? gate.pathLike(input.tool_input).map((value) => gate.followLinks(gate.absOf(value, cwd))) : [];
  if (values.some((value) => gate.isForgePath(value, cwd, deps))) return { protected: true };
  return { found: targets.map((target) => gate.scope(target, cwd, armed.check)) };
}

/** For a shell command: the armed results of the folders it moves to, and whether the cwd is a folder of forge. */
function shellScope(input, cwd, personalDir) {
  const armed = require('./lib/armed');
  const moved = require('./lib/shellguard').movedDirs(commandOf(input), cwd);
  const forgeCwd = require('./lib/gate').isForgePath(cwd, cwd, { pluginRoot, personalDir, check: armed.check });
  return { moved, forgeCwd, found: moved.dirs.map((dir) => armed.check(dir)) };
}

function handlerFile(event) {
  return path.join(pluginRoot, 'scripts', 'hooks', event + '.js');
}

function finish(result) {
  if (result && typeof result.then === 'function') return result.then(() => failed(new Error('the hook handler gave no decision')), failed);
  return failed(new Error('the hook handler gave no decision'));
}

function start(event, h) {
  const file = handlerFile(event);
  if (!fs.existsSync(file)) return failed(new Error(`the hook handler "${event}" is missing`));
  const handler = require(file);
  return finish(handler.run(h));
}

function main() {
  const { input, error } = readInput();
  let event = eventOf(process.argv[2], input);
  if (!Object.prototype.hasOwnProperty.call(BLOCKING, event)) return quiet();
  run.event = event;
  run.closed = BLOCKING[event];
  run.timer = setTimeout(timedOut, budgetMs(event));
  const cwd = typeof input.cwd === 'string' && input.cwd !== '' ? input.cwd : process.cwd();
  run.cwd = cwd;
  run.session = typeof input.session_id === 'string' && input.session_id !== '' ? input.session_id : null;
  const personalDir = require('./lib/paths').personalRoot(process.env);
  let found = [];
  let special = false;
  let prepError = error;
  let moved = null;
  let forgeCwd = false;

  if (NO_REPO_EVENTS.has(event) && !error) {
    if (skillExit(event, input)) return quiet();
  } else {
    if (event === 'pre-write' && !error) {
      try {
        const scope = writeScope(input, cwd, personalDir);
        if (scope.protected) return deny(require('./lib/gate').messages['G-PROTECTED']());
        if (scope.event) event = scope.event;
        else found = scope.found;
      } catch (err) {
        prepError = err;
      }
    }
    let extra = [];
    if (event === 'pre-shell' && !error) {
      special = isSpecial(commandOf(input));
      try {
        const shell = shellScope(input, cwd, personalDir);
        moved = shell.moved;
        extra = shell.found;
        forgeCwd = shell.forgeCwd;
        special = special || forgeCwd || moved.unknown;
      } catch (err) {
        prepError = err;
        special = true;
      }
    }
    found.push(require('./lib/armed').check(cwd), ...extra);
    const live = found.filter((item) => item.state !== 'none');
    if (live.length === 0 && !special && event !== 'session-start') return quiet();
    run.closed = BLOCKING[event] && (live.length > 0 || forgeCwd);
    const broken = live.find((item) => item.state === 'broken');
    if (broken) {
      if (event === 'pre-shell' && !error && isRepairCall(commandOf(input))) return quiet();
      if (!run.closed) return quiet();
      return deny(require('./lib/gate').messages['G-REGISTRY']({ message: broken.error }));
    }
    if (prepError && (live.length > 0 || special)) {
      run.closed = BLOCKING[event];
      return failed(prepError);
    }
    found = live.length > 0 ? live : found;
    if (live.length > 0) require('./lib/pins').noteChecks(personalDir, live);
  }

  const hookio = io();
  return start(event, {
    event,
    input,
    actor: hookio.actor(input),
    armed: found.length > 0 ? found[0] : require('./lib/armed').check(cwd),
    pluginRoot,
    personalDir,
    moved,
    out: hookio.out,
    now: Date.now(),
  });
}

process.on('uncaughtException', failed);
process.on('unhandledRejection', failed);
try {
  main();
} catch (err) {
  failed(err);
}
