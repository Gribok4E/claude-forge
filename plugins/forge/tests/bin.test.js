'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PLUGIN = path.join(__dirname, '..');
const BIN = path.join(PLUGIN, 'bin');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge bin test ')));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

function childEnv() {
  const env = {};
  for (const key of Object.keys(process.env)) {
    if (!/^(GIT_|CLAUDE_|FORGE_)/i.test(key)) env[key] = process.env[key];
  }
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(tmp, { recursive: true });
  return Object.assign(env, { HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp, FORGE_HOME: path.join(root, 'forge-home'), CLAUDE_CONFIG_DIR: path.join(root, 'claude') });
}

test('bin/forgectl: a Node shebang, two lines, LF line ends', () => {
  const text = fs.readFileSync(path.join(BIN, 'forgectl'), 'utf8');
  assert.ok(!text.includes('\r'), 'no CR');
  assert.ok(text.endsWith('\n'));
  const lines = text.split('\n').slice(0, -1);
  assert.strictEqual(lines.length, 2);
  assert.strictEqual(lines[0], '#!/usr/bin/env node');
  assert.match(lines[1], /^require\('\.\.\/scripts\/cli\.js'\)\.main\(process\.argv\.slice\(2\)\);$/);
});

test('bin/forgectl: file mode 755 on disk', { skip: process.platform === 'win32' }, () => {
  assert.strictEqual(fs.statSync(path.join(BIN, 'forgectl')).mode & 0o777, 0o755);
});

function indexMode(file) {
  const result = spawnSync('git', ['ls-files', '-s', '--', path.basename(file)], {
    cwd: path.dirname(file), encoding: 'utf8', windowsHide: true, env: Object.assign({}, process.env, { GIT_OPTIONAL_LOCKS: '0' }),
  });
  if (result.status !== 0 || !result.stdout.trim()) return null;
  return result.stdout.trim().split(/\s+/)[0];
}

test('bin/forgectl: mode 755 in the git index (when the file is in an index)', (t) => {
  const mode = indexMode(path.join(BIN, 'forgectl'));
  if (mode === null) return t.skip('bin/forgectl is not in a git index yet');
  assert.strictEqual(mode, '100755');
  return undefined;
});

test('bin/forgectl.cmd: the three lines with CRLF line ends', () => {
  const text = fs.readFileSync(path.join(BIN, 'forgectl.cmd'), 'utf8');
  assert.strictEqual(text, '@echo off\r\nnode "%~dp0..\\scripts\\cli.js" %*\r\nexit /b %ERRORLEVEL%\r\n');
});

test('the bin folder holds exactly the two entry files, in this letter case', () => {
  assert.deepStrictEqual(fs.readdirSync(BIN).sort(), ['forgectl', 'forgectl.cmd']);
  assert.ok(fs.readdirSync(path.join(PLUGIN, 'scripts')).includes('cli.js'));
});

test('bin/forgectl starts cli.js: help exits 0, an unknown command exits 2', { skip: process.platform === 'win32' }, () => {
  const cwd = fs.mkdtempSync(path.join(root, 'cwd '));
  const help = spawnSync(path.join(BIN, 'forgectl'), ['help'], { cwd, env: childEnv(), encoding: 'utf8' });
  assert.strictEqual(help.status, 0, help.stderr);
  assert.match(help.stdout, /^usage: forgectl <command> \[arguments\]\n/);
  assert.match(help.stdout, /\n {2}status +Print the computed state\n/);
  const bad = spawnSync(path.join(BIN, 'forgectl'), ['no-such-command'], { cwd, env: childEnv(), encoding: 'utf8' });
  assert.strictEqual(bad.status, 2);
  assert.strictEqual(bad.stderr, 'forgectl: unknown command "no-such-command". Run: forgectl help\n');
});

test('bin/forgectl.cmd starts cli.js on Windows', { skip: process.platform !== 'win32' }, () => {
  const cwd = fs.mkdtempSync(path.join(root, 'cwd '));
  const comspec = process.env.ComSpec || 'cmd.exe';
  const bad = spawnSync(comspec, ['/d', '/s', '/c', `""${path.join(BIN, 'forgectl.cmd')}" no-such-command"`], {
    cwd, env: childEnv(), encoding: 'utf8', windowsVerbatimArguments: true,
  });
  assert.strictEqual(bad.status, 2);
  assert.match(bad.stderr, /forgectl: unknown command "no-such-command"/);
});

function jsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...jsFiles(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function exactCase(file) {
  let current = PLUGIN;
  let state = 'ok';
  for (const part of path.relative(PLUGIN, file).split(path.sep)) {
    let names;
    try {
      names = fs.readdirSync(current);
    } catch (err) {
      return 'missing';
    }
    const real = names.includes(part) ? part : names.find((name) => name.toLowerCase() === part.toLowerCase());
    if (real === undefined) return 'missing';
    if (real !== part) state = 'case';
    current = path.join(current, real);
  }
  return state;
}

function requiredFiles(file) {
  const text = fs.readFileSync(file, 'utf8');
  const found = [];
  const pattern = /require\(\s*(['"])(\.{1,2}\/[^'"]+)\1\s*\)/g;
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
    const target = path.resolve(path.dirname(file), m[2]);
    found.push({ from: file, spec: m[2], target: /\.(js|json)$/.test(target) ? target : target + '.js' });
  }
  return found;
}

test('every relative require in bin/ and scripts/ names a file in the exact letter case', () => {
  const sources = jsFiles(path.join(PLUGIN, 'scripts')).concat(path.join(BIN, 'forgectl'));
  const all = sources.flatMap(requiredFiles);
  assert.ok(all.length > 20, 'the scan found the requires');
  assert.ok(all.some((item) => item.spec === '../scripts/cli.js'));
  const wrong = all.filter((item) => exactCase(item.target) === 'case').map((item) => `${path.relative(PLUGIN, item.from)}: ${item.spec}`);
  assert.deepStrictEqual(wrong, []);
});

test('the files this area requires without a guard exist in the exact letter case', () => {
  const mine = ['cli.js', 'lib/card.js', 'lib/guides.js', 'commands/status.js', 'commands/next.js', 'commands/guide.js', 'commands/note.js', 'commands/entry.js', 'entries/status.js']
    .map((rel) => path.join(PLUGIN, 'scripts', ...rel.split('/')));
  const optional = new Set(['./lessons', './lib/bg', '../lib/slots']);
  const missing = mine.flatMap(requiredFiles).filter((item) => !optional.has(item.spec) && exactCase(item.target) !== 'ok')
    .map((item) => `${path.relative(PLUGIN, item.from)}: ${item.spec}`);
  assert.deepStrictEqual(missing, []);
  for (const file of mine) assert.strictEqual(exactCase(file), 'ok', file);
});

test('the case check itself: another letter case and a missing file are told apart', () => {
  assert.strictEqual(exactCase(path.join(PLUGIN, 'scripts', 'CLI.js')), 'case');
  assert.strictEqual(exactCase(path.join(PLUGIN, 'Scripts', 'cli.js')), 'case');
  assert.strictEqual(exactCase(path.join(PLUGIN, 'scripts', 'no-such-file.js')), 'missing');
  assert.strictEqual(exactCase(path.join(PLUGIN, 'scripts', 'cli.js')), 'ok');
});
