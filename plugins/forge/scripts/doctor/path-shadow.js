'use strict';
const fs = require('node:fs');
const path = require('node:path');
const paths = require('../lib/paths');

function valueOf(env, name) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key === undefined ? '' : String(env[key] || '');
}

function isProgram(file, platform) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch (err) {
    return false;
  }
}

/** The first "forgectl" program in PATH, as the shell finds it; null when there is none. */
function firstOnPath(env, platform) {
  const win = platform === 'win32';
  const exts = win ? (valueOf(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  const names = exts.flatMap((ext) => (ext === '' ? ['forgectl'] : ['forgectl' + ext.toLowerCase(), 'forgectl' + ext]));
  for (const dir of valueOf(env, 'PATH').split(win ? ';' : ':').map((item) => item.replace(/^"(.*)"$/, '$1')).filter(Boolean)) {
    for (const name of names) {
      const file = path.resolve(dir, name);
      if (isProgram(file, platform)) return file;
    }
  }
  return null;
}

/** Verdict for the first hit in PATH against the bin folder of this plugin. */
function judge(first, pluginRoot) {
  if (first === null) return { status: 'ok', line: 'no "forgectl" is in PATH here; inside Claude Code the plugin adds its own', fix: '' };
  if (paths.same(path.dirname(first), path.join(pluginRoot, 'bin'))) return { status: 'ok', line: '"forgectl" in PATH is the one of this plugin', fix: '' };
  return {
    status: 'warn', line: `another "forgectl" is earlier in PATH: ${first}`,
    fix: 'remove it or call the plugin one; forge skills may start the wrong program',
  };
}

function fileOf(hit) {
  const file = String((hit && hit.file) || '');
  const dir = String((hit && hit.dir) || '');
  return path.isAbsolute(file) || dir === '' ? file : path.join(dir, file);
}

function loadPathcheck() {
  try {
    const mod = require('../lib/pathcheck');
    return mod && typeof mod.findForeign === 'function' ? mod : null;
  } catch (err) {
    return null;
  }
}

/** Verdict for an environment. options: { env, platform, pathcheck }; pathcheck.findForeign is used when the module exists. */
function inspect(pluginRoot, options) {
  const opts = options || {};
  const env = opts.env || process.env;
  const pathcheck = opts.pathcheck === undefined ? loadPathcheck() : opts.pathcheck;
  if (pathcheck) {
    const foreign = pathcheck.findForeign('forgectl', env, path.join(pluginRoot, 'bin'));
    if (Array.isArray(foreign) && foreign.length > 0) {
      const more = foreign.length > 1 ? ` (and ${foreign.length - 1} more)` : '';
      return {
        status: 'warn', line: `another "forgectl" is in PATH: ${fileOf(foreign[0])}${more}`,
        fix: 'remove it or call the plugin one; forge skills may start the wrong program',
      };
    }
  }
  return judge(firstOnPath(env, opts.platform || process.platform), pluginRoot);
}

function run(ctx) {
  return inspect(ctx.pluginRoot);
}

module.exports = { name: 'path-shadow', run, inspect, judge, firstOnPath };
