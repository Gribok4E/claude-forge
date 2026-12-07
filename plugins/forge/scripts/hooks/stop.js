'use strict';
const changed = require('../lib/changed');
const resume = require('../lib/resume');

const ENDED = /^(completed|complete|done|failed|killed|stopped|cancelled|canceled)$/i;
const DONE_PHASES = new Set(['finish', 'done']);

/** The text N-NOTE. */
function noteText(time) {
  const since = new Date(time).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  return `forge: files changed since ${since}, and the ledger has no event. Record what was done and why: forgectl note "<text>" (or the task command). Then stop.`;
}

function append(ctx, type, data) {
  try {
    require('../lib/store').append(ctx, type, data, { waitMs: 2000 });
  } catch (err) {
    void err;
  }
}

function hasRunningTask(input) {
  const list = Array.isArray(input.background_tasks) ? input.background_tasks : [];
  return list.some((task) => !(task && typeof task.status === 'string' && ENDED.test(task.status)));
}

function eventAfter(ctx, time) {
  const event = require('../lib/store').lastEvent(ctx, null, (item) => item.by !== 'hook');
  return Boolean(event) && new Date(event.t).getTime() > time;
}

function sessionOf(memory, id) {
  const session = memory.sessions[id];
  return session !== null && typeof session === 'object' ? session : null;
}

function save(h, ctx, id, lastStop, change) {
  const hookstate = require('../lib/hookstate');
  try {
    hookstate.update(ctx.feature.dir, (data) => {
      const session = hookstate.sessionOf(data, id, h.now);
      session.lastStop = lastStop;
      if (change.reminded) session.noteReminded = true;
      changed.remember(data, change.reported);
    }, h.now);
    return true;
  } catch (err) {
    return false;
  }
}

function changedStep(h, ctx, memory, snap) {
  if (hasRunningTask(h.input)) return null;
  try {
    const result = changed.check(ctx, null, memory, snap);
    return result.skip || result.files.length === 0 ? null : result;
  } catch (err) {
    return null;
  }
}

function noteDue(ctx, session, now) {
  const last = session && session.lastStop;
  if (!last || typeof last.time !== 'number' || session.noteReminded === true) return false;
  if (last.head === now.head && last.statusHash === now.statusHash) return false;
  try {
    return !eventAfter(ctx, last.time);
  } catch (err) {
    return false;
  }
}

function doneLine(ctx, load) {
  if (!DONE_PHASES.has(resume.phaseOf(ctx).phase)) return null;
  try {
    const done = load('done');
    if (!done) return null;
    let line = null;
    if (typeof done.stopLine === 'function') line = done.stopLine(ctx);
    else if (typeof done.quickVerdict === 'function') line = (done.quickVerdict(ctx) || {}).line;
    if (line && typeof line === 'object') line = line.line;
    if (typeof line !== 'string' || line.trim() === '') return null;
    return /^forge\b/.test(line) ? line : 'forge: ' + line;
  } catch (err) {
    return null;
  }
}

/** Stop: changed files before code unlocks, then one note reminder, then the done line. At most one block per stop. */
function run(h, load) {
  if (h.input.stop_hook_active === true) return h.out.pass();
  if (!h.armed || h.armed.state !== 'armed') return h.out.pass();
  const ctx = resume.ctxOf(h, 'stop');
  if (!ctx.feature || ctx.feature.control.state !== 'armed') return h.out.pass();
  const get = load || ((name) => resume.optional(h.pluginRoot, name));
  const id = String(h.input.session_id || 'unknown');
  const memory = require('../lib/hookstate').read(ctx.feature.dir);
  const session = sessionOf(memory, id);
  const snap = changed.snapshot(ctx);
  const lastStop = { time: h.now, head: require('../lib/live').head(ctx.repo), statusHash: snap.statusHash };

  const files = changedStep(h, ctx, memory, snap);
  if (files) {
    save(h, ctx, id, lastStop, { reported: files.hashes });
    append(ctx, 'changed.reported', { where: 'stop', files: files.files, blocked: true });
    return h.out.block(changed.message(ctx, files));
  }
  if (noteDue(ctx, session, lastStop)) {
    const stored = save(h, ctx, id, lastStop, { reminded: true });
    return stored ? h.out.block(noteText(session.lastStop.time)) : h.out.pass();
  }
  save(h, ctx, id, lastStop, {});
  const line = doneLine(ctx, get);
  return line ? h.out.system(line) : h.out.pass();
}

module.exports = { blocking: false, scope: 'armed', run, noteText };
