'use strict';
const fs = require('node:fs');
const path = require('node:path');
const proc = require('./proc');

const TIMEOUT_MS = 10000;
const NOT_STARTED = 127;
const DAEMON_DOWN = /cannot connect|is the docker daemon running|daemon is not running|error during connect|docker desktop/i;

function envValue(env, name) {
  const key = Object.keys(env).find((item) => item.toUpperCase() === name);
  return key ? env[key] : '';
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch (err) {
    return false;
  }
}

/** The file that a command name starts, searched on PATH only. Nothing is run. null when it is not found. */
function findCommand(name, env, platform) {
  const os = platform || process.platform;
  if (typeof name !== 'string' || name.trim() === '' || /[\\/]/.test(name)) return null;
  const exts = os === 'win32' ? ['', ...(envValue(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)] : [''];
  const dirs = (envValue(env, 'PATH') || '').split(os === 'win32' ? ';' : path.delimiter).map((dir) => dir.replace(/^"(.*)"$/, '$1')).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      for (const file of new Set([path.join(dir, name + ext), path.join(dir, name + ext.toLowerCase())])) {
        if (isFile(file)) return file;
      }
    }
  }
  return null;
}

function checkCommand(row, env, deps) {
  const file = (deps.findCommand || findCommand)(row.name.split(/\s+/)[0], env);
  return { here: file !== null, found: file === null ? null : 'on PATH' };
}

function checkImage(row, env, timeoutMs, deps) {
  if (row.name.startsWith('-') || /\s/.test(row.name)) return { here: false, found: 'not checked' };
  let result;
  try {
    result = (deps.run || proc.run)('docker', ['image', 'inspect', '--format', '{{.Id}}', row.name], { env, timeoutMs });
  } catch (err) {
    result = { code: NOT_STARTED, stderr: '' };
  }
  if (result.code === 0) return { here: true, found: 'in the local image store' };
  if (result.code === NOT_STARTED || result.timedOut || DAEMON_DOWN.test(result.stderr || '')) return { here: false, found: 'docker not running' };
  return { here: false, found: null };
}

/**
 * Check the "Tools and downloads" rows against this machine: [{ ...row, here, found, unchecked? }].
 * command: searched on PATH. image: "docker image inspect" (read only). browser, package: not checked, the cell is copied.
 * It never downloads and never installs. options: { env, timeoutMs, run, findCommand } (run and findCommand are for tests).
 */
function check(rows, options) {
  const opts = options || {};
  const env = opts.env || process.env;
  const timeoutMs = opts.timeoutMs || TIMEOUT_MS;
  return (rows || []).map((row) => {
    if (row.kind === 'command') return Object.assign({}, row, checkCommand(row, env, opts));
    if (row.kind === 'image') return Object.assign({}, row, checkImage(row, env, timeoutMs, opts));
    return Object.assign({}, row, { here: row.here === true, found: null, unchecked: true });
  });
}

/** The rows that are not on this machine and are needed: names for the event env.checked. */
function missing(checked) {
  return checked.filter((row) => !row.here && !row.unchecked).map((row) => row.name);
}

module.exports = { check, missing, findCommand, TIMEOUT_MS };
