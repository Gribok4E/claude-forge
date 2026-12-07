'use strict';

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE = /^\s*(```|~~~)/;

function linesOf(text) {
  return String(text === null || text === undefined ? '' : text).replace(/^﻿/, '').split(/\r?\n/);
}

/**
 * Find one section of a markdown text: section(text, heading) -> null | { startLine, level, lines }.
 * @remarks The heading may have any level. Its text must end with `heading` (case ignored). `startLine` is the 1-based line of the heading; `lines` are the lines under it, up to the next heading of the same or a higher level. Headings inside a code fence do not count.
 */
function section(text, heading) {
  const want = String(heading || '').trim().toLowerCase();
  if (want === '') return null;
  const all = linesOf(text);
  let fenced = false;
  let found = null;
  for (let i = 0; i < all.length; i += 1) {
    if (FENCE.test(all[i])) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const m = HEADING.exec(all[i]);
    if (!m) continue;
    if (found) {
      if (m[1].length <= found.level) return { startLine: found.startLine, level: found.level, lines: all.slice(found.startLine, i) };
      continue;
    }
    if (m[2].trim().toLowerCase().endsWith(want)) found = { startLine: i + 1, level: m[1].length };
  }
  return found ? { startLine: found.startLine, level: found.level, lines: all.slice(found.startLine) } : null;
}

function splitRow(line) {
  let body = line.trim();
  if (body.startsWith('|')) body = body.slice(1);
  if (body.endsWith('|') && !body.endsWith('\\|')) body = body.slice(0, -1);
  const cells = [];
  let cell = '';
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] === '\\' && body[i + 1] === '|') {
      cell += '|';
      i += 1;
    } else if (body[i] === '|') {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += body[i];
    }
  }
  cells.push(cell.trim());
  return cells;
}

function isRow(line) {
  return /^\s*\|/.test(line);
}

function isRule(line) {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line);
}

/**
 * Read the first markdown table in the lines: table(lines) -> [{ line, cells: { <header>: <text> } }].
 * @remarks `line` is the 1-based index inside `lines`. A table needs a header row and a rule row. No table gives [].
 */
function table(lines) {
  const all = Array.isArray(lines) ? lines : linesOf(lines);
  for (let i = 0; i + 1 < all.length; i += 1) {
    if (!isRow(all[i]) || !isRule(all[i + 1])) continue;
    const headers = splitRow(all[i]);
    const rows = [];
    for (let j = i + 2; j < all.length && isRow(all[j]); j += 1) {
      const values = splitRow(all[j]);
      const cells = {};
      headers.forEach((header, n) => {
        cells[header] = values[n] === undefined ? '' : values[n];
      });
      rows.push({ line: j + 1, cells });
    }
    return rows;
  }
  return [];
}

module.exports = { section, table };
