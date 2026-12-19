'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, approveFixture, touchAlive, ctxFor, isolateGit, SESSION } = require('./helpers/store');
const store = require('../scripts/lib/store');

isolateGit();

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const MINE = ['status', 'next', 'guide', 'note', 'entry'];
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge cli test ')));
const repos = [];
test.after(() => {
  for (const repo of repos) repo.cleanup();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const PLANTED = {
  echo: "module.exports = { name: 'echo', summary: 'Print the arguments', usage: 'forgectl echo [words]', run(ctx, argv) { ctx.out.line('echo ' + argv.join(' ')); return 0; } };",
  free: "module.exports = { name: 'free', summary: 'Needs nothing', usage: 'forgectl free', needs: { repo: false, feature: false, alive: 'never' }, run(ctx) { ctx.out.line('free ran'); return 0; } };",
  always: "module.exports = { name: 'always', summary: 'Needs hooks', usage: 'forgectl always', needs: { repo: true, feature: false, alive: 'always' }, run(ctx) { ctx.out.line('always ran'); return 0; } };",
  flood: "module.exports = { name: 'flood', summary: 'Print 500 lines', usage: 'forgectl flood', needs: { repo: false, feature: false, alive: 'never' }, run(ctx) { for (let i = 1; i <= 500; i += 1) ctx.out.line('row ' + i); return 0; } };",
  wide: "module.exports = { name: 'wide', summary: 'Print a long line', usage: 'forgectl wide', needs: { repo: false, feature: false, alive: 'never' }, run(ctx) { ctx.out.line('x'.repeat(300)); return 0; } };",
  boom: "module.exports = { name: 'boom', summary: 'Throws', usage: 'forgectl boom', needs: { repo: false, feature: false, alive: 'never' }, run() { throw new Error('boom happened'); } };",
  usage: "module.exports = { name: 'usage', summary: 'Throws a usage error', usage: 'forgectl usage', needs: { repo: false, feature: false, alive: 'never' }, run() { throw Object.assign(new Error('forgectl usage: usage: forgectl usage'), { exit: 2 }); } };",
  busy: "const path = require('node:path'); const os = require('node:os'); const lock = require('../lib/lock'); module.exports = { name: 'busy', summary: 'Hits a held lock', usage: 'forgectl busy', needs: { repo: false, feature: false, alive: 'never' }, run() { const dir = path.join(os.tmpdir(), 'forge-cli-test-' + process.pid + '.lock'); return lock.withLockSync(dir, () => lock.withLockSync(dir, () => 0, { timeoutMs: 60 })); } };",
  writer2: "module.exports = { name: 'writer2', summary: 'Appends two events', usage: 'forgectl writer2', run(ctx) { ctx.append('note.added', { text: 'one' }); ctx.append('note.added', { text: 'two' }); return 0; } };",
  session: "module.exports = { name: 'session', summary: 'Prints the session', usage: 'forgectl session', needs: { repo: false, feature: false, alive: 'never' }, ctxOptions(argv) { return argv[0] ? { sessionId: argv[0], origin: 'typed', command: 'forged' } : null; }, run(ctx) { ctx.out.line([ctx.sessionId, ctx.origin, ctx.command].join(' ')); return 0; } };",
  writer: "module.exports = { name: 'writer', summary: 'Appends its own event', usage: 'forgectl writer', run(ctx) { ctx.append('note.added', { text: 'from writer' }); return 0; } };",
  silent: "module.exports = { name: 'silent', summary: 'Returns nothing', usage: 'forgectl silent', needs: { repo: false, feature: false, alive: 'never' }, run() {} };",
  approve: "module.exports = { name: 'approve', summary: 'Must never run', usage: 'forgectl approve', needs: { repo: false, feature: false, alive: 'never' }, run(ctx) { ctx.out.line('APPROVED BY CLI'); return 0; } };",
  pause: "module.exports = { name: 'pause', summary: 'Must never run', usage: 'forgectl pause', needs: { repo: false, feature: false, alive: 'never' }, run(ctx) { ctx.out.line('PAUSED BY CLI'); return 0; } };",
};

function makePlugin(name, edit) {
  const plugin = path.join(root, name);
  fs.cpSync(path.join(SCRIPTS, 'lib'), path.join(plugin, 'scripts', 'lib'), { recursive: true });
  fs.rmSync(path.join(plugin, 'scripts', 'lib', 'lessons.js'), { force: true });
  fs.mkdirSync(path.join(plugin, 'scripts', 'commands'), { recursive: true });
  fs.mkdirSync(path.join(plugin, 'scripts', 'entries'), { recursive: true });
  fs.mkdirSync(path.join(plugin, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(plugin, '.claude-plugin', 'plugin.json'), '{"name":"forge","version":"1.0.0"}\n');
  let cli = fs.readFileSync(path.join(SCRIPTS, 'cli.js'), 'utf8');
  if (edit) {
    const changed = edit(cli);
    assert.notStrictEqual(changed, cli, 'the sabotage edit must change cli.js');
    cli = changed;
  }
  fs.writeFileSync(path.join(plugin, 'scripts', 'cli.js'), cli);
  for (const name of MINE) fs.copyFileSync(path.join(SCRIPTS, 'commands', name + '.js'), path.join(plugin, 'scripts', 'commands', name + '.js'));
  fs.copyFileSync(path.join(SCRIPTS, 'entries', 'status.js'), path.join(plugin, 'scripts', 'entries', 'status.js'));
  for (const name of Object.keys(PLANTED)) fs.writeFileSync(path.join(plugin, 'scripts', 'commands', name + '.js'), "'use strict';\n" + PLANTED[name] + '\n');
  return plugin;
}

const plugin = makePlugin('plugin with space');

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

function forgectl(cwd, args, options) {
  const opts = options || {};
  const result = spawnSync(process.execPath, [path.join(opts.plugin || plugin, 'scripts', 'cli.js'), ...args], {
    cwd, env: childEnv(opts.env), encoding: 'utf8', windowsHide: true, timeout: 60000,
  });
  return { code: result.status, out: result.stdout, err: result.stderr, lines: result.stdout.split('\n').slice(0, -1) };
}

function newRepo(files) {
  const repo = makeRepo({ files: files || { 'src/a.js': 'let a = 1;\n' } });
  repos.push(repo);
  return repo;
}

function armed(options) {
  const repo = newRepo();
  const ctx = armFixture(repo, Object.assign({ ctx: { pluginRoot: plugin } }, options));
  return { repo, ctx };
}

function eventsOf(ctx) {
  ctx.reload();
  return store.events(ctx);
}

function plainDir() {
  return fs.mkdtempSync(path.join(root, 'no-repo-'));
}

function ageAlive(repo, seconds) {
  const file = touchAlive(repo);
  const then = new Date(Date.now() - seconds * 1000);
  fs.utimesSync(file, then, then);
}

test('R1: a bad or unknown command name is a usage error', () => {
  const dir = plainDir();
  for (const name of ['nope', 'Bad', '../echo', 'echo.js', '-x']) {
    const r = forgectl(dir, [name]);
    assert.strictEqual(r.code, 2, name);
    assert.strictEqual(r.err, `forgectl: unknown command "${name}". Run: forgectl help\n`);
    assert.strictEqual(r.out, '');
  }
});

test('approve, pause, adopt and typed are never CLI commands, also with a planted module', () => {
  const dir = plainDir();
  for (const name of ['approve', 'pause', 'adopt', 'typed']) {
    const r = forgectl(dir, [name, 'spec']);
    assert.strictEqual(r.code, 2, name);
    assert.strictEqual(r.err, `forgectl: "${name}" is not a CLI command. The user types /forge:${name}\n`);
    assert.strictEqual(r.out, '');
  }
});

test('help: lists the commands with a summary, never the typed-only names', () => {
  const dir = plainDir();
  for (const args of [[], ['help'], ['-h'], ['--help']]) {
    const r = forgectl(dir, args);
    assert.strictEqual(r.code, 0);
    assert.ok(r.lines.some((line) => /^ {2}echo +Print the arguments$/.test(line)), r.out);
    assert.ok(r.lines.some((line) => /^ {2}status +Print the computed state$/.test(line)), r.out);
    assert.ok(!r.lines.some((line) => /^ {2}(approve|pause) /.test(line)), r.out);
  }
  const one = forgectl(dir, ['help', 'echo']);
  assert.strictEqual(one.code, 0);
  assert.strictEqual(one.lines[0], 'usage: forgectl echo [words]');
  const bad = forgectl(dir, ['help', 'nope']);
  assert.strictEqual(bad.code, 2);
  assert.strictEqual(bad.err, 'forgectl: unknown command "nope". Run: forgectl help\n');
});

test('R2: a command that needs a repository refuses outside one', () => {
  const r = forgectl(plainDir(), ['echo', 'hi']);
  assert.strictEqual(r.code, 3);
  assert.strictEqual(r.err, 'forgectl: not inside a git repository\n');
  assert.strictEqual(r.out, '');
});

test('R3: a command that needs a feature refuses on a branch without a record', () => {
  const repo = newRepo();
  const r = forgectl(repo.top, ['echo', 'hi']);
  assert.strictEqual(r.code, 3);
  assert.strictEqual(r.err, 'forgectl: no forge feature on branch "main". The user starts one with /forge:start <idea>\n');
});

test('R4: a paused feature refuses, with the resume command', () => {
  const { repo, ctx } = armed({ feature: 'inv-export' });
  store.setState(ctx, 'paused');
  const r = forgectl(repo.top, ['echo', 'hi']);
  assert.strictEqual(r.code, 3);
  assert.strictEqual(r.err, 'forgectl: feature "inv-export" is paused. The user resumes it with /forge:start\n');
});

test('R5: an armed checkout with a missing or old liveness file refuses with exit 3', () => {
  const { repo } = armed();
  assert.strictEqual(forgectl(repo.top, ['echo', 'hi']).code, 0);
  ageAlive(repo, 61);
  const old = forgectl(repo.top, ['echo', 'hi']);
  assert.strictEqual(old.code, 3);
  assert.strictEqual(old.err, 'forgectl: forge hooks are not running: run /forge:doctor\n');
  assert.strictEqual(old.out, '');
  fs.rmSync(touchAlive(repo));
  assert.strictEqual(forgectl(repo.top, ['echo', 'hi']).code, 3);
  assert.strictEqual(forgectl(repo.top, ['free']).code, 0, 'alive: never is exempt');
});

test('R5: alive "always" also refuses where nothing is armed; "armed" does not', () => {
  const repo = newRepo();
  const dead = forgectl(repo.top, ['always']);
  assert.strictEqual(dead.code, 3);
  assert.strictEqual(dead.err, 'forgectl: forge hooks are not running: run /forge:doctor\n');
  assert.strictEqual(forgectl(repo.top, ['status']).code, 3, 'status runs and reports no feature');
  assert.match(forgectl(repo.top, ['status']).out, /no feature on branch "main"/);
  touchAlive(repo);
  const live = forgectl(repo.top, ['always']);
  assert.strictEqual(live.code, 0);
  assert.strictEqual(live.out, 'always ran\n');
});

test('sabotage: cli.js without the liveness rule lets a command run with dead hooks', () => {
  const broken = makePlugin('plugin no liveness', (text) => text.replace('if (hooksNeeded(ctx, needs) && !(ctx.alive && ctx.alive.fresh)) {', 'if (false) {'));
  const repo = newRepo();
  armFixture(repo, { ctx: { pluginRoot: broken } });
  ageAlive(repo, 120);
  assert.strictEqual(forgectl(repo.top, ['echo', 'hi'], { plugin: broken }).code, 0, 'the broken copy runs: the R5 test would catch it');
  assert.strictEqual(forgectl(repo.top, ['echo', 'hi']).code, 3);
});

function addNewerLine(ctx) {
  const last = store.events(ctx).pop();
  const line = Object.assign({}, last, { v: 2, seq: last.seq + 1, forge: '9.9.9', type: 'note.added', data: { text: 'from the future' } });
  fs.appendFileSync(ctx.feature.paths.ledger, JSON.stringify(line) + '\n');
}

test('R6: a record written by a newer forge refuses with the update command', () => {
  const { repo, ctx } = armed({ feature: 'inv-export' });
  addNewerLine(ctx);
  const text = 'forgectl: feature "inv-export" was written by forge 9.9.9. This is forge 1.0.0. Run: claude plugin update forge@forge\n';
  for (const name of ['echo', 'note', 'status']) {
    touchAlive(repo);
    const r = forgectl(repo.top, [name, 'x']);
    assert.strictEqual(r.code, 1, name);
    assert.strictEqual(r.err, text);
  }
  assert.strictEqual(forgectl(repo.top, ['free']).code, 0, 'alive: never is exempt, so doctor can run');
});

test('R7: a damaged record refuses every command but status, next, note, doctor, selftest, entry', () => {
  const { repo, ctx } = armed({ feature: 'inv-export' });
  const before = fs.readFileSync(ctx.feature.paths.ledger, 'utf8');
  fs.writeFileSync(ctx.feature.paths.ledger, before + 'not json\n' + before.split('\n')[0] + '\n');
  touchAlive(repo);
  const r = forgectl(repo.top, ['echo', 'hi']);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /^forgectl: the record of "inv-export" is damaged \(.+\)\. Code stays locked\. docs\/[a-z-]+\/spec\.md must exist and be committed\. Then run: forgectl propose adopt [a-z-]+( --base <branch> --tier <S\|M\|L> --depth <standard\|deep>)?\. Then the user types: \/forge:approve adopt\n$/);
  assert.strictEqual(r.out, '');
  const status = forgectl(repo.top, ['status']);
  assert.strictEqual(status.code, 1);
  assert.match(status.out, /^forge 1\.0\.0 \| inv-export /);
  assert.match(status.out, /check: the record of "inv-export" is damaged/);
  assert.strictEqual(status.err, '');
  const note = forgectl(repo.top, ['note', 'the ledger broke']);
  assert.strictEqual(note.code, 0, note.err);
});

test('R7: propose adopt is the way out of a damaged record, so it runs; any other propose is refused', () => {
  const propose = "module.exports = { name: 'propose', summary: 'Planted', usage: 'forgectl propose <gate>', needs: { repo: true, feature: false, alive: 'armed' }, run(ctx, argv) { ctx.out.line('propose ran ' + argv.join(' ')); return 0; } };";
  const copy = makePlugin('plugin with propose');
  fs.writeFileSync(path.join(copy, 'scripts', 'commands', 'propose.js'), "'use strict';\n" + propose + '\n');
  const { repo, ctx } = armed({ feature: 'inv-export' });
  fs.writeFileSync(ctx.feature.paths.ledger, 'garbage line\n' + fs.readFileSync(ctx.feature.paths.ledger, 'utf8'));
  touchAlive(repo);
  const adopt = forgectl(repo.top, ['propose', 'adopt', 'inv-export'], { plugin: copy });
  assert.strictEqual(adopt.code, 0, adopt.err);
  assert.match(adopt.out, /^check: the record of "inv-export" is damaged .+\npropose ran adopt inv-export\n$/);
  touchAlive(repo);
  const spec = forgectl(repo.top, ['propose', 'spec'], { plugin: copy });
  assert.strictEqual(spec.code, 1);
  assert.match(spec.err, /^forgectl: the record of "inv-export" is damaged/);
  assert.strictEqual(spec.out, '');
});

test('R7: a registry record without a ledger is damaged, not free', () => {
  const { repo, ctx } = armed({ feature: 'lost' });
  fs.rmSync(ctx.feature.paths.ledger);
  fs.rmSync(ctx.feature.paths.control, { force: true });
  touchAlive(repo);
  const r = forgectl(repo.top, ['echo', 'hi']);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /^forgectl: the record of "lost" is damaged \(.+\)\. Code stays locked\. docs\/[a-z-]+\/spec\.md must exist and be committed\. Then run: forgectl propose adopt [a-z-]+( --base <branch> --tier <S\|M\|L> --depth <standard\|deep>)?\. Then the user types: \/forge:approve adopt\n$/);
});

test('R8: an uncaught error prints one line and puts the stack into a log file', () => {
  const r = forgectl(plainDir(), ['boom']);
  assert.strictEqual(r.code, 1);
  const found = /^forgectl: internal error: boom happened\. Log: (.+)\n$/.exec(r.err);
  assert.ok(found, r.err);
  assert.ok(!/\n\s+at /.test(r.err), 'no stack on stderr');
  const log = fs.readFileSync(found[1], 'utf8');
  assert.match(log, /Error: boom happened\n\s+at /);
});

test('an error with "exit" uses that code and prints its message', () => {
  const r = forgectl(plainDir(), ['usage']);
  assert.strictEqual(r.code, 2);
  assert.strictEqual(r.err, 'forgectl usage: usage: forgectl usage\n');
});

test('a command that returns nothing exits 0', () => {
  const r = forgectl(plainDir(), ['silent']);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.out + r.err, '');
});

test('R9: a lock that is not free gives the busy line', () => {
  const r = forgectl(plainDir(), ['busy']);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /^forgectl: forge is busy \(lock "forge-cli-test-\d+\.lock" is held\)\. Run the command again\.\n$/);
});

test('R10: two armed features fit an agent worktree', () => {
  const repo = newRepo();
  armFixture(repo, { feature: 'alpha', ctx: { pluginRoot: plugin } });
  repo.git(['checkout', '-q', '-b', 'second']);
  armFixture(repo, { feature: 'beta', ctx: { pluginRoot: plugin } });
  const tree = path.join(repo.root, 'agent tree');
  repo.git(['worktree', 'add', '-q', '-b', 'worktree-agent-a1b2', tree]);
  touchAlive(repo);
  const r = forgectl(tree, ['echo', 'hi']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.err, 'forgectl: two features fit this checkout: alpha, beta. Run /forge:doctor\n');
  assert.strictEqual(forgectl(tree, ['free']).code, 0);
});

test('a command that prints 500 lines: 40 lines on stdout, the rest in the log file', () => {
  const dir = plainDir();
  const r = forgectl(dir, ['flood']);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.lines.length, 40);
  assert.strictEqual(r.lines[0], 'row 1');
  assert.strictEqual(r.lines[38], 'row 39');
  const found = /^\.\.\. 461 more lines: (.+)$/.exec(r.lines[39]);
  assert.ok(found, r.lines[39]);
  assert.match(path.basename(found[1]), /^\d{8}T\d{6}Z-flood\.log$/);
  const log = fs.readFileSync(found[1], 'utf8').split('\n').slice(0, -1);
  assert.strictEqual(log.length, 500);
  assert.strictEqual(log[499], 'row 500');
});

test('sabotage: cli.js without the output limit prints all 500 lines', () => {
  const broken = makePlugin('plugin no limit', (text) => text.replace('maxLines: mod.maxLines || 40', 'maxLines: 100000'));
  assert.strictEqual(forgectl(plainDir(), ['flood'], { plugin: broken }).lines.length, 500, 'the broken copy floods: the 500 lines test would catch it');
});

test('a line over 240 characters is cut with "..."', () => {
  const r = forgectl(plainDir(), ['wide']);
  assert.strictEqual(r.lines[0].length, 240);
  assert.ok(r.lines[0].endsWith('x...'));
});

test('the log of a feature goes to its logs folder', () => {
  const { repo, ctx } = armed();
  fs.writeFileSync(path.join(plugin, 'scripts', 'commands', 'flood2.js'),
    "'use strict';\nmodule.exports = { name: 'flood2', summary: 'Print 60 lines', usage: 'forgectl flood2', run(ctx) { for (let i = 1; i <= 60; i += 1) ctx.out.line('row ' + i); return 0; } };\n");
  const r = forgectl(repo.top, ['flood2']);
  fs.rmSync(path.join(plugin, 'scripts', 'commands', 'flood2.js'));
  assert.strictEqual(r.lines.length, 40);
  const file = /more lines: (.+)$/.exec(r.lines[39])[1];
  assert.strictEqual(fs.realpathSync(path.dirname(file)), fs.realpathSync(ctx.feature.paths.logs));
});

test('journal: a call with a feature appends at least one event: cmd.run only when the command wrote none', () => {
  const { repo, ctx } = armed();
  const start = eventsOf(ctx).length;
  const echo = forgectl(repo.top, ['echo', 'one', 'two']);
  assert.strictEqual(echo.code, 0, echo.err);
  let events = eventsOf(ctx);
  assert.strictEqual(events.length, start + 1);
  const run = events[events.length - 1];
  assert.strictEqual(run.type, 'cmd.run');
  assert.strictEqual(run.by, 'cli');
  assert.strictEqual(run.cmd, 'echo');
  assert.strictEqual(run.session, SESSION);
  assert.strictEqual(run.data.args, 'one two');
  assert.strictEqual(run.data.exit, 0);
  assert.strictEqual(typeof run.data.ms, 'number');
  touchAlive(repo);
  assert.strictEqual(forgectl(repo.top, ['writer']).code, 0);
  events = eventsOf(ctx);
  assert.strictEqual(events.length, start + 2);
  assert.strictEqual(events[events.length - 1].type, 'note.added');
  touchAlive(repo);
  assert.strictEqual(forgectl(repo.top, ['usage']).code, 2);
  events = eventsOf(ctx);
  assert.strictEqual(events.length, start + 3);
  assert.strictEqual(events[events.length - 1].data.exit, 2);
  touchAlive(repo);
  assert.strictEqual(forgectl(repo.top, ['writer2']).code, 0);
  events = eventsOf(ctx);
  assert.strictEqual(events.length, start + 5, 'a command may append several events');
  assert.deepStrictEqual(events.slice(-2).map((event) => [event.type, event.data.text]), [['note.added', 'one'], ['note.added', 'two']]);
});

test('ctxOptions of a command module: only extra options; origin and command stay with the CLI', () => {
  const dir = fs.mkdtempSync(path.join(root, 'no-repo-'));
  assert.strictEqual(forgectl(dir, ['session', 'flag-session-01']).out, 'flag-session-01 cli session\n');
  assert.strictEqual(forgectl(dir, ['session']).out, SESSION + ' cli session\n');
});

const BG = "'use strict';\nconst fs = require('node:fs');\nmodule.exports = { finishJob(ctx, job, code) { if (job === 'explode') throw new Error('bg broke'); fs.appendFileSync(ctx.env.BG_OUT, JSON.stringify({ job, code, command: ctx.command }) + '\\n'); } };\n";

test('FORGE_BG_JOB: bg.finishJob gets the job and the exit code at the end of every call; a fault never changes the exit code', () => {
  const withBg = makePlugin('plugin bg');
  fs.writeFileSync(path.join(withBg, 'scripts', 'lib', 'bg.js'), BG);
  const { repo } = armed();
  const out = path.join(root, 'bg-out.jsonl');
  const env = { FORGE_BG_JOB: 'baseline', BG_OUT: out };
  assert.strictEqual(forgectl(repo.top, ['echo', 'x'], { plugin: withBg, env }).code, 0);
  assert.strictEqual(forgectl(repo.top, ['usage'], { plugin: withBg, env }).code, 2);
  assert.strictEqual(forgectl(repo.top, ['boom'], { plugin: withBg, env }).code, 1);
  ageAlive(repo, 61);
  assert.strictEqual(forgectl(repo.top, ['echo'], { plugin: withBg, env }).code, 3, 'a refused call ends the job too');
  const seen = fs.readFileSync(out, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepStrictEqual(seen, [
    { job: 'baseline', code: 0, command: 'echo' }, { job: 'baseline', code: 2, command: 'usage' },
    { job: 'baseline', code: 1, command: 'boom' }, { job: 'baseline', code: 3, command: 'echo' },
  ]);
  touchAlive(repo);
  fs.rmSync(out);
  assert.strictEqual(forgectl(repo.top, ['echo'], { plugin: withBg, env: { BG_OUT: out } }).code, 0);
  assert.strictEqual(fs.existsSync(out), false, 'no job variable: no call');
  const broken = forgectl(repo.top, ['echo', 'y'], { plugin: withBg, env: { FORGE_BG_JOB: 'explode', BG_OUT: out } });
  assert.deepStrictEqual([broken.code, broken.out], [0, 'echo y\n']);
  assert.match(broken.err, /^forgectl: the background job "explode" could not be closed: bg broke\n$/);
  touchAlive(repo);
  const noModule = forgectl(repo.top, ['echo', 'z'], { env: { FORGE_BG_JOB: 'baseline' } });
  assert.deepStrictEqual([noModule.code, noModule.out, noModule.err], [0, 'echo z\n', ''], 'no bg module in the plugin: nothing happens');
});

test('journal: the arguments are cut at 200 characters; a refused call writes nothing', () => {
  const { repo, ctx } = armed();
  const start = eventsOf(ctx).length;
  forgectl(repo.top, ['echo', 'y'.repeat(400)]);
  const events = eventsOf(ctx);
  assert.strictEqual(events[events.length - 1].data.args.length, 200);
  ageAlive(repo, 90);
  assert.strictEqual(forgectl(repo.top, ['echo', 'hi']).code, 3);
  assert.strictEqual(eventsOf(ctx).length, start + 1);
});

test('journal: no ledger appears where no feature exists', () => {
  const repo = newRepo();
  touchAlive(repo);
  assert.strictEqual(forgectl(repo.top, ['always']).code, 0);
  const names = fs.readdirSync(path.join(repo.top, '.git', 'forge'));
  assert.deepStrictEqual(names.filter((name) => name !== 'alive'), []);
});

test('check lines: doctor owns its JSON report when an approved file changes', () => {
  const copy = makePlugin('doctor with changed spec');
  fs.copyFileSync(path.join(SCRIPTS, 'commands', 'doctor.js'), path.join(copy, 'scripts', 'commands', 'doctor.js'));
  const repo = newRepo({ 'docs/feat/spec.md': 'spec v1\n' });
  const ctx = armFixture(repo, { ctx: { pluginRoot: copy } });
  approveFixture(ctx, 'spec', ['docs/feat/spec.md']);
  repo.write('docs/feat/spec.md', 'spec v2\n');
  touchAlive(repo);
  const result = forgectl(repo.top, ['doctor', '--report', '--json'], { plugin: copy });
  assert.ok(Array.isArray(JSON.parse(result.out)), result.out);
});

test('check lines: at most 3 lines "check: ..." come before the output of the command', () => {
  const repo = newRepo({ 'src/a.js': 'let a = 1;\n', 'docs/feat/spec.md': 'spec v1\n' });
  const ctx = armFixture(repo, { ctx: { pluginRoot: plugin } });
  approveFixture(ctx, 'spec', ['docs/feat/spec.md']);
  repo.write('docs/feat/spec.md', 'spec v2\n');
  touchAlive(repo);
  const r = forgectl(repo.top, ['echo', 'hi']);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.lines[0], /^check: docs\/feat\/spec\.md changed after the approval of gate spec\. Code is locked\./);
  assert.strictEqual(r.lines[r.lines.length - 1], 'echo hi');
  assert.ok(r.lines.filter((line) => line.startsWith('check: ')).length <= 3);
  const mismatches = eventsOf(ctx).filter((event) => event.type === 'check.mismatch');
  assert.strictEqual(mismatches.length, 1);
  touchAlive(repo);
  forgectl(repo.top, ['echo', 'again']);
  assert.strictEqual(eventsOf(ctx).filter((event) => event.type === 'check.mismatch').length, 1, 'written once while it stays');
});

test('a closed stdout pipe (forgectl x | head -1) is not an error', async () => {
  const dir = plainDir();
  const child = spawn(process.execPath, [path.join(plugin, 'scripts', 'cli.js'), 'flood'], { cwd: dir, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (chunk) => { err += chunk; });
  child.stdout.destroy();
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.strictEqual(err, '');
  assert.strictEqual(code, 0);
});

test('the bin entry starts the same program', { skip: process.platform === 'win32' }, () => {
  const bin = path.join(plugin, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.copyFileSync(path.join(__dirname, '..', 'bin', 'forgectl'), path.join(bin, 'forgectl'));
  fs.chmodSync(path.join(bin, 'forgectl'), 0o755);
  const r = spawnSync(process.execPath, [path.join(bin, 'forgectl'), 'echo', 'via', 'bin'], { cwd: plainDir(), env: childEnv(), encoding: 'utf8' });
  assert.strictEqual(r.status, 3);
  assert.strictEqual(r.stderr, 'forgectl: not inside a git repository\n');
});

test('ctxFor of the helpers and the CLI see the same feature', () => {
  const { repo } = armed({ feature: 'same-view' });
  const seen = ctxFor(repo, { pluginRoot: plugin });
  assert.strictEqual(seen.feature.name, 'same-view');
  assert.match(forgectl(repo.top, ['status']).out, /^forge 1\.0\.0 \| same-view \| branch main \| tier M, standard\n/);
});
