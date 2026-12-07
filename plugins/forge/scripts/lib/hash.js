'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');

/** Text of a string or Buffer without a leading BOM and with LF line ends. */
function normalize(input) {
  let text;
  if (Buffer.isBuffer(input)) text = input.toString('utf8');
  else if (typeof input === 'string') text = input;
  else throw new TypeError('hash input must be a string or a Buffer');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text.replace(/\r\n/g, '\n');
}

function sha256(text) {
  return 'sha256:' + crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 'sha256:<hex>' of the normalized text. */
function docHash(input) {
  return sha256(normalize(input));
}

/** docHash of a file, or null when the file does not exist. */
function fileDocHash(filePath) {
  let content;
  try {
    content = fs.readFileSync(filePath);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  }
  return docHash(content);
}

/** Hash of the text before the first line equal to marker: { hash, markerLine }. */
function partHash(input, marker) {
  const text = normalize(input);
  let start = 0;
  let line = 1;
  while (start <= text.length) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    if (text.slice(start, end) === marker) return { hash: sha256(text.slice(0, start)), markerLine: line };
    start = end + 1;
    line += 1;
  }
  return { hash: sha256(text), markerLine: null };
}

module.exports = { normalize, docHash, fileDocHash, partHash };
