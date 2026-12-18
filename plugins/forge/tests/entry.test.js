'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, approveFixture, touchAlive, isolateGit } = require('./helpers/store');
const store = require('../scripts/lib/store');

isolateGit();

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge entry test ')));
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

let sessions = 0;

function childEnv(extra) {
  sessions += 1;
  const env = {};
  for (const key of Object.keys(process.env)) {
    if (!/^(GIT_|CLAUDE_|FORGE_)/i.test(key)) env[key] = process.env[key];
  }
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(tmp, { recursive: true });
  return Object.assign(env, {
    HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp, FORGE_HOME: path.join(root, 'forge-home'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    CLAUDE_CODE_SESSION_ID: 'entry-session-' + sessions, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  }, extra);
}

function forgectl(plugin, cwd, args, env, input) {
  const result = spawnSync(process.execPath, [path.join(plugin, 'scripts', 'cli.js'), ...args], {
    cwd, env: childEnv(env), encoding: 'utf8', windowsHide: true, timeout: 60000, input: input === undefined ? '' : input,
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

const RULES = '# Forge rules\n\nIntro line.\n\n## Core\n\n1. Core rule one.\n2. Core rule two.\n3. Core rule three.\n4. Not a core line.\n\n## More\n\n5. Rule five.\n';
const ENTRIES = {
  'scripts/entries/echo.js': "'use strict';\nmodule.exports = { name: 'echo', run(ctx, argv) { ctx.out.line('entry echo: ' + argv.join(' ')); return 7; } };\n",
  'scripts/entries/start.js': "'use strict';\nmodule.exports = { name: 'start', run(ctx) { ctx.out.line('entry start ran'); } };\n",
  'scripts/entries/doctor.js': "'use strict';\nmodule.exports = { name: 'doctor', run(ctx) { ctx.out.line('doctor ran'); } };\n",
  'scripts/entries/fails.js': "'use strict';\nmodule.exports = { name: 'fails', run() { throw new Error('entry\\nbroke'); } };\n",
  'scripts/entries/async.js': "'use strict';\nmodule.exports = { name: 'async', async run(ctx) { await new Promise((resolve) => setTimeout(resolve, 5)); ctx.out.line('async done'); } };\n",
  'scripts/entries/input.js': "'use strict';\nmodule.exports = { name: 'input', run(ctx, argv, input) { ctx.out.line('input: ' + JSON.stringify({ argv, input, session: ctx.sessionId })); } };\n",
  'scripts/entries/syntax.js': "'use strict';\nmodule.exports = {;\n",
};
const GUIDES = { 'guides/intake.md': '# Intake\nintake text\n', 'guides/discover.md': '# Discover\ndiscover text\n' };
const plugin = makePlugin('plugin copy', Object.assign({ 'rules/RULES.md': RULES }, ENTRIES, GUIDES));

function armed(options) {
  const opts = options || {};
  const repo = newRepo({ 'docs/inv-export/spec.md': 'spec v1\n', 'src/a.js': 'let a = 1;\n' });
  const ctx = armFixture(repo, Object.assign({ feature: 'inv-export', ui: false }, opts, { ctx: { pluginRoot: opts.plugin || plugin } }));
  return { repo, ctx };
}

function liveRepo() {
  const repo = newRepo();
  touchAlive(repo);
  return repo;
}

test('entry: the first line is the ok verdict, then the three core rules, then the entry module', () => {
  const { repo } = armed();
  const r = forgectl(plugin, repo.top, ['entry', 'echo', 'one', 'two']);
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(r.err, '');
  assert.deepStrictEqual(r.lines, [
    'forge: ok | inv-export | phase discover | hooks alive',
    '1. Core rule one.',
    '2. Core rule two.',
    '3. Core rule three.',
    'entry echo: one two',
  ]);
});

test('entry: without a feature the verdict says "no feature"', () => {
  const r = forgectl(plugin, liveRepo().top, ['entry', 'echo']);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.lines[0], 'forge: ok | no feature | phase none | hooks alive');
});

test('entry start: prints RULES.md in full', () => {
  const r = forgectl(plugin, liveRepo().top, ['entry', 'start']);
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(r.lines[0], 'forge: ok | no feature | phase none | hooks alive');
  assert.deepStrictEqual(r.lines.slice(1, -1), RULES.trimEnd().split('\n'));
  assert.strictEqual(r.lines[r.lines.length - 1], 'entry start ran');
});

test('entry start: binds the session to the feature once', () => {
  const { repo, ctx } = armed();
  const env = { CLAUDE_CODE_SESSION_ID: 'second-session-0002' };
  const before = eventsOf(ctx).length;
  assert.strictEqual(forgectl(plugin, repo.top, ['entry', 'start'], env).code, 0);
  let events = eventsOf(ctx);
  assert.strictEqual(events.length, before + 1, 'session.bound is the one event of the call');
  assert.strictEqual(events[events.length - 1].type, 'session.bound');
  assert.deepStrictEqual(events[events.length - 1].data, { session: 'second-session-0002' });
  assert.strictEqual(store.isBound(ctx.feature.control, 'second-session-0002'), true);
  touchAlive(repo);
  assert.strictEqual(forgectl(plugin, repo.top, ['entry', 'start'], env).code, 0);
  events = eventsOf(ctx);
  assert.strictEqual(events.filter((event) => event.type === 'session.bound' && event.data.session === 'second-session-0002').length, 1);
  assert.strictEqual(events[events.length - 1].type, 'cmd.run');
  touchAlive(repo);
  forgectl(plugin, repo.top, ['entry', 'echo'], { CLAUDE_CODE_SESSION_ID: 'third-session-0003' });
  assert.strictEqual(store.isBound(eventsOf(ctx) && ctx.feature.control, 'third-session-0003'), false, 'only start binds');
});

test('entry start: takes the session id from --session when the environment has none', () => {
  const { repo, ctx } = armed();
  assert.strictEqual(forgectl(plugin, repo.top, ['entry', 'start', '--session', 'arg-session-0004'], { CLAUDE_CODE_SESSION_ID: '' }).code, 0);
  ctx.reload();
  assert.strictEqual(store.isBound(ctx.feature.control, 'arg-session-0004'), true);
});

test('entry: STOP when the hooks are not running', () => {
  const { repo } = armed();
  ageAlive(repo, 61);
  for (const skill of ['echo', 'start', 'status']) {
    const r = forgectl(plugin, repo.top, ['entry', skill]);
    assert.strictEqual(r.code, 0);
    assert.strictEqual(r.out, 'forge: STOP - forge hooks are not running: run /forge:doctor\n');
  }
  const never = newRepo();
  assert.strictEqual(forgectl(plugin, never.top, ['entry', 'start']).out, 'forge: STOP - forge hooks are not running: run /forge:doctor\n');
});

test('entry: STOP outside a git repository', () => {
  const r = forgectl(plugin, plainDir(), ['entry', 'start']);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.out, 'forge: STOP - not inside a git repository\n');
});

test('entry: STOP in plan mode, read from the liveness file', () => {
  const { repo } = armed();
  touchAlive(repo, { permission_mode: 'plan' });
  const r = forgectl(plugin, repo.top, ['entry', 'start']);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.out, 'forge: STOP - leave plan mode first, then type the command again\n');
  touchAlive(repo, { permission_mode: 'acceptEdits' });
  assert.match(forgectl(plugin, repo.top, ['entry', 'start']).out, /^forge: ok \| /);
});

test('entry: STOP for a missing or bad skill name, and for a skill the plugin does not have', () => {
  const repo = liveRepo();
  assert.strictEqual(forgectl(plugin, repo.top, ['entry']).out, 'forge: STOP - no entry ""\n');
  assert.strictEqual(forgectl(plugin, repo.top, ['entry', 'Bad Name']).out, 'forge: STOP - no entry "Bad Name"\n');
  assert.strictEqual(forgectl(plugin, repo.top, ['entry', '../echo']).out, 'forge: STOP - no entry "../echo"\n');
  const withSkills = makePlugin('plugin skills', Object.assign({ 'skills/review/SKILL.md': 'x\n' }, GUIDES));
  const r = forgectl(withSkills, repo.top, ['entry', 'bogus']);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.out, 'forge: STOP - no entry "bogus"\n');
  assert.match(forgectl(withSkills, repo.top, ['entry', 'review']).out, /^forge: ok \| no feature \| phase none \| hooks alive\n/);
});

test('entry doctor: never a STOP line, also with dead hooks, in plan mode and outside a repository', () => {
  const outside = forgectl(plugin, plainDir(), ['entry', 'doctor']);
  assert.strictEqual(outside.code, 0);
  assert.strictEqual(outside.lines[0], 'forge: ok | no feature | phase none | hooks not running');
  assert.strictEqual(outside.lines[outside.lines.length - 1], 'doctor ran');
  const { repo } = armed();
  ageAlive(repo, 600);
  const dead = forgectl(plugin, repo.top, ['entry', 'doctor']);
  assert.strictEqual(dead.lines[0], 'forge: ok | inv-export | phase discover | hooks not running');
  assert.strictEqual(dead.lines[dead.lines.length - 1], 'doctor ran');
  touchAlive(repo, { permission_mode: 'plan' });
  assert.match(forgectl(plugin, repo.top, ['entry', 'doctor']).out, /^forge: ok \| inv-export \| phase discover \| hooks alive\n/);
});

test('entry status: prints the status block', () => {
  const { repo } = armed();
  const r = forgectl(plugin, repo.top, ['entry', 'status']);
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(r.lines.slice(4), [
    'forge 1.0.0 | inv-export | branch main | tier M, standard',
    'phase: discover | code: locked (spec not approved) | hooks: alive',
    'gates: spec - | design - | plan - | finish -',
    'Weakened: sandbox off, approvals are not protected against a model',
    'tasks: none | notes 0 | denied 0',
    'limits: none',
    'check: none',
    'next (claude): finish discover, write the documents of gate spec, then forgectl propose spec',
  ], 'the test config folder has no sandbox block');
});

test('entry: a skill without an entry module gets the card of next', () => {
  const { repo } = armed();
  const r = forgectl(plugin, repo.top, ['entry', 'review']);
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(r.lines.slice(4), [
    'forge: inv-export | phase discover | tier M, standard',
    'code: locked (spec not approved) | hooks: alive',
    'next (claude): finish discover, write the documents of gate spec, then forgectl propose spec',
    '# Discover',
    'discover text',
  ]);
  const bare = makePlugin('plugin no guides', {});
  const none = forgectl(bare, liveRepo().top, ['entry', 'review']);
  assert.strictEqual(none.code, 0);
  assert.deepStrictEqual(none.lines, ['forge: ok | no feature | phase none | hooks alive', 'forge: guide "intake" is missing in this plugin version']);
});

test('entry: the check lines come after the rules; a damaged record still exits 0', () => {
  const { repo, ctx } = armed();
  approveFixture(ctx, 'spec', ['docs/inv-export/spec.md']);
  repo.write('docs/inv-export/spec.md', 'spec v2\n');
  touchAlive(repo);
  const stale = forgectl(plugin, repo.top, ['entry', 'echo']);
  assert.strictEqual(stale.code, 0);
  assert.match(stale.lines[4], /^check: docs\/inv-export\/spec\.md changed after the approval of gate spec\./);
  assert.strictEqual(stale.lines[5], 'entry echo: ');
  fs.appendFileSync(ctx.feature.paths.ledger, 'not json\n{"v":1,"seq":999}\n');
  touchAlive(repo);
  const damaged = forgectl(plugin, repo.top, ['entry', 'echo']);
  assert.strictEqual(damaged.code, 0);
  assert.strictEqual(damaged.err, '');
  assert.strictEqual(damaged.lines[0], 'forge: ok | inv-export | phase damaged | hooks alive');
  assert.ok(damaged.lines.some((line) => /^check: the record of "inv-export" is damaged/.test(line)));
});

test('entry: an entry module that throws or cannot be loaded gives one line and exit 0', () => {
  const repo = liveRepo();
  const thrown = forgectl(plugin, repo.top, ['entry', 'fails']);
  assert.strictEqual(thrown.code, 0);
  assert.strictEqual(thrown.err, '');
  assert.strictEqual(thrown.lines[0], 'forge: ok | no feature | phase none | hooks alive');
  assert.strictEqual(thrown.lines[thrown.lines.length - 1], 'forge: the entry "fails" failed: entry broke');
  const broken = forgectl(plugin, repo.top, ['entry', 'syntax']);
  assert.strictEqual(broken.code, 0);
  assert.match(broken.lines[broken.lines.length - 1], /^forge: the entry "syntax" failed: /);
});

test('entry: waits for an async entry module; the exit code stays 0 whatever the module returns', () => {
  const repo = liveRepo();
  const r = forgectl(plugin, repo.top, ['entry', 'async']);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.lines[r.lines.length - 1], 'async done');
  assert.strictEqual(forgectl(plugin, repo.top, ['entry', 'echo']).code, 0);
});

test('entry: no RULES.md and no "## Core" heading print no rule lines', () => {
  const bare = makePlugin('plugin no rules', ENTRIES);
  const repo = liveRepo();
  assert.deepStrictEqual(forgectl(bare, repo.top, ['entry', 'echo', 'x']).lines, ['forge: ok | no feature | phase none | hooks alive', 'entry echo: x']);
  const flat = makePlugin('plugin flat rules', Object.assign({ 'rules/RULES.md': '# Rules\r\n\r\n1. One.\r\n' }, ENTRIES));
  assert.deepStrictEqual(forgectl(flat, repo.top, ['entry', 'echo', 'x']).lines, ['forge: ok | no feature | phase none | hooks alive', 'entry echo: x']);
  assert.deepStrictEqual(forgectl(flat, repo.top, ['entry', 'start']).lines, ['forge: ok | no feature | phase none | hooks alive', '# Rules', '', '1. One.', 'entry start ran']);
});

test('entry: a record of a newer forge and an ambiguous checkout are told as check lines, exit 0', () => {
  const { repo, ctx } = armed();
  const last = store.events(ctx).pop();
  const line = Object.assign({}, last, { v: 2, seq: last.seq + 1, forge: '9.9.9', type: 'note.added', data: { text: 'x' } });
  fs.appendFileSync(ctx.feature.paths.ledger, JSON.stringify(line) + '\n');
  touchAlive(repo);
  const newer = forgectl(plugin, repo.top, ['entry', 'echo']);
  assert.strictEqual(newer.code, 0);
  assert.strictEqual(newer.err, '');
  assert.strictEqual(newer.lines[0], 'forge: ok | inv-export | phase damaged | hooks alive');
  assert.ok(newer.lines.includes('check: feature "inv-export" was written by forge 9.9.9. This is forge 1.0.0. Run: claude plugin update forge@forge'), newer.out);

  const two = newRepo();
  armFixture(two, { feature: 'alpha', ctx: { pluginRoot: plugin } });
  two.git(['checkout', '-q', '-b', 'second']);
  armFixture(two, { feature: 'beta', ctx: { pluginRoot: plugin } });
  const tree = path.join(two.root, 'agent tree');
  two.git(['worktree', 'add', '-q', '-b', 'worktree-agent-a1b2', tree]);
  touchAlive(two);
  const both = forgectl(plugin, tree, ['entry', 'echo']);
  assert.strictEqual(both.code, 0);
  assert.strictEqual(both.err, '');
  assert.strictEqual(both.lines[0], 'forge: ok | no feature | phase none | hooks alive');
  assert.ok(both.lines.includes('check: two features fit this checkout: alpha, beta. Run /forge:doctor'), both.out);
});

test('entry: a session gets the core rules once; start prints the full rules once', () => {
  const repo = liveRepo();
  const env = { CLAUDE_CODE_SESSION_ID: 'rules-session-0001' };
  const core = ['1. Core rule one.', '2. Core rule two.', '3. Core rule three.'];
  assert.deepStrictEqual(forgectl(plugin, repo.top, ['entry', 'echo', 'a'], env).lines.slice(1), core.concat('entry echo: a'));
  assert.deepStrictEqual(forgectl(plugin, repo.top, ['entry', 'echo', 'b'], env).lines, ['forge: ok | no feature | phase none | hooks alive', 'entry echo: b']);
  const full = forgectl(plugin, repo.top, ['entry', 'start'], env).lines;
  assert.deepStrictEqual(full.slice(1, -1), RULES.trimEnd().split('\n'));
  assert.deepStrictEqual(forgectl(plugin, repo.top, ['entry', 'start'], env).lines, ['forge: ok | no feature | phase none | hooks alive', 'entry start ran']);
  assert.deepStrictEqual(forgectl(plugin, repo.top, ['entry', 'echo', 'c'], env).lines, ['forge: ok | no feature | phase none | hooks alive', 'entry echo: c']);
  const other = forgectl(plugin, repo.top, ['entry', 'echo', 'd'], { CLAUDE_CODE_SESSION_ID: 'rules-session-0002' });
  assert.deepStrictEqual(other.lines.slice(1, 4), core, 'another session gets the rules again');
  const none = forgectl(plugin, repo.top, ['entry', 'echo'], { CLAUDE_CODE_SESSION_ID: '' });
  assert.deepStrictEqual(none.lines.slice(1, 4), core, 'without a session id the rules are always printed');
  assert.deepStrictEqual(forgectl(plugin, repo.top, ['entry', 'echo'], { CLAUDE_CODE_SESSION_ID: '' }).lines.slice(1, 4), core);
});

test('entry: --session wins over the environment and is not passed to the entry module', () => {
  const repo = liveRepo();
  const r = forgectl(plugin, repo.top, ['entry', 'input', '--session', 'flag-session-0005', 'word'], { CLAUDE_CODE_SESSION_ID: 'env-session-0006' });
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(JSON.parse(r.lines[r.lines.length - 1].slice('input: '.length)), {
    argv: ['word'], input: { text: '', session: 'flag-session-0005' }, session: 'flag-session-0005',
  });
  const bad = forgectl(plugin, repo.top, ['entry', 'input', '--session', 'bad id!'], { CLAUDE_CODE_SESSION_ID: 'env-session-0006' });
  assert.strictEqual(JSON.parse(bad.lines[bad.lines.length - 1].slice('input: '.length)).session, 'env-session-0006');
  const { repo: armedRepo, ctx } = armed();
  forgectl(plugin, armedRepo.top, ['entry', 'start', '--session', 'flag-session-0007'], { CLAUDE_CODE_SESSION_ID: 'env-session-0008' });
  const bound = eventsOf(ctx).filter((event) => event.type === 'session.bound').pop();
  assert.strictEqual(bound.data.session, 'flag-session-0007');
  assert.strictEqual(bound.session, 'flag-session-0007', 'the event itself carries the session of the flag');
});

test('entry: --stdin gives the typed text to the entry module as data', () => {
  const repo = liveRepo();
  const typed = 'it\'s a "test" & $(echo X); `id`\r\nsecond line\n';
  const r = forgectl(plugin, repo.top, ['entry', 'input', '--session', 'stdin-session-0009', '--stdin'], {}, typed);
  assert.strictEqual(r.code, 0, r.err);
  const seen = JSON.parse(r.lines[r.lines.length - 1].slice('input: '.length));
  assert.deepStrictEqual(seen.argv, []);
  assert.strictEqual(seen.input.text, 'it\'s a "test" & $(echo X); `id`\r\nsecond line', 'one trailing newline is removed, nothing else');
  const crlf = forgectl(plugin, repo.top, ['entry', 'input', '--stdin'], {}, 'idea\r\n');
  assert.strictEqual(JSON.parse(crlf.lines[crlf.lines.length - 1].slice('input: '.length)).input.text, 'idea');
  const empty = forgectl(plugin, repo.top, ['entry', 'input', '--stdin'], {}, '');
  assert.strictEqual(JSON.parse(empty.lines[empty.lines.length - 1].slice('input: '.length)).input.text, '');
  const noFlag = forgectl(plugin, repo.top, ['entry', 'input'], {}, 'not read');
  assert.strictEqual(JSON.parse(noFlag.lines[noFlag.lines.length - 1].slice('input: '.length)).input.text, '');
});

test('entry: text of 8,000 characters passes, one more is a STOP line', () => {
  const repo = liveRepo();
  const fits = forgectl(plugin, repo.top, ['entry', 'input', '--stdin'], {}, 'x'.repeat(8000) + '\n');
  assert.match(fits.lines[0], /^forge: ok \| /);
  const long = forgectl(plugin, repo.top, ['entry', 'input', '--stdin'], {}, 'x'.repeat(8001));
  assert.strictEqual(long.code, 0);
  assert.strictEqual(long.out, 'forge: STOP - the text is too long (8001 characters, limit 8000). Put the details in a file and name the file\n');
});

test('entry: a typed skill name is a STOP line, also with a planted entry module', () => {
  const planted = makePlugin('plugin typed', Object.assign({
    'scripts/entries/approve.js': "'use strict';\nmodule.exports = { name: 'approve', run(ctx) { ctx.out.line('approve ran'); } };\n",
  }, GUIDES));
  const repo = liveRepo();
  for (const skill of ['approve', 'pause', 'lessons']) {
    const r = forgectl(planted, repo.top, ['entry', skill, 'spec']);
    assert.strictEqual(r.code, 0);
    assert.strictEqual(r.out, `forge: STOP - "${skill}" runs only when the user types /forge:${skill}\n`);
  }
  assert.strictEqual(forgectl(planted, repo.top, ['entry', 'adopt']).out, 'forge: STOP - "adopt" runs only when the user types /forge:approve adopt\n');
});

test('entry start: one warning line when documents with verify.md exist and the branch has no record', () => {
  const repo = newRepo({ 'docs/old-feature/verify.md': '# Verify\n', 'docs/old-feature/spec.md': 'spec\n', 'docs/plain/readme.md': 'x\n' });
  touchAlive(repo);
  const warn = 'forge: documents found in docs/old-feature, but this branch is not armed. To take them over the user types /forge:approve adopt';
  const start = forgectl(plugin, repo.top, ['entry', 'start']);
  assert.strictEqual(start.lines.filter((line) => line === warn).length, 1, start.out);
  assert.ok(!forgectl(plugin, repo.top, ['entry', 'echo']).lines.includes(warn), 'only start prints it');
  const { repo: armedRepo } = armed();
  armedRepo.write('docs/inv-export/verify.md', '# Verify\n');
  assert.ok(!forgectl(plugin, armedRepo.top, ['entry', 'start']).out.includes('documents found'));
});
