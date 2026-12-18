'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const compat = require('../scripts/lib/compat');
const pluginValidate = require('../scripts/lib/plugin-validate');
const privacy = require('../scripts/lib/privacy');
const proc = require('../scripts/lib/proc');
const { checkVersionRule } = require('../scripts/lib/version-rule');

const PLUGIN = path.resolve(__dirname, '..');
const ROOT = path.resolve(PLUGIN, '..', '..');
const IN_CHECKOUT = fs.existsSync(path.join(ROOT, '.claude-plugin', 'marketplace.json')) && fs.existsSync(path.join(ROOT, 'tools', 'release.js'));
const repoCase = { skip: IN_CHECKOUT ? false : 'not the source checkout (a cache copy has no marketplace file)' };

const MARKET_KEYS = ['description', 'name', 'owner', 'plugins'];
const ENTRY_KEYS = ['description', 'name', 'source'];
const PLUGIN_KEYS = ['author', 'description', 'displayName', 'engines', 'homepage', 'keywords', 'name', 'repository', 'version'];
const ENGINE_KEYS = ['claude-code', 'node'];
const HEADINGS = [
  '# Forge', '## Requirements', '## Install', '## Verify', '## Permissions', '## Commands',
  '## What runs in every project', '## Switch forge off', '## Update', '## Uninstall', '## Your data', '## Support', '## Limits',
  '## Report a problem', '## For maintainers', '## Changes', '## Licence',
];
const IGNORED = ['node_modules/', '.DS_Store', '*.log', '.env*', 'lessons.md', 'lessons.pending.md', 'taste.md', 'metrics.jsonl', 'plugins/forge/evals/results/'];
const ATTRIBUTES = ['* text=auto eol=lf', '*.cmd text eol=crlf', '*.png binary'];
const CMD_TEXT = '@echo off\r\nnode "%~dp0..\\scripts\\cli.js" %*\r\nexit /b %ERRORLEVEL%\r\n';
const NOT_STARTED = 127;

const temps = [];
const repos = [];
const saved = {};
const GIT_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };

test.after(() => {
  for (const repo of repos) repo.cleanup();
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function readText(file) {
  return fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
}

function readJson(file) {
  return JSON.parse(readText(file));
}

function linesOf(file) {
  return readText(file).split(/\r?\n/);
}

function allowList() {
  const data = readJson(path.join(__dirname, 'fixtures', '11-sharing', 'privacy-allow.json'));
  return { allowLiterals: data.literals, allowFiles: data.testData || [] };
}

function tempDir() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-rel-')));
  temps.push(dir);
  return dir;
}

function tableRows(lines, heading) {
  const start = lines.indexOf(heading);
  assert.ok(start >= 0, 'README has no heading ' + heading);
  const rows = [];
  for (const line of lines.slice(start + 1)) {
    if (/^## /.test(line)) break;
    if (/^\|/.test(line) && !/^\|\s*-/.test(line)) rows.push(line.split('|').slice(1, -1).map((cell) => cell.trim()));
  }
  return rows.slice(1);
}

test('plugin.json: the keys of the spec, a N.N.N version, engines in the >=N form, no key that the spec forbids', () => {
  const manifest = readJson(path.join(PLUGIN, '.claude-plugin', 'plugin.json'));
  assert.deepStrictEqual(Object.keys(manifest).sort(), PLUGIN_KEYS);
  assert.strictEqual(manifest.name, 'forge');
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.deepStrictEqual(Object.keys(manifest.author), ['name']);
  assert.match(manifest.engines['claude-code'], /^>=\d+\.\d+\.\d+$/);
  for (const key of Object.keys(manifest.engines)) {
    assert.ok(ENGINE_KEYS.includes(key), 'engines key ' + key);
    assert.match(manifest.engines[key], /^>=\d+(\.\d+\.\d+)?$/, key);
  }
  if (manifest.engines.node !== undefined) assert.strictEqual(manifest.engines.node.replace(/\.0\.0$/, ''), '>=22');
  for (const key of ['userConfig', 'dependencies', 'license']) assert.strictEqual(manifest[key], undefined, key);
  const read = compat.pluginVersion(PLUGIN);
  assert.strictEqual(read.version, manifest.version);
  assert.ok(compat.satisfies(read.minClaude, '>=2.1.332'), 'the lowest Claude Code version is never under the version of the probes');
});

test('bin: forgectl starts with the node shebang and has LF only; forgectl.cmd has CRLF and the exact text', () => {
  const unix = fs.readFileSync(path.join(PLUGIN, 'bin', 'forgectl'), 'utf8');
  assert.strictEqual(unix.split('\n')[0], '#!/usr/bin/env node');
  assert.ok(!unix.includes('\r'), 'bin/forgectl has a CR');
  assert.strictEqual(fs.readFileSync(path.join(PLUGIN, 'bin', 'forgectl.cmd'), 'utf8'), CMD_TEXT);
});

test('bin/forgectl is executable', { skip: process.platform === 'win32' ? 'no executable bit on Windows' : false }, () => {
  assert.ok((fs.statSync(path.join(PLUGIN, 'bin', 'forgectl')).mode & 0o111) !== 0);
});

test('bin/forgectl has mode 100755 in the git index', repoCase, (t) => {
  const found = spawnSync('git', ['ls-files', '-s', '--', 'plugins/forge/bin/forgectl'], { cwd: ROOT, encoding: 'utf8', env: Object.assign({}, process.env, GIT_ENV), windowsHide: true });
  if (found.status !== 0 || found.stdout.trim() === '') return t.skip('bin/forgectl is not in the git index yet');
  assert.match(found.stdout, /^100755 /);
  return undefined;
});

test('marketplace.json: the keys of the spec, one plugin, the same names, no version in the entry', repoCase, () => {
  const market = readJson(path.join(ROOT, '.claude-plugin', 'marketplace.json'));
  const manifest = readJson(path.join(PLUGIN, '.claude-plugin', 'plugin.json'));
  assert.deepStrictEqual(Object.keys(market).sort(), MARKET_KEYS);
  assert.strictEqual(market.plugins.length, 1);
  const entry = market.plugins[0];
  assert.deepStrictEqual(Object.keys(entry).sort(), ENTRY_KEYS);
  assert.strictEqual(entry.version, undefined);
  assert.deepStrictEqual([market.name, entry.name, entry.source], [manifest.name, manifest.name, './plugins/forge']);
  assert.strictEqual(entry.description, manifest.description);
  assert.deepStrictEqual(Object.keys(market.owner), ['name']);
  assert.strictEqual(market.owner.name, manifest.author.name);
  assert.ok(manifest.repository.endsWith('/' + market.owner.name + '/claude-forge'), 'the owner is the login of the repository');
  assert.strictEqual(manifest.homepage, manifest.repository + '#readme');
});

test('the version rule passes on this checkout', repoCase, () => {
  const rule = checkVersionRule(ROOT);
  assert.ok(rule.ok, `${rule.code}: ${rule.message || ''}`);
  assert.ok(['first-release', 'unchanged', 'raised'].includes(rule.code));
});

test('no file of the repository holds personal data, and none is named like a personal file', repoCase, () => {
  const found = privacy.scanRepo(ROOT, allowList());
  assert.ok(found.files > 50, 'the scan read the repository');
  assert.deepStrictEqual(found.hits.map((hit) => `${hit.file}:${hit.line} (${hit.kind})`), []);
  assert.deepStrictEqual(found.personalNames, []);
  assert.deepStrictEqual(found.notRead, []);
});

test('the privacy allow list names only files that exist and never a value of this machine', repoCase, () => {
  const data = readJson(path.join(__dirname, 'fixtures', '11-sharing', 'privacy-allow.json'));
  assert.ok(data.literals.length <= 4, 'the list of accepted literals stays short');
  for (const entry of data.testData || []) {
    assert.ok(fs.existsSync(path.join(ROOT, ...entry.file.split('/'))), entry.file);
    assert.ok(entry.file.startsWith('plugins/forge/tests/'), 'only test data is accepted: ' + entry.file);
    assert.ok(entry.kinds.every((kind) => ['id', 'home-path', 'e-mail', 'machine-path'].includes(kind)), entry.file);
    assert.ok(typeof entry.why === 'string' && entry.why.length > 0, entry.file);
  }
});

test('.gitattributes and .gitignore hold the lines of the spec; one LICENSE file with the MIT text', repoCase, () => {
  assert.deepStrictEqual(linesOf(path.join(ROOT, '.gitattributes')).filter(Boolean), ATTRIBUTES);
  const ignored = linesOf(path.join(ROOT, '.gitignore'));
  for (const name of IGNORED) assert.ok(ignored.includes(name), '.gitignore has no line ' + name);
  for (const name of ['LICENSE.md', 'LICENSE.txt']) assert.ok(!fs.existsSync(path.join(ROOT, name)), name);
  assert.match(fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8'), /^MIT License\n\nCopyright \(c\) \d{4} /);
});

test('README: every heading of the outline in order, the change entry of this version, the licence line', repoCase, () => {
  const lines = linesOf(path.join(ROOT, 'README.md'));
  const version = readJson(path.join(PLUGIN, '.claude-plugin', 'plugin.json')).version;
  let at = -1;
  for (const heading of HEADINGS) {
    const next = lines.indexOf(heading, at + 1);
    assert.ok(next > at, `README has no heading "${heading}" after line ${at + 1}`);
    at = next;
  }
  const release = require(path.join(ROOT, 'tools', 'release.js'));
  assert.ok(release.hasChangeEntry(lines.join('\n'), version), `no "### ${version}" under "Changes"`);
  const text = lines.join('\n');
  assert.match(text, /^MIT\. See \[LICENSE\]\(LICENSE\)\.$/m);
  assert.ok(text.includes('Bash(forgectl *)'), 'the allow rule the user may add');
  assert.ok(text.includes('claude plugin marketplace add https://github.com/') && text.includes('.git#forge--v'), 'install from the full URL with a tag');
  assert.ok(text.includes('claude plugin install forge@forge'));
  assert.doesNotMatch(text, /disableAllHooks["`]?\s*:\s*true/);
});

test('README: the support table equals rules/support.json', repoCase, () => {
  const support = readJson(path.join(PLUGIN, 'rules', 'support.json'));
  const name = (map, key) => (map && map[key]) || key;
  const want = support.rows.map((row) => [name(support.osNames, row.os), name(support.sessionNames, row.session), name(support.stateNames, row.state), row.note || '']);
  assert.deepStrictEqual(tableRows(linesOf(path.join(ROOT, 'README.md')), '## Support'), want);
  for (const row of support.rows) assert.ok(['tested', 'script-tests', 'not-tested', 'not-supported'].includes(row.state), row.state);
});

test('README and CLAUDE.md: the Node floor of engines, the browser switch, and a layout that exists on disk', repoCase, () => {
  const floor = /^>=(\d+)/.exec(readJson(path.join(PLUGIN, '.claude-plugin', 'plugin.json')).engines.node)[1];
  const readme = linesOf(path.join(ROOT, 'README.md')).join('\n');
  const rules = linesOf(path.join(ROOT, 'CLAUDE.md')).join('\n');
  assert.ok(readme.includes(`Node ${floor} or newer`), 'README names the Node floor');
  assert.ok(rules.includes(`Node ${floor} or newer`), 'CLAUDE.md names the Node floor');
  assert.doesNotMatch(readme + rules, /Node 18\b/);
  assert.match(readme, /`FORGE_UI_BROWSER`[^\n]*`none`/, 'README names the browser variable and the value none');
  const layout = rules.slice(rules.indexOf('## Layout'), rules.indexOf('## Code'));
  const folders = (layout.match(/`[a-z-]+\//g) || []).map((span) => span.slice(1));
  const programs = (layout.match(/`scripts\/[a-z-]+\.js`/g) || []).map((span) => span.slice(1, -1));
  const named = [...new Set(folders.concat(programs))];
  for (const name of ['workflows/', 'vendor/', 'recipes/', 'rules/', 'scripts/cli.js', 'scripts/ui-server.js', 'scripts/wave-step.js']) {
    assert.ok(named.includes(name), 'CLAUDE.md layout has no ' + name);
  }
  for (const name of named.filter((item) => item !== 'plugins/')) {
    assert.ok(fs.existsSync(path.join(PLUGIN, ...name.split('/').filter(Boolean))), 'CLAUDE.md names a path that does not exist: ' + name);
  }
  const top = fs.readdirSync(path.join(PLUGIN, 'scripts')).filter((name) => name.endsWith('.js')).sort();
  assert.deepStrictEqual(named.filter((name) => /^scripts\/[a-z-]+\.js$/.test(name)).map((name) => name.slice(8)).sort(), top, 'every program in scripts/ is in the layout');
});

test('the CI file starts on a push to main, on a pull request and by hand, pins its actions, has no comment and runs the tests on three systems from the Node floor', repoCase, () => {
  const file = path.join(ROOT, '.github', 'workflows', 'test.yml');
  assert.ok(fs.existsSync(file), '.github/workflows/test.yml is missing');
  const lines = linesOf(file);
  const text = lines.join('\n');
  const start = lines.indexOf('on:');
  assert.ok(start >= 0, 'no "on:" block');
  assert.deepStrictEqual(lines.slice(start + 1, start + 5).map((line) => line.trim()), ['push:', 'branches: [main]', 'pull_request:', 'workflow_dispatch:']);
  assert.match(lines[start + 5], /^\S/, 'a trigger that the list does not hold');
  assert.doesNotMatch(text, /^\s*(schedule|pull_request_target):/m, 'a trigger that the list does not hold');
  const uses = lines.filter((line) => /^\s+- uses: /.test(line));
  assert.ok(uses.length > 0 && uses.every((line) => /^\s+- uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40}$/.test(line)), 'an action that is not pinned to a commit');
  assert.match(text, /^permissions:\n {2}contents: read$/m, 'the token can do more than read');
  assert.ok(lines.every((line) => !/#/.test(line)), 'a comment');
  assert.match(text, /^\s+- run: node plugins\/forge\/tests\/run\.js$/m, 'the test command of CLAUDE.md');
  for (const os of ['macos-latest', 'windows-latest', 'ubuntu-latest']) assert.ok(text.includes(os), 'no runner ' + os);
  const floor = Number(/^>=(\d+)/.exec(readJson(path.join(PLUGIN, '.claude-plugin', 'plugin.json')).engines.node)[1]);
  const versions = /^\s+node: \[([\d, ]+)\]$/m.exec(text)[1].split(',').map((item) => Number(item.trim()));
  assert.strictEqual(Math.min(...versions), floor, 'the lowest Node of the matrix is the floor of engines');
  assert.match(text, /^\s+fetch-depth: 0$/m, 'the version rule needs the full history');
  assert.match(text, /^permissions:\n {2}contents: read$/m, 'the run may only read the repository');
});

test('CLAUDE.md names every switch that a test file reads', repoCase, () => {
  const rules = readText(path.join(ROOT, 'CLAUDE.md'));
  const found = new Set();
  for (const name of fs.readdirSync(__dirname).filter((item) => item.endsWith('.test.js'))) {
    const text = readText(path.join(__dirname, name));
    for (const hit of text.matchAll(/process\.env\.(FORGE_[A-Z_]+) [!=]== '([01])'/g)) found.add(`${hit[1]}=${hit[2]}`);
  }
  assert.ok(found.size >= 3, [...found].join(', '));
  for (const item of found) assert.ok(rules.includes('`' + item + '`'), 'CLAUDE.md, section "Tests", does not name ' + item);
});

test('claude plugin validate --strict passes for the marketplace and the plugin; only the warning about bin/ is accepted', repoCase, (t) => {
  const home = tempDir();
  const env = { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, 'claude'), DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
  for (const target of ['.', 'plugins/forge']) {
    const r = proc.run('claude', ['plugin', 'validate', '--strict', target], { cwd: ROOT, env, timeoutMs: 120000 });
    if (r.code === NOT_STARTED) return t.skip('claude is not on PATH');
    assert.ok(pluginValidate.judge(r.code, r.stdout + '\n' + r.stderr).ok, `claude plugin validate --strict ${target}: ${(r.stderr || r.stdout).trim().split(/\r?\n/).slice(0, 5).join(' / ')}`);
  }
  return undefined;
});

function isolateGit() {
  for (const key of Object.keys(GIT_ENV)) {
    saved[key] = process.env[key];
    process.env[key] = GIT_ENV[key];
  }
}

function restoreGit() {
  for (const key of Object.keys(GIT_ENV)) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
}

/** A temp checkout that the release script accepts: { repo, setVersion, deps, calls, run(argv) -> { code, lines } }. */
function checkout(version = '0.1.0', options = {}) {
  const manifest = (v) => JSON.stringify({ name: 'forge', version: v, repository: 'https://git.example/owner/claude-forge' }, null, 2) + '\n';
  const repo = makeRepo({
    files: {
      '.claude-plugin/marketplace.json': '{ "name": "forge" }\n',
      'plugins/forge/.claude-plugin/plugin.json': manifest(version),
      'plugins/forge/scripts/a.js': '1;\n',
      'README.md': `# Forge\n\n## Changes\n\n### ${options.entry || version}\n\nFirst.\n\n## Licence\n`,
    },
    branch: options.branch || 'main',
  });
  repos.push(repo);
  repo.git(['config', 'tag.gpgsign', 'false']);
  const calls = [];
  const deps = {
    runTests() {
      calls.push('tests');
      return options.tests || { ok: true, line: 'tests: 3 pass, 0 fail, 0 skipped' };
    },
    claude(args, env) {
      calls.push('claude ' + args.join(' '));
      if (typeof options.claude === 'function') return options.claude(args, env);
      return { code: 0, text: '' };
    },
  };
  function run(argv) {
    const lines = [];
    const release = require(path.join(ROOT, 'tools', 'release.js'));
    const code = release.main(argv, { cwd: repo.top, out: { write: (text) => lines.push(...String(text).split('\n').filter(Boolean)) }, deps });
    return { code, lines, text: lines.join('\n') };
  }
  return { repo, calls, run, setVersion: (v) => repo.write('plugins/forge/.claude-plugin/plugin.json', manifest(v)) };
}

function tagsOf(repo) {
  return repo.git(['tag', '--list']).split(/\r?\n/).filter(Boolean);
}

test('release script', repoCase, async (t) => {
  isolateGit();
  t.after(restoreGit);

  await t.test('usage: an unknown flag and both flags together exit 2 and start nothing', () => {
    const c = checkout();
    for (const argv of [['--force'], ['--dry-run', '--verify-install'], ['1.0.0']]) {
      const r = c.run(argv);
      assert.deepStrictEqual([r.code, r.lines], [2, ['usage: node tools/release.js [--dry-run] [--verify-install]']]);
    }
    assert.deepStrictEqual(c.calls, []);
  });

  await t.test('wrong folder: a folder without the marketplace file, and a subfolder of the checkout', () => {
    const c = checkout();
    const release = require(path.join(ROOT, 'tools', 'release.js'));
    for (const cwd of [tempDir(), path.join(c.repo.top, 'plugins')]) {
      const lines = [];
      const code = release.main([], { cwd, out: { write: (text) => lines.push(text.trim()) }, deps: {} });
      assert.deepStrictEqual([code, lines], [1, ['release: run this in the root of the claude-forge checkout.']]);
    }
  });

  await t.test('not on main, and a dirty tree: exact messages, no test run, no tag', () => {
    const side = checkout('0.1.0', { branch: 'work' });
    assert.ok(side.run([]).lines.includes('release: you are on work. Releases are made on main.'));
    const dirty = checkout();
    dirty.repo.write('plugins/forge/scripts/b.js', '2;\n');
    dirty.repo.write('notes.txt', 'x\n');
    const r = dirty.run([]);
    assert.strictEqual(r.code, 1);
    assert.ok(r.lines.includes('release: the working tree is not clean: 2 files. Commit or stash first.'), r.text);
    assert.deepStrictEqual([side.calls, dirty.calls, tagsOf(dirty.repo)], [[], [], []]);
  });

  await t.test('first release: every step is ok, the tag is made, the two push commands are printed and never run', () => {
    const c = checkout();
    const r = c.run([]);
    assert.strictEqual(r.code, 0, r.text);
    assert.deepStrictEqual(r.lines, [
      'release 0.1.0 (last tag none)',
      '  ok  clean tree on main',
      '  ok  tests: 3 pass, 0 fail, 0 skipped',
      '  ok  first release 0.1.0',
      '  ok  README has "### 0.1.0"',
      '  ok  claude plugin validate --strict (2 paths)',
      '  ok  tag forge--v0.1.0 created',
      'now run yourself:',
      '  git push origin main',
      '  git push origin forge--v0.1.0',
    ]);
    assert.deepStrictEqual(tagsOf(c.repo), ['forge--v0.1.0']);
    assert.strictEqual(c.repo.git(['cat-file', '-t', 'forge--v0.1.0']), 'tag', 'an annotated tag');
    assert.deepStrictEqual(c.calls, ['tests', 'claude plugin validate --strict .', 'claude plugin validate --strict plugins/forge']);
    assert.strictEqual(c.repo.git(['remote']), '', 'no remote was added');
  });

  await t.test('--dry-run passes the same checks and makes no tag', () => {
    const c = checkout();
    const r = c.run(['--dry-run']);
    assert.strictEqual(r.code, 0, r.text);
    assert.ok(r.lines.includes('  ok  dry run: tag forge--v0.1.0 was not created'));
    assert.ok(!r.text.includes('git push'));
    assert.deepStrictEqual(tagsOf(c.repo), []);
  });

  await t.test('after a release: unchanged stops, a change without a raise stops, a raise passes, a lower version stops', () => {
    const c = checkout();
    assert.strictEqual(c.run([]).code, 0);
    const same = c.run([]);
    assert.deepStrictEqual([same.code, same.lines.slice(-1)], [1, ['release: nothing to release. Plugin files are equal to forge--v0.1.0.']]);

    c.repo.write('plugins/forge/scripts/a.js', '2;\n');
    c.repo.commit('change');
    const flat = c.run([]);
    assert.strictEqual(flat.code, 1);
    assert.strictEqual(flat.lines.slice(-1)[0], 'release: plugin files changed since forge--v0.1.0 but version is still 0.1.0: raise "version" in plugins/forge/.claude-plugin/plugin.json');

    c.setVersion('0.2.0');
    c.repo.commit('raise');
    const noEntry = c.run([]);
    assert.deepStrictEqual([noEntry.code, noEntry.lines.slice(-1)], [1, ['release: README.md has no "### 0.2.0" under "Changes".']]);

    c.repo.write('README.md', '# Forge\n\n## Changes\n\n### 0.2.0\n\nMore.\n\n### 0.1.0\n\nFirst.\n');
    c.repo.commit('entry');
    const raised = c.run([]);
    assert.strictEqual(raised.code, 0, raised.text);
    assert.ok(raised.lines.includes('release 0.2.0 (last tag forge--v0.1.0)'));
    assert.ok(raised.lines.includes('  ok  version raised 0.1.0 -> 0.2.0'));
    assert.deepStrictEqual(tagsOf(c.repo), ['forge--v0.1.0', 'forge--v0.2.0']);

    c.setVersion('0.1.5');
    c.repo.commit('lower');
    assert.strictEqual(c.run([]).lines.slice(-1)[0], 'release: version 0.1.5 is lower than the last tag forge--v0.2.0.');
  });

  await t.test('a tag that exists but is not merged into HEAD stops the release', () => {
    const c = checkout();
    c.repo.git(['checkout', '-q', '-b', 'side']);
    c.repo.write('side.txt', 'x\n');
    c.repo.commit('side');
    c.repo.git(['tag', '-a', 'forge--v0.1.0', '-m', 'side']);
    c.repo.git(['checkout', '-q', 'main']);
    const r = c.run([]);
    assert.deepStrictEqual([r.code, r.lines.slice(-1)], [1, ['release: tag forge--v0.1.0 exists already.']]);
  });

  await t.test('red tests stop before the version check; a missing or failing claude stops before the tag', () => {
    const red = checkout('0.1.0', { tests: { ok: false, line: 'tests: 2 pass, 1 fail, 0 skipped' } });
    const r = red.run([]);
    assert.deepStrictEqual([r.code, r.lines.slice(-1)], [1, ['release: the tests are not green (tests: 2 pass, 1 fail, 0 skipped).']]);
    assert.deepStrictEqual(red.calls, ['tests']);

    const none = checkout('0.1.0', { claude: () => ({ code: NOT_STARTED, text: '' }) });
    assert.strictEqual(none.run([]).lines.slice(-1)[0], 'release: claude is not on PATH. The manifests cannot be validated.');
    const bad = checkout('0.1.0', { claude: (args) => ({ code: args[3] === '.' ? 0 : 1, text: 'unknown key' }) });
    assert.strictEqual(bad.run([]).lines.slice(-1)[0], 'release: claude plugin validate --strict plugins/forge failed: unknown key');
    assert.deepStrictEqual([tagsOf(red.repo), tagsOf(none.repo), tagsOf(bad.repo)], [[], [], []]);
  });

  await t.test('personal data in a committed file stops the release; the value is never printed', () => {
    const c = checkout();
    const mail = ['jane.roe', 'corp-mail.com'].join('@');
    c.repo.write('plugins/forge/notes.md', 'line one\nask ' + mail + '\n');
    c.repo.write('plugins/forge/lessons.md', 'mine\n');
    c.repo.commit('leak');
    const r = c.run([]);
    assert.strictEqual(r.code, 1);
    assert.strictEqual(r.lines.slice(-1)[0], 'release: personal data in a tracked file: plugins/forge/notes.md:2 (e-mail).');
    assert.ok(!r.text.includes(mail) && !r.text.includes('jane'));
    assert.deepStrictEqual([c.calls, tagsOf(c.repo)], [[], []]);

    c.repo.write('plugins/forge/notes.md', 'line one\n');
    c.repo.commit('fixed');
    assert.strictEqual(c.run([]).lines.slice(-1)[0], 'release: personal data in a tracked file: plugins/forge/lessons.md:1 (personal file name).');
  });

  await t.test('--verify-install: a temp config folder, the pinned source, the installed version; the folder is deleted', () => {
    const seen = [];
    const answer = (version) => (args, env) => {
      seen.push({ args, dir: env.CLAUDE_CONFIG_DIR });
      if (args[1] === 'install') {
        fs.mkdirSync(path.join(env.CLAUDE_CONFIG_DIR, 'plugins'), { recursive: true });
        fs.writeFileSync(path.join(env.CLAUDE_CONFIG_DIR, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'forge@forge': [{ version }] } }));
      }
      return { code: 0, text: '' };
    };
    const good = checkout('0.1.0', { claude: answer('0.1.0') });
    const r = good.run(['--verify-install']);
    assert.strictEqual(r.code, 0, r.text);
    assert.deepStrictEqual(seen.map((item) => item.args), [
      ['plugin', 'marketplace', 'add', 'https://git.example/owner/claude-forge.git#forge--v0.1.0'],
      ['plugin', 'install', 'forge@forge'],
    ]);
    assert.strictEqual(r.lines.slice(-1)[0], '  ok  forge 0.1.0 installs from https://git.example/owner/claude-forge.git#forge--v0.1.0');
    assert.ok(seen[0].dir && seen[0].dir === seen[1].dir && !fs.existsSync(seen[0].dir), 'the temp config folder is gone');
    assert.strictEqual(path.dirname(seen[0].dir), fs.realpathSync.native(os.tmpdir()));
    assert.deepStrictEqual([good.calls.includes('tests'), tagsOf(good.repo)], [false, []]);

    seen.length = 0;
    const old = checkout('0.1.0', { claude: answer('0.0.9') });
    const wrong = old.run(['--verify-install']);
    assert.deepStrictEqual([wrong.code, wrong.lines.slice(-1)], [1, ['release: the install check found version 0.0.9, not 0.1.0.']]);
    assert.ok(!fs.existsSync(seen[0].dir));

    const failing = checkout('0.1.0', { claude: () => ({ code: 1, text: 'no access' }) });
    assert.strictEqual(failing.run(['--verify-install']).lines.slice(-1)[0], 'release: claude plugin marketplace add failed: no access');
  });

  await t.test('the script names no push and no network command as something to start', () => {
    const text = readText(path.join(ROOT, 'tools', 'release.js'));
    assert.doesNotMatch(text, /\[\s*'push'|"push"\s*,|'fetch'|'pull'|'clone'|https?\.request|fetch\(/);
    assert.doesNotMatch(text, /execSync|shell:\s*true/);
  });
});
