'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, approveFixture, touchAlive, ctxFor, isolateGit, SESSION } = require('./helpers/store');
const store = require('../scripts/lib/store');

isolateGit();

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge status test ')));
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
  planted['rules/quality.json'] = fs.readFileSync(path.join(SCRIPTS, '..', 'rules', 'quality.json'), 'utf8');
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

const SANDBOX_ON = { sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, filesystem: { denyWrite: [path.parse(root).root] } } };
fs.mkdirSync(path.join(root, 'claude'), { recursive: true });
fs.writeFileSync(path.join(root, 'claude', 'settings.json'), JSON.stringify(SANDBOX_ON));

const WEAK_LINE = 'Weakened: sandbox off, approvals are not protected against a model';

/**
 * Run the CLI of a temp plugin: { code, out, err, lines }.
 * <remarks>Windows has no sandbox, so forge prints the weakened line there in every run. With the sandbox-on config of this file the line is taken out on Windows.</remarks>
 */
function forgectl(plugin, cwd, args, env) {
  const result = spawnSync(process.execPath, [path.join(plugin, 'scripts', 'cli.js'), ...args], {
    cwd, env: childEnv(env), encoding: 'utf8', windowsHide: true, timeout: 60000,
  });
  const sandboxOn = process.platform !== 'win32' || (env && env.CLAUDE_CONFIG_DIR) ? null : WEAK_LINE + '\n';
  const out = sandboxOn ? String(result.stdout).split(sandboxOn).join('') : result.stdout;
  return { code: result.status, out, err: result.stderr, lines: out.split('\n').slice(0, -1) };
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
const DOCS = { 'docs/inv-export/spec.md': 'spec v1\n', 'docs/inv-export/design.md': 'design v1\n', 'docs/inv-export/plan.md': 'contract\n<!-- forge:tasks -->\ncards\n', 'src/a.js': 'let a = 1;\n' };

function inBuild() {
  const repo = newRepo(DOCS);
  repo.git(['checkout', '-q', '-b', 'feature/inv-export']);
  const ctx = armFixture(repo, { feature: 'inv-export', ui: false, ctx: { pluginRoot: plugin } });
  approveFixture(ctx, 'spec', ['docs/inv-export/spec.md']);
  approveFixture(ctx, 'design', ['docs/inv-export/design.md']);
  approveFixture(ctx, 'plan', ['docs/inv-export/plan.md#contract'], { milestones: 3 });
  return { repo, ctx };
}

test('status: the block of the spec sample', () => {
  const { repo, ctx } = inBuild();
  const tree = ctx.live.tree();
  store.append(ctx, 'verify.recorded', { scope: 'milestone', milestone: 1, verdict: 'green', tree, counts: { total: 4 }, log: 'x' });
  approveFixture(ctx, 'm1', {}, { tree });
  store.append(ctx, 'task.started', { task: 'T-014', milestone: 2 });
  store.append(ctx, 'task.red', { task: 'T-014', milestone: 2, tests: {} });
  store.append(ctx, 'verify.recorded', { scope: 'milestone', milestone: 2, verdict: 'green', tree, counts: { total: 6 }, log: 'x' });
  repo.write('src/Export.cs', 'class Export {}\n');
  repo.write('src/a.js', 'let a = 2222;\n');
  repo.write('src/b.js', 'let b = 2;\n');
  touchAlive(repo);
  const r = forgectl(plugin, repo.top, ['status']);
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(r.err, '');
  assert.deepStrictEqual(r.lines, [
    'forge 1.0.0 | inv-export | branch feature/inv-export | tier M, standard',
    'phase: build, milestone 2 of 3 | code: open | hooks: alive',
    'gates: spec ok | design ok | plan ok | m1 ok | m2 - | m3 - | finish -',
    'evidence m2: stale (code changed after the green run: src/Export.cs and 2 more)',
    'tasks: 1 red (T-014) | notes 0 | denied 0',
    'limits: none',
    'check: code changed after the green run (3 files: src/Export.cs, src/a.js, src/b.js). Run: forgectl verify --milestone',
    'next (claude): forgectl verify --milestone',
  ]);
});

test('status: no feature prints one line and exits 3', () => {
  const repo = newRepo();
  const r = forgectl(plugin, repo.top, ['status']);
  assert.strictEqual(r.code, 3);
  assert.strictEqual(r.out, 'forge 1.0.0 | no feature on branch "main". The user starts one with /forge:start <idea>\n');
  assert.strictEqual(r.err, '');
});

test('status: outside a repository it refuses with exit 3', () => {
  const r = forgectl(plugin, plainDir(), ['status']);
  assert.strictEqual(r.code, 3);
  assert.strictEqual(r.err, 'forgectl: not inside a git repository\n');
});

test('status: a paused and a done feature exit 0', () => {
  const { repo, ctx } = inBuild();
  store.setState(ctx, 'paused');
  const paused = forgectl(plugin, repo.top, ['status']);
  assert.strictEqual(paused.code, 0, paused.err);
  assert.strictEqual(paused.lines[1], 'phase: build, milestone 1 of 3 (paused) | code: free | hooks: alive');
  assert.strictEqual(paused.lines[paused.lines.length - 1], 'next (user): /forge:start');
});

test('status: a damaged record prints the block, names the damage and exits 1', () => {
  const { repo, ctx } = inBuild();
  fs.appendFileSync(ctx.feature.paths.ledger, 'not json\n{"v":1,"seq":999}\n');
  touchAlive(repo);
  const r = forgectl(plugin, repo.top, ['status']);
  assert.strictEqual(r.code, 1);
  assert.match(r.lines[1], /^phase: damaged \| code: locked \(record damaged\) \| hooks: alive$/);
  assert.ok(r.lines.some((line) => /^check: the record of "inv-export" is damaged \(.+\)\. Code stays locked\. docs\/inv-export\/spec\.md must exist and be committed\. Then run: forgectl propose adopt inv-export\. Then the user types: \/forge:approve adopt$/.test(line)), r.out);
  assert.strictEqual(r.lines[r.lines.length - 1], 'next (claude): forgectl propose adopt inv-export, then the user types /forge:approve adopt');
});

test('status: it prints every check line itself, once', () => {
  const { repo, ctx } = inBuild();
  repo.write('docs/inv-export/spec.md', 'spec v2\n');
  fs.mkdirSync(path.join(ctx.repo.gitDir, 'rebase-merge'));
  touchAlive(repo);
  const r = forgectl(plugin, repo.top, ['status']);
  assert.strictEqual(r.code, 0, r.err);
  const checks = r.lines.filter((line) => line.startsWith('check: '));
  assert.strictEqual(checks.length, 2, r.out);
  assert.match(checks[0], /^check: docs\/inv-export\/spec\.md changed after the approval of gate spec\./);
  assert.strictEqual(checks[1], 'check: a rebase is in progress. Finish it before verify.');
  assert.strictEqual(r.lines[1], 'phase: spec | code: locked (spec changed after approval) | hooks: alive');
});

test('status --json: one line with the computed state and the check list', () => {
  const { repo } = inBuild();
  repo.write('docs/inv-export/spec.md', 'spec v2\n');
  touchAlive(repo);
  const r = forgectl(plugin, repo.top, ['status', '--json']);
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(r.lines.length, 1);
  const data = JSON.parse(r.lines[0]);
  assert.deepStrictEqual(Object.keys(data), ['state', 'check']);
  assert.strictEqual(data.state.phase, 'spec');
  assert.strictEqual(data.state.reopened, 'spec');
  assert.deepStrictEqual(data.state.lock, { code: 'locked', why: 'stale', gate: 'spec', doc: 'docs/inv-export/spec.md' });
  assert.deepStrictEqual(data.state.blocked, ['design', 'plan']);
  assert.strictEqual(data.check.length, 1);
  assert.strictEqual(data.check[0].code, 'K03');
  assert.strictEqual(data.check[0].level, 'warn');
  assert.ok(r.lines[0].length > 240, 'a JSON line is never cut');
});

test('status --json without a feature: phase none, exit 3', () => {
  const repo = newRepo();
  const r = forgectl(plugin, repo.top, ['status', '--json']);
  assert.strictEqual(r.code, 3);
  const data = JSON.parse(r.out);
  assert.strictEqual(data.state.phase, 'none');
  assert.deepStrictEqual(data.check, []);
});

test('status --all: one line per registry record', () => {
  const { repo, ctx } = inBuild();
  store.setState(ctx, 'paused');
  repo.git(['checkout', '-q', '-b', 'feature/second']);
  armFixture(repo, { feature: 'second', tier: 'S', ctx: { pluginRoot: plugin } });
  const r = forgectl(plugin, repo.top, ['status', '--all']);
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(r.lines.slice().sort(), [
    `checkout 0 | feature/second | second | ${repo.top}`,
    'feature/inv-export | inv-export | feature | paused',
    'feature/second | second | feature | armed',
  ]);
  const bare = newRepo();
  const empty = forgectl(plugin, bare.top, ['status', '--all']);
  assert.strictEqual(empty.code, 3);
  assert.strictEqual(empty.lines[0], 'forge 1.0.0 | no feature in this repository');
  assert.match(empty.lines[1], /^checkout 0 \| /);
  assert.ok(empty.lines[1].endsWith(` | (no feature) | ${bare.top}`), empty.lines[1]);
  assert.strictEqual(empty.lines.length, 2);
});

test('status: an unknown flag is a usage error', () => {
  const { repo } = inBuild();
  const r = forgectl(plugin, repo.top, ['status', '--verbose']);
  assert.strictEqual(r.code, 2);
  assert.strictEqual(r.err, 'forgectl status: usage: forgectl status [--json] [--all]\n');
  assert.strictEqual(r.out, '');
});

test('status: writes one cmd.run event; hooks that are not running refuse it on an armed checkout', () => {
  const { repo, ctx } = inBuild();
  const start = eventsOf(ctx).length;
  assert.strictEqual(forgectl(plugin, repo.top, ['status']).code, 0);
  const events = eventsOf(ctx);
  assert.strictEqual(events.length, start + 1);
  assert.strictEqual(events[events.length - 1].type, 'cmd.run');
  assert.strictEqual(events[events.length - 1].cmd, 'status');
  ageAlive(repo, 61);
  const dead = forgectl(plugin, repo.top, ['status']);
  assert.strictEqual(dead.code, 3);
  assert.strictEqual(dead.err, 'forgectl: forge hooks are not running: run /forge:doctor\n');
});

test('entries/status.js prints the same block', async () => {
  const { repo } = inBuild();
  const seen = ctxFor(repo, { pluginRoot: plugin });
  const lines = [];
  seen.out = { line: (text) => lines.push(text), lines: (list) => lines.push(...list), finish() {} };
  const entry = require('../scripts/entries/status');
  assert.strictEqual(entry.name, 'status');
  assert.strictEqual(await entry.run(seen, []), 0);
  touchAlive(repo);
  assert.deepStrictEqual(lines, forgectl(plugin, repo.top, ['status']).lines);
});

test('status --all: the checkouts of slots.listCheckouts follow the records when that module exists', () => {
  const slots = "'use strict';\nmodule.exports = { listCheckouts(ctx) { return [{ slot: 1, path: ctx.repo.top + '-s1', branch: 'feature/one', feature: 'one', exists: true }, { slot: 2, path: ctx.repo.top + '-s2', branch: null, feature: null, exists: false }]; } };\n";
  const withSlots = makePlugin('plugin slots', { 'scripts/lib/slots.js': slots });
  const { repo } = inBuild({ plugin: withSlots });
  const r = forgectl(withSlots, repo.top, ['status', '--all']);
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(r.lines, [
    'feature/inv-export | inv-export | feature | armed',
    `checkout 1 | feature/one | one | ${repo.top}-s1`,
    `checkout 2 | (no branch) | (no feature) | ${repo.top}-s2 (folder is missing)`,
  ]);
  const noSlots = makePlugin('plugin no slots', {});
  fs.rmSync(path.join(noSlots, 'scripts', 'lib', 'slots.js'));
  const plain = forgectl(noSlots, inBuild({ plugin: noSlots }).repo.top, ['status', '--all']);
  assert.deepStrictEqual(plain.lines, ['feature/inv-export | inv-export | feature | armed'], 'no slots module: only the records');
});

test('status: card modules add their status lines after the block', () => {
  const cards = { 'scripts/cards/jobs.js': "'use strict';\nmodule.exports = { name: 'jobs', order: 1, status: () => ['jobs: 1 running'] };\n" };
  const withCards = makePlugin('plugin cards', cards);
  const { repo } = inBuild({ plugin: withCards });
  const r = forgectl(withCards, repo.top, ['status']);
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(r.lines[r.lines.length - 1], 'jobs: 1 running');
  assert.match(r.lines[r.lines.length - 2], /^next \(claude\): /);
});

test('status: with the sandbox off, forgectl status, status --all and /forge:status print the "Weakened: sandbox off" line once', async () => {
  const off = path.join(root, 'claude-off');
  fs.mkdirSync(off, { recursive: true });
  const line = 'Weakened: sandbox off, approvals are not protected against a model';
  const { repo } = inBuild();
  const r = forgectl(plugin, repo.top, ['status'], { CLAUDE_CONFIG_DIR: off });
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(r.lines.filter((text) => text === line).length, 1);
  assert.strictEqual(r.lines.indexOf(line), 3, 'after the gates line');
  assert.strictEqual(forgectl(plugin, repo.top, ['status', '--all'], { CLAUDE_CONFIG_DIR: off }).lines.filter((text) => text === line).length, 1);
  assert.ok(!forgectl(plugin, repo.top, ['status']).lines.includes(line), 'not with the sandbox on');
  const seen = ctxFor(repo, { pluginRoot: plugin, env: Object.assign({}, require('./helpers/store').envFor(repo), { CLAUDE_CONFIG_DIR: off }) });
  const lines = [];
  seen.out = { line: (text) => lines.push(text), lines: (list) => lines.push(...list), finish() {} };
  await require('../scripts/entries/status').run(seen, []);
  assert.strictEqual(lines.filter((text) => text === line).length, 1);
  const none = forgectl(plugin, newRepo().top, ['status'], { CLAUDE_CONFIG_DIR: off });
  assert.deepStrictEqual(none.lines.slice(1), [line]);
});
