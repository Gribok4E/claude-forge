'use strict';

const EXTENSIONS = /\.(css|scss|html|htm|jsx|tsx|cshtml)$/i;
const SKIP_PARTS = ['node_modules', 'bin', 'obj', 'dist', 'vendor'];
const HEX = /#[0-9a-fA-F]{3,8}\b/g;
const COLOUR_FN = /(?<![\w-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\((?:[^()]|\([^()]*\))*\)?/g;
const SIZE = /(?<![\w.#])-?\d*\.?\d+(?:px|rem|em|pt)\b/g;
const STYLE_ATTR = /(?<![\w:.-])style\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\{([\s\S]*?)\}\})/gi;
const CLASS_ATTR = /(?<![\w:.-])(?:class|className)\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*(['"`])([^'"`]*)\3\s*\}|(\{))/g;
const STYLE_BLOCK = /<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi;

/** True when a changed repo file is one that `ui check --product` reads. config: { tokens, roots }. */
function keepFile(config, rel) {
  const file = String(rel).replace(/\\/g, '/');
  if (!EXTENSIONS.test(file) || /\.min\.css$/i.test(file) || file === config.tokens) return false;
  const parts = file.split('/');
  if (parts.some((part) => SKIP_PARTS.includes(part)) || /(^|\/)wwwroot\/lib\//i.test(file)) return false;
  return config.roots.some((root) => file.startsWith(root + '/'));
}

function blank(text) {
  return text.replace(/[^\n]/g, ' ');
}

function maskVar(text) {
  let out = text;
  for (let at = out.search(/var\(/); at !== -1; at = out.search(/var\(/)) {
    let depth = 0;
    let end = out.length;
    for (let i = at + 3; i < out.length; i += 1) {
      if (out[i] === '(') depth += 1;
      else if (out[i] === ')') {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    out = out.slice(0, at) + blank(out.slice(at, end)) + out.slice(end);
  }
  return out;
}

function maskCss(text, scss) {
  let out = text.replace(/\/\*[\s\S]*?\*\//g, blank);
  if (scss) out = out.replace(/(^|[\s;{}])(\/\/[^\n]*)/g, (all, lead, rest) => lead + blank(rest));
  return maskVar(out);
}

function matches(pattern, text) {
  pattern.lastIndex = 0;
  return [...text.matchAll(pattern)];
}

const CHECKS = {
  P01: (value) => matches(HEX, value).concat(matches(COLOUR_FN, value)).map((m) => ({ at: m.index, text: m[0] })),
  P02: (value) => matches(SIZE, value).filter((m) => parseFloat(m[0]) !== 0).map((m) => ({ at: m.index, text: m[0] })),
};

const MESSAGES = {
  P01: (text, where) => `colour literal "${text}" in ${where} (use a token: var(--color-...))`,
  P02: (text, where) => `size literal "${text}" in ${where} (use a token)`,
  P03: (name) => `class "${name}" is not in the approved kit`,
};

function valueProblems(value, base, where, add) {
  for (const rule of ['P01', 'P02']) for (const hit of CHECKS[rule](value)) add(rule, base + hit.at, MESSAGES[rule](hit.text, where));
}

function cssProblems(masked, base, kit, add) {
  let depth = 0;
  let start = 0;
  for (let i = 0; i <= masked.length; i += 1) {
    const c = masked[i];
    if (i < masked.length && c !== '{' && c !== '}' && c !== ';') continue;
    const segment = masked.slice(start, i);
    if (c === '{') {
      for (const m of segment.matchAll(/\.(kit-[\w-]+)/g)) if (!kit.has(m[1])) add('P03', base + start + m.index + 1, MESSAGES.P03(m[1]));
      depth += 1;
    } else if (depth > 0 && segment.includes(':') && !segment.trim().startsWith('@')) {
      const colon = segment.indexOf(':');
      valueProblems(segment.slice(colon + 1), base + start + colon + 1, `"${segment.slice(0, colon).trim()}"`, add);
    }
    if (c === '}') depth = Math.max(0, depth - 1);
    start = i + 1;
  }
}

function markupProblems(text, kit, add) {
  const masked = text.replace(/<!--[\s\S]*?-->/g, blank).replace(/@\*[\s\S]*?\*@/g, blank).replace(/\{\/\*[\s\S]*?\*\/\}/g, blank);
  let skipped = 0;
  for (const m of matches(STYLE_BLOCK, masked)) {
    const inner = m.index + m[0].indexOf('>') + 1;
    cssProblems(maskCss(m[1], false), inner, kit, add);
  }
  const outside = masked.replace(STYLE_BLOCK, blank);
  for (const m of matches(STYLE_ATTR, outside)) {
    const index = m[1] !== undefined ? 1 : m[2] !== undefined ? 2 : 3;
    const value = m[index];
    valueProblems(maskVar(value), m.index + m[0].lastIndexOf(value), 'a style attribute', add);
  }
  for (const m of matches(CLASS_ATTR, outside)) {
    if (m[5] !== undefined) {
      skipped += 1;
      continue;
    }
    const value = m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[4];
    if (/[@{]|\$\{/.test(value)) {
      skipped += 1;
      continue;
    }
    const base = m.index + m[0].lastIndexOf(value);
    for (const word of value.matchAll(/\S+/g)) if (/^kit-/.test(word[0]) && !kit.has(word[0])) add('P03', base + word.index, MESSAGES.P03(word[0]));
  }
  return skipped;
}

/** The P01-P03 problems of one product file: { problems: [{ rule, file, line, msg }], skipped }. kit: the set of approved kit classes. */
function lintFile(rel, text, kit) {
  const source = String(text).replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const found = [];
  const add = (rule, at, msg) => found.push({ rule, at, msg });
  let skipped = 0;
  if (/\.s?css$/i.test(rel)) cssProblems(maskCss(source, /\.scss$/i.test(rel)), 0, kit, add);
  else skipped = markupProblems(source, kit, add);
  found.sort((a, b) => a.at - b.at);
  const problems = found.map((item) => ({ rule: item.rule, file: rel, line: source.slice(0, item.at).split('\n').length, msg: item.msg }));
  return { problems, skipped };
}

module.exports = { lintFile, keepFile, CHECKS, EXTENSIONS };
