'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** A new empty folder under the temp folder of the system: make() -> absolute path. */
function make() {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-')));
}

/** Delete a folder that make() gave. Another path is refused: remove(dir) -> boolean. */
function remove(dir) {
  const root = fs.realpathSync.native(os.tmpdir());
  const target = path.resolve(String(dir));
  if (path.dirname(target) !== root || !path.basename(target).startsWith('forge-')) return false;
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  return true;
}

module.exports = { make, remove };
