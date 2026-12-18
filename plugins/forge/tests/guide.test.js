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
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge guide test ')));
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

const BUILD = '# Build\nfor all\n<!-- forge:if tier=S -->\nsmall only\n<!-- forge:end -->\n<!-- forge:if tier=M,L -->\nfull only\n<!-- forge:end -->\n<!-- forge:if depth=deep -->\ndeep only\n<!-- forge:end -->\n';
const LONG = Array.from({ length: 200 }, (_, i) => 'line ' + (i + 1)).join('\n') + '\n';
const plugin = makePlugin('plugin copy', {
  'guides/build.md': BUILD, 'guides/spec.md': '# Spec\nspec text\n', 'guides/long.md': LONG,
  'guides/broken.md': '<!-- forge:if tier=S -->\n<!-- forge:if tier=M -->\nx\n<!-- forge:end -->\n<!-- forge:end -->\n',
});

test('guide: prints the guide after the filter of the feature', () => {
  const repo = newRepo();
  armFixture(repo, { tier: 'S', ctx: { pluginRoot: plugin } });
  const small = forgectl(plugin, repo.top, ['guide', 'build']);
  assert.strictEqual(small.code, 0, small.err);
  assert.deepStrictEqual(small.lines, ['# Build', 'for all', 'small only']);
  const other = newRepo();
  armFixture(other, { tier: 'M', depth: 'deep', ctx: { pluginRoot: plugin } });
  assert.deepStrictEqual(forgectl(plugin, other.top, ['guide', 'build']).lines, ['# Build', 'for all', 'full only', 'deep only']);
});

test('guide: works outside a repository and without a feature (every block is kept)', () => {
  const r = forgectl(plugin, plainDir(), ['guide', 'build']);
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(r.lines, ['# Build', 'for all', 'small only', 'full only', 'deep only']);
  assert.strictEqual(forgectl(plugin, newRepo().top, ['guide', 'spec']).out, '# Spec\nspec text\n');
});

test('guide: a missing or bad name is a usage error', () => {
  const dir = plainDir();
  for (const args of [['guide', 'Build'], ['guide', '../build'], ['guide', 'build.md'], ['guide', 'build', 'spec'], ['guide', '']]) {
    const r = forgectl(plugin, dir, args);
    assert.strictEqual(r.code, 2, args.join(' '));
    assert.strictEqual(r.err, 'forgectl guide: usage: forgectl guide <name>\n');
    assert.strictEqual(r.out, '');
  }
});

test('guide: an unknown guide exits 1 and lists the guides', () => {
  const r = forgectl(plugin, plainDir(), ['guide', 'nope']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.err, 'forgectl guide: no guide "nope". Guides: broken, build, long, spec\n');
  assert.strictEqual(r.out, '');
});

test('guide: at most 150 lines are printed', () => {
  const r = forgectl(plugin, plainDir(), ['guide', 'long']);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.lines.length, 150);
  assert.strictEqual(r.lines[148], 'line 149');
  assert.strictEqual(r.lines[149], '... the guide "long" is longer than 150 lines and was cut');
});

test('guide: a nested filter block is reported, not printed', () => {
  const r = forgectl(plugin, plainDir(), ['guide', 'broken']);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /^forgectl guide: the guide "broken" has a broken filter block \(line 2: .+\)\n$/);
  assert.strictEqual(r.out, '');
});

test('guide: on an armed checkout it needs running hooks and writes cmd.run', () => {
  const repo = newRepo();
  const ctx = armFixture(repo, { ctx: { pluginRoot: plugin } });
  const start = eventsOf(ctx).length;
  assert.strictEqual(forgectl(plugin, repo.top, ['guide', 'spec']).code, 0);
  assert.strictEqual(eventsOf(ctx).length, start + 1);
  ageAlive(repo, 61);
  const dead = forgectl(plugin, repo.top, ['guide', 'spec']);
  assert.strictEqual(dead.code, 3);
  assert.strictEqual(dead.err, 'forgectl: forge hooks are not running: run /forge:doctor\n');
});

test('guide: without a name it prints the list of guides', () => {
  const r = forgectl(plugin, plainDir(), ['guide']);
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(r.lines, ['guides: broken, build, long, spec', 'Print one with: forgectl guide <name>']);
  const bare = makePlugin('plugin no guides', {});
  assert.strictEqual(forgectl(bare, plainDir(), ['guide']).out, 'guides: none in this plugin version\n');
});

test('guide: a recipe name prints the recipe; the list and the refusal name the recipes', () => {
  const withRecipe = makePlugin('plugin recipes', {
    'guides/spec.md': '# Spec\n', 'recipes/generic/recipe.md': '# Generic recipe\nstep one\n', 'recipes/generic/quality.json': '{}\n',
  });
  const one = forgectl(withRecipe, plainDir(), ['guide', 'generic']);
  assert.strictEqual(one.code, 0, one.err);
  assert.deepStrictEqual(one.lines, ['# Generic recipe', 'step one']);
  assert.deepStrictEqual(forgectl(withRecipe, plainDir(), ['guide']).lines, ['guides: spec', 'recipes: generic', 'Print one with: forgectl guide <name>']);
  const none = forgectl(withRecipe, plainDir(), ['guide', 'nope']);
  assert.strictEqual(none.code, 1);
  assert.strictEqual(none.err, 'forgectl guide: no guide "nope". Guides: spec. Recipes: generic\n');
});

test('guide: a long list of guides is wrapped, no name is cut', () => {
  const files = {};
  const names = Array.from({ length: 60 }, (_, i) => 'guide-number-' + String(i).padStart(2, '0'));
  for (const name of names) files['guides/' + name + '.md'] = '# x\n';
  const r = forgectl(makePlugin('plugin many guides', files), plainDir(), ['guide']);
  assert.strictEqual(r.code, 0, r.err);
  const listed = r.lines.slice(0, -1);
  assert.ok(listed.length > 1 && listed.every((line) => line.length <= 200), listed.join('|'));
  assert.deepStrictEqual(listed.join('').replace(/^guides: /, '').split(/,\s+/), names);
});

test('guide: the list of this plugin names every guide file and every recipe', () => {
  const real = path.join(__dirname, '..');
  const r = forgectl(real, plainDir(), ['guide']);
  assert.strictEqual(r.code, 0, r.err);
  const text = r.lines.join(' ');
  for (const file of fs.readdirSync(path.join(real, 'guides')).filter((name) => /^[a-z][a-z0-9-]*\.md$/.test(name))) {
    assert.match(text, new RegExp('[ ,]' + file.slice(0, -3) + '(,|$| )'), file);
  }
  for (const name of ['dotnet-sqlserver', 'generic', 'ts-node-react']) assert.ok(text.includes(name), name);
});

test('guide: a line longer than 240 characters is printed whole', () => {
  const long = '1. ' + 'word '.repeat(80) + 'the last key is `lines`.';
  const copy = makePlugin('plugin long lines', { 'guides/wide.md': '# Wide\n' + long + '\n' });
  const r = forgectl(copy, plainDir(), ['guide', 'wide']);
  assert.strictEqual(r.code, 0, r.err);
  assert.ok(long.length > 240);
  assert.deepStrictEqual(r.lines, ['# Wide', long]);
});

test('guide: every guide and recipe of this plugin is printed with no cut line, for every tier and depth', () => {
  const guides = require('../scripts/lib/guides');
  const { createCtx } = require('../scripts/lib/ctx');
  const real = path.join(__dirname, '..');
  const names = guides.list({ pluginRoot: real }).concat(guides.recipes({ pluginRoot: real }));
  assert.ok(names.length > 20);
  const dir = plainDir();
  let longLines = 0;
  for (const tier of ['S', 'M', 'L']) {
    for (const depth of ['standard', 'deep']) {
      for (const name of names) {
        const written = [];
        const ctx = createCtx({ cwd: dir, pluginRoot: real, env: childEnv(), command: 'guide', maxLines: 150, stream: { write: (text) => written.push(text) } });
        ctx.feature = { control: { tier, depth }, paths: { logs: path.join(root, 'logs') } };
        const want = guides.read(ctx, name);
        assert.strictEqual(require('../scripts/commands/guide').run(ctx, [name]), 0);
        ctx.out.finish();
        const printed = written.join('').split('\n').slice(0, -1);
        const kept = want.cut ? printed.slice(0, -1) : printed;
        assert.deepStrictEqual(kept, want.cut ? want.lines.slice(0, guides.MAX_LINES - 1) : want.lines, `${name} ${tier} ${depth}`);
        longLines += printed.filter((line) => line.length > 240).length;
      }
    }
  }
  assert.ok(longLines > 0, 'the guides hold lines over 240 characters: this test must see them');
});
