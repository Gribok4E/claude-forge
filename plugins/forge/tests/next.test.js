'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, approveFixture, touchAlive, isolateGit, SESSION } = require('./helpers/store');
const state = require('../scripts/lib/state');
const store = require('../scripts/lib/store');
const card = require('../scripts/lib/card');

isolateGit();

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge next test ')));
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

function eventsOf(ctx) {
  ctx.reload();
  return store.events(ctx);
}

function ageAlive(repo, seconds) {
  const file = touchAlive(repo);
  const then = new Date(Date.now() - seconds * 1000);
  fs.utimesSync(file, then, then);
}

const BUILD = '# Build\nfor all\n<!-- forge:if tier=S -->\nsmall only\n<!-- forge:end -->\n<!-- forge:if tier=M,L -->\nfull only\n<!-- forge:end -->\n';
const LONG = Array.from({ length: 150 }, (_, i) => 'guide line ' + (i + 1)).join('\n') + '\n';
const GUIDES = {
  'guides/discover.md': '# Discover\ndiscover text\n', 'guides/spec.md': '# Spec\nspec text\n', 'guides/build.md': BUILD,
  'guides/small.md': '# Small\nsmall page\n', 'guides/fix.md': '# Fix\nfix text\n', 'guides/quick.md': '# Quick\nquick text\n',
};
const plugin = makePlugin('plugin copy', GUIDES);
const DOCS = { 'docs/inv-export/spec.md': 'spec v1\n', 'docs/inv-export/design.md': 'design v1\n', 'docs/inv-export/plan.md': 'contract\n<!-- forge:tasks -->\ncards\n', 'src/a.js': 'let a = 1;\n' };

function armed(options) {
  const opts = options || {};
  const repo = newRepo(DOCS);
  const ctx = armFixture(repo, Object.assign({ feature: 'inv-export', ui: false }, opts, { ctx: { pluginRoot: opts.plugin || plugin } }));
  return { repo, ctx };
}

function inBuild(options) {
  const made = armed(options);
  approveFixture(made.ctx, 'spec', ['docs/inv-export/spec.md']);
  if (made.ctx.feature.control.tier !== 'S') {
    approveFixture(made.ctx, 'design', ['docs/inv-export/design.md']);
    approveFixture(made.ctx, 'plan', ['docs/inv-export/plan.md#contract'], { milestones: 3 });
  }
  touchAlive(made.repo);
  return made;
}

function propose(ctx, gate, key) {
  store.append(ctx, 'gate.proposed', { gate, hashes: { [key]: store.hashKey(ctx.repo.top, key) }, tree: null });
}

test('next: a gate is awaited: the three lines of the spec sample, no guide', () => {
  const { repo, ctx } = armed();
  propose(ctx, 'spec', 'docs/inv-export/spec.md');
  const r = forgectl(plugin, repo.top, ['next']);
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(r.err, '');
  assert.deepStrictEqual(r.lines, [
    'forge: inv-export | phase spec | waiting for the user',
    'The user types: /forge:approve spec ' + state.proposalId({ 'docs/inv-export/spec.md': store.hashKey(repo.top, 'docs/inv-export/spec.md') }, []),
    'Stop here. Do not edit code. Feedback from the user: change the document, then run forgectl propose spec again.',
  ]);
});

test('next: depth deep adds the "allowed while waiting" line; standard never prints it', () => {
  const { repo, ctx } = armed({ depth: 'deep' });
  propose(ctx, 'spec', 'docs/inv-export/spec.md');
  const r = forgectl(plugin, repo.top, ['next']);
  assert.strictEqual(r.lines.length, 4);
  assert.strictEqual(r.lines[3], 'Allowed while waiting: read-only preparation of the next phase (guide: design)');
});

test('next: the phase card: three head lines, then the guide after the filter', () => {
  const { repo } = inBuild();
  const r = forgectl(plugin, repo.top, ['next']);
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(r.lines, [
    'forge: inv-export | phase build, milestone 1 of 3 | tier M, standard',
    'code: open | evidence m1: none | hooks: alive',
    'next (claude): finish the open tasks, then forgectl verify --milestone',
    '# Build',
    'for all',
    'full only',
  ]);
  const small = inBuild({ tier: 'S' });
  assert.deepStrictEqual(forgectl(plugin, small.repo.top, ['next']).lines.slice(3), ['# Small', 'small page', '# Build', 'for all', 'small only']);
});

test('next: the check lines come after the head, once', () => {
  const { repo } = inBuild();
  repo.write('src/a.js', 'let a = 3;\n');
  fs.mkdirSync(path.join(repo.top, '.git', 'rebase-merge'));
  const r = forgectl(plugin, repo.top, ['next']);
  assert.strictEqual(r.lines[3], 'check: a rebase is in progress. Finish it before verify.');
  assert.strictEqual(r.lines.filter((line) => line.startsWith('check: ')).length, 1);
  assert.strictEqual(r.lines[4], '# Build');
});

test('next: the guide of the phase is missing in the plugin', () => {
  const { repo, ctx } = armed();
  approveFixture(ctx, 'spec', ['docs/inv-export/spec.md']);
  touchAlive(repo);
  const r = forgectl(plugin, repo.top, ['next']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.err, 'forgectl next: guide "design" is missing in this plugin version\n');
  assert.strictEqual(r.out, '');
});

test('next: lessons of the phase come from lessons.match when that module exists (at most 5)', () => {
  const lessons = "'use strict';\nmodule.exports = { match(ctx, q) { return ['phase ' + q.phase + ' max ' + q.max, 'b', 'c', 'd', 'e', 'f']; } };\n";
  const withLessons = makePlugin('plugin lessons', Object.assign({ 'scripts/lib/lessons.js': lessons }, GUIDES));
  const { repo } = inBuild({ plugin: withLessons });
  const r = forgectl(withLessons, repo.top, ['next']);
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(r.lines.slice(3, 9), ['lesson: phase build max 5', 'lesson: b', 'lesson: c', 'lesson: d', 'lesson: e', '# Build']);
  const without = inBuild();
  assert.ok(!forgectl(plugin, without.repo.top, ['next']).out.includes('lesson:'));
});

test('next: a guide that names a plugin template ends with the full templates path; other guides do not', () => {
  const withTemplate = makePlugin('plugin templates', Object.assign({}, GUIDES, { 'guides/build.md': '# Build\nCopy `templates/task-card.md` of the plugin.\n' }));
  const { repo } = inBuild({ plugin: withTemplate });
  const r = forgectl(withTemplate, repo.top, ['next']);
  assert.strictEqual(r.code, 0, r.err);
  const dir = path.join(withTemplate, 'templates');
  assert.strictEqual(r.lines[r.lines.length - 1], `templates: ${dir}${path.sep} (read a template with the Read tool and its full path; the shell may not read the plugin folder)`);
  assert.strictEqual(r.lines.filter((line) => line.startsWith('templates: ')).length, 1);
  const plain = inBuild();
  assert.ok(!forgectl(plugin, plain.repo.top, ['next']).out.includes('templates: '));
});

test('next: the card has at most 150 lines', () => {
  const big = makePlugin('plugin long', { 'guides/build.md': LONG });
  const { repo } = inBuild({ plugin: big });
  const r = forgectl(big, repo.top, ['next']);
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(r.lines.length, 150);
  assert.strictEqual(r.lines[3], 'guide line 1');
  assert.strictEqual(r.lines[149], '... the guide is cut. Full text: forgectl guide build');
});

test('next: a damaged record prints the adopt line and exits 0', () => {
  const { repo, ctx } = inBuild();
  fs.appendFileSync(ctx.feature.paths.ledger, 'not json\n{"v":1,"seq":999}\n');
  const r = forgectl(plugin, repo.top, ['next']);
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(r.lines[0], 'forge: inv-export | record damaged | code locked');
  assert.match(r.lines[1], /^check: the record of "inv-export" is damaged/);
  assert.deepStrictEqual(r.lines.slice(2), ['Run: forgectl propose adopt inv-export', 'Then the user types: /forge:approve adopt', 'Stop here. Do not edit code.']);
});

test('next: limits are the first lines', () => {
  const { repo, ctx } = armed();
  for (let i = 1; i <= 4; i += 1) {
    repo.write('docs/inv-export/spec.md', 'try ' + i + '\n');
    propose(ctx, 'spec', 'docs/inv-export/spec.md');
  }
  const r = forgectl(plugin, repo.top, ['next']);
  assert.strictEqual(r.lines[0], 'limits: gate spec: proposed 4 times without approval. Stop patching. Ask the user what is wrong at the root.');
  assert.strictEqual(r.lines[1], 'Stop and ask the user before any other step.');
});

test('next: refusals of the CLI: no feature, paused, dead hooks', () => {
  const none = forgectl(plugin, newRepo().top, ['next']);
  assert.strictEqual(none.code, 3);
  assert.strictEqual(none.err, 'forgectl: no forge feature on branch "main". The user starts one with /forge:start <idea>\n');
  const { repo, ctx } = armed();
  ageAlive(repo, 61);
  assert.strictEqual(forgectl(plugin, repo.top, ['next']).err, 'forgectl: forge hooks are not running: run /forge:doctor\n');
  store.setState(ctx, 'paused');
  const paused = forgectl(plugin, repo.top, ['next']);
  assert.strictEqual(paused.code, 3);
  assert.strictEqual(paused.err, 'forgectl: feature "inv-export" is paused. The user resumes it with /forge:start\n');
});

test('next: writes one cmd.run event', () => {
  const { repo, ctx } = armed();
  const start = eventsOf(ctx).length;
  assert.strictEqual(forgectl(plugin, repo.top, ['next']).code, 0);
  const events = eventsOf(ctx);
  assert.strictEqual(events.length, start + 1);
  assert.strictEqual(events[events.length - 1].type, 'cmd.run');
  assert.strictEqual(events[events.length - 1].cmd, 'next');
});

test('next: a done feature gets the guide fix; a quick record gets the guide quick', () => {
  const { repo, ctx } = inBuild({ tier: 'S' });
  approveFixture(ctx, 'finish', {}, { tree: 't' });
  touchAlive(repo);
  const done = forgectl(plugin, repo.top, ['next']);
  assert.strictEqual(done.code, 0, done.err);
  assert.strictEqual(done.lines[0], 'forge: inv-export | phase done | tier S, standard');
  assert.strictEqual(done.lines[2], 'next (claude): commit verify.md, then forgectl pr and forgectl pr --body');
  assert.deepStrictEqual(done.lines.slice(3), ['Show the push command and the pull request text, each in one code block. Do not type the push command into the shell. Then stop.', 'The full step: forgectl guide finish, step 13.']);
  store.append(ctx, 'pr.printed', { mode: 'command' });
  touchAlive(repo);
  const pushed = forgectl(plugin, repo.top, ['next']);
  assert.strictEqual(pushed.lines[2], 'next (user): push and open the pull request');
  assert.deepStrictEqual(pushed.lines.slice(-2), ['# Fix', 'fix text']);
  assert.ok(!pushed.lines.includes('# Small'));
  const quick = newRepo();
  const quickCtx = armFixture(quick, { feature: 'tiny', kind: 'quick', ctx: { pluginRoot: plugin } });
  assert.deepStrictEqual(card.nextLines(quickCtx).slice(-2), ['# Quick', 'quick text']);
});

test('next: after a fix (feature reopened, finish approved again) the step is pr --update and the guide fix, step 9', () => {
  const { ctx } = inBuild({ tier: 'S' });
  approveFixture(ctx, 'finish', {}, { tree: ctx.live.tree() });
  store.append(ctx, 'pr.printed', { mode: 'command' });
  store.append(ctx, 'feature.reopened', {});
  approveFixture(ctx, 'finish', {}, { tree: ctx.live.tree() });
  ctx.reload();
  const lines = card.nextLines(ctx);
  assert.strictEqual(lines[2], 'next (claude): commit verify.md, then forgectl pr --update and forgectl pr --body');
  assert.strictEqual(lines[lines.length - 1], 'The full step: forgectl guide fix, step 9.');
  assert.match(lines[lines.length - 2], /reply table/);
});

test('next: a quick record after a green quick check on a committed tree points to the reviewer brief', () => {
  const quick = newRepo();
  const ctx = armFixture(quick, { feature: 'tiny', kind: 'quick', ctx: { pluginRoot: plugin } });
  const base = ctx.feature.control.base.sha;
  const make = 'next (claude): make the change, then forgectl quick check';
  quick.write('src/a.js', 'let a = 2;\n');
  store.append(ctx, 'quick.checked', { ok: true, files: 1, lines: 1, round: 1, stops: [] });
  ctx.reload();
  assert.strictEqual(card.nextLines(ctx)[2], make, 'uncommitted change');
  quick.commit('change');
  ctx.reload();
  assert.strictEqual(card.nextLines(ctx)[2], `next (claude): forgectl brief reviewer --range ${base.slice(0, 12)}..HEAD, then report`);
  assert.strictEqual(card.statusLines(ctx).find((line) => line.startsWith('next')), `next (claude): forgectl brief reviewer --range ${base.slice(0, 12)}..HEAD, then report`);
  store.append(ctx, 'quick.checked', { ok: false, files: 9, lines: 1, round: 1, stops: ['files'] });
  ctx.reload();
  assert.strictEqual(card.nextLines(ctx)[2], make, 'the last check is red');
});
