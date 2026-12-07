'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const paths = require('../lib/paths');

const GUIDE = 'forgectl guide machine-check';
const RANK = { ok: 0, warn: 1, fail: 2 };

function readJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\ufeff/, ''));
    return value !== null && typeof value === 'object' ? value : null;
  } catch (err) {
    return null;
  }
}

function word(value, max) {
  return String(value === undefined || value === null ? '' : value).replace(/[^\w.+\-/ ()]/g, '').trim().slice(0, max || 60);
}

function homeOf(env) {
  return (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || os.homedir();
}

/** The Claude Code config folder: CLAUDE_CONFIG_DIR, else <home>/.claude. */
function configDir(env, home) {
  return env.CLAUDE_CONFIG_DIR ? path.resolve(env.CLAUDE_CONFIG_DIR) : path.join(home || homeOf(env), '.claude');
}

/** Session type: "cloud" for a remote session, else CLAUDE_CODE_ENTRYPOINT, else "cli". */
function sessionOf(env) {
  if (String(env.CLAUDE_CODE_REMOTE || '').toLowerCase() === 'true') return 'cloud';
  const entry = String(env.CLAUDE_CODE_ENTRYPOINT || '').trim().toLowerCase();
  return /^[a-z0-9][a-z0-9-]{0,39}$/.test(entry) ? entry : 'cli';
}

/** The row of rules/support.json for a pair; a row with os "*" fits every system. */
function supportRow(support, platform, session) {
  const rows = support && Array.isArray(support.rows) ? support.rows : [];
  return rows.find((row) => row.os === platform && row.session === session) || rows.find((row) => row.os === '*' && row.session === session) || null;
}

function installedForge(plugins) {
  const table = plugins && plugins.plugins !== null && typeof plugins.plugins === 'object' ? plugins.plugins : {};
  const found = [];
  for (const key of Object.keys(table)) {
    if (!key.startsWith('forge@')) continue;
    for (const item of Array.isArray(table[key]) ? table[key] : []) {
      if (item && typeof item.installPath === 'string') found.push({ market: key.slice('forge@'.length), installPath: item.installPath });
    }
  }
  return found;
}

/** Facts of the install: { kind: 'marketplace' | 'dev', pin, alsoInstalled }. */
function installFacts(pluginRoot, config) {
  const pluginsDir = path.join(config, 'plugins');
  const installed = installedForge(readJson(path.join(pluginsDir, 'installed_plugins.json')));
  if (!paths.isInside(pluginRoot, path.join(pluginsDir, 'cache'))) return { kind: 'dev', pin: null, alsoInstalled: installed.length > 0 };
  const own = installed.find((item) => paths.same(item.installPath, pluginRoot));
  const market = own ? own.market : path.basename(path.dirname(path.dirname(pluginRoot)));
  const known = readJson(path.join(pluginsDir, 'known_marketplaces.json'));
  const source = known && known[market] && known[market].source;
  const ref = source && typeof source.ref === 'string' ? word(source.ref, 80) : '';
  return { kind: 'marketplace', pin: ref === '' ? null : ref, alsoInstalled: false };
}

function installPart(version, facts) {
  if (facts.kind === 'dev') {
    const also = facts.alsoInstalled ? ', and a forge release is installed too' : '';
    return {
      status: 'warn', text: `forge ${version}, dev copy loaded with --plugin-dir${also}: use it only for tests`,
      fix: 'for normal work install a release: see "Install" in the README',
    };
  }
  if (facts.pin === null) {
    return {
      status: 'warn', text: `forge ${version}, installed from a marketplace, not pinned to a tag`,
      fix: 'install a release tag: see "Update" in the README',
    };
  }
  return { status: 'ok', text: `forge ${version}, installed from a marketplace, pinned to ${facts.pin}`, fix: '' };
}

function supportPart(support, platform, session) {
  const names = (support && support.osNames) || {};
  const pair = `${word(names[platform] || platform, 30)} + ${session}`;
  const row = supportRow(support, platform, session);
  const state = row ? row.state : 'not-tested';
  if (state === 'tested') return { status: 'ok', text: `${pair}: tested`, fix: '' };
  if (state === 'not-supported') {
    return { status: 'fail', text: `${pair}: not supported (${word(row.note, 80) || 'no note'})`, fix: 'use a session type of the table "Support" in the README' };
  }
  const what = state === 'script-tests' ? 'script tests only here' : 'not tested here';
  return { status: 'warn', text: `${pair}: ${what}. Run: ${GUIDE}`, fix: `go through the guide with the user: ${GUIDE}` };
}

/** Verdict. options: { pluginRoot, version, env, home, platform, support }. */
function inspect(options) {
  const opts = options || {};
  const env = opts.env || {};
  const support = opts.support === undefined ? readJson(path.join(opts.pluginRoot, 'rules', 'support.json')) : opts.support;
  const parts = [
    installPart(word(opts.version, 20) || 'unknown', installFacts(opts.pluginRoot, configDir(env, opts.home))),
    supportPart(support, opts.platform || process.platform, sessionOf(env)),
  ];
  const status = parts.reduce((worst, part) => (RANK[part.status] > RANK[worst] ? part.status : worst), 'ok');
  return {
    status,
    line: parts.map((part) => part.text).join('; '),
    fix: parts.filter((part) => part.status !== 'ok').map((part) => part.fix).join('; '),
  };
}

function run(ctx) {
  return inspect({ pluginRoot: ctx.pluginRoot, version: ctx.version, env: ctx.env || process.env });
}

module.exports = { name: 'install', run, inspect, installFacts, sessionOf, supportRow, configDir };
