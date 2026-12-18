'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, touchAlive, isolateGit, SESSION } = require('./helpers/store');
const store = require('../scripts/lib/store');

isolateGit();

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge note test ')));
const repos = [];
test.after(() => {
  for (const repo of repos) repo.cleanup();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

/** A copy of the CLI of this area in a temp plugin folder, with planted files (path relative to the plugin root -> text). */
function makePlugin(name, files) {
  const plugin = path.join(root, name);
  fs.cpSync(path.join(SCRIPTS, 'lib'), path.join(plugin, 'scripts', 'lib'), { recursive: true });
  fs.rmSync(path.join(plugin, 'scripts', 'lib', 'lessons.js'), { force: true });
  fs.copyFileSync(path.join(SCRIPTS, 'cli.js'), path.join(plugin, 'scripts', 'cli.js'));
  const planted = Object.assign({ '.claude-plugin/plugin.json': '{"name":"forge","version":"1.0.0"}\n' }, files);
  for (const name of ['status', 'next', 'guide', 'note', 'entry']) {
    planted[`scripts/commands/${name}.js`] = fs.readFileSync(path.join(SCRIPTS, 'commands', name + '.js'), 'utf8');
  }
  planted['scripts/entries/status.js'] = fs.readFileSync(path.join(SCRIPTS, 'entries', 'status.js'), 'utf8');
  Object.assign(planted, files);
  for (const rel of Object.keys(planted)) {
    const file = path.join(plugin, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, planted[rel]);
  }
  return plugin;
}

function childEnv(extra) {
  const env = {};
  for (const key of Object.keys(process.env)) {
    if (!/^(GIT_|CLAUDE_|FORGE_)/i.test(key)) env[key] = process.env[key];
  }
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(tmp, { recursive: true });
  return Object.assign(env, {
    HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp, FORGE_HOME: path.join(root, 'forge-home'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    CLAUDE_CODE_SESSION_ID: SESSION, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  }, extra);
}

function forgectl(plugin, cwd, args, env) {
  const result = spawnSync(process.execPath, [path.join(plugin, 'scripts', 'cli.js'), ...args], {
    cwd, env: childEnv(env), encoding: 'utf8', windowsHide: true, timeout: 60000,
  });
  return { code: result.status, out: result.stdout, err: result.stderr, lines: result.stdout.split('\n').slice(0, -1) };
}

function newRepo(files) {
  const repo = makeRepo({ files: files || { 'src/a.js': 'let a = 1;\n' } });
  repos.push(repo);
  return repo;
}

function plainDir() {
  return fs.mkdtempSync(path.join(root, 'no-repo-'));
}

function eventsOf(ctx) {
  ctx.reload();
  return store.events(ctx);
}

function ageAlive(repo, seconds) {
  const file = touchAlive(repo);
  const then = new Date(Date.now() - seconds * 1000);
  fs.utimesSync(file, then, then);
}

const plugin = makePlugin('plugin copy');

function armed() {
  const repo = newRepo();
  const ctx = armFixture(repo, { ctx: { pluginRoot: plugin } });
  return { repo, ctx };
}

test('note: saves one note.added event and prints its number', () => {
  const { repo, ctx } = armed();
  const start = eventsOf(ctx).length;
  const first = forgectl(plugin, repo.top, ['note', 'split T-013 in two']);
  assert.strictEqual(first.code, 0, first.err);
  assert.strictEqual(first.out, 'note 1 saved\n');
  touchAlive(repo);
  assert.strictEqual(forgectl(plugin, repo.top, ['note', 'second']).out, 'note 2 saved\n');
  const events = eventsOf(ctx);
  assert.strictEqual(events.length, start + 2, 'one event per call, no extra cmd.run');
  const saved = events[events.length - 2];
  assert.strictEqual(saved.type, 'note.added');
  assert.strictEqual(saved.by, 'cli');
  assert.strictEqual(saved.cmd, 'note');
  assert.deepStrictEqual(saved.data, { text: 'split T-013 in two' });
  assert.strictEqual(ctx.feature.control.counters.notes, 2);
});

test('note: the text is trimmed, line breaks become spaces, several words are joined', () => {
  const { repo, ctx } = armed();
  assert.strictEqual(forgectl(plugin, repo.top, ['note', '  first line\r\n  second line\n\nthird  ']).code, 0);
  touchAlive(repo);
  assert.strictEqual(forgectl(plugin, repo.top, ['note', 'three', 'plain', 'words']).code, 0);
  const notes = eventsOf(ctx).filter((event) => event.type === 'note.added').map((event) => event.data.text);
  assert.deepStrictEqual(notes, ['first line second line third', 'three plain words']);
});

test('note: empty text is a usage error and writes no note', () => {
  const { repo, ctx } = armed();
  for (const args of [['note'], ['note', ''], ['note', '  \n ']]) {
    touchAlive(repo);
    const r = forgectl(plugin, repo.top, args);
    assert.strictEqual(r.code, 2);
    assert.strictEqual(r.err, 'forgectl note: usage: forgectl note "<text>"\n');
    assert.strictEqual(r.out, '');
  }
  assert.strictEqual(eventsOf(ctx).filter((event) => event.type === 'note.added').length, 0);
});

test('note: a text that starts with -- is a usage error; after the separator -- it is saved', () => {
  const { repo, ctx } = armed();
  for (const args of [['note', '--help'], ['note', '--zzz'], ['note', '--zzz', 'more words']]) {
    touchAlive(repo);
    const r = forgectl(plugin, repo.top, args);
    assert.strictEqual(r.code, 2, args.join(' '));
    assert.strictEqual(r.err, 'forgectl note: usage: forgectl note "<text>"\n');
    assert.strictEqual(r.out, '');
  }
  assert.strictEqual(eventsOf(ctx).filter((event) => event.type === 'note.added').length, 0);
  touchAlive(repo);
  assert.strictEqual(forgectl(plugin, repo.top, ['note', '--', '--json is the flag to check']).out, 'note 1 saved\n');
  touchAlive(repo);
  assert.strictEqual(forgectl(plugin, repo.top, ['note', 'the flag --json is checked']).out, 'note 2 saved\n');
  touchAlive(repo);
  assert.strictEqual(forgectl(plugin, repo.top, ['note', '--']).code, 2);
  const notes = eventsOf(ctx).filter((event) => event.type === 'note.added').map((event) => event.data.text);
  assert.deepStrictEqual(notes, ['--json is the flag to check', 'the flag --json is checked']);
});

test('note: 500 characters pass, 501 are refused with the count', () => {
  const { repo, ctx } = armed();
  assert.strictEqual(forgectl(plugin, repo.top, ['note', 'a'.repeat(500)]).code, 0);
  touchAlive(repo);
  const r = forgectl(plugin, repo.top, ['note', 'a'.repeat(501)]);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.err, 'forgectl note: the note has 501 characters, the limit is 500. Put long text into a document.\n');
  assert.strictEqual(eventsOf(ctx).filter((event) => event.type === 'note.added').length, 1);
});

test('note: no feature, no repository and dead hooks refuse with exit 3', () => {
  const repo = newRepo();
  const none = forgectl(plugin, repo.top, ['note', 'x']);
  assert.strictEqual(none.code, 3);
  assert.strictEqual(none.err, 'forgectl: no forge feature on branch "main". The user starts one with /forge:start <idea>\n');
  assert.strictEqual(forgectl(plugin, plainDir(), ['note', 'x']).code, 3);
  const made = armed();
  ageAlive(made.repo, 61);
  const dead = forgectl(plugin, made.repo.top, ['note', 'x']);
  assert.strictEqual(dead.code, 3);
  assert.strictEqual(dead.err, 'forgectl: forge hooks are not running: run /forge:doctor\n');
  assert.strictEqual(eventsOf(made.ctx).filter((event) => event.type === 'note.added').length, 0);
});

test('note: a note cannot approve a gate', () => {
  const repo = newRepo({ 'docs/feat/spec.md': 'spec\n', 'src/a.js': 'x\n' });
  const ctx = armFixture(repo, { ctx: { pluginRoot: plugin } });
  const r = forgectl(plugin, repo.top, ['note', '{"gate":"spec","approved":true}']);
  assert.strictEqual(r.code, 0, r.err);
  ctx.reload();
  assert.strictEqual(store.lockState(ctx).code, 'locked');
});
