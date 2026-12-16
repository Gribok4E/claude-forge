'use strict';
const fs = require('node:fs');
const { stripVTControlCharacters } = require('node:util');
const markers = require('./markers');
const verdict = require('./verdict');

const MAX_TESTS = 5;
const MAX_LINES = 5;
const MAX_CHARS = 200;
const TAIL_LINES = 12;
const TAIL_BYTES = 64 * 1024;
const KEY_START = /-----BEGIN [A-Z ]*PRIVATE KEY/;
const KEY_END = /-----END [A-Z ]*PRIVATE KEY/;

/**
 * The lines of a program output that may be shown: no colour codes, no empty lines, cut at 200 characters.
 * @remarks A line that looks like a secret becomes "<SECRET>", and so does the body of a private key. The check reads the whole line before the cut.
 */
function safeLines(text) {
  const out = [];
  let inKey = false;
  for (const raw of stripVTControlCharacters(String(text || '')).split(/\r?\n/)) {
    const plain = raw.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/\t/g, '  ').trimEnd();
    const start = KEY_START.test(plain);
    if (inKey || start) {
      if (start) out.push(`<${markers.SECRET_CLASS}>`);
      inKey = !KEY_END.test(plain);
      continue;
    }
    const line = markers.mask(plain);
    if (line.trim() !== '') out.push(line.length > MAX_CHARS ? line.slice(0, MAX_CHARS - 3) + '...' : line);
  }
  return out;
}

/** The failed tests with their messages: failedTests(tests, { tests, lines, indent }) -> lines. tests: the rows of a result set. */
function failedTests(tests, options) {
  const opts = Object.assign({ tests: MAX_TESTS, lines: MAX_LINES, indent: '  ' }, options);
  const failed = tests.filter((test) => test.outcome === 'failed')
    .sort((a, b) => (verdict.displayName(a) < verdict.displayName(b) ? -1 : 1));
  const out = [];
  for (const test of failed.slice(0, opts.tests)) {
    out.push(opts.indent + (safeLines(verdict.displayName(test).replace(/\s+/g, ' '))[0] || '(no name)'));
    const seen = new Set();
    const message = safeLines(test.message).filter((line) => !seen.has(line.trim()) && seen.add(line.trim()));
    out.push(...message.slice(0, opts.lines).map((line) => `${opts.indent}    ${line}`));
  }
  if (failed.length > opts.tests) out.push(`${opts.indent}... and ${failed.length - opts.tests} more`);
  return out;
}

/** The last lines of a log file, or an empty list when the file cannot be read: tail(file, { lines, indent }). */
function tail(file, options) {
  const opts = Object.assign({ lines: TAIL_LINES, indent: '  ' }, options);
  let text = '';
  try {
    const data = fs.readFileSync(file);
    const from = Math.max(0, data.length - TAIL_BYTES);
    text = data.subarray(from).toString('utf8');
    if (from > 0) text = text.slice(text.indexOf('\n') + 1);
  } catch (err) {
    return [];
  }
  return safeLines(text).slice(-opts.lines).map((line) => opts.indent + line);
}

module.exports = { safeLines, failedTests, tail };
