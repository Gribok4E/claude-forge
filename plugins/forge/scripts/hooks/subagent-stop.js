'use strict';
const fs = require('node:fs');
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

const MAX_ROWS = 20;
const MAX_CELL = 300;
const MAX_TRANSCRIPT = 8 * 1024 * 1024;
const ROW = /^\s*(?:[-*]\s+|\|\s*)?`?(blocker|default|note)\s*\|/i;

/** The text of the last assistant message in a JSONL transcript, or ''. */
function lastFromTranscript(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_TRANSCRIPT) return '';
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).reverse();
    for (const line of lines) {
      if (line.trim() === '') continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch (err) {
        continue;
      }
      const message = entry && entry.type === 'assistant' ? entry.message : null;
      const content = message && Array.isArray(message.content) ? message.content : [];
      const text = content.filter((part) => part && part.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n');
      if (text.trim() !== '') return text;
    }
  } catch (err) {
    return '';
  }
  return '';
}

/** The final message of the agent: last_assistant_message, else the last text of agent_transcript_path. null when neither is there. */
function finalText(input) {
  if (typeof input.last_assistant_message === 'string') return input.last_assistant_message;
  if (typeof input.agent_transcript_path === 'string' && input.agent_transcript_path !== '') return lastFromTranscript(input.agent_transcript_path);
  return null;
}

/** The output rows of a spec-checker: [{ severity, kind, ids, scenario, ask }], at most MAX_ROWS. */
function checkerRows(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = ROW.exec(line);
    if (!m) continue;
    const cells = line.trim().replace(/^[-*]\s+/, '').replace(/^\|/, '').replace(/\|\s*$/, '').split('|').map((cell) => cell.trim().replace(/^`|`$/g, '').slice(0, MAX_CELL));
    out.push({ severity: m[1].toLowerCase(), kind: cells[1] || '', ids: cells[2] || '', scenario: cells[3] || '', ask: cells.slice(4).join(' | ') });
    if (out.length === MAX_ROWS) break;
  }
  return out;
}

/** The first gate of the feature that is not approved, or null. */
function openGate(ctx) {
  try {
    const row = ctx.state().gates.find((item) => item.own !== 'approved');
    return row ? row.gate : null;
  } catch (err) {
    return null;
  }
}

/**
 * Store the rows of a finished spec-checker as the event "checker.rows". The gate spec reads them.
 * @remarks No final text (an old Claude Code) stores nothing. A run with no row stores an empty list: it clears the rows of an older run.
 */
function storeRows(h, ctx, role) {
  if (role !== 'spec-checker') return;
  const text = finalText(h.input || {});
  if (text === null) return;
  append(ctx, 'checker.rows', { role, gate: openGate(ctx), agentId: h.input.agent_id || null, rows: checkerRows(text) });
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

/** SubagentStop: block a builder without a green record once; report changed files before code unlocks; store the rows of a spec-checker. */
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
  storeRows(h, ctx, role);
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

module.exports = { blocking: false, scope: 'armed', run, noGreen, checkerRows };
