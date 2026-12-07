'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeWorld } = require('./fixtures/06-parallel/world');
const { armFixture } = require('./helpers/store');
const gitdir = require('../scripts/lib/gitdir');
const store = require('../scripts/lib/store');
const wtmark = require('../scripts/lib/wtmark');
const wt = require('../scripts/commands/wt');

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const CLI = path.join(SCRIPTS, 'cli.js');
const BRANCH = 'forge/feat/wt-aa4a1923';
const STOP = ' Stop and report BLOCKED.';
const PROGRAM_STUB = [
  "'use strict';",
  "const ITEMS = [{ id: 'F-01', slug: 'pay-refunds' }, { id: 'F-02', slug: 'pay-export' }, { id: 'F-03', slug: 'pay-linked' }];",
  'module.exports = {',
  '  parseRoadmap() { return { items: ITEMS }; },',
  "  parallelSets() { return [['F-01', 'F-02']]; },",
  '};',
  '',
].join('\n');

function childEnv(w) {
  const env = {};
  for (const key of Object.keys(process.env)) {
    if (!/^(GIT_|CLAUDE_|FORGE_)/i.test(key)) env[key] = process.env[key];
  }
  const tmp = path.join(w.repo.root, 'tmp');
  fs.mkdirSync(tmp, { recursive: true });
  return Object.assign(env, w.env, {
    TMPDIR: tmp, TEMP: tmp, TMP: tmp, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  });
}

function forgectl(w, cwd, args, cli) {
  const result = spawnSync(process.execPath, [cli || CLI, ...args], { cwd, env: childEnv(w), encoding: 'utf8', windowsHide: true, timeout: 60000 });
  const all = result.stdout.split(/\r?\n/).filter(Boolean);
  const isCheck = (line) => line.startsWith('check: ');
  return { code: result.status, lines: all.filter((line) => !isCheck(line)), checks: all.filter(isCheck), err: result.stderr.trim() };
}

async function exitOf(ctx, argv) {
  try {
    return { code: await wt.run(ctx, argv), message: null };
  } catch (err) {
    if (!Number.isInteger(err.exit)) throw err;
    return { code: err.exit, message: err.message };
  }
}

function write(dir, rel, text) {
  const file = path.join(dir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function pluginWithProgram(w) {
  const plugin = path.join(w.repo.root, 'plugin copy');
  fs.cpSync(path.join(SCRIPTS, 'lib'), path.join(plugin, 'scripts', 'lib'), { recursive: true });
  fs.copyFileSync(CLI, path.join(plugin, 'scripts', 'cli.js'));
  write(plugin, 'scripts/commands/wt.js', fs.readFileSync(path.join(SCRIPTS, 'commands', 'wt.js'), 'utf8'));
  write(plugin, 'scripts/lib/program.js', PROGRAM_STUB);
  write(plugin, '.claude-plugin/plugin.json', '{"name":"forge","version":"1.0.0"}\n');
  return path.join(plugin, 'scripts', 'cli.js');
}

test('wt: the module has the command shape and skips the feature check of the CLI', () => {
  assert.deepStrictEqual([wt.name, typeof wt.run, typeof wt.summary, wt.usage.includes('wt sync <sha>')], ['wt', 'function', 'string', true]);
  assert.deepStrictEqual(wt.needs, { feature: false, alive: 'never' });
});

test('wt: usage errors exit 2', async (t) => {
  const w = makeWorld(t);
  for (const argv of [[], ['nope'], ['sync'], ['sync', 'a', 'b'], ['sync', '--x'], ['check', '--fast'], ['check', '--final', '--final'], ['add'], ['add', 'a', 'b']]) {
    const result = await exitOf(w.ctxAt(w.dir), argv);
    assert.strictEqual(result.code, 2, argv.join(' '));
    assert.ok(result.message.startsWith('wt: usage: forgectl wt'), argv.join(' '));
  }
  const cli = forgectl(w, w.dir, ['wt']);
  assert.deepStrictEqual([cli.code, cli.lines, cli.err], [2, [], 'wt: usage: ' + wt.usage]);
});

test('wt sync: the CLI prints the lines of the spec; a second call prints the same lines', (t) => {
  const w = makeWorld(t);
  w.touch();
  const first = forgectl(w, w.dir, ['wt', 'sync', w.base]);
  assert.strictEqual(first.err, '');
  assert.deepStrictEqual([first.code, first.lines], [0, [
    `wt sync: ok. This worktree is now on ${BRANCH} at ${w.base.slice(0, 7)}`,
    `was: worktree-${w.agent} at ${w.old.slice(0, 7)} (the base Claude Code chose)`,
    'next: read your brief',
  ]]);
  assert.strictEqual(w.git(w.dir, ['rev-parse', 'HEAD']), w.base);
  w.touch();
  const second = forgectl(w, w.dir, ['wt', 'sync', w.base]);
  assert.deepStrictEqual([second.code, second.lines], [0, first.lines]);
  const types = store.events(w.ctxAt(w.dir), {}).map((event) => event.type);
  assert.strictEqual(types.filter((type) => type === 'wt.synced').length, 1);
  assert.strictEqual(types[types.length - 1], 'cmd.run');
});

test('wt sync: the copied line names the local-setup files', () => {
  const lines = wt.syncLines({ branch: BRANCH, base: 'c1349cfa0000', agentBranch: 'worktree-agent-aa', agentHead: 'fd9260f0000', copied: ['.env', 'src/a b.json'] });
  assert.deepStrictEqual(lines, [
    `wt sync: ok. This worktree is now on ${BRANCH} at c1349cf`,
    'was: worktree-agent-aa at fd9260f (the base Claude Code chose)',
    'copied: .env, src/a b.json',
    'next: read your brief',
  ]);
});

test('wt sync: refusals exit 1, end with the stop sentence and switch nothing', (t) => {
  const w = makeWorld(t);
  w.touch();
  const inMain = forgectl(w, w.repo.top, ['wt', 'sync', w.base]);
  assert.deepStrictEqual([inMain.code, inMain.lines, inMain.err],
    [1, [], 'refused: not an agent worktree: wt sync runs only inside <repo>/.claude/worktrees/*.' + STOP]);
  assert.strictEqual(w.git(w.repo.top, ['rev-parse', '--abbrev-ref', 'HEAD']), 'feature/feat');
  const bad = forgectl(w, w.dir, ['wt', 'sync', w.old]);
  assert.deepStrictEqual([bad.code, bad.err],
    [1, `refused: commit ${w.old.slice(0, 7)} is not a base that forge gave out (no open wave and no brief has it).` + STOP]);
  write(w.dir, 'x.txt', 'x\n');
  const dirty = forgectl(w, w.dir, ['wt', 'sync', w.base]);
  assert.deepStrictEqual([dirty.code, dirty.err], [1, 'refused: this worktree has changes: wt sync must be your first command.' + STOP]);
  assert.strictEqual(w.git(w.dir, ['rev-parse', 'HEAD']), w.old);
  assert.strictEqual(wtmark.readMark(gitdir.findRepo(w.dir)), null);
});

test('wt: exit 3 when the hooks are not alive; a damaged or newer record blocks', async (t) => {
  const w = makeWorld(t);
  fs.rmSync(path.join(w.main.controlRoot, 'alive'), { force: true });
  const cold = forgectl(w, w.dir, ['wt', 'sync', w.base]);
  assert.deepStrictEqual([cold.code, cold.err], [3, 'forgectl: forge hooks are not running: run /forge:doctor']);
  assert.strictEqual(w.git(w.dir, ['rev-parse', 'HEAD']), w.old);
  w.touch();
  const ctx = w.ctxAt(w.dir);
  ctx.check = [{ code: 'K02', level: 'block', line: 'the record is damaged' }];
  assert.deepStrictEqual(await exitOf(ctx, ['sync', w.base]), { code: 1, message: 'forgectl: the record is damaged' });
  ctx.check = [{ code: 'K02', level: 'warn', line: 'only a warning' }];
  assert.strictEqual((await exitOf(ctx, ['sync', w.base])).code, 0);
});

test('wt: a paused feature and a repo without a feature are refused', async (t) => {
  const w = makeWorld(t, { agent: null });
  const free = path.join(w.repo.root, 'free tree');
  w.repo.git(['worktree', 'add', '-q', '-b', 'free', free, w.old]);
  assert.deepStrictEqual(await exitOf(w.ctxAt(free), ['check']), { code: 1, message: 'refused: this worktree is not synced: run forgectl wt sync <sha> first' });
  assert.strictEqual((await exitOf(w.ctxAt(free), ['add', 'F-01'])).code, 3);
  const ctx = w.ctxAt(w.repo.top);
  ctx.feature.control.state = 'paused';
  const paused = await exitOf(ctx, ['check']);
  assert.deepStrictEqual([paused.code, paused.message], [3, 'forgectl: feature "feat" is paused. The user resumes it with /forge:start']);
});

test('wt: with two armed features sync picks by the commit and check is refused before the sync', (t) => {
  const w = makeWorld(t, { feature: 'one' });
  w.repo.git(['switch', '-q', '-c', 'feature/two', w.old]);
  w.repo.write('two.txt', '2\n');
  const baseTwo = w.repo.commit('two work');
  const two = armFixture(w.repo, { feature: 'two', ctx: { env: w.env } });
  store.append(two, 'brief.written', { id: 'b1', role: 'builder', agent: 'forge:builder', lines: 1, hash: 'sha256:00', base: baseTwo });
  w.repo.git(['switch', '-q', 'feature/one']);
  w.touch();
  const check = forgectl(w, w.dir, ['wt', 'check']);
  assert.strictEqual(check.code, 1);
  assert.match(check.err, /^forgectl: two features fit this checkout: (one, two|two, one)\. Run \/forge:doctor$/);
  const none = forgectl(w, w.dir, ['wt', 'sync', w.old]);
  assert.deepStrictEqual([none.code, none.err],
    [1, `refused: two forge features are open in this repository and ${w.old.slice(0, 7)} fits none or both.` + STOP]);
  const ok = forgectl(w, w.dir, ['wt', 'sync', baseTwo]);
  assert.deepStrictEqual([ok.code, ok.lines[0]], [0, `wt sync: ok. This worktree is now on forge/two/wt-aa4a1923 at ${baseTwo.slice(0, 7)}`]);
});

test('wt check: refusals, a red scope, an accepted extra and the final check through the CLI', (t) => {
  const w = makeWorld(t);
  w.approvePlan();
  w.touch();
  const unsynced = forgectl(w, w.dir, ['wt', 'check']);
  assert.deepStrictEqual([unsynced.code, unsynced.err], [1, 'refused: this worktree is not synced: run forgectl wt sync <sha> first']);
  const inMain = forgectl(w, w.repo.top, ['wt', 'check']);
  assert.deepStrictEqual([inMain.code, inMain.err], [1, 'refused: this worktree is not synced: run forgectl wt sync <sha> first']);
  assert.strictEqual(forgectl(w, w.dir, ['wt', 'sync', w.base]).code, 0);
  const noTask = forgectl(w, w.dir, ['wt', 'check']);
  assert.deepStrictEqual([noTask.code, noTask.err], [1, 'refused: no task was started in this worktree: run forgectl task start <T> first']);

  store.append(w.ctxAt(w.dir), 'task.started', { task: 'T-001', milestone: 1, checkout: '.claude/worktrees/' + w.agent, tests: {} });
  write(w.dir, 'src/rules/new.txt', 'n\n');
  write(w.dir, 'src/shared/Money.txt', 'm\n');
  write(w.dir, 'docs/feat/plan.md', 'changed\n');
  w.touch();
  const red = forgectl(w, w.dir, ['wt', 'check']);
  assert.deepStrictEqual([red.code, red.lines], [1, [
    'wt check T-001: RED',
    '  out of scope: docs/feat/plan.md (docs)',
    '  Restore these files, or stop and report NEEDS_CONTEXT with the reason.',
  ]]);

  fs.rmSync(path.join(w.dir, 'docs'), { recursive: true });
  const ok = forgectl(w, w.dir, ['wt', 'check']);
  assert.deepStrictEqual([ok.code, ok.lines], [0, ['wt check T-001: ok. 1 file in scope, 1 extra (src/shared/Money.txt)']]);

  const early = forgectl(w, w.dir, ['wt', 'check', '--final']);
  assert.deepStrictEqual([early.code, early.lines], [1, [
    'wt check T-001: RED',
    '  the tree is not clean: commit your work with explicit paths (git add <path> ...), or restore the rest.',
    '  no commit over the base: commit your work first.',
    '  no green record of T-001 for this tree: run forgectl task green T-001',
  ]]);
  assert.strictEqual(store.lastEvent(w.ctxAt(w.dir), 'wt.rejected').data.task, 'T-001');

  w.git(w.dir, ['add', 'src/rules/new.txt', 'src/shared/Money.txt']);
  w.git(w.dir, ['commit', '-q', '-m', 'T-001 rules']);
  const ctx = w.ctxAt(w.dir);
  store.append(ctx, 'task.green', { task: 'T-001', verdict: 'pass', ok: true, tree: ctx.live.tree() });
  w.touch();
  const final = forgectl(w, w.dir, ['wt', 'check', '--final']);
  assert.strictEqual(final.err, '');
  assert.deepStrictEqual([final.code, final.lines], [0, ['wt check T-001: ok (final). 1 file in scope, 1 extra (src/shared/Money.txt)']]);
  const ready = store.lastEvent(w.ctxAt(w.dir), 'wt.ready');
  assert.deepStrictEqual([ready.data.task, ready.data.branch, ready.data.files, ready.data.extra], ['T-001', BRANCH, 1, ['src/shared/Money.txt']]);
});

test('wt check: long lists are cut', () => {
  const many = Array.from({ length: 11 }, (unused, i) => ({ path: `docs/f/${i}.md`, why: 'docs' }));
  const lines = wt.checkLines({ ok: false, task: 'T-1', files: 0, extra: [], outOfScope: many, final: false });
  assert.strictEqual(lines.length, 3);
  assert.ok(lines[1].endsWith('docs/f/7.md (docs), ... 3 more'));
  assert.ok(lines.every((line) => line.length < 400));
});

test('wt add: refused for a feature that is no program, in a linked worktree and without a readable roadmap', async (t) => {
  const w = makeWorld(t);
  const plain = await exitOf(w.ctxAt(w.repo.top), ['add', 'F-01']);
  assert.deepStrictEqual(plain, { code: 1, message: 'refused: only a program (tier L) has parallel features' });
  wt.run(w.ctxAt(w.dir), ['sync', w.base]);
  assert.deepStrictEqual(await exitOf(w.ctxAt(w.dir), ['add', 'F-01']), { code: 1, message: 'refused: run this in the main checkout' });

  const p = makeWorld(t, { feature: 'shop', tier: 'L', kind: 'program', agent: null, brief: false });
  const noRoadmap = await exitOf(p.ctxAt(p.repo.top), ['add', 'F-01']);
  assert.deepStrictEqual(noRoadmap, { code: 1, message: 'refused: the roadmap of the program "shop" cannot be read' });
});

test('wt add: with a program module the CLI creates the checkout and prints the three lines', (t) => {
  const w = makeWorld(t, { feature: 'shop', tier: 'L', kind: 'program', agent: null, brief: false });
  w.repo.write('docs/shop/roadmap.md', '# roadmap\n');
  w.touch();
  const cli = pluginWithProgram(w);
  const target = path.join(w.repo.root, 'repo-pay-refunds');
  const made = forgectl(w, w.repo.top, ['wt', 'add', 'F-01'], cli);
  assert.strictEqual(made.err, '');
  assert.deepStrictEqual([made.code, made.lines], [0, [
    `checkout ready: ${target} (branch feature/pay-refunds, slot 1)`,
    'Open a new Claude Code session in that folder and type: /forge:start pay-refunds',
    `Stack of slot 1: its own Compose project (the name ends with -${require('../scripts/lib/launcher').instanceSuffix(target)}). Start it there with ./dev up --isolated: it takes free ports.`,
  ]]);
  assert.strictEqual(w.git(target, ['rev-parse', '--abbrev-ref', 'HEAD']), 'feature/pay-refunds');
  w.touch();
  const again = forgectl(w, w.repo.top, ['wt', 'add', 'F-01'], cli);
  assert.deepStrictEqual([again.code, again.err], [1, `refused: folder ${target} exists`]);
  const linked = forgectl(w, w.repo.top, ['wt', 'add', 'pay-linked'], cli);
  assert.deepStrictEqual([linked.code, linked.err],
    [1, 'refused: F-03 cannot run next to F-01: the roadmap links them (dependency or shared hot area)']);
  assert.strictEqual(store.lastEvent(w.ctxAt(w.repo.top), 'wt.added').data.slot, 1);
});
