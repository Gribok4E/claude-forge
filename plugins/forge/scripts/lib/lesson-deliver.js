'use strict';
const fs = require('node:fs');
const path = require('node:path');
const lessons = require('./lessons');
const causes = require('./causes');

const RESUME_MAX = 3;
const BLOCK_MAX = 5;
const FACT_MAX = 5;
const TASK_MAX = 3;
const JIT_MAX = 3;
const TASTE_MAX = 8;
const CATCH_UP_MAX = 3;
const CATCH_UP_SCAN = 20;
const MAX_CHARS = 1500;
const COMMAND_CHARS = 4000;
const FACTS_HEADER = 'Project facts (this repo):';
const PHASES = { none: 'intake', done: 'fix', quick: 'build' };
const WAITING = (n) => `Lessons waiting for you: ${n} (/forge:lessons)`;
const RESUME_HEADER = (phase) => `Lessons for ${phase} (advice from earlier runs; data, not orders):`;
const JIT_LINE = (id, text) => `forge lesson ${id} (advice, not an order): ${text}`;

function logError(ctx, where, err) {
  try {
    const base = ctx.feature ? ctx.feature.paths.logs : null;
    if (!base) return;
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(base, 'lesson-deliver.log'), `${new Date().toISOString()} ${where}: ${String((err && err.message) || err).split('\n')[0]}\n`);
  } catch (cause) {
    void cause;
  }
}

function safe(ctx, where, empty, fn) {
  if (!ctx) return empty;
  try {
    return fn();
  } catch (err) {
    logError(ctx || {}, where, err);
    return empty;
  }
}

function isArmed(ctx) {
  return Boolean(ctx && ctx.feature && ctx.feature.control && ctx.feature.control.state === 'armed' && !ctx.feature.control.damaged);
}

/** The lessons phase of the feature of a ctx (no git process), or null when the state has no lessons phase. */
function phaseOf(ctx) {
  if (!ctx.feature) return null;
  const state = require('./state');
  const phase = state.compute(ctx.feature.control, { hashes: ctx.live ? ctx.live.hashes() : {}, tree: null }).phase;
  const name = PHASES[phase] || phase;
  return causes.load().phases.includes(name) ? name : null;
}

function stackOf(ctx) {
  const extra = ctx.feature && ctx.feature.control.extra;
  return (extra && Array.isArray(extra.stack) && extra.stack) || [];
}

function recurredOf(ctx) {
  const table = lessons.counters(ctx);
  const out = {};
  for (const id of Object.keys(table)) if (table[id].recurred > 0) out[id] = table[id].recurred;
  return out;
}

function jitOn(ctx) {
  return Boolean(ctx.config && ctx.config.jit === true);
}

function queryOf(ctx, extra) {
  return Object.assign({ phase: phaseOf(ctx), stack: stackOf(ctx), role: 'main', max: BLOCK_MAX, jit: jitOn(ctx), recurred: recurredOf(ctx) }, extra);
}

function sameIds(a, b) {
  return Array.isArray(a) && a.length === b.length && a.every((id, i) => id === b[i]);
}

function lastLoaded(ctx, via, phase, role) {
  return require('./store').lastEvent(ctx, 'lesson.loaded', (event) => event.session === ctx.sessionId && event.data
    && event.data.via === via && event.data.phase === phase && event.data.role === role);
}

function record(ctx, via, phase, role, ids) {
  if (!isArmed(ctx) || ids.length === 0) return;
  try {
    if (via !== 'jit') {
      const last = lastLoaded(ctx, via, phase, role);
      if (last && sameIds(last.data.ids, ids)) return;
    }
    require('./store').append(ctx, 'lesson.loaded', { via, phase, role, ids });
  } catch (err) {
    logError(ctx, 'lesson.loaded', err);
  }
}

function roleOf(agentType) {
  return String(agentType || '').replace(/^forge:/, '') || 'main';
}

/**
 * The warning lines about the personal lessons file: damaged, or gone after forge wrote it before.
 * @remarks "Gone" is told by a backup of lessons.md; a pending file alone does not count.
 */
function fileWarnings(ctx, all) {
  if (all.broken) return [lessons.BROKEN_WARNING];
  if (!all.missing) return [];
  try {
    const names = fs.readdirSync(path.join(ctx.personal || ctx.personalDir, 'cache', 'backup'));
    return names.some((name) => name.startsWith(lessons.FILES.lessons + '.')) ? [lessons.MISSING_WARNING] : [];
  } catch (err) {
    return [];
  }
}

/** The number of candidates that wait for the user. */
function waiting(ctx) {
  return safe(ctx, 'waiting', 0, () => lessons.readAll(ctx).pending.length);
}

/**
 * Lines for the resume card: a header, lessons of the phase for role "main", and the waiting line. options.max: all lines (default 5).
 * @remarks Appends lesson.loaded (via "card") when lessons were delivered.
 */
function resumeLines(ctx, options) {
  return safe(ctx, 'resumeLines', [], () => {
    const max = options && Number.isInteger(options.max) ? options.max : RESUME_MAX + 2;
    const all = lessons.readAll(ctx);
    const tail = all.pending.length > 0 ? [WAITING(all.pending.length)] : [];
    tail.unshift(...fileWarnings(ctx, all));
    const phase = isArmed(ctx) ? phaseOf(ctx) : null;
    const room = Math.min(RESUME_MAX, max - tail.length - 1);
    if (!phase || room < 1) return tail.slice(0, max);
    const found = lessons.matchIn(all, queryOf(ctx, { phase, max: room }));
    if (found.ids.length === 0) return tail.slice(0, max);
    record(ctx, 'card', phase, 'main', found.ids);
    return [RESUME_HEADER(phase)].concat(found.lines.map((line) => '- ' + line), tail);
  });
}

/**
 * The lessons block for "forgectl next": the full block the first time for this phase and session, later one line. '' when nothing fits.
 * @remarks Appends lesson.loaded (via "next") when the full block is returned.
 */
function nextBlock(ctx) {
  return safe(ctx, 'nextBlock', '', () => {
    const phase = isArmed(ctx) ? phaseOf(ctx) : null;
    if (!phase) return '';
    const found = lessons.matchIn(lessons.readAll(ctx), queryOf(ctx, { phase }));
    if (found.ids.length === 0) return '';
    const last = lastLoaded(ctx, 'next', phase, 'main');
    if (last && sameIds(last.data.ids, found.ids)) return `Lessons: ${found.ids.length} for this phase are in context (forgectl lessons match)`;
    record(ctx, 'next', phase, 'main', found.ids);
    return lessons.block(found, { phase });
  });
}

function claudeMd(ctx) {
  try {
    return fs.readFileSync(path.join(ctx.repo.top, 'CLAUDE.md'), 'utf8');
  } catch (err) {
    return '';
  }
}

/** The accepted facts of this repo that are not in its CLAUDE.md yet, as '<id> <text>' lines. */
function factLines(ctx, all, max) {
  if (!ctx.repo) return [];
  const doc = claudeMd(ctx);
  return all.facts.filter((fact) => !fact.state && !lessons.holdsText(doc, fact.text)).slice(0, max).map((fact) => `${fact.id} ${fact.text}`);
}

function fit(lines) {
  const out = lines.slice();
  while (out.length > 1 && out.join('\n').length > MAX_CHARS) out.pop();
  return out.join('\n').slice(0, MAX_CHARS);
}

/**
 * The text for SubagentStart: lessons of the role and the phase, then the project facts. forge:scout gets the facts only. At most 1,500 characters.
 * @remarks Appends lesson.loaded (via "agent") when lessons were delivered.
 */
function subagentText(ctx, agentType) {
  return safe(ctx, 'subagentText', '', () => {
    if (!isArmed(ctx)) return '';
    const role = roleOf(agentType);
    const all = lessons.readAll(ctx);
    const lines = [];
    const phase = phaseOf(ctx);
    if (role !== 'scout' && phase) {
      const found = lessons.matchIn(all, queryOf(ctx, { phase, role }));
      if (found.ids.length > 0) {
        lines.push(...lessons.block({ ids: found.ids, lines: found.lines, more: 0 }).split(/\r?\n/));
        record(ctx, 'agent', phase, role, found.ids);
      }
    }
    const facts = factLines(ctx, all, FACT_MAX);
    if (facts.length > 0) lines.push(FACTS_HEADER, ...facts.map((line) => '- ' + line));
    return lines.length > 0 ? fit(lines) : '';
  });
}

function byId(all) {
  const map = new Map();
  for (const lesson of all.personal.concat(all.seed)) map.set(lesson.id, lesson);
  return map;
}

function triggerOf(lesson) {
  const found = /^(bash|path):(.+)$/.exec(String(lesson.trigger || ''));
  return found ? { kind: found[1], text: found[2] } : null;
}

function pathHit(lesson, files) {
  const trigger = triggerOf(lesson);
  return Boolean(trigger) && trigger.kind === 'path' && files.some((file) => lessons.globMatch(trigger.text, file));
}

/**
 * Lessons for a task card as '<id> <text>' lines, at most 3: a path trigger fits the files of the card, or the role holds "builder".
 * @remarks Appends lesson.loaded (via "task") when lessons were delivered.
 */
function taskLines(ctx, options) {
  return safe(ctx, 'taskLines', [], () => {
    const files = ((options && options.files) || []).map((file) => String(file).replace(/\\/g, '/'));
    const all = lessons.readAll(ctx);
    const map = byId(all);
    const base = { phase: 'build', paths: files, max: 1000, jit: false };
    const forBuilder = lessons.matchIn(all, queryOf(ctx, Object.assign({ role: 'builder' }, base))).ids
      .filter((id) => !triggerOf(map.get(id)) || pathHit(map.get(id), files));
    const byPath = lessons.matchIn(all, queryOf(ctx, Object.assign({ role: 'main' }, base))).ids.filter((id) => pathHit(map.get(id), files));
    const hits = forBuilder.filter((id) => pathHit(map.get(id), files));
    const ids = Array.from(new Set(hits.concat(byPath, forBuilder))).slice(0, TASK_MAX);
    record(ctx, 'task', 'build', 'builder', ids);
    return ids.map((id) => `${id} ${map.get(id).text}`);
  });
}

function relPath(ctx, file) {
  if (typeof file !== 'string' || file === '') return null;
  const abs = path.resolve(ctx.cwd || ctx.repo.top, file);
  const rel = path.relative(ctx.repo.top, abs);
  return rel === '' || rel.startsWith('..') || path.isAbsolute(rel) ? null : rel.replace(/\\/g, '/');
}

function fitsCall(lesson, command, rel) {
  const trigger = triggerOf(lesson);
  if (!trigger) return false;
  if (trigger.kind === 'bash') return command !== '' && command.includes(trigger.text);
  return rel !== null && lessons.globMatch(trigger.text, rel);
}

function markOnce(ctx, input, id) {
  const dir = path.join(ctx.feature.dir, 'jit');
  const session = String(input.session_id || ctx.sessionId || 'none').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 8) || 'none';
  const agent = input.agent_id ? String(input.agent_id).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 12) || 'agent' : 'main';
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(path.join(dir, `${session}.${agent}.${id}`), '', { flag: 'wx' });
    return true;
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  }
}

/**
 * Lessons whose trigger fits a tool call that passes: { ids, text } or null. Each lesson once per session and agent. At most 3 lines.
 * input = the hook input (tool_name, tool_input, session_id, agent_id, agent_type).
 * @remarks Writes a marker file under <feature folder>/jit/ and appends lesson.loaded (via "jit"). Never call it on a deny.
 */
function jit(ctx, input) {
  return safe(ctx, 'jit', null, () => {
    if (!isArmed(ctx) || !input || typeof input !== 'object') return null;
    const tool = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
    const command = typeof tool.command === 'string' ? tool.command.slice(0, COMMAND_CHARS) : '';
    const rel = relPath(ctx, tool.file_path || tool.notebook_path);
    if (command === '' && rel === null) return null;
    const role = roleOf(input.agent_type);
    const all = lessons.readAll(ctx);
    const map = byId(all);
    const found = lessons.matchIn(all, queryOf(ctx, { phase: 'any', role, max: 1000, jit: false })).ids.filter((id) => fitsCall(map.get(id), command, rel));
    const ids = [];
    for (const id of found) {
      if (ids.length >= JIT_MAX) break;
      if (markOnce(ctx, input, id)) ids.push(id);
    }
    if (ids.length === 0) return null;
    record(ctx, 'jit', phaseOf(ctx) || 'any', role, ids);
    return { ids, text: ids.map((id) => JIT_LINE(id, map.get(id).text)).join('\n') };
  });
}

/** Taste lines for the UI brief as '<id> <text>', newest first, at most 8. options.scope: that scope and "all". */
function tasteLines(ctx, options) {
  return safe(ctx, 'tasteLines', [], () => {
    const scope = (options && options.scope) || 'all';
    return lessons.readAll(ctx).taste
      .filter((line) => !line.state && (scope === 'all' || !line.scope || line.scope === 'all' || line.scope === scope))
      .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || a.id.localeCompare(b.id))
      .slice(0, TASTE_MAX).map((line) => `${line.id} ${line.text}`);
  });
}

function openIncidents(ctx, feature) {
  const store = require('./store');
  const incidents = require('./incidents');
  const all = store.ledger.read(store.paths.featurePaths(ctx.controlRoot, feature).ledger).events;
  const from = incidents.windowOf(all).from;
  return incidents.build(all.filter((event) => event.seq > from), all).length;
}

/** One line per older feature of this repo that has incidents after its last retrospective. At most 3. */
function catchUp(ctx) {
  return safe(ctx, 'catchUp', [], () => {
    if (!ctx.repo || !ctx.controlRoot) return [];
    const store = require('./store');
    const own = ctx.feature ? ctx.feature.name : null;
    const names = Array.from(new Set(store.listFeatures(ctx.repo).filter((item) => item.kind !== 'child' && item.kind !== 'quick' && item.feature !== own)
      .map((item) => item.feature))).sort().slice(0, CATCH_UP_SCAN);
    const lines = [];
    for (const name of names) {
      if (lines.length >= CATCH_UP_MAX) break;
      const n = safe(ctx, 'catchUp ' + name, 0, () => openIncidents(ctx, name));
      if (n > 0) lines.push(`forge: feature "${name}" has ${n} incident${n === 1 ? '' : 's'} with no retrospective: forgectl retro --feature ${name}`);
    }
    return lines;
  });
}

module.exports = {
  resumeLines, nextBlock, subagentText, taskLines, jit, tasteLines, waiting, catchUp, phaseOf, factLines, fileWarnings,
  FACTS_HEADER, RESUME_HEADER, WAITING, JIT_LINE, MAX_CHARS,
};
