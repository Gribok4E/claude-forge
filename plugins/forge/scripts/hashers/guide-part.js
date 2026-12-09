'use strict';
const fs = require('node:fs');
const path = require('node:path');
const hash = require('../lib/hash');
const testguide = require('../lib/testguide');

const PART = /^M[1-9][0-9]?$/;

/** Hash of the part "## <arg>: ..." ('M1') of a test guide; null when the file cannot be read or has no such part. */
function hash_(top, relPath, arg) {
  try {
    if (typeof arg !== 'string' || !PART.test(arg)) return null;
    const text = fs.readFileSync(path.join(top, ...String(relPath).split('/')), 'utf8');
    const part = testguide.parts(text).find((item) => new RegExp(`^${arg}\\b`, 'i').test(item.title));
    return part ? hash.docHash(['## ' + part.title].concat(part.lines).join('\n')) : null;
  } catch (err) {
    return null;
  }
}

module.exports = { name: 'guide-part', hash: hash_ };
