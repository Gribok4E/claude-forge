'use strict';
const fs = require('node:fs');
const readline = require('node:readline');

const MARKERS = {
  PIICANARY: /PIICANARY-[A-Za-z0-9]+-\d+/,
  LOCALSECRET: /LOCALSECRET-[0-9a-f]{24}/,
};
const SECRET_CLASS = 'SECRET';
const MAX_SCAN_CHARS = 20000;

function secretScanner() {
  try {
    const mod = require('./secretscan');
    return typeof mod.scanText === 'function' ? mod : null;
  } catch (err) {
    return null;
  }
}

function global(pattern) {
  return new RegExp(pattern.source, 'g');
}

function maskMarkers(line) {
  let out = line;
  for (const name of Object.keys(MARKERS)) out = out.replace(global(MARKERS[name]), `<${name}>`);
  return out;
}

function hasSecret(scanner, line) {
  if (scanner === null || line.trim() === '') return false;
  try {
    for (let at = 0; at < line.length; at += MAX_SCAN_CHARS) {
      if (scanner.scanText(line.slice(Math.max(0, at - 200), at + MAX_SCAN_CHARS)).length > 0) return true;
    }
    return false;
  } catch (err) {
    return false;
  }
}

/** The marker classes found in one line: a list of `PIICANARY`, `LOCALSECRET`, `SECRET`. The value is never returned. */
function classesIn(line, scanner) {
  const text = String(line);
  const found = Object.keys(MARKERS).filter((name) => MARKERS[name].test(text));
  if (hasSecret(scanner === undefined ? secretScanner() : scanner, maskMarkers(text))) found.push(SECRET_CLASS);
  return found;
}

/**
 * Scan one file as a stream: Promise of [{ file, line, class }].
 * @remarks One hit per class and line. The matched value is never returned. A file that cannot be read gives no hit.
 */
async function scanFile(file, options) {
  const label = options && options.label ? options.label : file;
  const scanner = secretScanner();
  const hits = [];
  let input = null;
  try {
    input = fs.createReadStream(file, { encoding: 'utf8' });
    const reader = readline.createInterface({ input, crlfDelay: Infinity });
    let number = 0;
    for await (const line of reader) {
      number += 1;
      for (const name of classesIn(line, scanner)) hits.push({ file: label, line: number, class: name });
    }
  } catch (err) {
    if (input) input.destroy();
  }
  return hits;
}

/** The text with each marker replaced by `<class>`. A line that still holds a secret shape becomes `<SECRET>`. */
function mask(text) {
  const scanner = secretScanner();
  return String(text === null || text === undefined ? '' : text).split(/\r?\n/).map((line) => {
    const masked = maskMarkers(line);
    return hasSecret(scanner, masked) ? `<${SECRET_CLASS}>` : masked;
  }).join('\n');
}

module.exports = { MARKERS, SECRET_CLASS, scanFile, mask, classesIn };
