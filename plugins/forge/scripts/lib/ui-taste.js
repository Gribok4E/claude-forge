'use strict';
const packet = require('./ui-packet');

const AXES = ['density', 'colour', 'shape', 'type', 'tone'];
const LOOK_AXES = { hue: 'colour', density: 'density', radius: 'shape', type: 'type' };
const MAX_CHARS = 160;
const NEEDED = 2;
const PRIVATE = /@|https?:|\/\/|\b\d{4,}\b/;

function clean(text, max) {
  return String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim().slice(0, max);
}

function scopeWords(scope) {
  const s = clean(scope, 40).toLowerCase();
  if (s === '' || s === 'all' || s === 'cell' || s === 'screen') return 'any screen';
  return /^(a|an|the|any|every)\s/.test(s) ? s : `a ${s} is shown`;
}

function hintsOf(events) {
  const hints = [];
  for (const event of events) {
    const data = event.data || {};
    if (event.type === 'ui.feedback-imported' && Array.isArray(data.taste)) {
      for (const item of data.taste) hints.push({ axis: item.axis, scope: item.scope, prefer: item.prefer, always: item.always === true, rule: item.rule || null });
    }
    if (event.type === 'ui.look-picked' && data.axes && typeof data.axes === 'object') {
      for (const key of Object.keys(LOOK_AXES)) {
        if (typeof data.axes[key] === 'string') hints.push({ axis: LOOK_AXES[key], scope: 'all', prefer: `${key} ${data.axes[key]}`, always: false, rule: null });
      }
    }
  }
  return hints.filter((hint) => AXES.includes(hint.axis) && clean(hint.prefer, 80) !== '');
}

/**
 * Taste lesson candidates of this run: [{ text, scope, axis, occurrences, rule }].
 * @remarks A candidate needs 2 occurrences, or the word "always" in the user's comment. A text with an address, a link or a long number is dropped.
 */
function candidates(ctx) {
  let events = [];
  try {
    events = require('./store').events(ctx, { type: ['ui.feedback-imported', 'ui.look-picked'] });
  } catch (err) {
    events = [];
  }
  const groups = new Map();
  for (const hint of hintsOf(events)) {
    const scope = clean(hint.scope, 40).toLowerCase() || 'all';
    const prefer = clean(hint.prefer, 80);
    const key = `${hint.axis}|${scope}|${prefer.toLowerCase()}`;
    const group = groups.get(key) || { axis: hint.axis, scope, prefer, occurrences: 0, always: false, rule: null };
    group.occurrences += 1;
    group.always = group.always || hint.always;
    group.rule = group.rule || hint.rule;
    groups.set(key, group);
  }
  const out = [];
  for (const group of groups.values()) {
    if (group.occurrences < NEEDED && !group.always) continue;
    const text = `[${group.axis}] when ${scopeWords(group.scope)}, prefer ${group.prefer}`;
    if (text.length > MAX_CHARS || PRIVATE.test(text)) continue;
    out.push({ text, scope: group.scope, axis: group.axis, occurrences: group.occurrences, rule: group.rule });
  }
  return out.sort((a, b) => b.occurrences - a.occurrences || a.text.localeCompare(b.text));
}

/** Send every candidate to the pending lessons of area 08: the number queued. A candidate never blocks a gate. */
function queue(ctx) {
  const writer = packet.dep(ctx, 'lesson-write');
  if (!writer || typeof writer.queue !== 'function') return 0;
  let n = 0;
  for (const item of candidates(ctx)) {
    try {
      const result = writer.queue(ctx, { kind: 'taste', text: item.text, scope: item.scope });
      if (result && result.ok) n += 1;
    } catch (err) {
      continue;
    }
  }
  return n;
}

module.exports = { candidates, queue, AXES };
