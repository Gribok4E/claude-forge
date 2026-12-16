'use strict';
const path = require('node:path');
const gate = require('../lib/gate');
const roles = require('../lib/roles');

function optional(name) {
  const file = path.join(__dirname, '..', 'lib', name + '.js');
  try {
    require.resolve(file);
  } catch (err) {
    return null;
  }
  return require(file);
}

function sessionEnv(h) {
  const env = Object.assign({}, process.env);
  if (typeof h.input.session_id === 'string' && h.input.session_id !== '') env.CLAUDE_CODE_SESSION_ID = h.input.session_id;
  return env;
}

function ctxFor(h, cwd) {
  const { createCtx } = require('../lib/ctx');
  return createCtx({ cwd, origin: 'hook', command: 'pre-write', pluginRoot: h.pluginRoot, env: sessionEnv(h), now: () => new Date(h.now) });
}

function depsFor(h, load) {
  let config;
  const made = new Map();
  return {
    pluginRoot: h.pluginRoot,
    personalDir: h.personalDir,
    check: require('../lib/armed').check,
    loadState: (found) => gate.fromView(require('../lib/store').gateView(found.repo.top)),
    roleOf(agentType) {
      if (!agentType) return null;
      if (config === undefined && !agentType.startsWith('forge:')) config = require('../lib/config').load(h.personalDir);
      return roles.roleOf(agentType, config);
    },
    ctx(top) {
      if (!made.has(top)) made.set(top, ctxFor(h, top));
      return made.get(top);
    },
    load: load || optional,
  };
}

function eventPath(result) {
  if (typeof result.rel === 'string' && result.rel !== '') return result.rel;
  return result.target ? '(outside the repo)' : '(no path)';
}

/** Count the deny for this prompt and append gate.denied. Returns the count; a failure here never opens the gate. */
function record(h, result) {
  if (!result.feature || !result.controlRoot || !result.top) return 0;
  let n = 0;
  try {
    const featureDir = path.join(result.controlRoot, result.feature);
    n = require('../lib/hookstate').countDeny(featureDir, h.input.session_id, h.input.prompt_id, h.now);
  } catch (err) {
    n = 0;
  }
  try {
    const store = require('../lib/store');
    const ctx = ctxFor(h, result.top);
    if (ctx.feature) {
      const data = { tool: String(h.input.tool_name || ''), path: eventPath(result), rule: result.code, agent: h.actor.agentType, n };
      store.append(ctx, 'gate.denied', data, { waitMs: 2000 });
    }
  } catch (err) {
    return n;
  }
  return n;
}

function isGated(found) {
  return Boolean(found) && found.state === 'armed' && !(found.record && (found.record.kind === 'program' || found.record.kind === 'quick'));
}

function remote(h, rules) {
  if (!isGated(h.armed)) return h.out.pass();
  const values = { text: gate.messages.publish(), segment: String(h.input.tool_name || 'remote tool') };
  const always = gate.remoteDecision(h.input.tool_name, rules) === 'deny';
  const decision = h.actor.strict || always ? 'deny' : 'ask';
  try {
    const ctx = ctxFor(h, h.armed.repo.top);
    const data = { rule: 'publish', class: 'publish', decision, agent: h.actor.agentType, mode: h.actor.mode };
    if (ctx.feature) require('../lib/store').append(ctx, decision === 'ask' ? 'guard.asked' : 'guard.denied', data, { waitMs: 2000 });
  } catch (err) {
    void err;
  }
  if (always) return h.out.deny(require('../lib/shellguard').messages['S-DENY'](values));
  return decision === 'ask' ? h.out.ask(gate.messages['S-ASK'](values)) : h.out.deny(gate.messages['S-STRICT'](values));
}

function shell(h) {
  const handler = optional(path.join('..', 'hooks', 'pre-shell'));
  if (!handler || typeof handler.run !== 'function') throw Object.assign(new Error('the shell guard is not installed'), { code: 'ENOGUARD' });
  return handler.run(h);
}

/** The deny text; with an open change the text of a changed document names the change and the next step. */
function lockText(h, result, load) {
  if (result.code !== 'G-CHANGED' || !result.changed || !result.top) return result.message;
  try {
    const changeimpact = load('changeimpact');
    const found = changeimpact && typeof changeimpact.current === 'function' ? changeimpact.current(ctxFor(h, result.top)) : null;
    if (!found || found.state !== 'open') return result.message;
    return gate.messages['G-CHANGE-OPEN']({ id: found.id || '(no id)', file: result.changed.file, gate: result.changed.gate });
  } catch (err) {
    return result.message;
  }
}

function passed(h, load) {
  const text = isGated(h.armed) ? require('../lib/resume').jitText(h, load) : '';
  return text === '' ? h.out.pass() : h.out.context('PreToolUse', text);
}

/** PreToolUse for write tools: the gate. It never prints an allow. A pass prints nothing, or one lesson text when "jit" is on. */
function run(h, load) {
  const rules = gate.loadRules(h.pluginRoot);
  const kind = gate.classOf(h.input.tool_name, rules);
  if (kind === 'shell') return shell(h);
  if (kind === 'remote') return remote(h, rules);
  const req = {
    tool: String(h.input.tool_name || 'tool'),
    targets: gate.targetsOf(h.input.tool_input, rules),
    values: gate.pathLike(h.input.tool_input),
    cwd: h.input.cwd || process.cwd(),
    agentType: h.actor.agentType,
    isSubagent: h.actor.isSubagent,
  };
  const result = gate.decide(req, depsFor(h, load));
  if (result.decision !== 'deny') return passed(h, load);
  return h.out.deny(lockText(h, result, load || optional) + gate.denyTail(record(h, result)));
}

module.exports = { blocking: true, scope: 'armed', run, depsFor, lockText, record };
