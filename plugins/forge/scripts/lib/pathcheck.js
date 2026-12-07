'use strict';
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';

function valueOf(env, name) {
  const key = Object.keys(env).find((item) => item.toUpperCase() === name);
  return key === undefined ? '' : String(env[key] || '');
}

function compareForm(dir) {
  let real;
  try {
    real = fs.realpathSync.native(dir);
  } catch (err) {
    real = path.resolve(dir);
  }
  return real.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function isProgram(file, win) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (!win) fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch (err) {
    return false;
  }
}

function fileNames(name, env, win) {
  if (!win) return [name];
  const names = [name];
  for (const ext of (valueOf(env, 'PATHEXT') || DEFAULT_PATHEXT).split(';').map((item) => item.trim()).filter(Boolean)) {
    for (const form of [ext, ext.toLowerCase()]) {
      if (!names.includes(name + form)) names.push(name + form);
    }
  }
  return names;
}

function pathFolders(env, win) {
  const parts = valueOf(env, 'PATH').split(win ? ';' : ':').map((item) => item.replace(/^"(.*)"$/, '$1'));
  if (win) return parts.filter((item) => item !== '');
  return valueOf(env, 'PATH') === '' ? [] : parts.map((item) => (item === '' ? '.' : item));
}

/**
 * Programs named `name` in PATH folders other than ownBinDir: [{ dir, file }], in PATH order.
 * Folders are compared after realpath, in lower case. The PATH key is found without regard to case. No child process.
 */
function findForeign(name, env, ownBinDir, platform) {
  const vars = env || process.env;
  const win = (platform || process.platform) === 'win32';
  const own = ownBinDir ? compareForm(ownBinDir) : null;
  const names = fileNames(String(name), vars, win);
  const seen = new Set();
  const found = [];
  for (const folder of pathFolders(vars, win)) {
    const dir = path.resolve(folder);
    const key = compareForm(dir);
    if (key === own || seen.has(key)) continue;
    seen.add(key);
    const hit = names.map((item) => path.join(dir, item)).find((file) => isProgram(file, win));
    if (hit) found.push({ dir, file: hit });
  }
  return found;
}

module.exports = { findForeign };
