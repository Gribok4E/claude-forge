'use strict';
const store = require('./store');
const evidence = require('./evidence');

const SOURCES = ['mark', 'skipped-step', 'flaky', 'baseline', 'step', 'area', 'done', 'note', 'fixed'];
const FIXED = [
  'The CI run: forge does not push.',
  'A clean machine: caches of this machine were warm.',
  'Other operating systems than this one.',
];
const FIXED_FACTS = [/^(the )?ci run\b/i, /^(a )?clean machine\b/i, /^other operating systems\b/i];
const MAX_PER_GROUP = 20;
const MAX_TEXT = 300;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function guarded(name) {
  try {
    return require(name);
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') return null;
    throw err;
  }
}

function pick(mods, name) {
  return mods && Object.prototype.hasOwnProperty.call(mods, name) ? mods[name] : guarded('./' + name);
}

function safe(fn, fallback) {
  try {
    return fn();
  } catch (err) {
    return fallback;
  }
}

/** Is the text one of the three fixed facts in other words? The fixed line already says it. */
function isFixedFact(text) {
  return FIXED.includes(text) || FIXED_FACTS.some((re) => re.test(String(text).trim()));
}

function entry(source, text, check, ids) {
  return { source, text: String(text), check: check || null, ids: Array.isArray(ids) ? ids : [] };
}

function capped(source, texts, more) {
  const out = texts.slice(0, MAX_PER_GROUP).map((text) => entry(source, text, null, []));
  if (texts.length > MAX_PER_GROUP) out.push(entry(source, `${texts.length - MAX_PER_GROUP} more ${more}`, null, []));
  return out;
}

// #region Sources

function marks(ctx) {
  const rows = safe(() => evidence.acStatus(ctx, { upTo: 'all' }), []);
  const guide = ctx.feature.docsRel ? `${ctx.feature.docsRel}/test-guide.md` : 'test-guide.md';
  return rows.filter((row) => row.state === 'manual' || row.state === 'nv').map((row) => (row.state === 'manual'
    ? entry('mark', `${row.ac} has no automated test: it is checked by hand.`, guide, [row.ac])
    : entry('mark', `${row.ac} cannot be verified on this machine.`, null, [row.ac])));
}

function latestRecords(ctx) {
  const seen = new Set();
  const out = [];
  for (const record of safe(() => evidence.list(ctx, { finished: true }), [])) {
    if (record.scope !== 'milestone' && record.scope !== 'final') continue;
    const key = `${record.scope}:${record.milestone}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(record);
  }
  return out.reverse();
}

function label(record) {
  return record.scope === 'final' ? 'final' : `M${record.milestone}`;
}

/** The reason in a line of a skipped step that only says again that the step did not run: text, '' without a reason, null for a line with a fact of its own. */
function skipReason(id, line) {
  const own = [`the step "${id}" did not measure`, id].find((head) => line === head || line.startsWith(head + ': '));
  return own === undefined ? null : line.slice(own.length + 2).replace(/\s*(Result: not|Not) verified\.$/, '').replace(/\.$/, '');
}

/** The skipped steps of all records: [{ id, at: [label], runs: [run], reasons: [text], topics: [text] }], one for each step. */
function skippedSteps(records) {
  const found = new Map();
  for (const record of records) {
    for (const step of record.steps || []) {
      if (step.status !== 'skipped') continue;
      if (!found.has(step.id)) found.set(step.id, { id: step.id, at: [], runs: [], reasons: [], topics: [] });
      const item = found.get(step.id);
      item.at.push(label(record));
      item.runs.push(record.run);
      for (const line of step.notVerified || []) {
        const reason = typeof line === 'string' ? skipReason(step.id, line) : null;
        if (reason && !item.reasons.includes(reason)) item.reasons.push(reason);
      }
    }
  }
  return [...found.values()];
}

function skippedText(item) {
  const why = item.reasons.length > 0 ? ': ' + item.reasons.join('; ') : '';
  const topics = item.topics.length > 0 ? ` Not checked by it: ${item.topics.join(', ')}.` : '';
  return `${item.at.join(', ')}: the step "${item.id}" did not run (${item.runs.join(', ')})${why}.${topics}`;
}

/** Takes the lines "<topic> (signals <step> was skipped)" out of the area lines when the list already holds that skipped step. The topic moves to its line. */
function withoutSkipLines(skipped, lines) {
  return lines.filter((line) => {
    const m = /^(.+) \(signals (\S+) was skipped\)$/.exec(line.text);
    const item = m ? skipped.find((one) => one.id === m[2]) : undefined;
    if (item && !item.topics.includes(m[1])) item.topics.push(m[1]);
    return !item;
  });
}

function flaky(records) {
  const names = [...new Set(records.flatMap((record) => record.flaky || []))].sort();
  return capped('flaky', names.map((name) => `Flaky test (failed, then passed on the same code): ${name}`), 'flaky tests');
}

function baseline(ctx, mods) {
  const lib = pick(mods, 'baseline');
  const record = lib ? safe(() => lib.read(ctx), null) : null;
  if (!record) return [];
  const failed = (record.failed || []).map((name) => `Known failing test of the baseline: ${name}`);
  const cannot = (record.cannotRun || []).map((name) => `Could not run at the baseline: ${name}`);
  return capped('baseline', failed, 'known failing tests').concat(capped('baseline', cannot, 'things that could not run'));
}

/** Is the line about a topic that the line of its skipped step names? Then the topic takes the words of the line, with the reason in them. */
function isTopic(skipped, id, line) {
  const item = skipped.find((one) => one.id === id);
  const at = item ? item.topics.findIndex((topic) => line === topic || (line.startsWith(topic + ' (') && line.endsWith(')'))) : -1;
  if (at !== -1) item.topics[at] = line;
  return at !== -1;
}

function stepLines(records, skipped) {
  const out = [];
  const seen = new Set();
  const add = (text) => {
    if (typeof text !== 'string' || text === '' || seen.has(text) || isFixedFact(text)) return;
    seen.add(text);
    out.push(entry('step', text.slice(0, MAX_TEXT), null, []));
  };
  for (const record of records) {
    const said = new Set();
    for (const step of record.steps || []) {
      for (const line of step.notVerified || []) {
        if (step.status === 'skipped' && typeof line === 'string' && (skipReason(step.id, line) !== null || isTopic(skipped, step.id, line))) said.add(line);
        else add(line);
      }
    }
    (record.notVerified || []).filter((line) => !said.has(line)).forEach(add);
  }
  return out;
}

function area(ctx, mods) {
  const signals = pick(mods, 'signals');
  if (!signals || typeof signals.notVerifiedEntries !== 'function') return [];
  const lines = safe(() => signals.notVerifiedEntries(ctx), []);
  return (Array.isArray(lines) ? lines : []).filter((text) => typeof text === 'string' && text !== '' && !isFixedFact(text)).map((text) => entry('area', text.slice(0, MAX_TEXT), null, []));
}

function approvedHashes(control) {
  const out = {};
  for (const gate of Object.values((control && control.gates) || {})) {
    if (gate && gate.approved) Object.assign(out, gate.approved.hashes || {});
  }
  return out;
}

function doneItems(ctx, mods) {
  const donelist = pick(mods, 'donelist');
  if (!donelist) return [];
  return safe(() => {
    const control = ctx.feature.control;
    const events = store.events(ctx, {});
    const catalogue = guarded('./catalogue');
    const stage = catalogue ? catalogue.pluginStage(ctx.pluginRoot) : 0;
    const options = { tier: control.tier, depth: control.depth, facts: {}, tree: ctx.live.tree(), approvedHashes: approvedHashes(control) };
    if (stage > 0) options.stage = stage;
    return donelist.itemsFor(donelist.load(ctx.pluginRoot), options)
      .filter((row) => donelist.proofState(row.item, events, options) === 'not-verified')
      .map((row) => entry('done', `Done list "${row.item.key}": ${row.item.title}.`, null, []));
  }, []);
}

function notes(ctx) {
  return store.events(ctx, { type: 'notverified.added' }).map((event) => entry('note', (event.data && event.data.text) || '', null, (event.data && event.data.ids) || []));
}

// #endregion

/**
 * The "not verified" list of the feature: list(ctx) -> [{ source, text, check, ids }].
 * The order of the sources is fixed: mark, skipped-step, flaky, baseline, step, area, done, note, fixed. The three fixed lines are always there.
 * @remarks One line per fact: a step or area line that names a fixed fact in other words is left out. A skipped step has one line with its milestones, its runs and its reasons.
 * options.modules: { baseline, signals, donelist } replaces a provider module (tests; null = not installed).
 */
function list(ctx, options) {
  if (!ctx || !ctx.feature) throw fail('ENOFEATURE', 'no forge feature on this branch');
  const mods = options && options.modules;
  const records = latestRecords(ctx);
  const skipped = skippedSteps(records);
  const areas = withoutSkipLines(skipped, area(ctx, mods));
  const steps = stepLines(records, skipped);
  return [
    ...marks(ctx),
    ...skipped.map((item) => entry('skipped-step', skippedText(item), null, [])),
    ...flaky(records),
    ...baseline(ctx, mods),
    ...steps,
    ...areas.filter((line) => !steps.some((item) => item.text === line.text)),
    ...doneItems(ctx, mods),
    ...notes(ctx),
    ...FIXED.map((text) => entry('fixed', text, null, [])),
  ];
}

/** Add one line to the list: add(ctx, text, ids) -> { seq }. Nothing removes a line. Throws EREFUSED for an empty text. */
function add(ctx, text, ids) {
  const clean = String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim();
  if (clean === '') throw fail('EREFUSED', 'the not-verified text is empty');
  const idList = (Array.isArray(ids) ? ids : String(ids || '').split(',')).map((id) => String(id).trim()).filter(Boolean);
  return ctx.append('notverified.added', { text: clean.slice(0, MAX_TEXT), ids: idList });
}

module.exports = { list, add, FIXED, SOURCES };
