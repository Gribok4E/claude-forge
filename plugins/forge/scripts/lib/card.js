'use strict';
const fs = require('node:fs');
const path = require('node:path');
const guides = require('./guides');

const MAX_NEXT = 150;
const MAX_STATUS = 9;
const MAX_RESUME = 15;
const CARD_CAPS = { status: 2, next: 8, resume: 3 };
const CARD_NAME = /^[a-z][a-z0-9-]*\.js$/;
const MAX_DOC_FOLDERS = 200;
const GUIDE_OF_PHASE = {
  none: 'intake', discover: 'discover', spec: 'spec', ui: 'ui', design: 'design', plan: 'plan', build: 'build',
  finish: 'finish', done: 'fix', program: 'program', product: 'program', quick: 'quick',
};
const SMALL_GUIDE = 'small';
const PROGRAM_GUIDE_OF_PHASE = { discover: 'discover-product' };
const GUIDE_OF_GATE = { spec: 'spec', 'ui-kit': 'ui', 'ui-flows': 'ui', design: 'design', plan: 'plan', finish: 'finish', product: 'program' };
const LOCK_WHY = {
  none: 'not approved', proposed: 'waiting for approval', stale: 'changed after approval', redo: 'changed after it was presented', uncovered: 'has no coverage row for a new ID',
  damaged: 'record damaged', newer: 'written by a newer forge', ambiguous: 'two features fit',
};
const ADOPT_CMD = '/forge:approve adopt';
const AFTER_FINISH = [
  'Show the push command and the pull request text, each in one code block. Do not type the push command into the shell. Then stop.',
  'The full step: forgectl guide finish, step 13.',
];
const AFTER_FIX = [
  'Show the push command, the reply table and the pull request text, each in one code block. Do not type the push command into the shell. Never post a comment. Then stop.',
  'The full step: forgectl guide fix, step 9.',
];
const QUIET_EVENTS = new Set(['cmd.run', 'check.mismatch', 'session.bound', 'forge.updated', 'ledger.repaired']);

function oneLine(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function cut(text, max) {
  const flat = oneLine(text);
  return flat.length > max ? flat.slice(0, max - 3) + '...' : flat;
}

function storeOf() {
  return require('./store');
}

function isBroken(ctx) {
  return Boolean(ctx.lookup && (ctx.lookup.error || ctx.lookup.ambiguous));
}

/** The lines "check: ..." of the consistency check of a ctx, plus the ambiguous lookup. */
function checkLines(ctx) {
  const lines = (ctx.check || []).filter((item) => item && item.line).map((item) => 'check: ' + item.line);
  if (ctx.lookup && ctx.lookup.ambiguous) {
    lines.push(`check: two features fit this checkout: ${(ctx.lookup.candidates || []).join(', ')}. Run /forge:doctor`);
  }
  return lines;
}

function tierText(c) {
  if (c.kind === 'program' || c.kind === 'quick') return c.kind;
  return `tier ${c.tier || '?'}, ${c.depth || 'standard'}`;
}

function phaseText(s) {
  let text = s.phase;
  if (s.milestone !== null && s.milestone !== undefined) {
    text += `, milestone ${s.milestone}` + (s.milestones ? ` of ${s.milestones}` : '');
  }
  return text;
}

function gateMark(gate) {
  if (gate.own === 'approved') return gate.effective ? 'ok' : 'blocked';
  if (gate.own === 'none') return '-';
  return gate.own === 'redo' ? 'changed' : gate.own;
}

function gatesLine(s) {
  return 'gates: ' + (s.gates.length > 0 ? s.gates.map((gate) => `${gate.gate} ${gateMark(gate)}`).join(' | ') : 'none');
}

function codeText(s) {
  if (s.lock.code !== 'locked') return 'code: ' + s.lock.code;
  const why = LOCK_WHY[s.lock.why] || s.lock.why;
  return `code: locked (${s.lock.gate ? s.lock.gate + ' ' : ''}${why})`;
}

function hooksText(ctx) {
  return ctx.alive && ctx.alive.fresh ? 'alive' : 'not running';
}

function scopeName(s) {
  return s.milestone !== null && s.milestone !== undefined ? 'm' + s.milestone : 'final';
}

function evidenceText(ctx, s) {
  if (s.evidence === null || s.evidence === undefined) return null;
  let text = `evidence ${scopeName(s)}: ${s.evidence}`;
  const k05 = (ctx.check || []).find((item) => item && item.code === 'K05');
  if (s.evidence === 'stale' && k05 && Array.isArray(k05.names) && k05.names.length > 0) {
    const more = (k05.count || k05.names.length) - 1;
    text += ` (code changed after the green run: ${k05.names[0]}${more > 0 ? ` and ${more} more` : ''})`;
  }
  return text;
}

function tasksText(c) {
  const ids = Object.keys(c.tasks || {});
  const of = (state) => ids.filter((id) => c.tasks[id].state === state);
  const parts = [];
  const green = of('green');
  const red = of('red');
  const started = of('started');
  const done = of('done');
  if (done.length > 0) parts.push(`${done.length} done`);
  if (green.length > 0) parts.push(`${green.length} green`);
  if (red.length > 0) parts.push(`${red.length} red (${red.slice(0, 3).join(', ')}${red.length > 3 ? ', ...' : ''})`);
  if (started.length > 0) parts.push(`${started.length} started`);
  const counters = c.counters || {};
  return `tasks: ${parts.length > 0 ? parts.join(', ') : 'none'} | notes ${counters.notes || 0} | denied ${counters.denied || 0}`;
}

function limitsText(s) {
  if (!s.limits || s.limits.length === 0) return 'limits: none';
  return 'limits: ' + s.limits[0] + (s.limits.length > 1 ? ` (+${s.limits.length - 1} more)` : '');
}

function noFeatureLines(ctx) {
  const lines = [];
  if (ctx.lookup && ctx.lookup.error) lines.push(`forge ${ctx.version} | the registry of this repository is damaged. Run: forgectl doctor --repair`);
  else if (ctx.lookup && ctx.lookup.ambiguous) lines.push(`forge ${ctx.version} | no single feature fits this checkout`);
  else lines.push(`forge ${ctx.version} | no feature on branch "${ctx.branch || '(detached)'}". The user starts one with /forge:start <idea>`);
  return lines.concat(checkLines(ctx));
}

function fitChecks(checks, room) {
  if (checks.length === 0) return ['check: none'];
  if (checks.length <= room) return checks;
  return checks.slice(0, room - 1).concat(`check: ${checks.length - room + 1} more: run forgectl status`);
}

function cardModules(ctx) {
  const dir = path.join(ctx.pluginRoot, 'scripts', 'cards');
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((file) => CARD_NAME.test(file)).sort();
  } catch (err) {
    return [];
  }
  const mods = [];
  for (const file of files) {
    try {
      const mod = require(path.join(dir, file));
      if (mod && typeof mod === 'object') mods.push({ mod, order: Number.isFinite(mod.order) ? mod.order : 100, file });
    } catch (err) {
      continue;
    }
  }
  return mods.sort((a, b) => a.order - b.order || (a.file < b.file ? -1 : 1)).map((item) => item.mod);
}

/** Lines of the card modules in scripts/cards/ for one card kind ('status', 'next', 'resume'), in their order. A module that fails gives no line. */
function extraLines(ctx, kind) {
  const lines = [];
  for (const mod of cardModules(ctx)) {
    if (typeof mod[kind] !== 'function') continue;
    try {
      const own = mod[kind](ctx);
      if (!Array.isArray(own)) continue;
      lines.push(...own.filter((line) => typeof line === 'string' && line.trim() !== '').slice(0, CARD_CAPS[kind]).map(oneLine));
    } catch (err) {
      continue;
    }
  }
  return lines;
}

/** The "next" lines of the card module "change": not empty while a change is open. */
function changeLines(ctx) {
  const mod = cardModules(ctx).find((item) => item.name === 'change' && typeof item.next === 'function');
  if (!mod) return [];
  try {
    const own = mod.next(ctx);
    return Array.isArray(own) ? own.filter((line) => typeof line === 'string' && line.trim() !== '').slice(0, CARD_CAPS.next).map(oneLine) : [];
  } catch (err) {
    return [];
  }
}

function hasFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch (err) {
    return false;
  }
}

function knownDocs(ctx) {
  const known = new Set();
  for (const item of storeOf().listFeatures(ctx.repo)) {
    known.add('docs/' + item.feature);
    try {
      const docs = storeOf().controlLib.load(path.join(ctx.controlRoot, item.feature)).docsPath;
      if (typeof docs === 'string') known.add(docs);
    } catch (err) {
      continue;
    }
  }
  return known;
}

/** One warning line when docs/<name>/verify.md exists but neither this branch nor the registry has a record for it; else no line. */
function lostDocsLines(ctx) {
  if (!ctx.repo || ctx.feature || isBroken(ctx)) return [];
  try {
    const docs = path.join(ctx.repo.top, 'docs');
    const names = fs.readdirSync(docs, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
      .sort().slice(0, MAX_DOC_FOLDERS).filter((name) => hasFile(path.join(docs, name, 'verify.md')));
    if (names.length === 0) return [];
    const known = knownDocs(ctx);
    const lost = names.filter((name) => !known.has('docs/' + name));
    if (lost.length === 0) return [];
    const more = lost.length > 1 ? ` (and ${lost.length - 1} more)` : '';
    return [`forge: documents found in docs/${lost[0]}${more}, but this branch is not armed. To take them over the user types /forge:approve adopt`];
  } catch (err) {
    return [];
  }
}

/** The next step; in phase quick after a green quick check on a clean, committed tree it is the reviewer brief. */
function nextOf(ctx, s) {
  if (s.phase !== 'quick' || !ctx.feature) return s.next;
  try {
    const quick = require('./quick');
    const round = quick.roundOf(ctx.feature.control);
    if (!round.base) return s.next;
    const last = storeOf().lastEvent(ctx, 'quick.checked', (event) => (event.data.round || 1) === round.n);
    if (!last || last.data.ok !== true) return s.next;
    const size = quick.measure(ctx);
    if (size.uncommitted !== 0 || size.files === 0) return s.next;
    return { who: 'claude', cmd: `forgectl brief reviewer --range ${round.base.slice(0, 12)}..HEAD, then report` };
  } catch (err) {
    return s.next;
  }
}

/** The status block. At most 9 lines; options.all prints every check line and every card module line. */
function statusLines(ctx, options) {
  if (!ctx.feature) {
    const none = noFeatureLines(ctx).concat(isBroken(ctx) ? [] : extraLines(ctx, 'status'));
    return options && options.all ? none : none.slice(0, MAX_STATUS);
  }
  const c = ctx.feature.control;
  const s = ctx.state();
  const lines = [
    `forge ${ctx.version} | ${ctx.feature.name} | branch ${c.branch || ctx.branch || '(none)'} | ${tierText(c)}`,
    `phase: ${phaseText(s)}${s.state === 'paused' ? ' (paused)' : ''}${s.awaited ? ', waiting for the user' : ''} | ${codeText(s)} | hooks: ${hooksText(ctx)}`,
    gatesLine(s),
  ];
  const evidence = evidenceText(ctx, s);
  if (evidence) lines.push(evidence);
  lines.push(tasksText(c), limitsText(s));
  const checks = checkLines(ctx);
  const room = MAX_STATUS - lines.length - 1;
  lines.push(...(options && options.all ? (checks.length > 0 ? checks : ['check: none']) : fitChecks(checks, room)));
  const next = nextOf(ctx, s);
  lines.push(`next (${next.who}): ${next.cmd}`);
  const extra = extraLines(ctx, 'status');
  return lines.concat(options && options.all ? extra : extra.slice(0, Math.max(0, MAX_STATUS - lines.length)));
}

function ago(ctx, t) {
  const ms = ctx.now().getTime() - new Date(t).getTime();
  if (!Number.isFinite(ms) || ms < 0) return null;
  const min = Math.floor(ms / 60000);
  if (min < 60) return `${min} min ago`;
  return min < 2880 ? `${Math.floor(min / 60)} h ago` : `${Math.floor(min / 1440)} d ago`;
}

function eventText(event) {
  const d = event.data || {};
  if (event.type === 'note.added') return `note "${cut(d.text || '', 40)}"`;
  if (event.type === 'verify.recorded') return `verify.recorded ${d.scope || ''} ${d.verdict || ''}`.trim();
  const subject = d.task || d.gate || (d.milestone !== undefined ? 'm' + d.milestone : '');
  return subject ? `${event.type} ${subject}` : event.type;
}

function lastEventsText(ctx) {
  let list = [];
  try {
    list = storeOf().events(ctx, { where: (event) => !QUIET_EVENTS.has(event.type), last: 3 }).reverse();
  } catch (err) {
    return 'last events: cannot be read';
  }
  if (list.length === 0) return 'last events: none';
  const first = ago(ctx, list[0].t);
  return 'last events: ' + list.map((event, i) => eventText(event) + (i === 0 && first ? ` (${first})` : '')).join(' | ');
}

function currentTaskText(c) {
  const ids = Object.keys(c.tasks || {}).filter((id) => !['green', 'done'].includes(c.tasks[id].state));
  if (ids.length === 0) return 'current task: none';
  const id = ids[ids.length - 1];
  return `current task: ${id} (${c.tasks[id].state})`;
}

/** The resume card of SessionStart. At most 15 lines; 2 exact lines when the session is not bound; without a feature only the "documents found" warning. */
function resumeLines(ctx, options) {
  if (!ctx.feature) return lostDocsLines(ctx);
  const c = ctx.feature.control;
  const name = ctx.feature.name;
  const s = ctx.state();
  if (s.state === 'paused') return [`Forge feature "${name}" is paused on this branch. The user resumes it with /forge:start`];
  if (s.state === 'done') return extraLines(ctx, 'resume').slice(0, MAX_RESUME);
  if (s.state === 'quick') return [];
  if (!options || !options.bound) {
    return [
      `Forge feature "${name}" is active on this branch (phase ${s.phase}${s.awaited ? `, waiting for ${s.next.cmd}` : ''}).`,
      'Type /forge:start to continue it. Do not continue it on your own.',
    ];
  }
  const evidence = s.evidence === null || s.evidence === undefined ? '' : ` | evidence ${scopeName(s)}: ${s.evidence}`;
  const lines = [
    'Forge state, read from files now. It wins over any summary above.',
    `feature ${name} | branch ${c.branch || ctx.branch || '(none)'} | ${tierText(c)} | forge ${ctx.version}`,
    `phase ${phaseText(s)}${s.awaited ? `, waiting for ${s.next.cmd}` : ''} | ${codeText(s)}`,
    gatesLine(s),
    currentTaskText(c) + evidence,
    lastEventsText(ctx),
  ];
  if (s.limits && s.limits.length > 0) lines.push(limitsText(s));
  lines.push(...fitChecks(checkLines(ctx), 3));
  lines.push(`next${s.next.who === 'user' ? ' (user)' : ''}: ${s.next.cmd}`);
  return lines.concat(extraLines(ctx, 'resume').slice(0, Math.max(0, MAX_RESUME - lines.length)));
}

/** Guide name of a phase, or null when the phase has no guide. kind 'program' gets the guide "discover-product" in phase discover. */
function guideOfPhase(phase, kind) {
  if (kind === 'program' && PROGRAM_GUIDE_OF_PHASE[phase]) return PROGRAM_GUIDE_OF_PHASE[phase];
  return GUIDE_OF_PHASE[phase] || null;
}

function guideAfterGate(s) {
  const at = s.gates.findIndex((gate) => gate.gate === s.awaited);
  const next = at === -1 ? null : s.gates[at + 1];
  if (!next) return 'fix';
  return GUIDE_OF_GATE[next.gate] || 'build';
}

function lessonLines(ctx, phase, options) {
  let match = options && options.lessons;
  if (!match) {
    try {
      match = require('./lessons').match;
    } catch (err) {
      return [];
    }
  }
  if (typeof match !== 'function') return [];
  const c = ctx.feature ? ctx.feature.control : null;
  try {
    const list = match(ctx, { phase, stack: (c && c.extra && c.extra.stack) || null, max: 5, via: 'next' });
    return (Array.isArray(list) ? list : []).slice(0, 5).map((text) => 'lesson: ' + oneLine(text));
  } catch (err) {
    return [`lesson: the lessons could not be read (${oneLine(err.message)})`];
  }
}

function limitLines(s) {
  if (!s.limits || s.limits.length === 0) return [];
  return s.limits.map((text) => 'limits: ' + text).concat('Stop and ask the user before any other step.');
}

function damagedCard(ctx, s, name) {
  const cmd = s.phase === 'damaged' ? s.next.cmd : ctx.lookup && ctx.lookup.error ? 'forgectl doctor --repair' : '/forge:doctor';
  const steps = cmd.startsWith('forgectl propose adopt ')
    ? [`Run: forgectl propose adopt ${name}`, `Then the user types: ${ADOPT_CMD}`]
    : [cmd.startsWith('/') ? `The user types: ${cmd}` : cmd.startsWith('forgectl ') ? `Run: ${cmd}` : `The user runs: ${cmd}`];
  return [`forge: ${name} | record damaged | code locked`].concat(checkLines(ctx), steps, ['Stop here. Do not edit code.']);
}

function waitingCard(ctx, s, name) {
  const gate = s.awaited;
  const isDocument = s.lock.code === 'locked' || s.phase === 'product';
  const lines = [
    `forge: ${name} | phase ${s.phase} | waiting for the user`,
    `The user types: ${s.next.cmd}`,
    isDocument
      ? `Stop here. Do not edit code. Feedback from the user: change the document, then run forgectl propose ${gate} again.`
      : `Stop here. Feedback from the user: run forgectl rework, change the code, run verify, then run forgectl propose ${gate} again.`,
  ];
  if (ctx.feature.control.depth === 'deep') {
    lines.push(`Allowed while waiting: read-only preparation of the next phase (guide: ${guideAfterGate(s)})`);
  }
  return lines.concat(checkLines(ctx), extraLines(ctx, 'next'));
}

function headLines(ctx, s, name) {
  const c = ctx.feature ? ctx.feature.control : null;
  const evidence = evidenceText(ctx, s);
  const next = nextOf(ctx, s);
  return [
    `forge: ${name} | phase ${phaseText(s)} | ${c ? tierText(c) : `branch ${ctx.branch || '(detached)'}`}`,
    `${codeText(s)}${evidence ? ' | ' + evidence : ''} | hooks: ${hooksText(ctx)}`,
    `next (${next.who}): ${next.cmd}`,
  ];
}

function guideLines(ctx, name, room) {
  let guide;
  try {
    guide = guides.read(ctx, name);
  } catch (err) {
    if (err.code === 'ENOGUIDE') err.guide = name;
    throw err;
  }
  if (!guide.cut && guide.lines.length <= room) return guide.lines;
  return guide.lines.slice(0, Math.max(0, room - 1)).concat(`... the guide is cut. Full text: forgectl guide ${name}`);
}

function smallLines(ctx, room) {
  if (!guides.list(ctx).includes(SMALL_GUIDE)) return [`forge: guide "${SMALL_GUIDE}" is missing in this plugin version`];
  return guideLines(ctx, SMALL_GUIDE, room);
}

function isSmall(ctx, s) {
  const c = ctx.feature ? ctx.feature.control : null;
  return Boolean(c) && c.tier === 'S' && (c.kind || 'feature') === 'feature' && s.phase !== 'done';
}

function openFixLines(ctx) {
  if (!ctx.feature) return [];
  const events = storeOf().events(ctx, { type: ['fix.opened', 'fix.closed'] });
  const last = events[events.length - 1];
  if (!last || last.type !== 'fix.opened') return [];
  const n = last.data.n;
  let open = [];
  try {
    open = require('./findings').list(ctx, { open: true, fix: n });
  } catch (err) {
    open = [];
  }
  const lines = [`fix F${n} is open (${last.data.kind || '?'}): follow forgectl guide fix. Every finding of the fix is closed before forgectl propose finish.`];
  for (const f of open.slice(0, 5)) lines.push(cut(`open finding ${f.id} ${f.severity}: ${f.title}`, 240));
  if (open.length > 5) lines.push(`and ${open.length - 5} more open findings of F${n}`);
  if (open.length === 0) lines.push(`no finding of F${n} is recorded yet: record each one first (forgectl guide fix)`);
  return lines;
}

function nextParts(ctx, options) {
  const s = ctx.state();
  const name = ctx.feature ? ctx.feature.name : 'no feature';
  const only = (head) => ({ head, guide: [] });
  if (s.phase === 'damaged' || isBroken(ctx)) return only(damagedCard(ctx, s, name));
  const lines = limitLines(s);
  if (s.awaited) return only(lines.concat(waitingCard(ctx, s, name)));
  lines.push(...headLines(ctx, s, name), ...checkLines(ctx));
  if (s.reopened && s.state !== 'paused') {
    const change = changeLines(ctx);
    if (change.length > 0) return only(lines.concat(change));
  }
  if (s.reopened && s.lock.upgrade && s.state !== 'paused') return only(lines.concat(`Run: ${s.next.cmd.split(',')[0]} . Show its output and stop. The user then types the approval.`));
  if (s.reopened || s.state === 'paused') return only(lines.concat('Stop here. Tell the user the lines above.'));
  if (s.phase === 'done' && s.next.who === 'claude') return only(lines.concat(/--update/.test(s.next.cmd) ? AFTER_FIX : AFTER_FINISH));
  const guide = guideOfPhase(s.phase, ctx.feature ? ctx.feature.control.kind : null);
  if (!guide) return only(lines);
  const fix = s.phase === 'done' ? [] : openFixLines(ctx);
  lines.push(...fix, ...lessonLines(ctx, s.phase, options), ...extraLines(ctx, 'next'));
  const head = lines.slice(0, MAX_NEXT);
  let text = isSmall(ctx, s) ? smallLines(ctx, MAX_NEXT - head.length) : [];
  if (fix.length > 0 && guide !== 'fix') text = text.concat(guideLines(ctx, 'fix', MAX_NEXT - head.length - text.length));
  return { head, guide: text.concat(guideLines(ctx, guide, MAX_NEXT - head.length - text.length)).slice(0, MAX_NEXT - head.length) };
}

/** The card of forgectl next. At most 150 lines. With a reopened gate it stops, or it shows the open change. Tier S gets the guide "small" before the guide of the phase. An open fix adds its findings and the guide "fix" before the guide of the phase. Throws ENOGUIDE (err.guide = name) when the guide of the phase is missing. options.lessons replaces lessons.match. */
function nextLines(ctx, options) {
  const parts = nextParts(ctx, options);
  return parts.head.concat(parts.guide);
}

/**
 * Print the card of forgectl next to ctx.out.
 * <remarks>Guide lines are printed whole. The other lines are cut at 240 characters.</remarks>
 */
function printNext(ctx, options) {
  const parts = nextParts(ctx, options);
  ctx.out.lines(parts.head);
  if (typeof ctx.out.longLines === 'function') ctx.out.longLines(parts.guide);
  else ctx.out.lines(parts.guide);
}

module.exports = { statusLines, resumeLines, nextLines, printNext, checkLines, guideOfPhase, extraLines, lostDocsLines, MAX_NEXT };
