'use strict';
const causes = require('./causes');

const MAX_SLOTS = 3;
const HEAVY_KINDS = ['escape', 'human', 'user'];
const REDO_KINDS = ['rework', 'reject'];
const AGENT_YIELD = { reviewer: 'review', attacker: 'attack', 'ui-reviewer': 'ui' };
const CHECK_EVENTS = {
  'coldstart.run': 'coldstart', 'stacklint.run': 'stacklint', 'diffcheck.run': 'diffcheck', 'rules.linted': 'rules',
  'signals.linted': 'signals', 'sabotage.run': 'sabotage', 'coverage.run': 'coverage', 'trace.run': 'trace', 'cites.checked': 'cite',
};
const RETRO_COMMAND = 'retro';
const FINDING_EVENTS = ['finding.judged', 'finding.closed'];

function dataOf(event) {
  return event && event.data && typeof event.data === 'object' ? event.data : {};
}

function isModelIncident(event) {
  return event.type === 'incident.recorded';
}

function hasRef(event) {
  return Number.isInteger(dataOf(event).ref);
}

/** The round of each gate.proposed event: seq -> n. The count starts again after an approval of the gate. */
function proposalRounds(all) {
  const open = {};
  const rounds = new Map();
  for (const event of all) {
    const gate = dataOf(event).gate;
    if (typeof gate !== 'string') continue;
    if (event.type === 'gate.proposed') {
      open[gate] = (open[gate] || 0) + 1;
      rounds.set(event.seq, open[gate]);
    } else if (event.type === 'gate.approved') {
      open[gate] = 0;
    }
  }
  return rounds;
}

function findingFacts(all) {
  const facts = new Map();
  for (const event of all) {
    if (event.type === 'finding.added') facts.set(dataOf(event).id, { source: dataOf(event).source, severity: dataOf(event).severity });
  }
  return facts;
}

/** A copy of the event with the facts a machine rule needs: the round of a proposal, the source and severity of a judged or closed finding. */
function enrich(event, rounds, facts) {
  if (event.type === 'gate.proposed') return Object.assign({}, event, { data: Object.assign({}, dataOf(event), { round: rounds.get(event.seq) || 1 }) });
  if (FINDING_EVENTS.includes(event.type)) return Object.assign({}, event, { data: Object.assign({}, facts.get(dataOf(event).id), dataOf(event)) });
  return event;
}

function toldByModel(all, event) {
  const gate = dataOf(event).gate;
  let previous = 0;
  for (const other of all) {
    if (other.type === 'gate.proposed' && dataOf(other).gate === gate && other.seq < event.seq) previous = other.seq;
  }
  return all.some((other) => isModelIncident(other) && dataOf(other).gate === gate && !hasRef(other) && other.seq > previous && other.seq < event.seq);
}

function machineIncident(event, rule) {
  const d = dataOf(event);
  return {
    seq: event.seq, seqs: [event.seq], rule: rule.rule, kind: rule.kind, cause: rule.cause, by: 'machine', explained: false, count: 1,
    what: rule.rule, task: d.task, gate: d.gate, milestone: d.milestone, missed_by: undefined, src: 'run',
  };
}

function modelIncident(event) {
  const d = dataOf(event);
  return {
    seq: event.seq, seqs: [event.seq], rule: 'model', kind: d.kind || 'other', cause: d.cause, by: 'model', explained: true, count: 1,
    what: d.text, task: d.task, gate: d.gate, milestone: d.milestone, missed_by: d.missed_by, src: d.src || 'text',
  };
}

function explain(incident, event) {
  const d = dataOf(event);
  incident.cause = d.cause;
  incident.explained = true;
  if (d.text) incident.what = d.text;
  if (d.missed_by) incident.missed_by = d.missed_by;
  if (d.kind) incident.kind = d.kind;
  if (d.src) incident.src = d.src;
}

/** The finding ids with a confirmed verdict: id -> seq of the first one. */
function confirmedFindings(all) {
  const seen = new Map();
  for (const event of all) {
    const d = dataOf(event);
    if (event.type === 'finding.judged' && d.verdict === 'confirmed' && !seen.has(d.id)) seen.set(d.id, event.seq);
  }
  return seen;
}

/** Put what the close of a finding says on its incident: the check that missed it, and the cause when it is a known code. */
function closeFinding(incident, event, vocab) {
  const d = dataOf(event);
  incident.missed_by = d.missedBy;
  if (!incident.explained && causes.cause(d.cause, vocab)) {
    incident.cause = d.cause;
    incident.explained = true;
  }
}

/**
 * The incidents of a window of ledger events. allEvents = every event of the feature (default: the window).
 * Events of one machine rule with the same key are one incident with a count. An incident.recorded event with a ref
 * explains its machine incident, also when it was written after the window.
 * @remarks A finding is one incident with count 1: its close adds to the incident of its confirmed verdict, and makes one when there was no verdict
 * (missedBy, or a review blocker or major fixed with a test).
 */
function build(events, allEvents) {
  const all = Array.isArray(allEvents) && allEvents.length > 0 ? allEvents : events;
  const vocab = causes.load();
  const rounds = proposalRounds(all);
  const facts = findingFacts(all);
  const list = [];
  const bySeq = new Map();
  const bursts = new Map();
  const confirmed = confirmedFindings(all);
  const first = events.length > 0 ? events[0].seq : 0;
  for (const event of events) {
    if (isModelIncident(event)) continue;
    const full = enrich(event, rounds, facts);
    const rule = causes.findRule(full, vocab);
    if (!rule) continue;
    if (rule.rule === 'gate-rejected' && toldByModel(all, event)) continue;
    const closed = event.type === 'finding.closed';
    if (closed && confirmed.has(dataOf(event).id) && confirmed.get(dataOf(event).id) < first) continue;
    const key = FINDING_EVENTS.includes(event.type)
      ? 'finding|' + String(dataOf(event).id)
      : rule.rule + '|' + rule.key.map((name) => String(causes.field(full, name))).join('|');
    if (bursts.has(key)) {
      const known = bursts.get(key);
      if (closed) closeFinding(known, full, vocab);
      else if (!FINDING_EVENTS.includes(event.type)) known.count += 1;
      known.seqs.push(event.seq);
      bySeq.set(event.seq, known);
      continue;
    }
    const incident = machineIncident(full, rule);
    if (closed) closeFinding(incident, full, vocab);
    bursts.set(key, incident);
    bySeq.set(event.seq, incident);
    list.push(incident);
  }
  for (const event of all) {
    if (!isModelIncident(event) || !hasRef(event) || !bySeq.has(dataOf(event).ref)) continue;
    explain(bySeq.get(dataOf(event).ref), event);
  }
  for (const event of events) {
    if (!isModelIncident(event)) continue;
    if (hasRef(event) && (bySeq.has(dataOf(event).ref) || dataOf(event).ref < first)) continue;
    list.push(modelIncident(event));
  }
  return list.sort((a, b) => a.seq - b.seq);
}

function stackFits(lesson, stack) {
  const tags = String(lesson.stack || 'all').split(',');
  return tags.includes('all') || tags.some((tag) => stack.includes(tag));
}

function recurredIds(group, lessons, loaded, stack) {
  if (group.cause === 'none' || group.cause === 'other') return [];
  const first = Math.min(...group.incidents.map((incident) => incident.seq));
  const ids = [];
  for (const lesson of lessons || []) {
    if (lesson.cause !== group.cause || !stackFits(lesson, stack)) continue;
    if ((loaded || []).some((item) => item.seq < first && item.ids.includes(lesson.id))) ids.push(lesson.id);
  }
  return ids;
}

function scoreOf(group) {
  const heavy = group.incidents.some((incident) => HEAVY_KINDS.includes(incident.kind)) ? 100 : 0;
  const redo = group.incidents.filter((incident) => REDO_KINDS.includes(incident.kind)).length * 5;
  return heavy + (group.recurred.length > 0 ? 50 : 0) + Math.min(group.count, 20) + redo;
}

/**
 * Groups by cause, ranked: { slots: at most max groups, rest }. group = { cause, incidents, count, recurred, score, sort, droppedBefore }.
 * lessons: active lessons. loaded: [{ seq, ids }] of the feature. tombstones: causes the user dropped. A dropped cause gets no slot.
 */
function group(incidents, lessons, loaded, stack, tombstones, max) {
  const vocab = causes.load();
  const tags = causes.normStacks(stack || [], vocab);
  const dropped = new Set(tombstones || []);
  const byCause = new Map();
  for (const incident of incidents) {
    if (!byCause.has(incident.cause)) byCause.set(incident.cause, { cause: incident.cause, incidents: [], count: 0 });
    const item = byCause.get(incident.cause);
    item.incidents.push(incident);
    item.count += incident.count;
  }
  const ranked = [];
  for (const item of byCause.values()) {
    item.recurred = recurredIds(item, lessons, loaded, tags);
    item.score = scoreOf(item);
    const cause = causes.cause(item.cause, vocab);
    item.sort = cause ? cause.sort : 'one-off';
    item.droppedBefore = dropped.has(item.cause);
    ranked.push(item);
  }
  ranked.sort((a, b) => (b.score - a.score) || a.cause.localeCompare(b.cause));
  const limit = Number.isInteger(max) && max > 0 ? Math.min(max, MAX_SLOTS) : MAX_SLOTS;
  const open = ranked.filter((item) => !item.droppedBefore);
  const slots = open.slice(0, limit);
  return { slots, rest: ranked.filter((item) => !slots.includes(item)) };
}

/** What a retrospective records as recurred: [{ id, cause }]. */
function recurrences(groups) {
  const out = [];
  for (const item of groups || []) for (const id of item.recurred || []) out.push({ id, cause: item.cause });
  return out;
}

function stepList(events) {
  const facts = findingFacts(events);
  const steps = new Map();
  const step = (name) => {
    if (!steps.has(name)) steps.set(name, { step: name, starts: 0, yield: 0 });
    return steps.get(name);
  };
  const valid = new Map();
  let green = 0;
  for (const event of events) {
    const d = dataOf(event);
    const judged = event.type === 'finding.judged' && d.verdict === 'confirmed';
    if (judged || (event.type === 'finding.closed' && d.end === 'fixed' && Boolean(d.test))) {
      const source = (facts.get(d.id) || {}).source;
      if (!valid.has(source)) valid.set(source, new Set());
      valid.get(source).add(d.id);
    } else if (event.type === 'task.green' && d.verdict === 'pass') {
      green += 1;
    } else if (CHECK_EVENTS[event.type] && !(event.type === 'coldstart.run' && (d.mode === 'level' || d.result === 'skipped'))) {
      const item = step('check:' + CHECK_EVENTS[event.type]);
      item.starts += 1;
      if (d.ok === false || d.survived >= 1) item.yield += 1;
    }
  }
  for (const event of events) {
    const d = dataOf(event);
    if (event.type !== 'agent.started' || typeof d.role !== 'string') continue;
    const role = d.role.replace(/^forge:/, '');
    if (role !== 'builder' && !AGENT_YIELD[role]) continue;
    const item = step(`agent:${role}@${d.phase || 'any'}`);
    item.starts += 1;
    item.yield = role === 'builder' ? green : (valid.get(AGENT_YIELD[role]) || new Set()).size;
  }
  return Array.from(steps.values());
}

function isAgent(item) {
  return item.step.startsWith('agent:') ? 1 : 0;
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** Every step that started and gave nothing, agents first, more starts first, name A-Z: [{ step, starts, note }]. */
function idleSteps(events) {
  const idle = stepList(events || []).filter((item) => item.starts > 0 && item.yield === 0);
  idle.sort((a, b) => (isAgent(b) - isAgent(a)) || (b.starts - a.starts) || a.step.localeCompare(b.step));
  return idle.map((item) => {
    let note = `${plural(item.starts, 'run')}, 0 red`;
    if (isAgent(item)) note = `${plural(item.starts, 'start')}, ${item.step.startsWith('agent:builder@') ? '0 green tasks' : '0 valid findings'}`;
    return { step: item.step, starts: item.starts, note };
  });
}

/** One step of the feature that started and gave nothing: { step, starts, note }, or null. */
function idleStep(events) {
  return idleSteps(events)[0] || null;
}

/** The lesson.loaded events as [{ seq, ids }]. */
function loadedOf(events) {
  return events.filter((event) => event.type === 'lesson.loaded' && Array.isArray(dataOf(event).ids))
    .map((event) => ({ seq: event.seq, ids: dataOf(event).ids }));
}

function scopeOfArgs(args) {
  const found = /(?:^|\s)--scope(?:=|\s+)(\S+)/.exec(String(args || ''));
  return found ? found[1] : null;
}

/**
 * The open retrospective window of a list of feature events: { from, last, print }.
 * from = "to" of the last retro.done (0 when none). last = the newest seq. print = { seq, to, scope } of the last
 * "forgectl retro" that only printed (its cmd.run event), or null.
 */
function windowOf(all) {
  let from = 0;
  let print = null;
  for (const event of all) {
    const d = dataOf(event);
    if (event.type === 'retro.done' && Number.isInteger(d.to)) {
      from = Math.max(from, d.to);
      print = null;
    } else if (event.type === 'cmd.run' && event.cmd === RETRO_COMMAND && !/^close(\s|$)|--feature/.test(String(d.args || '')) && d.exit === 0) {
      print = { seq: event.seq, to: event.seq - 1, scope: scopeOfArgs(d.args) };
    }
  }
  if (print && print.to <= from) print = null;
  return { from, last: all.length > 0 ? all[all.length - 1].seq : 0, print };
}

function maxSlots(scope) {
  return typeof scope === 'string' && scope.startsWith('gate:') ? 1 : MAX_SLOTS;
}

/**
 * The retrospective of the window (from, to]: { from, to, incidents, slots, rest, byModel, unexplained, idle, loaded }.
 * input = { all, from, to, scope, lessons, stack, tombstones }. Pure.
 */
function retro(input) {
  const all = input.all || [];
  const events = all.filter((event) => event.seq > input.from && event.seq <= input.to);
  const incidents = build(events, all);
  const loaded = loadedOf(all);
  const grouped = group(incidents, input.lessons || [], loaded, input.stack || [], input.tombstones || [], maxSlots(input.scope));
  return {
    from: input.from, to: input.to, incidents, slots: grouped.slots, rest: grouped.rest,
    byModel: incidents.filter((incident) => incident.by === 'model').length,
    unexplained: incidents.filter((incident) => !incident.explained),
    idle: idleStep(all), loaded,
  };
}

function activeLessons(read) {
  const muted = new Set(read.muted || []);
  return read.personal.concat(read.seed).filter((lesson) => !lesson.state && !muted.has(lesson.id));
}

/**
 * The retrospective of the feature of a ctx: the result of retro plus { window, all }.
 * options = { to, scope }. Default "to": the seq the last "forgectl retro" printed, else the newest seq.
 */
function retroFor(ctx, options) {
  const opts = options || {};
  const store = require('./store');
  const control = ctx.feature.control;
  const all = store.events(ctx);
  const window = windowOf(all);
  let to = window.last;
  if (Number.isInteger(opts.to)) to = opts.to;
  else if (window.print) to = window.print.to;
  const result = retro({
    all, from: window.from, to, scope: opts.scope || (window.print && window.print.scope) || null,
    lessons: activeLessons(require('./lessons').readAll(ctx)), stack: (control.extra && control.extra.stack) || [],
    tombstones: require('./metrics').tombstones(ctx.personal || ctx.personalDir),
  });
  return Object.assign(result, { window, all });
}

module.exports = {
  retroFor, build, group, recurrences, idleStep, idleSteps, loadedOf, windowOf, retro, maxSlots, proposalRounds, MAX_SLOTS, RETRO_COMMAND,
};
