'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { git } = require('./git');

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function parse(text) {
  const found = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(text));
  return found ? [Number(found[1]), Number(found[2]), Number(found[3])] : null;
}

function cmp(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

function out(root, args) {
  const r = git(root, args);
  if (r.code !== 0) throw fail('EVERSION_GIT', `git ${args[0]} failed: ${r.stderr.trim().split(/\r?\n/)[0]}`);
  return r.stdout.trim();
}

function readVersion(root, pluginDir) {
  try {
    const text = fs.readFileSync(path.join(root, ...pluginDir.split('/'), '.claude-plugin', 'plugin.json'), 'utf8').replace(/^﻿/, '');
    const version = JSON.parse(text).version;
    return typeof version === 'string' ? version : '';
  } catch (err) {
    return null;
  }
}

/** Release tags that are merged into HEAD, lowest first: [{ tag, v }]. */
function releases(root, prefix) {
  if (git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']).code !== 0) return [];
  const tags = out(root, ['tag', '--list', prefix + '*', '--merged', 'HEAD']).split(/\r?\n/).filter(Boolean);
  return tags.map((tag) => ({ tag, v: parse(tag.slice(prefix.length)) })).filter((item) => item.v).sort((a, b) => cmp(a.v, b.v));
}

/**
 * The version rule: checkVersionRule(root, pluginDir?, prefix?) -> { ok, code, message?, version?, last? }.
 * ok codes: first-release, unchanged, raised. Not ok: bad-version, shallow, lower, not-raised. Throws EVERSION_GIT outside a git repository.
 */
function checkVersionRule(root, pluginDir = 'plugins/forge', prefix = 'forge--v') {
  const version = readVersion(root, pluginDir);
  if (version === null) return { ok: false, code: 'bad-version', message: `${pluginDir}/.claude-plugin/plugin.json cannot be read` };
  const current = parse(version);
  if (!current) return { ok: false, code: 'bad-version', message: `version "${version}" is not MAJOR.MINOR.PATCH` };
  if (out(root, ['rev-parse', '--is-shallow-repository']) === 'true') {
    return { ok: false, code: 'shallow', message: 'shallow clone: tags may be missing. Get the full history first (fetch-depth: 0)' };
  }
  const list = releases(root, prefix);
  if (list.length === 0) return { ok: true, code: 'first-release', version, last: null };
  const last = list[list.length - 1];
  const differs = git(root, ['diff', '--quiet', last.tag, '--', pluginDir]).code !== 0;
  const untracked = out(root, ['ls-files', '--others', '--exclude-standard', '--', pluginDir]) !== '';
  const changed = differs || untracked;
  const order = cmp(current, last.v);
  if (order < 0) return { ok: false, code: 'lower', message: `version ${version} is lower than the last tag ${last.tag}.`, version, last: last.tag };
  if (changed && order === 0) {
    return { ok: false, code: 'not-raised', message: `plugin files changed since ${last.tag} but version is still ${version}: raise "version" in ${pluginDir}/.claude-plugin/plugin.json`, version, last: last.tag };
  }
  return { ok: true, code: changed ? 'raised' : 'unchanged', version, last: last.tag };
}

module.exports = { checkVersionRule, parse, cmp };
