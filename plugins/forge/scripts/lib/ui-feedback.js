'use strict';
const fs = require('node:fs');
const path = require('node:path');
const packet = require('./ui-packet');

const WEIGHTS = ['must', 'should', 'idea'];
const AXES = ['density', 'colour', 'shape', 'type', 'tone'];
const TEXT_MAX = 500;
const TASTE_MAX = 20;

function fail(message, code) {
  return Object.assign(new Error(message), { code: code || 'EUIFEEDBACK' });
}

function cut(text, max) {
  const line = String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim();
  return line.length > max ? line.slice(0, max - 3) + '...' : line;
}

// #region Store

function fileOf(ctx) {
  return path.join(packet.dirs(ctx).control, 'feedback.json');
}

/** The feedback record of the feature: { round, sent, comments, pick, applied }. `applied` is the last pick that was imported. Missing file = an empty record. */
function load(ctx) {
  const data = packet.readJson(fileOf(ctx)) || {};
  return {
    round: Number.isInteger(data.round) ? data.round : packet.uiState(ctx).round || 1,
    sent: data.sent === true,
    comments: Array.isArray(data.comments) ? data.comments.filter((item) => item && typeof item === 'object') : [],
    pick: data.pick && typeof data.pick === 'object' ? data.pick : null,
    applied: data.applied && typeof data.applied === 'object' ? data.applied : null,
  };
}

function save(ctx, data) {
  packet.writeJson(fileOf(ctx), data);
}

function weightRank(comment) {
  const at = WEIGHTS.indexOf(comment.weight);
  return at === -1 ? WEIGHTS.length : at;
}

/** Open comments, `must` first: [{ fd, weight, cell, anchor, text, url }]. */
function list(ctx) {
  const d = packet.dirs(ctx);
  const cells = packet.cellsOf(ctx);
  return load(ctx).comments.filter((item) => item.state === 'open').sort((a, b) => weightRank(a) - weightRank(b) || String(a.fd).localeCompare(String(b.fd)))
    .map((item) => {
      const rel = item.cell ? packet.cellFile(ctx, item.cell, cells) : null;
      const query = String(item.cell || '').includes('?') ? '?' + String(item.cell).split('?')[1] : '';
      return Object.assign({}, item, { url: rel ? `${d.uiRel}/${rel}${query}` : null });
    });
}

/** Number of open `must` comments. */
function openMust(ctx) {
  return load(ctx).comments.filter((item) => item.state === 'open' && item.weight === 'must').length;
}

// #endregion

// #region Import

function parseBlock(text) {
  const from = text.indexOf('{');
  const to = text.lastIndexOf('}');
  if (from === -1 || to <= from) throw fail('ui feedback import: the pasted block is not a feedback block (no JSON found).');
  try {
    const data = JSON.parse(text.slice(from, to + 1));
    if (!data || typeof data !== 'object' || !Array.isArray(data.comments)) throw new Error('no comments');
    return data;
  } catch (err) {
    throw fail('ui feedback import: the pasted block is not a feedback block (it does not parse, or it has no "comments" list).');
  }
}

function sourceOf(ctx, file) {
  const d = packet.dirs(ctx);
  if (file) {
    const abs = path.resolve(ctx.cwd || ctx.repo.top, file);
    const text = packet.readText(abs);
    if (text === null) throw fail(`ui feedback import: cannot read ${file}.`);
    return { via: 'paste', data: parseBlock(text) };
  }
  const inbox = packet.readText(path.join(d.review, 'inbox.txt'));
  if (inbox !== null && inbox.trim() !== '') return { via: 'paste', data: parseBlock(inbox) };
  const stored = packet.readJson(fileOf(ctx));
  if (!stored || stored.sent !== true) {
    throw fail(`ui feedback import: the page has no sent comments yet. Ask the user to press Send, or save the pasted block as ${d.uiRel}/review/inbox.txt.`);
  }
  return { via: 'page', data: stored };
}

function keyOf(comment, round) {
  return `${comment.round || round}|${comment.n === undefined ? '' : comment.n}|${cut(comment.text, TEXT_MAX)}`;
}

function localId(comments) {
  const top = comments.reduce((max, item) => Math.max(max, Number(String(item.fd || '').slice(3)) || 0), 0);
  return 'FD-' + String(top + 1).padStart(3, '0');
}

/**
 * The FD id of a new user comment.
 * @remarks Recorded through `findings.add` as source `human` with severity `minor`: the `must` rule is the gate lint of this area, not the review loop of the finish gate.
 */
function newId(ctx, comment, round, known) {
  const findings = packet.dep(ctx, 'findings');
  if (findings && typeof findings.add === 'function') {
    try {
      const where = `${comment.cell || 'the page'}${comment.anchor ? '#' + comment.anchor : ''}`;
      const made = findings.add(ctx, { severity: 'minor', lens: 'ui', title: cut(comment.text, 120), evidence: cut(`User comment (${comment.weight}) on ${where}: ${comment.text}`, 400) }, { source: 'human', round, scope: 'ui' });
      if (made && typeof made.id === 'string' && !known.some((item) => item.fd === made.id)) return made.id;
    } catch (err) {
      return localId(known);
    }
  }
  return localId(known);
}

function tasteOf(comment) {
  if (!AXES.includes(comment.axis) || typeof comment.prefer !== 'string' || comment.prefer.trim() === '') return null;
  return { axis: comment.axis, scope: cut(comment.tasteScope || comment.component || comment.scope || 'all', 40), prefer: cut(comment.prefer, 80), always: /\balways\b/i.test(String(comment.text)) };
}

function shape(comment, round, via) {
  return {
    n: comment.n === undefined ? null : comment.n,
    fd: null,
    cell: typeof comment.cell === 'string' ? comment.cell : null,
    target: comment.target || 'screen',
    anchor: typeof comment.anchor === 'string' && comment.anchor !== '' ? comment.anchor : null,
    box: comment.box || null,
    kind: comment.kind || 'content',
    scope: comment.scope || 'cell',
    weight: WEIGHTS.includes(comment.weight) ? comment.weight : 'should',
    text: cut(comment.text, TEXT_MAX),
    english: cut(comment.english || comment.text, TEXT_MAX),
    state: 'open',
    via,
    round: Number.isInteger(comment.round) ? comment.round : round,
    cellHashAtComment: null,
  };
}

/**
 * Import the comments of the page or of a pasted block: { added, total, must, via, round, pick }.
 * @remarks Appends `ui.feedback-imported`, and `ui.look-picked` when the user picked a look. A comment that is already known is skipped.
 */
function importFrom(ctx, file) {
  const source = sourceOf(ctx, file);
  const stored = load(ctx);
  const round = Number.isInteger(source.data.round) ? source.data.round : stored.round;
  const cells = packet.cellsOf(ctx);
  const known = source.via === 'page' ? stored.comments.filter((item) => item.fd) : stored.comments.slice();
  const seen = new Set(known.map((item) => keyOf(item, round)));
  const added = [];
  const taste = [];
  for (const raw of source.data.comments) {
    if (!raw || typeof raw.text !== 'string' || raw.text.trim() === '' || seen.has(keyOf(raw, round))) continue;
    const comment = shape(raw, round, source.via);
    comment.cellHashAtComment = comment.cell ? packet.cellHash(ctx, comment.cell, cells) : null;
    comment.fd = newId(ctx, comment, round, known);
    if (comment.kind === 'question' && typeof raw.answer === 'string') comment.answer = cut(raw.answer, TEXT_MAX);
    seen.add(keyOf(comment, round));
    known.push(comment);
    added.push(comment);
    const hint = tasteOf(raw);
    if (hint && taste.length < TASTE_MAX) taste.push(hint);
  }
  const pick = source.data.pick && typeof source.data.pick === 'object' && typeof source.data.pick.look === 'string' ? source.data.pick : null;
  const newPick = Boolean(pick) && JSON.stringify(pick) !== JSON.stringify(stored.applied);
  save(ctx, { round, sent: true, comments: known, pick: pick || stored.pick, applied: newPick ? pick : stored.applied });
  const must = added.filter((item) => item.weight === 'must').length;
  ctx.append('ui.feedback-imported', Object.assign({ round, comments: added.length, must, via: source.via }, taste.length > 0 ? { taste } : {}));
  if (newPick) {
    const tweaks = pick.tweaks && typeof pick.tweaks === 'object' ? Object.keys(pick.tweaks).length : 0;
    ctx.append('ui.look-picked', { look: pick.look, mix: pick.mix && typeof pick.mix === 'object' ? pick.mix : {}, tweaks, round });
    packet.setUi(ctx, { look: pick.look });
  }
  return { added: added.length, total: known.length, must, via: source.via, round, pick: newPick ? pick : null, comments: added };
}

// #endregion

// #region Verify

function elementText(html, selector) {
  const m = /^\[data-ui=["']?([A-Za-z0-9_.-]+)["']?\]$/.exec(String(selector).trim());
  if (!m) return null;
  const quoted = m[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tag = new RegExp(`<([a-z][a-z0-9]*)\\b[^>]*\\bdata-ui\\s*=\\s*["']${quoted}["'][^>]*>([\\s\\S]*?)</\\1>`, 'i').exec(html);
  if (!tag) return { found: false };
  return { found: true, bound: /\bdata-bind\s*=/.test(tag[0].slice(0, tag[0].indexOf('>'))), text: tag[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() };
}

/**
 * Run the stored assert of a comment: { ok, reason } or null when the comment has none.
 * @remarks Only `property: "text"` on a `[data-ui=<anchor>]` selector is checked here, on the source text. Any other form is "not run" and keeps the comment open.
 */
function assertOf(ctx, comment, map, cells) {
  const asserts = map && Array.isArray(map.asserts) ? map.asserts.filter((item) => item && item.fd === comment.fd) : [];
  if (asserts.length === 0) return null;
  const d = packet.dirs(ctx);
  for (const item of asserts) {
    const rel = packet.cellFile(ctx, item.cell || comment.cell, cells);
    const html = rel ? packet.readText(path.join(d.ui, ...rel.split('/'))) : null;
    if (html === null) return { ok: false, reason: 'the cell of the assert has no file' };
    const el = item.property === 'text' ? elementText(html, item.selector) : null;
    if (el === null) return { ok: false, reason: 'assert not run (only text asserts on [data-ui=...] are checked from source)' };
    if (!el.found) return { ok: false, reason: `assert fails: ${item.selector} is not in ${rel}` };
    if (el.bound && el.text === '') return { ok: false, reason: 'assert not run (the text comes from mock data; it needs the browser check)' };
    let test;
    try {
      test = new RegExp(String(item.matches));
    } catch (err) {
      return { ok: false, reason: 'assert not run (the pattern is not valid)' };
    }
    if (!test.test(el.text)) return { ok: false, reason: `assert fails: ${item.selector} shows "${cut(el.text, 60)}", wanted /${item.matches}/` };
  }
  return { ok: true, reason: `${asserts.length} assert${asserts.length === 1 ? '' : 's'} pass` };
}

/**
 * Close or reopen comments by evidence: { fixed, open, answered, withdrawn, asserts } (lists of comments; each open one has `why`).
 * @remarks A comment is `fixed` only when the hash of its cell changed since the comment and its stored assert passes. Appends one `ui.feedback-closed` per state change.
 */
function verify(ctx) {
  const data = load(ctx);
  const cells = packet.cellsOf(ctx);
  const map = packet.readJson(path.join(packet.dirs(ctx).ui, 'map.json'));
  const out = { fixed: [], open: [], answered: [], withdrawn: [], asserts: 0 };
  let changed = false;
  for (const comment of data.comments) {
    if (comment.state === 'withdrawn') {
      out.withdrawn.push(comment);
      continue;
    }
    const before = comment.state;
    let next = 'open';
    let why = null;
    if (comment.kind === 'question') {
      next = typeof comment.answer === 'string' && comment.answer.trim() !== '' ? 'answered' : 'open';
      if (next === 'open') why = 'the question has no answer';
    } else {
      const now = comment.cell ? packet.cellHash(ctx, comment.cell, cells) : null;
      if (!comment.cell) why = 'the comment names no cell; only the user closes it';
      else if (now === null) why = 'the cell has no file';
      else if (now === comment.cellHashAtComment) why = 'cell did not change';
      else {
        const check = assertOf(ctx, comment, map, cells);
        if (check && !check.ok) why = check.reason;
        else {
          next = 'fixed';
          if (check) out.asserts += 1;
        }
      }
    }
    if (next !== before) {
      comment.state = next;
      changed = true;
      if (next !== 'open') ctx.append('ui.feedback-closed', { fd: comment.fd, state: next, via: 'verify' });
    }
    if (next === 'open') out.open.push(Object.assign({}, comment, { why }));
    else out[next].push(comment);
  }
  if (changed) save(ctx, data);
  return out;
}

/** Answer a question comment (the text Claude gave the user): the comment. */
function answer(ctx, fd, text) {
  const data = load(ctx);
  const comment = data.comments.find((item) => item.fd === fd);
  if (!comment || comment.kind !== 'question') throw fail(`ui feedback: ${fd} is not a question comment.`);
  comment.answer = cut(text, TEXT_MAX);
  save(ctx, data);
  return comment;
}

/** Close a user comment at the user's word in chat. Recorded `via: claude`; the gate prints it under "Weakened". */
function withdraw(ctx, fd, reason) {
  const data = load(ctx);
  const comment = data.comments.find((item) => item.fd === fd);
  if (!comment || !['page', 'paste'].includes(comment.via)) throw fail(`ui feedback withdraw: ${fd} is not a user comment.`);
  if (typeof reason !== 'string' || reason.trim() === '') throw fail('ui feedback withdraw: give the words of the user: --reason "<text>"', 'EUIUSAGE');
  comment.state = 'withdrawn';
  comment.closedVia = 'claude';
  comment.reason = cut(reason, 200);
  save(ctx, data);
  ctx.append('ui.feedback-closed', { fd, state: 'withdrawn', via: 'claude' });
  return comment;
}

/** Withdrawn comments, for the "Weakened" part of a gate: [{ fd, weight, text, reason, via }]. */
function withdrawn(ctx) {
  return load(ctx).comments.filter((item) => item.state === 'withdrawn').map((item) => ({ fd: item.fd, weight: item.weight, text: item.text, reason: item.reason || '', via: item.closedVia || 'page' }));
}

// #endregion

// #region Rounds

function roundNumbers(ctx) {
  const base = path.join(packet.dirs(ctx).control, 'rounds');
  let names = [];
  try {
    names = fs.readdirSync(base);
  } catch (err) {
    names = [];
  }
  return names.filter((name) => /^\d+$/.test(name)).map(Number).sort((a, b) => b - a);
}

function roundFile(ctx, round, rel) {
  return path.join(packet.dirs(ctx).control, 'rounds', String(round), 'files', ...rel.split('/'));
}

/** Restore the source file of one cell from the newest round copy that holds it: { cell, file, round }. */
function revert(ctx, cell) {
  const d = packet.dirs(ctx);
  const rel = packet.cellFile(ctx, cell) || (/\.[a-z]+$/.test(String(cell)) ? String(cell).replace(/\\/g, '/') : null);
  const round = rel ? roundNumbers(ctx).find((n) => fs.existsSync(roundFile(ctx, n, rel))) : undefined;
  if (!rel || round === undefined || rel.split('/').includes('..')) throw fail(`ui feedback revert: no round copy holds ${cell}.`);
  const target = path.join(d.ui, ...rel.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(roundFile(ctx, round, rel), target);
  return { cell, file: `${d.uiRel}/${rel}`, round };
}

/**
 * The cards of the next round: one per closed comment and one per changed kit file.
 * [{ kind: 'comment', fd, state, cell, text, before, after } | { kind: 'kit', file, cells, samples }]
 */
function cards(ctx) {
  const d = packet.dirs(ctx);
  const cells = packet.cellsOf(ctx);
  const out = [];
  for (const comment of load(ctx).comments) {
    if (comment.state === 'open') continue;
    out.push({ kind: 'comment', fd: comment.fd, state: comment.state, cell: comment.cell, text: comment.text, before: comment.cellHashAtComment, after: comment.cell ? packet.cellHash(ctx, comment.cell, cells) : null });
  }
  const last = roundNumbers(ctx)[0];
  const manifest = last === undefined ? null : packet.readJson(path.join(d.control, 'rounds', String(last), 'manifest.json'));
  const files = manifest && manifest.files && typeof manifest.files === 'object' ? manifest.files : {};
  for (const rel of Object.keys(files).sort()) {
    if (!rel.startsWith('kit/')) continue;
    const now = packet.fileHash(ctx, path.join(d.ui, ...rel.split('/')));
    if (now === files[rel]) continue;
    out.push({ kind: 'kit', file: rel, removed: now === null, cells: cells.length, samples: cells.slice(0, 3).map((cell) => cell.id) });
  }
  return out;
}

// #endregion

module.exports = { list, importFrom, verify, withdraw, revert, cards, openMust, answer, withdrawn, load, WEIGHTS, AXES };
