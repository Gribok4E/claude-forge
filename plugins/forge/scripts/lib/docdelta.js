'use strict';
const crypto = require('node:crypto');
const hash = require('./hash');

const ID = '(?:AC-\\d{3}\\.\\d+|BR-\\d{3}(?:\\.\\d+)?|AB-\\d{3}|DS-\\d{2}|FL-\\d{3}|SC-\\d{3}|FD-\\d{3}|R-\\d{3}|A-\\d{3}|N-\\d{3}|D-\\d{3}|S-\\d{3}|T-\\d{3}|F-\\d{2}|M\\d{1,2})';
const END = '(?![\\w.-])';
const ONE_ID = new RegExp('^' + ID + '$');
const HEAD_ID = new RegExp('^(#{1,6})\\s+(' + ID + ')' + END);
const ITEM_ID = new RegExp('^(\\s*)[-*]\\s+(?:\\[[ xX]\\]\\s+)?(' + ID + ')' + END);
const ROW_ID = new RegExp('^\\|\\s*`?(' + ID + ')(?:\\.\\.(?:AC-\\d{3}\\.)?\\d+)?' + END);
const ANY_HEAD = /^(#{1,6})\s+(.*)$/;
const FENCE = /^(```|~~~)\s*([\w-]*)\s*$/;
const RANGE = /^(AC-\d{3})\.(\d+)\.\.(?:AC-\d{3}\.)?(\d+)$/;
const NO_TABLE = /^\s*no table:\s*(BR-\d{3})(?![\w.-])/i;
const MAX_RANGE = 99;

function sha(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The IDs of one table cell or list: "AC-001.1..3, S-001" -> ids. A part that is no ID comes back as "?<text>". */
function expandIds(cell) {
  const out = [];
  for (const part of String(cell).split(',').map((item) => item.trim().replace(/^`|`$/g, '')).filter(Boolean)) {
    const range = RANGE.exec(part);
    if (range && Number(range[3]) >= Number(range[2]) && Number(range[3]) - Number(range[2]) < MAX_RANGE) {
      for (let n = Number(range[2]); n <= Number(range[3]); n += 1) out.push(range[1] + '.' + n);
    } else if (ONE_ID.test(part)) {
      out.push(part);
    } else {
      out.push('?' + part);
    }
  }
  return out;
}

function walker() {
  const map = new Map();
  const state = { stack: [], headId: null, headLevel: 0, item: null, fence: null, section: '(top)' };
  const add = (key, line) => map.set(key, (map.get(key) || '') + line + '\n');
  const home = () => state.headId || 'prose:' + state.section;

  function heading(line, match) {
    const level = match[1].length;
    const withId = HEAD_ID.exec(line);
    state.item = null;
    state.stack = state.stack.filter((entry) => entry.level < level);
    state.stack.push({ level, title: match[2].trim() });
    state.section = state.stack.map((entry) => entry.title).join(' > ');
    if (withId) {
      state.headId = withId[2];
      state.headLevel = level;
    } else if (state.headId && level <= state.headLevel) {
      state.headId = null;
      state.headLevel = 0;
    }
    add(home(), line);
  }

  function feed(line) {
    const fence = FENCE.exec(line);
    if (state.fence) {
      add(state.fence, line);
      if (fence && fence[2] === '') state.fence = null;
      return;
    }
    if (fence) {
      state.fence = fence[2].startsWith('forge-') ? 'block:' + fence[2] : (state.item ? state.item.id : home());
      add(state.fence, line);
      return;
    }
    const head = ANY_HEAD.exec(line);
    if (head) return heading(line, head);
    if (ROW_ID.test(line)) {
      for (const id of expandIds(line.split('|')[1])) add(id.startsWith('?') ? 'prose:' + state.section : id, line);
      state.item = null;
      return;
    }
    const item = ITEM_ID.exec(line);
    if (item) {
      state.item = { id: item[2], indent: item[1].length };
      add(state.item.id, line);
      return;
    }
    if (state.item) {
      if (line.trim() !== '' && /^\s*/.exec(line)[0].length > state.item.indent) return add(state.item.id, line);
      state.item = null;
    }
    const own = NO_TABLE.exec(line);
    if (own) return add(own[1], line);
    if (line.trim() !== '') add(home(), line);
  }

  return { map, feed };
}

/**
 * Cut a document into blocks by ID: { text: Map<key, string>, hash: Map<key, hex> }. Keys: an ID, "prose:<heading path>", "block:forge-<name>".
 * @remarks A "no table: BR-nnn ..." line belongs to that rule, not to the rule heading above it.
 */
function blocks(text) {
  const walk = walker();
  for (const line of hash.normalize(typeof text === 'string' ? text : '').split('\n')) walk.feed(line);
  const hashed = new Map();
  for (const [key, value] of walk.map) hashed.set(key, sha(value));
  return { text: walk.map, hash: hashed };
}

function bucketOf(key) {
  if (key.startsWith('prose:')) return 'editorial';
  return key.startsWith('block:') ? 'blocks' : null;
}

/** What changed between two texts: { added, changed, removed, editorial, blocks }. A child ID block does not change its parent. */
function delta(oldText, newText) {
  const before = blocks(oldText).hash;
  const after = blocks(newText).hash;
  const out = { added: [], changed: [], removed: [], editorial: [], blocks: [] };
  for (const [key, value] of after) {
    const bucket = bucketOf(key);
    if (!before.has(key)) out[bucket || 'added'].push(key);
    else if (before.get(key) !== value) out[bucket || 'changed'].push(key);
  }
  for (const key of before.keys()) {
    if (!after.has(key)) out[bucketOf(key) || 'removed'].push(key);
  }
  return out;
}

/** True when the delta holds no change at all. */
function isEmpty(d) {
  return ['added', 'changed', 'removed', 'editorial', 'blocks'].every((key) => d[key].length === 0);
}

function listText(ids, max) {
  if (ids.length === 0) return 'none';
  const shown = ids.slice(0, max).join(', ');
  return ids.length > max ? `${shown} (+${ids.length - max} more)` : shown;
}

/** The delta as lines for a gate summary. A null delta is the first proposal. options.max: IDs shown per list (default 8). */
function summaryLines(d, options) {
  const max = options && options.max > 0 ? options.max : 8;
  if (d === null || d === undefined) return ['first proposal'];
  if (isEmpty(d)) return ['no change'];
  const parts = [`changed: ${listText(d.changed, max)}`, `added: ${listText(d.added, max)}`, `removed: ${listText(d.removed, max)}`];
  if (d.editorial.length > 0) parts.push(`editorial: ${d.editorial.length} ${d.editorial.length === 1 ? 'section' : 'sections'}`);
  if (d.blocks.length > 0) parts.push(`blocks: ${d.blocks.map((key) => key.slice('block:'.length)).join(', ')}`);
  return [parts.join('; ')];
}

module.exports = { blocks, delta, isEmpty, summaryLines, expandIds, ID };
