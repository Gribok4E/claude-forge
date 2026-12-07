'use strict';
const incidents = require('../lib/incidents');
const lessons = require('../lib/lessons');
const metrics = require('../lib/metrics');
const store = require('../lib/store');

const USAGE = 'forgectl retro [--scope m<N>|finish|gate:<gate>|fix] [--feature <name>] | forgectl retro close --to <seq> [--scope ...] [--feature <name>]';
const SCOPE = /^(m[1-9]\d?|finish|fix|gate:[a-z][a-z0-9-]{0,30})$/;
const SORT_OF_KIND = { lesson: 'lesson', fact: 'fact', taste: 'taste', check: 'check' };
const DETAIL_LINES = 2;

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function parse(argv) {
  const out = { close: argv[0] === 'close' };
  const rest = out.close ? argv.slice(1) : argv;
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    if (['--scope', '--feature', '--to'].includes(flag) && i + 1 < rest.length) out[flag.slice(2)] = String(rest[i += 1]);
    else throw refusal(2, 'retro: usage: ' + USAGE);
  }
  if (out.scope !== undefined && !SCOPE.test(out.scope)) throw refusal(2, 'retro: --scope is m<N>, finish, fix or gate:<gate>');
  if (out.to !== undefined && !/^[1-9]\d{0,8}$/.test(out.to)) throw refusal(2, 'retro: --to is a seq number');
  if (out.to !== undefined && !out.close) throw refusal(2, 'retro: usage: ' + USAGE);
  return out;
}

/** The ctx of the feature to look at: this branch, or an older feature of this repo by name. */
function featureCtx(ctx, name) {
  if (name === undefined || (ctx.feature && ctx.feature.name === name)) {
    if (!ctx.feature || ctx.feature.control.state === 'paused') throw refusal(3, 'retro: no active forge feature on this branch');
    return ctx;
  }
  const missing = refusal(1, `retro: no forge feature "${name.slice(0, 64)}" in this repo`);
  if (!store.paths.validFeatureName(name)) throw missing;
  const featurePaths = store.paths.featurePaths(ctx.controlRoot, name);
  const loaded = store.controlLib.loadInfo(featurePaths.dir);
  if (loaded.control.state === null || loaded.control.damaged) throw missing;
  return Object.assign({}, ctx, {
    feature: { name, dir: featurePaths.dir, docsRel: loaded.control.docsPath || null, docsAbs: null, paths: featurePaths, control: loaded.control, refolded: false },
  });
}

function fixOpen(fctx) {
  const list = store.events(fctx, { type: ['fix.opened', 'fix.closed'] });
  return list.length > 0 && list[list.length - 1].type === 'fix.opened';
}

function atFinish(control) {
  const gates = control.gates || {};
  const finish = gates.finish || {};
  if (control.state === 'done' || finish.proposed || finish.approved || (control.evidence && control.evidence.final)) return true;
  if (control.tier === 'S' || !Number.isInteger(control.milestones) || control.milestones < 1) return false;
  for (let k = 1; k <= control.milestones; k += 1) if (!(gates['m' + k] && gates['m' + k].approved)) return false;
  return true;
}

/** True when the scope may write the "feature" metric record: finish = the feature is at finish, fix = a fix is open. */
function closesFeature(fctx, scope) {
  if (scope === 'fix') return fixOpen(fctx);
  return scope === 'finish' && atFinish(fctx.feature.control);
}

/**
 * Refuse a given --scope finish or fix on this branch when the feature is not there yet. A default scope is never refused.
 * <remarks>An older feature (--feature) is never refused: its window must close. It only gets no "feature" record.</remarks>
 */
function checkScope(ctx, fctx, scope) {
  if (fctx !== ctx || (scope !== 'finish' && scope !== 'fix') || closesFeature(fctx, scope)) return;
  if (scope === 'fix') throw refusal(1, 'retro: --scope fix needs an open fix (/forge:fix). Run forgectl retro with no --scope');
  throw refusal(1, `retro: --scope finish needs a feature at finish; this one is in phase ${ctx.state().phase}. Run forgectl retro with no --scope`);
}

function defaultScope(ctx, fctx) {
  if (fctx !== ctx) return 'finish';
  const s = ctx.state();
  if (s.phase === 'done') return fixOpen(fctx) ? 'fix' : 'finish';
  if (s.phase === 'build' && s.milestone !== null && s.milestone !== undefined) return 'm' + s.milestone;
  if (s.phase === 'build' || s.phase === 'finish') return 'finish';
  const gate = s.awaited || (s.gates.find((item) => item.own !== 'approved') || {}).gate;
  return gate ? 'gate:' + gate : 'finish';
}

function countOf(list) {
  return list.reduce((sum, incident) => sum + incident.count, 0);
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many || one + 's'}`;
}

function detailLine(incident) {
  const who = incident.by === 'model' ? incident.kind : incident.rule;
  const text = incident.what && incident.what !== incident.rule ? ': ' + incident.what : '';
  return `    seq ${incident.seq} ${who}${incident.count > 1 ? ' x' + incident.count : ''}${incident.task ? ' ' + incident.task : ''}${text}`;
}

function slotLines(ctx, retro) {
  const table = lessons.counters(ctx);
  const lines = [];
  retro.slots.forEach((slot, i) => {
    let head = `${i + 1} ${slot.cause} x${slot.count}  sort: ${slot.sort}`;
    if (slot.recurred.length > 0) {
      const id = slot.recurred[0];
      head += `  RECURRED: ${slot.recurred.join(', ')} was loaded (now ${((table[id] || {}).recurred || 0) + 1})`;
    }
    lines.push(head, ...slot.incidents.slice(0, DETAIL_LINES).map(detailLine));
    if (slot.incidents.length > DETAIL_LINES) lines.push(`    and ${slot.incidents.length - DETAIL_LINES} more`);
  });
  return lines;
}

function restLine(retro) {
  const parts = [];
  const hidden = retro.rest.filter((item) => !item.droppedBefore);
  const dropped = retro.rest.filter((item) => item.droppedBefore);
  const names = (list) => list.map((item) => `${item.cause} x${item.count}`).join(', ');
  if (hidden.length > 0) parts.push(`not shown: ${plural(hidden.length, 'cause')} (${names(hidden)}).`);
  if (dropped.length > 0) parts.push(`dropped before: ${names(dropped)}.`);
  if (retro.unexplained.length > 0) parts.push(`No cause yet: seq ${retro.unexplained.map((incident) => incident.seq).join(', ')} (forgectl incident --ref)`);
  return parts.length > 0 ? parts.join(' ') : null;
}

function loadedBefore(retro) {
  const ids = new Set();
  for (const item of retro.loaded) if (item.seq <= retro.from) for (const id of item.ids) ids.add(id);
  return ids;
}

function newlyLoaded(retro) {
  const before = loadedBefore(retro);
  const ids = new Set();
  for (const item of retro.loaded) {
    if (item.seq > retro.from && item.seq <= retro.to) for (const id of item.ids) if (!before.has(id)) ids.add(id);
  }
  return Array.from(ids).sort();
}

function queuedIn(retro) {
  return retro.all.filter((event) => event.type === 'lesson.queued' && event.seq > retro.from).map((event) => event.data);
}

function slotData(retro, queued) {
  return retro.slots.map((slot, i) => {
    const cand = queued.find((item) => item.cause === slot.cause) || queued.find((item) => item.cause === undefined && item.slot === i + 1);
    const data = { cause: slot.cause, count: slot.count, sort: cand ? SORT_OF_KIND[cand.kind] || 'lesson' : 'one-off' };
    if (cand) data.n = cand.n;
    if (slot.recurred.length > 0) data.recurred = slot.recurred;
    return data;
  });
}

/** Write what a closed window leaves: lesson.recurred, retro.done, and the metric lines. Returns warning lines. */
function closeWindow(ctx, fctx, retro, scope) {
  const table = lessons.counters(fctx);
  const t = ctx.now().toISOString();
  const repo = metrics.repoHash(fctx);
  const feature = metrics.featureHash(repo, fctx.feature.name);
  const slots = slotData(retro, queuedIn(retro));
  const records = slots.map((slot) => ({ v: 1, rec: 'slot', t, repo, feature, scope, cause: slot.cause, count: slot.count, sort: slot.sort }));
  for (const held of retro.rest.filter((item) => item.droppedBefore)) {
    records.push({ v: 1, rec: 'slot', t, repo, feature, scope, cause: held.cause, count: held.count, sort: 'held' });
  }
  for (const id of newlyLoaded(retro)) records.push({ v: 1, rec: 'lesson', t, ev: 'loaded', id, feature });
  for (const item of incidents.recurrences(retro.slots.concat(retro.rest))) {
    const count = ((table[item.id] || {}).recurred || 0) + 1;
    store.append(fctx, 'lesson.recurred', { id: item.id, cause: item.cause, count });
    records.push({ v: 1, rec: 'lesson', t, ev: 'recurred', id: item.id, cause: item.cause, feature });
  }
  store.append(fctx, 'retro.done', {
    scope, from: retro.from, to: retro.to, incidents: countOf(retro.incidents), by_model: retro.byModel,
    unexplained: retro.unexplained.length, slots, idle: retro.idle ? retro.idle.step : null,
  });
  if (closesFeature(fctx, scope)) records.push(metrics.featureRecord(fctx));
  const warnings = records.map((record) => metrics.append(ctx, record)).filter(Boolean);
  return { slots, warnings: warnings.slice(0, 1) };
}

function print(ctx, fctx, opts) {
  if (opts.scope) checkScope(ctx, fctx, opts.scope);
  const scope = opts.scope || defaultScope(ctx, fctx);
  const last = incidents.windowOf(store.events(fctx)).last;
  const retro = incidents.retroFor(fctx, { to: last, scope });
  if (retro.incidents.length === 0) {
    const done = closeWindow(ctx, fctx, retro, scope);
    ctx.out.line(`retro ${scope}: no incidents since seq ${retro.from}. Closed.`);
    ctx.out.lines(done.warnings);
    return 0;
  }
  const total = countOf(retro.incidents);
  const model = countOf(retro.incidents.filter((incident) => incident.by === 'model'));
  const causeCount = retro.slots.length + retro.rest.length;
  ctx.out.line(`retro ${scope}: ${plural(total, 'incident')} in ${plural(causeCount, 'cause')} (${model} by the model, ${total - model} by scripts, ${retro.unexplained.length} with no cause yet)`);
  ctx.out.lines(slotLines(fctx, retro));
  const rest = restLine(retro);
  if (rest) ctx.out.line(rest);
  if (retro.idle) ctx.out.line(`Step with no result in this run: ${retro.idle.step} (${retro.idle.note})`);
  const other = fctx !== ctx ? ` --feature ${fctx.feature.name}` : '';
  const how = fctx !== ctx ? 'forgectl lessons queue --cause <code> ...' : 'forgectl lessons queue --slot <n> ...';
  ctx.out.line(`Next: ${how} (at most ${retro.slots.length}), then: forgectl retro close --to ${retro.to}${other}`);
  return 0;
}

function close(ctx, fctx, opts) {
  const window = incidents.windowOf(store.events(fctx));
  const to = opts.to === undefined ? null : Number(opts.to);
  if (to !== null && to <= window.from) {
    ctx.out.line(`retro: this window is already closed (seq ${window.from}). Nothing to do.`);
    return 0;
  }
  const printed = fctx === ctx ? (window.print ? window.print.to : null) : (to !== null && to <= window.last ? to : window.last);
  if (to === null || to !== printed) {
    throw refusal(1, `retro: --to must be the seq that the last "forgectl retro" printed (${printed === null ? 'none' : printed}). Run forgectl retro again.`);
  }
  if (opts.scope) checkScope(ctx, fctx, opts.scope);
  const scope = opts.scope || (window.print && window.print.scope) || defaultScope(ctx, fctx);
  const retro = incidents.retroFor(fctx, { to, scope });
  const done = closeWindow(ctx, fctx, retro, scope);
  const queued = done.slots.filter((slot) => slot.n !== undefined).length;
  const waiting = lessons.readAll(ctx).pending.length;
  ctx.out.line(`retro closed at seq ${to}: ${plural(queued, 'candidate')} queued, ${done.slots.length - queued} one-off. Lessons waiting for the user: ${waiting} (/forge:lessons)`);
  ctx.out.lines(done.warnings);
  return 0;
}

module.exports = {
  name: 'retro',
  summary: 'Group the incidents since the last retrospective by cause and name at most 3 lesson slots',
  usage: USAGE,
  needs: { feature: false },
  run(ctx, argv) {
    const opts = parse(argv);
    const fctx = featureCtx(ctx, opts.feature);
    return opts.close ? close(ctx, fctx, opts) : print(ctx, fctx, opts);
  },
};
