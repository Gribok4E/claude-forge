'use strict';
const fs = require('node:fs');
const path = require('node:path');

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
const RANGE = /^>=(\d+\.\d+\.\d+)$/;
const DEFAULT_NODE = 22;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

/** [major, minor, patch] of a version text of the form N.N.N, else null. */
function parseVersion(s) {
  const found = typeof s === 'string' ? VERSION.exec(s.trim()) : null;
  return found ? found.slice(1, 4).map(Number) : null;
}

function need(s) {
  const parts = Array.isArray(s) ? s : parseVersion(s);
  if (!parts) throw fail('EVERSION', `compat: "${s}" is not a version of the form N.N.N`);
  return parts;
}

/** -1, 0 or 1. Throws EVERSION for a text that is not N.N.N. */
function compare(a, b) {
  const x = need(a);
  const y = need(b);
  for (let i = 0; i < 3; i += 1) {
    if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  return 0;
}

/** True when version fits the range. The only range form is ">=N.N.N"; another form throws ERANGE_FORM. */
function satisfies(version, range) {
  const found = typeof range === 'string' ? RANGE.exec(range.replace(/\s+/g, '')) : null;
  if (!found) throw fail('ERANGE_FORM', `compat: the range "${range}" is not of the form >=N.N.N`);
  return compare(version, found[1]) >= 0;
}

/** { version, minClaude } of plugin.json. minClaude is the N.N.N of engines "claude-code", or null. Throws EMANIFEST. */
function pluginVersion(pluginRoot) {
  const file = path.join(pluginRoot, '.claude-plugin', 'plugin.json');
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\ufeff/, ''));
  } catch (err) {
    throw fail('EMANIFEST', `compat: plugin.json cannot be read: ${String(err.message).split('\n')[0]}`);
  }
  if (manifest === null || typeof manifest !== 'object' || !parseVersion(manifest.version)) {
    throw fail('EMANIFEST', 'compat: plugin.json has no "version" of the form N.N.N');
  }
  const range = manifest.engines && typeof manifest.engines['claude-code'] === 'string' ? manifest.engines['claude-code'] : '';
  const min = RANGE.exec(range.replace(/\s+/g, ''));
  return { version: manifest.version.trim(), minClaude: min ? min[1] : null };
}

/** Lowest Node major: the N of engines "node" (">=N" or ">=N.N.N") in plugin.json, or 22 when the key is missing or the file cannot be read. */
function minNode(pluginRoot) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, '.claude-plugin', 'plugin.json'), 'utf8').replace(/^\ufeff/, ''));
    const found = /^>=(\d+)(?:\.\d+\.\d+)?$/.exec(String((manifest.engines || {}).node || '').replace(/\s+/g, ''));
    return found ? Number(found[1]) : DEFAULT_NODE;
  } catch (err) {
    return DEFAULT_NODE;
  }
}

/** { ok: true }, or { ok: false, message } when the record was written by a forge with a higher major or minor. */
function checkRecord(recordVersion, ownVersion) {
  const record = parseVersion(recordVersion);
  const own = parseVersion(ownVersion);
  if (!record || !own) return { ok: true };
  if (compare(record.slice(0, 2).concat(0), own.slice(0, 2).concat(0)) <= 0) return { ok: true };
  return {
    ok: false,
    message: `This feature was written by forge ${record.join('.')}. This machine has forge ${own.join('.')}. Run: claude plugin update forge@forge, then start a new session.`,
  };
}

module.exports = { parseVersion, compare, satisfies, pluginVersion, minNode, checkRecord };
