'use strict';
const changed = require('../lib/changed');
const resume = require('../lib/resume');
const roles = require('../lib/roles');

/** The text B-NOGREEN. */
function noGreen(task) {
  const id = task || '<T>';
  return `forge: task ${id} has no green record. Run: forgectl task green ${id} . If it cannot go green, say why in your final message and stop.`;
}

function append(ctx, type, data) {
  try {
    require('../lib/store').append(ctx, type, data, { waitMs: 2000 });
  } catch (err) {
    void err;
  }
}

function taskIn(text) {
  const found = /\bT-\d+\b/.exec(String(text || ''));
  return found ? found[0] : null;
}

/** The builder check of area 05: null when the task is green or the module is missing, else { task, text }. */
function builderStep(h, ctx, load) {
  try {
    const taskloop = load('taskloop');
    if (taskloop && typeof taskloop.builderStop === 'function') {
      const result = taskloop.builderStop(ctx, h.input.cwd || ctx.cwd);
      if (!result || typeof result.message !== 'string' || result.message === '') return null;
      return { task: result.task || taskIn(result.message), text: result.message };
    }
    const lib = taskloop && typeof taskloop.builderCheck === 'function' ? taskloop : load('task');
    if (!lib || typeof lib.builderCheck !== 'function') return null;
    const result = lib.builderCheck(ctx, { agentId: h.input.agent_id || null, cwd: h.input.cwd || ctx.cwd });
    if (!result || result.ok !== false) return null;
    return { task: result.task || null, text: noGreen(result.task) };
  } catch (err) {
    return null;
  }
}

function changedStep(h, ctx) {
  let result;
  try {
    result = changed.check(ctx);
  } catch (err) {
    return null;
  }
  if (result.skip || result.files.length === 0) return null;
  try {
    changed.mark(ctx.feature.dir, result, h.now);
  } catch (err) {
    void err;
  }
  append(ctx, 'changed.reported', { where: 'subagent-stop', files: result.files, blocked: true });
  return changed.message(ctx, result);
}

/** SubagentStop: block a builder without a green record once; report changed files before code unlocks. */
function run(h, load) {
  if (!h.armed || h.armed.state !== 'armed') return h.out.pass();
  const ctx = resume.ctxOf(h, 'subagent-stop');
  if (!ctx.feature || ctx.feature.control.state !== 'armed') return h.out.pass();
  const get = load || ((name) => resume.optional(h.pluginRoot, name));
  const role = roles.roleOf(h.actor.agentType, ctx.config);
  const again = h.input.stop_hook_active === true;
  const builder = role === 'builder' ? builderStep(h, ctx, get) : null;
  const stopped = (status, blocked) => {
    if (role) append(ctx, 'agent.stopped', { role, task: builder ? builder.task : null, status, blocked });
  };
  if (again) {
    stopped(builder ? 'no-green' : 'ok', false);
    return h.out.pass();
  }
  if (builder) {
    stopped('no-green', true);
    return h.out.block(builder.text);
  }
  const text = changedStep(h, ctx);
  if (text) {
    stopped('changed-files', true);
    return h.out.block(text);
  }
  stopped('ok', false);
  return h.out.pass();
}

module.exports = { blocking: false, scope: 'armed', run, noGreen };
