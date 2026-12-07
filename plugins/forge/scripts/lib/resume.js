'use strict';
const path = require('node:path');

const FULL_SOURCES = new Set(['resume', 'compact']);
const QUIET_EVENTS = new Set(['cmd.run', 'check.mismatch', 'session.bound', 'forge.updated', 'ledger.repaired']);
const MAX_CARD = 15;
const MAX_JIT = 1200;

/** A library of the plugin that may not be built yet: the module, or null when the file is missing. */
function optional(pluginRoot, name) {
  const file = path.join(pluginRoot || path.resolve(__dirname, '../..'), 'scripts', 'lib', name + '.js');
  try {
    require.resolve(file);
  } catch (err) {
    return null;
  }
  return require(file);
}

/** The ctx of a hook handler: found from the cwd of the hook input, with the session id of the input. */
function ctxOf(h, command) {
  const input = h.input || {};
  const env = Object.assign({}, process.env);
  if (h.personalDir) env.FORGE_HOME = h.personalDir;
  if (typeof input.session_id === 'string' && input.session_id !== '') env.CLAUDE_CODE_SESSION_ID = input.session_id;
  const { createCtx } = require('./ctx');
  return createCtx({
    cwd: typeof input.cwd === 'string' && input.cwd !== '' ? input.cwd : process.cwd(),
    origin: 'hook',
    command: command || h.event || 'hook',
    pluginRoot: h.pluginRoot,
    env,
    now: () => new Date(typeof h.now === 'number' ? h.now : Date.now()),
  });
}

/**
 * Lesson text for a tool call that passes (just in time), or ''. Only when config.json has "jit": true and area 08 is built.
 * Never throws: a failure here never changes a decision.
 */
function jitText(h, load) {
  try {
    if (!h.personalDir || require('./config').load(h.personalDir).jit !== true) return '';
    const deliver = (load || ((name) => optional(h.pluginRoot, name)))('lesson-deliver');
    if (!deliver || typeof deliver.jit !== 'function') return '';
    const ctx = ctxOf(h, h.event);
    if (!ctx.feature || ctx.feature.control.state !== 'armed') return '';
    const found = deliver.jit(ctx, h.input || {});
    const text = found && typeof found.text === 'string' ? found.text.trim() : '';
    return text.length > MAX_JIT ? text.slice(0, MAX_JIT - 3).trimEnd() + '...' : text;
  } catch (err) {
    return '';
  }
}

/** The computed state without the code tree (starts no git process). */
function phaseOf(ctx) {
  const state = require('./state');
  if (!ctx.feature) return state.compute(null, {});
  return state.compute(ctx.feature.control, { hashes: ctx.live.hashes(), tree: null });
}

/** The card line of a paused feature. */
function pausedLine(name) {
  return `forge: feature ${name} is paused on this branch. The gate is off. /forge:start resumes it.`;
}

/** The line that says the hooks run: alive = { nodeVersion, pluginVersion }. */
function hooksLine(ctx, alive) {
  const info = alive || {};
  return `Hooks: alive (node ${info.nodeVersion || process.version}, forge ${info.pluginVersion || ctx.version})`;
}

/** Card lines plus the hooks line, at most 15 lines; the last card line is kept. */
function fit(lines, hooks) {
  const room = MAX_CARD - 1;
  const body = lines.length > room ? lines.slice(0, room - 1).concat(lines[lines.length - 1]) : lines;
  return body.concat(hooks);
}

function runCheck(ctx) {
  try {
    ctx.check = require('./check').run(ctx);
  } catch (err) {
    ctx.check = ctx.check || [];
  }
}

/** The resume card of SessionStart as text; '' when there is nothing to say. options: { source, sessionId, alive }. */
function card(ctx, options) {
  const opts = options || {};
  if (!ctx.feature) return '';
  const control = ctx.feature.control;
  if (control.state === 'paused') return pausedLine(ctx.feature.name);
  const store = require('./store');
  const bound = FULL_SOURCES.has(opts.source) && store.isBound(control, opts.sessionId || ctx.sessionId);
  if (bound) runCheck(ctx);
  const lines = require('./card').resumeLines(ctx, { bound });
  if (!Array.isArray(lines) || lines.length === 0) return '';
  return fit(lines, hooksLine(ctx, opts.alive)).join('\n');
}

function currentTask(control) {
  const tasks = control.tasks || {};
  const open = Object.keys(tasks).filter((id) => tasks[id] && tasks[id].state !== 'green' && tasks[id].state !== 'done');
  return open.length > 0 ? open[open.length - 1] : null;
}

function stamp(iso) {
  const time = new Date(iso);
  if (Number.isNaN(time.getTime())) return null;
  return time.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

function lastEventTime(ctx) {
  try {
    const event = require('./store').lastEvent(ctx, null, (item) => !QUIET_EVENTS.has(item.type) && item.by !== 'hook');
    return event ? stamp(event.t) : null;
  } catch (err) {
    return null;
  }
}

/** The text PreCompact prints: what the summary must keep. '' without a feature. */
function compactText(ctx) {
  if (!ctx.feature) return '';
  const control = ctx.feature.control;
  const s = phaseOf(ctx);
  const phase = s.phase + (s.milestone !== null && s.milestone !== undefined ? ' M' + s.milestone : '');
  const task = currentTask(control);
  const since = lastEventTime(ctx);
  const small = control.tier === 'S';
  const decisions = ctx.feature.docsRel
    ? (small ? `the part "Decisions" of ${ctx.feature.docsRel}/spec.md` : `${ctx.feature.docsRel}/decisions.md`)
    : (small ? 'the part "Decisions" of the spec of the feature' : 'the decisions file of the feature');
  return [
    `forge is active: feature ${ctx.feature.name}, phase ${phase}${task ? ', task ' + task : ''}.`,
    `Keep in the summary, word for word: every answer and decision of the user since ${since || 'the start of the feature'} that is not yet in ${decisions}; the current task id and its step; open findings and questions by ID; results of subagents that are not yet in a file.`,
    'Do not write that a gate is approved or that work is done. Only forgectl status says that.',
  ].join('\n');
}

module.exports = { card, compactText, pausedLine, hooksLine, fit, optional, ctxOf, phaseOf, jitText, MAX_CARD, MAX_JIT };
