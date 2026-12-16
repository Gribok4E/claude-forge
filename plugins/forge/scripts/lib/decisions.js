'use strict';
const crypto = require('node:crypto');
const specdoc = require('./specdoc');

const EVENT = 'decision.recorded';
const D_ID = /^D-\d{3}$/;

/** The row of D-nnn in the decisions log: { id, state, picked, lines }, or null. */
function find(ctx, id) {
  if (!D_ID.test(String(id || '')) || !ctx || !ctx.feature) return null;
  let docs;
  try {
    docs = specdoc.loadDocs(ctx);
  } catch (err) {
    return null;
  }
  const item = docs.decisions.items.find((row) => row.id === id);
  return item ? { id, state: item.state, picked: item.f.picked || null, lines: item.lines.map((line) => line.trimEnd()) } : null;
}

/** True for a row that is decided and that forge did not pick itself. It says nothing about who wrote the row. */
function isAnswered(row) {
  return Boolean(row) && row.state === 'decided' && row.picked !== 'default';
}

function hashOf(row) {
  return 'sha256:' + crypto.createHash('sha256').update(row.lines.join('\n'), 'utf8').digest('hex');
}

/** The 6 hex characters the user types with the decision: the start of the hash of its text. */
function shortId(row) {
  return hashOf(row).slice('sha256:'.length, 'sha256:'.length + 6);
}

/** The line the user types to record the decision as it is written now. */
function typedLine(row) {
  return `/forge:approve ${row.id} ${shortId(row)}`;
}

/** True when the user recorded the decision with exactly this text. The record comes from the protected store, never from the document. */
function isRecorded(ctx, row) {
  const hash = hashOf(row);
  return require('./store').events(ctx, { type: EVENT }).some((event) => event.data && event.data.id === row.id && event.data.hash === hash);
}

function placeOf(ctx) {
  return ctx && ctx.feature && ctx.feature.control.tier === 'S' ? 'the part "Decisions" of spec.md' : 'decisions.md';
}

/** The refusal text when D-nnn is not decided by an answer (missing, open, or picked by forge), or null. */
function unanswered(ctx, id) {
  return isAnswered(find(ctx, id)) ? null : `${id || 'D-nnn'} is not an answered decision in ${placeOf(ctx)}`;
}

/** The refusal text when the user did not record the text of an answered D-nnn, with the line the user types, or null. Keep it short: forgectl cuts a line at 240 characters. */
function unrecorded(ctx, id) {
  const row = find(ctx, id);
  if (!row || isRecorded(ctx, row)) return null;
  return `${id} is not recorded by the user. Show the user its text and stop. The user types alone on one line: ${typedLine(row)}`;
}

/**
 * Why D-nnn is no proof of an answer of the user, or null when it is one.
 * <remarks>Claude can write decisions.md. A command or a lint that lets a decision switch a check off asks here, never only the document.</remarks>
 */
function problem(ctx, id) {
  return unanswered(ctx, id) || unrecorded(ctx, id);
}

module.exports = { find, isAnswered, isRecorded, hashOf, shortId, typedLine, unanswered, unrecorded, problem, placeOf, EVENT };
