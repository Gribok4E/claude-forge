'use strict';

const MAX_LINE = 100;
const TITLE_WORDS = 6;
const NO_TITLE = '(no title)';
const BEFORE = '(?<![A-Za-z0-9_./-])';
const AFTER = '(?![A-Za-z0-9_/-])(?!\\.[A-Za-z0-9])';
const VALUE = '(?:\\s+[A-Za-z0-9]{1,3})?';

function fail(message) {
  return Object.assign(new Error(message), { code: 'EWORDING' });
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function escape(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function wordMap(cat, key) {
  const map = isObject(cat) && isObject(cat.wording) && isObject(cat.wording[key]) ? cat.wording[key] : {};
  return Object.keys(map)
    .filter((word) => word.trim() !== '' && typeof map[word] === 'string')
    .map((word) => ({ word, plain: map[word] }));
}

function wordPattern(word) {
  return new RegExp(`${BEFORE}${escape(word).replace(/\s+/g, '\\s+')}s?${AFTER}`, 'i');
}

function explainedPattern(plain) {
  return new RegExp(`^${VALUE}\\s*\\(\\s*${escape(plain).replace(/\s+/g, '\\s+')}(?:[\\s,][^)]*)?\\)`, 'i');
}

function defaultCatalogue() {
  try {
    return require('./catalogue').load();
  } catch (err) {
    return {};
  }
}

function blank(text) {
  return text.replace(/`[^`]*`/g, (span) => ' '.repeat(span.length));
}

/** The lines of a text for the checks: [{ n, raw, prose }]. prose is null inside a fenced block; code spans are blanked. */
function proseLines(text) {
  let fenced = false;
  return String(text === undefined || text === null ? '' : text)
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((raw, i) => {
      const mark = /^\s*(```|~~~)/.test(raw);
      const inside = fenced || mark;
      if (mark) fenced = !fenced;
      return { n: i + 1, raw, prose: inside ? null : blank(raw) };
    });
}

function longFaults(lines, max) {
  if (!(max > 0)) return [];
  return lines
    .filter((line) => line.prose !== null && Array.from(line.raw).length > max)
    .map((line) => ({ line: line.n, word: null, use: `at most ${max} characters (${Array.from(line.raw).length})`, kind: 'long' }));
}

function bannedFaults(lines, cat) {
  const faults = [];
  for (const { word, plain } of wordMap(cat, 'banned')) {
    const pattern = wordPattern(word);
    for (const line of lines) {
      if (line.prose !== null && pattern.test(line.prose)) faults.push({ line: line.n, word, use: plain, kind: 'banned' });
    }
  }
  return faults;
}

function explainFaults(lines, cat) {
  const faults = [];
  for (const { word, plain } of wordMap(cat, 'explain')) {
    const pattern = wordPattern(word);
    const first = lines.find((line) => line.prose !== null && pattern.test(line.prose));
    if (!first) continue;
    const found = pattern.exec(first.prose);
    const rest = first.prose.slice(found.index + found[0].length);
    if (!explainedPattern(plain).test(rest)) faults.push({ line: first.n, word, use: `${word} (${plain})`, kind: 'explain' });
  }
  return faults;
}

/**
 * Checks text that the user reads against the word list of the catalogue: { ok, faults: [{ line, word, use, kind }] }.
 * kind is 'banned', 'explain' or 'long'. Fenced blocks and code spans are not checked. options.maxLine: 0 switches the length rule off.
 */
function check(text, cat, options) {
  const list = cat === undefined || cat === null ? defaultCatalogue() : cat;
  const max = options && options.maxLine !== undefined ? Number(options.maxLine) : MAX_LINE;
  const lines = proseLines(Array.isArray(text) ? text.join('\n') : text);
  const faults = bannedFaults(lines, list)
    .concat(explainFaults(lines, list), longFaults(lines, max))
    .sort((a, b) => a.line - b.line);
  return { ok: faults.length === 0, faults };
}

function oneLine(value) {
  return value === undefined || value === null ? '' : String(value).replace(/\s+/g, ' ').trim();
}

function sentence(text) {
  return /[.!?]$/.test(text) ? text : text + '.';
}

/**
 * The fixed shape of a refusal: 2 to 4 lines (Blocked, Why, The user types, You). A missing part is left out.
 * Throws EWORDING when `what` is missing or no other part is given.
 */
function refusal(parts) {
  const p = isObject(parts) ? parts : {};
  const what = oneLine(p.what);
  if (what === '') throw fail('a refusal needs "what"');
  const lines = ['Blocked: ' + sentence(what)];
  if (oneLine(p.why) !== '') lines.push('Why: ' + sentence(oneLine(p.why)));
  if (oneLine(p.userTypes) !== '') lines.push('The user types: ' + oneLine(p.userTypes));
  if (oneLine(p.claudeDoes) !== '') lines.push('You: ' + oneLine(p.claudeDoes));
  if (lines.length < 2) throw fail('a refusal needs "why", "userTypes" or "claudeDoes" next to "what"');
  return lines;
}

/** An ID with its title cut to 6 words: 'D-014 Export format'. An empty title prints '(no title)'. Throws EWORDING for an empty id. */
function withTitle(id, title) {
  const name = oneLine(id);
  if (name === '') throw fail('withTitle needs an id');
  const words = oneLine(title).split(' ').filter(Boolean).slice(0, TITLE_WORDS);
  return `${name} ${words.length > 0 ? words.join(' ') : NO_TITLE}`;
}

module.exports = { check, refusal, withTitle, MAX_LINE, TITLE_WORDS };
