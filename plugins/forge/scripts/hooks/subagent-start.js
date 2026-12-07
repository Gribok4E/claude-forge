'use strict';
const resume = require('../lib/resume');
const roles = require('../lib/roles');

const MAX_CHARS = 1500;
const MAX_LESSONS = 5;
const CALLS = 'Use single forgectl calls and git -C <dir>; never cd && command.';
const TASK_CARD = 'Task card: read the file of the `brief:` line in your prompt. The main session made it with forgectl brief builder --task <T>; you may not run brief.';
const LOCK_WHY = {
  damaged: 'the control record is damaged',
  newer: 'the control record was written by a newer forge',
  ambiguous: 'more than one feature fits this checkout',
};

function oneLine(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function missingGates(control, lock) {
  const names = require('../lib/state').gatesFor(control);
  const from = Math.max(0, names.indexOf(lock.gate));
  const list = names.filter((name, i) => i >= from && (name === lock.gate || !(control.gates[name] && control.gates[name].approved)));
  return list.length > 0 ? list : [lock.gate].filter(Boolean);
}

function openChange(ctx, load) {
  try {
    const changeimpact = typeof load === 'function' ? load('changeimpact') : null;
    const record = changeimpact && typeof changeimpact.current === 'function' ? changeimpact.current(ctx) : null;
    return record && record.state === 'open' ? record : null;
  } catch (err) {
    return null;
  }
}

/** One fact line about the code lock. load(name) gives an optional lib module or null. */
function gateLine(ctx, role, load) {
  const lock = require('../lib/store').lockState(ctx);
  if (lock.code !== 'locked') {
    return 'Gate: code is open.' + (role === 'builder' ? ' Frozen tests of your task must not change.' : '');
  }
  const change = lock.why === 'stale' ? openChange(ctx, load) : null;
  if (change) return `Gate: code is locked: ${change.id ? 'change ' + change.id : 'a change'} is open (${lock.doc || 'a document'} of gate ${lock.gate}). It opens when the user approves gate ${lock.gate} again.`;
  if (lock.why === 'stale') return `Gate: code is locked again: ${lock.doc || 'a document'} changed after the user approved gate ${lock.gate}.`;
  if (LOCK_WHY[lock.why] || !ctx.feature) return `Gate: code is locked (${LOCK_WHY[lock.why] || 'no single feature fits'}).`;
  return `Gate: code is locked until the user approves: ${missingGates(ctx.feature.control, lock).join(', ')}.`;
}

/** Where the role finds its task, or '' for a role without the CLI. */
function pointer(role) {
  const cli = roles.cliAllowed(role) || [];
  if (cli.length === 0) return '';
  return role === 'builder' ? `${TASK_CARD} ${CALLS}` : CALLS;
}

function lessonText(h, ctx, role, load) {
  try {
    const deliver = load('lesson-deliver');
    if (deliver && typeof deliver.subagentText === 'function') {
      const text = deliver.subagentText(ctx, h.actor.agentType);
      return Array.isArray(text) ? text.map(oneLine).filter(Boolean).join('\n') : String(text || '').trim();
    }
    const lessons = load('lessons');
    if (!lessons || typeof lessons.match !== 'function' || !ctx.feature) return '';
    const extra = ctx.feature.control.extra || {};
    const list = lessons.match(ctx, { phase: resume.phaseOf(ctx).phase, stack: extra.stack || null, role, max: MAX_LESSONS });
    const lines = (Array.isArray(list) ? list : []).slice(0, MAX_LESSONS).map(oneLine).filter(Boolean);
    return lines.length > 0 ? 'Lessons: ' + lines.join(' | ') : '';
  } catch (err) {
    return '';
  }
}

function cut(text, room) {
  if (room <= 0) return '';
  return text.length > room ? text.slice(0, Math.max(0, room - 3)).trimEnd() + '...' : text;
}

/** The SubagentStart text: role lines, the lock fact, lessons, the task pointer. At most 1,500 characters. */
function build(h, ctx, load) {
  const role = roles.roleOf(h.actor.agentType, ctx.config);
  const head = [];
  const roleText = role ? roles.text(role, h.pluginRoot) : '';
  if (roleText) head.push(roleText);
  if (h.armed.state === 'unregistered') head.push('Worktree: not registered. First run: forgectl wt sync <sha from your prompt>');
  else head.push(gateLine(ctx, role, load));
  const tail = role ? pointer(role) : '';
  const fixed = head.concat(tail ? [tail] : []).join('\n');
  const lessons = cut(lessonText(h, ctx, role, load), MAX_CHARS - fixed.length - 1);
  return cut(head.concat(lessons ? [lessons] : [], tail ? [tail] : []).join('\n'), MAX_CHARS);
}

/** SubagentStart: one context JSON for an armed or unregistered checkout; else no output. */
function run(h, load) {
  if (!h.armed || (h.armed.state !== 'armed' && h.armed.state !== 'unregistered')) return h.out.pass();
  const ctx = resume.ctxOf(h, 'subagent-start');
  const text = build(h, ctx, load || ((name) => resume.optional(h.pluginRoot, name)));
  return text === '' ? h.out.pass() : h.out.context('SubagentStart', text);
}

module.exports = { blocking: false, scope: 'armed', run, build, gateLine, pointer, MAX_CHARS, TASK_CARD };
