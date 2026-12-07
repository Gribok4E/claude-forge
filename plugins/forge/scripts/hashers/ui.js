'use strict';
const fs = require('node:fs');
const path = require('node:path');
const uiHash = require('../lib/ui-hash');

const SETS = { kit: 'ui-kit', flows: 'ui-flows', s: 'ui' };

/** Hash of one UI source set ('kit', 'flows' or 's') of the folder relPath ('docs/<feature>/ui/'); null when it cannot be read. */
function hash(top, relPath, arg) {
  try {
    if (!Object.prototype.hasOwnProperty.call(SETS, arg)) return null;
    const uiDir = path.join(top, ...String(relPath).split('/').filter(Boolean));
    if (!fs.statSync(uiDir).isDirectory()) return null;
    return uiHash.gateHash(uiDir, SETS[arg]).hash;
  } catch (err) {
    return null;
  }
}

module.exports = { name: 'ui', hash };
