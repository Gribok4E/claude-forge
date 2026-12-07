'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const paths = require('../lib/paths');

/** The Claude Code config folder: CLAUDE_CONFIG_DIR, else <home>/.claude. */
function configDir(env) {
  return env.CLAUDE_CONFIG_DIR ? path.resolve(env.CLAUDE_CONFIG_DIR) : path.join(os.homedir(), '.claude');
}

function dirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch (err) {
    return [];
  }
}

/** Folders <cache>/<marketplace>/forge of the plugin cache. */
function cachedCopies(cacheDir) {
  return dirs(cacheDir).filter((market) => dirs(path.join(cacheDir, market)).includes('forge')).map((market) => path.join(cacheDir, market, 'forge'));
}

function installKind(pluginRoot, config) {
  if (paths.isInside(pluginRoot, path.join(config, 'plugins', 'cache'))) return 'cache';
  return paths.isInside(pluginRoot, config) ? 'other' : 'plugin-dir';
}

/** Verdict for a plugin root and a Claude Code config folder. */
function inspect(pluginRoot, config) {
  const file = path.join(pluginRoot, '.claude-plugin', 'plugin.json');
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\ufeff/, ''));
    if (manifest === null || typeof manifest !== 'object' || typeof manifest.version !== 'string') throw new Error('it has no "version"');
  } catch (err) {
    return {
      status: 'fail', line: `plugin.json cannot be read: ${err.code === 'ENOENT' ? 'the file is missing' : err.message}`,
      fix: `install the plugin again: claude plugin update forge@forge (file: ${file})`,
    };
  }
  const copies = cachedCopies(path.join(config, 'plugins', 'cache'));
  if (copies.length > 1) {
    return {
      status: 'warn', line: `${copies.length} "forge" plugin folders are in the plugin cache: ${copies.join(', ')}`,
      fix: 'keep one: claude plugin list, then claude plugin uninstall for the copy you do not use',
    };
  }
  return { status: 'ok', line: `forge ${manifest.version}, install kind ${installKind(pluginRoot, config)}, root ${pluginRoot}`, fix: '' };
}

function run(ctx) {
  return inspect(ctx.pluginRoot, configDir(process.env));
}

module.exports = { name: 'plugin', quick: true, run, inspect, configDir };
