'use strict';
const fs = require('node:fs');
const path = require('node:path');
const tempdir = require('./tempdir');
const git = require('../plugins/forge/scripts/lib/git');
const paths = require('../plugins/forge/scripts/lib/paths');
const pluginValidate = require('../plugins/forge/scripts/lib/plugin-validate');
const privacy = require('../plugins/forge/scripts/lib/privacy');
const proc = require('../plugins/forge/scripts/lib/proc');
const versionRule = require('../plugins/forge/scripts/lib/version-rule');

const PLUGIN_DIR = 'plugins/forge';
const TAG_PREFIX = 'forge--v';
const USAGE = 'usage: node tools/release.js [--dry-run] [--verify-install]';
const TEST_TIMEOUT_MS = 30 * 60 * 1000;
const CLAUDE_TIMEOUT_MS = 5 * 60 * 1000;
const NOT_STARTED = 127;

function stop(message) {
  return Object.assign(new Error(message), { code: 'ERELEASE' });
}

function readText(file) {
  return fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
}

function readJson(file) {
  return JSON.parse(readText(file));
}

function firstLine(text) {
  return String(text || '').trim().split(/\r?\n/)[0] || '';
}

/** The real steps that start a program. A test gives its own. */
function realDeps(root) {
  return {
    runTests() {
      const r = proc.run(process.execPath, [path.join(root, ...PLUGIN_DIR.split('/'), 'tests', 'run.js')], { cwd: root, timeoutMs: TEST_TIMEOUT_MS });
      const lines = r.stdout.trim().split(/\r?\n/);
      const line = lines.reverse().find((item) => item.startsWith('tests: ')) || `tests: exit ${r.code}`;
      return { ok: r.code === 0, line };
    },
    claude(args, env) {
      const r = proc.run('claude', args, { cwd: root, env, timeoutMs: CLAUDE_TIMEOUT_MS });
      return { code: r.code, text: firstLine(r.stderr) || firstLine(r.stdout), output: r.stdout + '\n' + r.stderr };
    },
  };
}

function allowList(root) {
  try {
    const data = readJson(path.join(root, ...PLUGIN_DIR.split('/'), 'tests', 'fixtures', '11-sharing', 'privacy-allow.json'));
    return { allowLiterals: data.literals || [], allowFiles: data.testData || [] };
  } catch (err) {
    return { allowLiterals: [], allowFiles: [] };
  }
}

function checkPlace(root) {
  if (!fs.existsSync(path.join(root, '.claude-plugin', 'marketplace.json')) || !fs.existsSync(path.join(root, ...PLUGIN_DIR.split('/'), '.claude-plugin', 'plugin.json'))) {
    throw stop('release: run this in the root of the claude-forge checkout.');
  }
}

function checkTree(root) {
  const top = git.git(root, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0 || !paths.same(top.stdout.trim(), root)) throw stop('release: run this in the root of the claude-forge checkout.');
  const branch = git.currentBranch(root);
  if (branch !== 'main') throw stop(`release: you are on ${branch || 'a detached HEAD'}. Releases are made on main.`);
  const dirty = git.statusPorcelain(root).length;
  if (dirty > 0) throw stop(`release: the working tree is not clean: ${dirty} files. Commit or stash first.`);
  if (git.gitOk(root, ['rev-parse', '--is-shallow-repository']) === 'true') throw stop('release: this is a shallow clone. Get the full history first.');
}

function checkPrivacy(root) {
  const found = privacy.scanRepo(root, allowList(root));
  if (found.hits.length > 0) {
    const hit = found.hits[0];
    throw stop(`release: personal data in a tracked file: ${hit.file}:${hit.line} (${hit.kind}).`);
  }
  if (found.personalNames.length > 0) throw stop(`release: personal data in a tracked file: ${found.personalNames[0]}:1 (personal file name).`);
}

function checkVersion(root) {
  const rule = versionRule.checkVersionRule(root, PLUGIN_DIR, TAG_PREFIX);
  if (rule.code === 'unchanged') throw stop(`release: nothing to release. Plugin files are equal to ${rule.last}.`);
  if (!rule.ok) throw stop('release: ' + rule.message);
  return rule;
}

/** True when the README has "### <version>" under the heading "Changes". */
function hasChangeEntry(text, version) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const start = lines.findIndex((line) => /^##\s+Changes\s*$/.test(line));
  if (start < 0) return false;
  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line)) return false;
    if (line.trim() === '### ' + version) return true;
  }
  return false;
}

function checkReadme(root, version) {
  let text = '';
  try {
    text = readText(path.join(root, 'README.md'));
  } catch (err) {
    text = '';
  }
  if (!hasChangeEntry(text, version)) throw stop(`release: README.md has no "### ${version}" under "Changes".`);
}

function tagExists(root, tag) {
  return git.git(root, ['rev-parse', '--verify', '--quiet', 'refs/tags/' + tag]).code === 0;
}

function validate(root, deps) {
  for (const target of ['.', PLUGIN_DIR]) {
    const r = deps.claude(['plugin', 'validate', '--strict', target], {});
    if (r.code === NOT_STARTED) throw stop('release: claude is not on PATH. The manifests cannot be validated.');
    if (!pluginValidate.judge(r.code, r.output).ok) throw stop(`release: claude plugin validate --strict ${target} failed: ${r.text}`);
  }
}

function release(root, flags, deps, say) {
  checkPlace(root);
  const version = String(readJson(path.join(root, ...PLUGIN_DIR.split('/'), '.claude-plugin', 'plugin.json')).version);
  const tag = TAG_PREFIX + version;
  checkTree(root);
  checkPrivacy(root);
  say('  ok  clean tree on main');
  const tests = deps.runTests();
  if (!tests.ok) throw stop(`release: the tests are not green (${tests.line}).`);
  say('  ok  ' + tests.line);
  const rule = checkVersion(root);
  say(rule.last ? `  ok  version raised ${rule.last.slice(TAG_PREFIX.length)} -> ${version}` : `  ok  first release ${version}`);
  checkReadme(root, version);
  say(`  ok  README has "### ${version}"`);
  if (tagExists(root, tag)) throw stop(`release: tag ${tag} exists already.`);
  validate(root, deps);
  say('  ok  claude plugin validate --strict (2 paths)');
  if (flags.dryRun) {
    say(`  ok  dry run: tag ${tag} was not created`);
    return;
  }
  git.gitOk(root, ['tag', '-a', tag, '-m', 'forge ' + version]);
  say(`  ok  tag ${tag} created`);
  say('now run yourself:');
  say('  git push origin main');
  say('  git push origin ' + tag);
}

function installedVersion(configDir) {
  try {
    const rows = readJson(path.join(configDir, 'plugins', 'installed_plugins.json')).plugins['forge@forge'];
    return String(rows[0].version);
  } catch (err) {
    return null;
  }
}

function verifyInstall(root, deps, say) {
  checkPlace(root);
  const manifest = readJson(path.join(root, ...PLUGIN_DIR.split('/'), '.claude-plugin', 'plugin.json'));
  const source = String(manifest.repository || '').replace(/\/+$/, '').replace(/\.git$/, '') + '.git#' + TAG_PREFIX + manifest.version;
  if (!/^https:\/\//.test(source)) throw stop('release: plugin.json has no https "repository".');
  const configDir = tempdir.make();
  const env = { CLAUDE_CONFIG_DIR: configDir };
  try {
    for (const args of [['plugin', 'marketplace', 'add', source], ['plugin', 'install', 'forge@forge']]) {
      const r = deps.claude(args, env);
      if (r.code === NOT_STARTED) throw stop('release: claude is not on PATH. The install cannot be checked.');
      if (r.code !== 0) throw stop(`release: claude ${args.slice(0, 3).join(' ')} failed: ${r.text}`);
    }
    const found = installedVersion(configDir);
    if (found !== String(manifest.version)) throw stop(`release: the install check found version ${found || 'none'}, not ${manifest.version}.`);
    say(`  ok  forge ${manifest.version} installs from ${source}`);
  } finally {
    tempdir.remove(configDir);
  }
}

function parseArgs(argv) {
  const flags = { dryRun: false, verifyInstall: false };
  for (const arg of argv) {
    if (arg === '--dry-run') flags.dryRun = true;
    else if (arg === '--verify-install') flags.verifyInstall = true;
    else return null;
  }
  return flags.dryRun && flags.verifyInstall ? null : flags;
}

function headLine(root) {
  try {
    const version = readJson(path.join(root, ...PLUGIN_DIR.split('/'), '.claude-plugin', 'plugin.json')).version;
    const rule = versionRule.checkVersionRule(root, PLUGIN_DIR, TAG_PREFIX);
    return `release ${version} (last tag ${rule.last || 'none'})`;
  } catch (err) {
    return null;
  }
}

/** main(argv, { cwd, out, deps }) -> exit code: 0 ok, 1 a check failed, 2 usage. */
function main(argv, options = {}) {
  const out = options.out || process.stdout;
  const say = (line) => out.write(line + '\n');
  const flags = parseArgs(argv);
  if (flags === null) {
    say(USAGE);
    return 2;
  }
  const root = path.resolve(options.cwd || process.cwd());
  try {
    checkPlace(root);
    const deps = options.deps || realDeps(root);
    const head = headLine(root);
    if (head) say(flags.verifyInstall ? head.replace(/^release/, 'verify install of') : head);
    if (flags.verifyInstall) verifyInstall(root, deps, say);
    else release(root, flags, deps, say);
    return 0;
  } catch (err) {
    say(err && err.code === 'ERELEASE' ? err.message : 'release: ' + firstLine(err && err.message));
    return 1;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { main, hasChangeEntry, parseArgs, USAGE };
