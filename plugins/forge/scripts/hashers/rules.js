'use strict';
const fs = require('node:fs');
const path = require('node:path');
const specdoc = require('../lib/specdoc');

const IDS = /^BR-\d{3}(,BR-\d{3})*$/;

/** Hash of the BR- blocks named in arg ('BR-014,BR-015') of a domain file; null when the file or an id cannot be read. */
function hash(top, relPath, arg) {
  try {
    if (typeof arg !== 'string' || !IDS.test(arg)) return null;
    const text = fs.readFileSync(path.join(top, ...String(relPath).split('/')), 'utf8');
    return specdoc.rulesHash(text, arg.split(','));
  } catch (err) {
    return null;
  }
}

module.exports = { name: 'rules', hash };
