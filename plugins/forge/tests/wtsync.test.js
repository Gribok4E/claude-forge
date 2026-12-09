'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeWorld, waveStub, plandocStub } = require('./fixtures/06-parallel/world');
const created = require('../scripts/lib/created');
const gitdir = require('../scripts/lib/gitdir');
const store = require('../scripts/lib/store');
const wtmark = require('../scripts/lib/wtmark');
const wtsync = require('../scripts/lib/wtsync');

const BRANCH = 'forge/feat/wt-aa4a1923';

function codeOf(fn) {
  try {
    fn();
  } catch (err) {
    return { code: err.code, message: err.message };
  }
  return { code: null, message: null };
}

function synced(t, options) {
  const w = makeWorld(t, options);
  wtsync.sync(w.ctxAt(w.dir), w.base);
  return w;
}

function startTask(w, task, tests) {
  store.append(w.ctxAt(w.dir), 'task.started', { task, milestone: 1, checkout: '.claude/worktrees/' + w.agent, tests: tests || {} });
}

function wave(extra) {
  return waveStub(Object.assign({
    id: 'w1', state: 'open', hot: ['**/Program.cs'], protected: ['.husky/**'],
    tasks: [
      { task: 'T-001', files: ['src/rules/**', 'tests/rules/**'], held: ['tests/acc/Refund_AC_001.txt'] },
      { task: 'T-002', files: ['src/client/**'], held: [] },
    ],
  }, extra));
}

function write(dir, rel, text) {
  const file = path.join(dir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function commitAll(w, message) {
  w.git(w.dir, ['add', '-A']);
  w.git(w.dir, ['commit', '-q', '-m', message]);
  return w.git(w.dir, ['rev-parse', 'HEAD']);
}

test('wtsync: sync in a linked worktree on a wrong base moves it to the sha, writes the mark, registers the child branch', (t) => {
  const w = makeWorld(t);
  assert.strictEqual(w.git(w.dir, ['rev-parse', 'HEAD']), w.old);
  const ctx = w.ctxAt(w.dir);
  assert.strictEqual(ctx.lookup.via, 'agent-worktree');
  const result = wtsync.sync(ctx, w.base);
  assert.deepStrictEqual(
    [result.branch, result.agentBranch, result.agentHead, result.base, result.worktreeRel, result.already],
    [BRANCH, 'worktree-' + w.agent, w.old, w.base, '.claude/worktrees/' + w.agent, false]);
  assert.strictEqual(w.git(w.dir, ['rev-parse', 'HEAD']), w.base);
  assert.strictEqual(w.git(w.dir, ['rev-parse', '--abbrev-ref', 'HEAD']), BRANCH);
  assert.ok(fs.existsSync(path.join(w.dir, 'src', 'client', 'b.txt')));
  const mark = wtmark.readMark(gitdir.findRepo(w.dir));
  assert.deepStrictEqual([mark.feature, mark.base, mark.branch, mark.agentBranch, mark.task], ['feat', w.base, BRANCH, 'worktree-' + w.agent, null]);
  const record = store.registry.read(ctx.controlRoot).branches[BRANCH];
  assert.deepStrictEqual([record.feature, record.kind, record.parent], ['feat', 'child', 'feature/feat']);
  const after = w.ctxAt(w.dir);
  assert.deepStrictEqual([after.lookup.via, after.lookup.feature, after.branch], ['branch', 'feat', BRANCH]);
  const event = store.lastEvent(after, 'wt.synced');
  assert.deepStrictEqual(event.data, { branch: BRANCH, agentBranch: 'worktree-' + w.agent, base: w.base, worktreeRel: '.claude/worktrees/' + w.agent });
  const refs = created.list(after, { feature: 'feat' }).map((entry) => `${entry.kind}:${path.basename(entry.ref)}`);
  assert.deepStrictEqual(refs.sort(), ['branch:wt-aa4a1923', 'branch:worktree-' + w.agent, 'worktree:' + w.agent].sort());
  assert.strictEqual(w.git(w.repo.top, ['rev-parse', '--abbrev-ref', 'HEAD']), 'feature/feat');
  assert.strictEqual(w.git(w.repo.top, ['status', '--porcelain']), '');
});

test('wtsync: a short sha and a folder name without "agent-" work; the id keeps only a-z, 0-9 and "-"', (t) => {
  const w = makeWorld(t, { agent: null });
  const dir = path.join(w.repo.top, '.claude', 'worktrees', 'My_Tree.1');
  w.repo.git(['worktree', 'add', '-q', '-b', 'worktree-agent-x1', dir, w.old]);
  const result = wtsync.sync(w.ctxAt(dir), w.base.slice(0, 10).toUpperCase());
  assert.strictEqual(result.branch, 'forge/feat/wt-my-tree-1');
  assert.strictEqual(result.base, w.base);
});

test('wtsync: refuses the main checkout, a dirty worktree, another sha, a sha that no wave and no brief recorded', (t) => {
  const w = makeWorld(t);
  const inMain = codeOf(() => wtsync.sync(w.ctxAt(w.repo.top), w.base));
  assert.strictEqual(inMain.code, 'EWT_NOT_AGENT');
  assert.strictEqual(inMain.message, 'refused: not an agent worktree: wt sync runs only inside <repo>/.claude/worktrees/*. Stop and report BLOCKED.');
  assert.strictEqual(w.git(w.repo.top, ['rev-parse', '--abbrev-ref', 'HEAD']), 'feature/feat');

  const side = path.join(w.repo.root, 'side');
  w.repo.git(['worktree', 'add', '-q', '-b', 'worktree-agent-side', side, w.old]);
  assert.strictEqual(codeOf(() => wtsync.sync(w.ctxAt(side), w.base)).code, 'EWT_NOT_AGENT');

  write(w.dir, 'new.txt', 'x\n');
  const dirty = codeOf(() => wtsync.sync(w.ctxAt(w.dir), w.base));
  assert.deepStrictEqual([dirty.code, dirty.message], ['EWT_DIRTY', 'refused: this worktree has changes: wt sync must be your first command. Stop and report BLOCKED.']);
  fs.rmSync(path.join(w.dir, 'new.txt'));

  const notGiven = codeOf(() => wtsync.sync(w.ctxAt(w.dir), w.old));
  assert.strictEqual(notGiven.code, 'EWT_BAD_SHA');
  assert.strictEqual(notGiven.message,
    `refused: commit ${w.old.slice(0, 7)} is not a base that forge gave out (no open wave and no brief has it). Stop and report BLOCKED.`);

  const missing = codeOf(() => wtsync.sync(w.ctxAt(w.dir), 'deadbeefdeadbeef'));
  assert.deepStrictEqual([missing.code, missing.message], ['EWT_NO_SHA', 'refused: commit deadbee is not in this repository. Stop and report BLOCKED.']);
  assert.strictEqual(codeOf(() => wtsync.sync(w.ctxAt(w.dir), 'HEAD; rm -rf x')).code, 'EWT_NO_SHA');
  assert.strictEqual(codeOf(() => wtsync.sync(w.ctxAt(w.dir), undefined)).code, 'EWT_NO_SHA');
  assert.strictEqual(w.git(w.dir, ['rev-parse', 'HEAD']), w.old);
  assert.strictEqual(wtmark.readMark(gitdir.findRepo(w.dir)), null);

  wtsync.sync(w.ctxAt(w.dir), w.base);
  const other = codeOf(() => wtsync.sync(w.ctxAt(w.dir), w.old));
  assert.deepStrictEqual([other.code, other.message],
    ['EWT_OTHER_SHA', `refused: this worktree is already synced to ${w.base.slice(0, 7)}, not to ${w.old.slice(0, 7)}. Stop and report BLOCKED.`]);
});

test('wtsync: a commit that is given out but is not on the feature branch is refused', (t) => {
  const w = makeWorld(t);
  w.repo.git(['switch', '-q', '-c', 'elsewhere', w.old]);
  w.repo.write('z.txt', 'z\n');
  const stray = w.repo.commit('stray');
  w.repo.git(['switch', '-q', 'feature/feat']);
  store.append(w.main, 'brief.written', { id: 'b2', role: 'builder', agent: 'forge:builder', lines: 1, hash: 'sha256:00', base: stray });
  assert.strictEqual(codeOf(() => wtsync.sync(w.ctxAt(w.dir), stray)).code, 'EWT_BAD_SHA');
});

test('wtsync: the base of an open wave is accepted; the base of a merged wave is not', (t) => {
  const w = makeWorld(t, { brief: false });
  assert.strictEqual(codeOf(() => wtsync.sync(w.ctxAt(w.dir), w.base)).code, 'EWT_BAD_SHA');
  store.append(w.main, 'wave.started', { wave: 'w1', milestone: 1, base: w.base, mainTree: 'x', tasks: ['T-001'] });
  store.append(w.main, 'wave.merged', { wave: 'w1', result: 'ok', merged: ['T-001'] });
  assert.strictEqual(codeOf(() => wtsync.sync(w.ctxAt(w.dir), w.base)).code, 'EWT_BAD_SHA');
  store.append(w.main, 'wave.started', { wave: 'w2', milestone: 1, base: w.base, mainTree: 'x', tasks: ['T-002'] });
  assert.strictEqual(wtsync.sync(w.ctxAt(w.dir), w.base).already, false);
});

test('wtsync: second sync with the same sha is a no-op', (t) => {
  const w = makeWorld(t);
  const first = wtsync.sync(w.ctxAt(w.dir), w.base);
  write(w.dir, 'src/rules/new.txt', 'work\n');
  const before = store.events(w.ctxAt(w.dir), {}).length;
  const second = wtsync.sync(w.ctxAt(w.dir), w.base);
  assert.strictEqual(second.already, true);
  assert.deepStrictEqual(Object.assign({}, second, { already: false }), first);
  assert.strictEqual(store.events(w.ctxAt(w.dir), {}).length, before);
  assert.ok(fs.existsSync(path.join(w.dir, 'src', 'rules', 'new.txt')));
});

test('wtsync: two armed features: the commit picks the feature; a commit that fits none or both is refused', (t) => {
  const w = makeWorld(t, { feature: 'one' });
  w.repo.git(['switch', '-q', '-c', 'feature/two', w.old]);
  w.repo.write('two.txt', '2\n');
  const baseTwo = w.repo.commit('two work');
  const two = require('./helpers/store').armFixture(w.repo, { feature: 'two', ctx: { env: w.env } });
  store.append(two, 'brief.written', { id: 'b1', role: 'builder', agent: 'forge:builder', lines: 1, hash: 'sha256:00', base: baseTwo });
  w.repo.git(['switch', '-q', 'feature/one']);
  const ctx = w.ctxAt(w.dir);
  assert.strictEqual(ctx.lookup.ambiguous, true);
  const none = codeOf(() => wtsync.sync(ctx, w.old));
  assert.deepStrictEqual([none.code, none.message],
    ['EWT_AMBIGUOUS', `refused: two forge features are open in this repository and ${w.old.slice(0, 7)} fits none or both. Stop and report BLOCKED.`]);
  const result = wtsync.sync(w.ctxAt(w.dir), baseTwo);
  assert.strictEqual(result.branch, 'forge/two/wt-aa4a1923');
  assert.strictEqual(wtmark.readMark(gitdir.findRepo(w.dir)).feature, 'two');
  assert.strictEqual(w.ctxAt(w.dir).lookup.feature, 'two');
  assert.strictEqual(store.lastEvent(two, 'wt.synced').data.base, baseTwo);
  assert.strictEqual(store.lastEvent(w.main, 'wt.synced'), null);
});

test('wtsync: prepareCheckout copies only local-setup files that exist; prints names only', (t) => {
  const w = makeWorld(t);
  write(w.repo.top, '.env', 'SECRET_VALUE=1\n');
  write(w.repo.top, 'src/app/local.json', '{"k":"SECRET_VALUE"}\n');
  write(w.repo.top, 'cfg/a/one.txt', '1\n');
  write(w.dir, 'kept.txt', 'mine\n');
  write(w.repo.top, 'kept.txt', 'main\n');
  const outside = path.join(w.repo.root, 'outside.txt');
  fs.writeFileSync(outside, 'no\n');
  const list = ['.env', 'src/app/local.json', 'missing.txt', 'cfg', 'kept.txt', '../outside.txt', outside, '.git/config', '', null, '.env'];
  const result = wtsync.prepareCheckout(w.repo.top, w.dir, list);
  assert.deepStrictEqual(result, { copied: ['.env', 'src/app/local.json', 'cfg'] });
  assert.strictEqual(fs.readFileSync(path.join(w.dir, '.env'), 'utf8'), 'SECRET_VALUE=1\n');
  assert.strictEqual(fs.readFileSync(path.join(w.dir, 'cfg', 'a', 'one.txt'), 'utf8'), '1\n');
  assert.strictEqual(fs.readFileSync(path.join(w.dir, 'kept.txt'), 'utf8'), 'mine\n');
  assert.ok(!fs.existsSync(path.join(w.dir, 'missing.txt')));
  assert.ok(!JSON.stringify(result).includes('SECRET_VALUE'));
  assert.deepStrictEqual(wtsync.prepareCheckout(w.repo.top, w.dir, list), { copied: [] });
  assert.deepStrictEqual(wtsync.prepareCheckout(w.repo.top, w.dir, null), { copied: [] });
});

test('wtsync: sync copies the local-setup files of the approved contract and keeps the names in the mark', (t) => {
  const w = makeWorld(t);
  write(w.repo.top, '.env', 'A=1\n');
  const deps = { plandoc: plandocStub({ verify: { 'local-setup': ['.env', 'nope.txt'] } }) };
  const result = wtsync.sync(w.ctxAt(w.dir), w.base, { deps });
  assert.deepStrictEqual(result.copied, ['.env']);
  assert.deepStrictEqual(wtsync.sync(w.ctxAt(w.dir), w.base, { deps }).copied, ['.env']);
  assert.strictEqual(w.git(w.dir, ['status', '--porcelain']), '');
});

test('wtsync: sync makes the start folder of each "results" glob, so a test run in the worktree can write its report', (t) => {
  const w = makeWorld(t);
  const deps = { plandoc: plandocStub({ verify: { results: ['test-results/*.xml junit', '**/*.trx trx'] } }) };
  wtsync.sync(w.ctxAt(w.dir), w.base, { deps });
  assert.ok(fs.statSync(path.join(w.dir, 'test-results')).isDirectory());
  assert.strictEqual(w.git(w.dir, ['status', '--porcelain']), '');
});

test('wtsync: matchGlob follows the plan globs', () => {
  const yes = [['src/A/**', 'src/A/x/y.cs'], ['src/a/**', 'SRC/A/b.cs'], ['**/Program.cs', 'src/App/Program.cs'], ['**/Program.cs', 'Program.cs'],
    ['*.csproj', 'src/App/App.csproj'], ['package.json', 'web/package.json'], ['src/rules/', 'src/rules/a.txt'], ['.husky/**', '.husky/pre-commit'],
    ['tsconfig*.json', 'tsconfig.app.json'], ['src/*/a.txt', 'src/x/a.txt'], ['.github', '.github/workflows/x.yml']];
  const no = [['src/A/**', 'src/AB/x.cs'], ['src/*/a.txt', 'src/x/y/a.txt'], ['*.csproj', 'src/App/App.csproj.user'], ['', 'a'], [null, 'a'], ['src/a.txt', 'src/a_txt']];
  for (const [glob, rel] of yes) assert.strictEqual(wtsync.matchGlob(glob, rel), true, `${glob} ~ ${rel}`);
  for (const [glob, rel] of no) assert.strictEqual(wtsync.matchGlob(glob, rel), false, `${glob} !~ ${rel}`);
});

test('wtsync: check refuses a worktree without a mark and a worktree without a started task', (t) => {
  const w = makeWorld(t);
  assert.strictEqual(codeOf(() => wtsync.check(w.ctxAt(w.repo.top), {})).code, 'EWT_NO_MARK');
  const noMark = codeOf(() => wtsync.check(w.ctxAt(w.dir), {}));
  assert.deepStrictEqual([noMark.code, noMark.message], ['EWT_NO_MARK', 'refused: this worktree is not synced: run forgectl wt sync <sha> first']);
  wtsync.sync(w.ctxAt(w.dir), w.base);
  const noTask = codeOf(() => wtsync.check(w.ctxAt(w.dir), { deps: { wavestore: wave() } }));
  assert.deepStrictEqual([noTask.code, noTask.message], ['EWT_NO_TASK', 'refused: no task was started in this worktree: run forgectl task start <T> first']);
  store.append(w.main, 'task.started', { task: 'T-009', milestone: 1, checkout: '.' });
  assert.strictEqual(codeOf(() => wtsync.check(w.ctxAt(w.dir), { deps: { wavestore: wave() } })).code, 'EWT_NO_TASK');
});

test('wtsync: check finds a hot file, a docs file, a file of another task; accepts an extra', (t) => {
  const w = synced(t);
  startTask(w, 'T-001', { 'tests/held/Other_AC.txt': 'sha256:11' });
  const deps = { wavestore: wave() };
  write(w.dir, 'src/rules/new.txt', 'n\n');
  write(w.dir, 'tests/rules/t.txt', 't\n');
  write(w.dir, 'tests/acc/Refund_AC_001.txt', 'held by the wave\n');
  write(w.dir, 'tests/held/Other_AC.txt', 'held by the task\n');
  write(w.dir, 'src/shared/Money.txt', 'extra\n');
  commitAll(w, 'work');
  fs.appendFileSync(path.join(w.dir, 'src', 'rules', 'a.txt'), 'more\n');
  const clean = wtsync.check(w.ctxAt(w.dir), { deps });
  assert.deepStrictEqual([clean.ok, clean.task, clean.files, clean.extra, clean.outOfScope, clean.clean, clean.commits],
    [true, 'T-001', 5, ['src/shared/Money.txt'], [], false, 1]);
  assert.strictEqual(wtmark.readMark(gitdir.findRepo(w.dir)).task, 'T-001');
  assert.strictEqual(store.lastEvent(w.ctxAt(w.dir), 'wt.ready'), null);

  write(w.dir, 'src/App/Program.cs', 'hot\n');
  write(w.dir, 'docs/feat/plan.md', 'docs\n');
  write(w.dir, 'src/client/b.txt', 'other task\n');
  write(w.dir, '.husky/pre-commit', 'protected\n');
  write(w.dir, 'web/package.json', '{}\n');
  const red = wtsync.check(w.ctxAt(w.dir), { deps });
  assert.strictEqual(red.ok, false);
  assert.deepStrictEqual(red.outOfScope, [
    { path: '.husky/pre-commit', why: 'protected' },
    { path: 'docs/feat/plan.md', why: 'docs' },
    { path: 'src/App/Program.cs', why: 'hot' },
    { path: 'src/client/b.txt', why: 'file of T-002' },
  ].concat(fs.existsSync(path.join(__dirname, '..', 'rules', 'parallel.json')) ? [{ path: 'web/package.json', why: 'hot' }] : []));
  assert.deepStrictEqual(red.extra.includes('src/shared/Money.txt'), true);
});

test('wtsync: a docs file is out of scope even when a files glob of the task holds it', (t) => {
  const w = synced(t);
  startTask(w, 'T-001');
  const deps = { wavestore: wave({ tasks: [{ task: 'T-001', files: ['**'], held: [] }] }) };
  write(w.dir, 'docs/feat/spec.md', 'x\n');
  write(w.dir, 'src/any.txt', 'x\n');
  const result = wtsync.check(w.ctxAt(w.dir), { deps });
  assert.deepStrictEqual([result.ok, result.files, result.outOfScope], [false, 1, [{ path: 'docs/feat/spec.md', why: 'docs' }]]);
});

test('wtsync: without a wave the scope comes from the approved plan; a task without files there is refused', (t) => {
  const w = synced(t);
  w.approvePlan();
  startTask(w, 'T-001');
  write(w.dir, 'src/rules/new.txt', 'n\n');
  write(w.dir, 'src/client/c.txt', 'not mine, but no wave\n');
  write(w.dir, 'legal/terms.txt', 'x\n');
  const deps = { wavestore: null, plandoc: plandocStub({ protected: ['legal/**'] }) };
  const result = wtsync.check(w.ctxAt(w.dir), { deps });
  assert.deepStrictEqual([result.ok, result.files, result.extra, result.outOfScope],
    [false, 1, ['src/client/c.txt'], [{ path: 'legal/terms.txt', why: 'protected' }]]);
  const real = wtsync.check(w.ctxAt(w.dir), { deps: { wavestore: null } });
  assert.deepStrictEqual([real.ok, real.files, real.extra], [true, 1, ['legal/terms.txt', 'src/client/c.txt']]);

  wtmark.setTask(gitdir.findRepo(w.dir), 'T-777');
  assert.strictEqual(codeOf(() => wtsync.check(w.ctxAt(w.dir), { deps })).code, 'EWT_NO_PLAN');
  assert.strictEqual(codeOf(() => wtsync.check(w.ctxAt(w.dir), { deps: { wavestore: null, plandoc: null } })).code, 'EWT_NO_PLAN');
});

test('wtsync: final check needs a clean tree, a commit and a green record', (t) => {
  const w = synced(t);
  startTask(w, 'T-001');
  const deps = { wavestore: wave() };
  const final = () => wtsync.check(w.ctxAt(w.dir), { final: true, deps });
  const last = (type) => store.lastEvent(w.ctxAt(w.dir), type);

  const empty = final();
  assert.deepStrictEqual([empty.ok, empty.clean, empty.commits, empty.green], [false, true, 0, false]);
  assert.strictEqual(last('wt.rejected').data.task, 'T-001');

  write(w.dir, 'src/rules/new.txt', 'n\n');
  const dirty = final();
  assert.deepStrictEqual([dirty.ok, dirty.clean, dirty.commits, dirty.green], [false, false, 0, false]);

  const head = commitAll(w, 'T-001 rules');
  const noGreen = final();
  assert.deepStrictEqual([noGreen.ok, noGreen.clean, noGreen.commits, noGreen.green], [false, true, 1, false]);

  const tree = w.ctxAt(w.dir).live.tree();
  store.append(w.ctxAt(w.dir), 'task.green', { task: 'T-001', verdict: 'pass', ok: true, tree: 'not-this-tree' });
  assert.strictEqual(final().green, false);
  store.append(w.ctxAt(w.dir), 'task.green', { task: 'T-001', verdict: 'fail', ok: false, tree });
  assert.strictEqual(final().green, false);
  store.append(w.ctxAt(w.dir), 'task.green', { task: 'T-002', verdict: 'pass', ok: true, tree });
  assert.strictEqual(final().ok, false);
  assert.strictEqual(last('wt.ready'), null);

  store.append(w.ctxAt(w.dir), 'task.green', { task: 'T-001', verdict: 'pass', ok: true, tree });
  const ok = final();
  assert.deepStrictEqual([ok.ok, ok.clean, ok.commits, ok.green, ok.head, ok.branch], [true, true, 1, true, head, BRANCH]);
  assert.deepStrictEqual(last('wt.ready').data, { task: 'T-001', branch: BRANCH, head, files: 1, extra: [], outOfScope: [] });

  write(w.dir, 'src/App/Program.cs', 'hot\n');
  commitAll(w, 'hot file');
  const hot = final();
  assert.deepStrictEqual([hot.ok, hot.outOfScope], [false, [{ path: 'src/App/Program.cs', why: 'hot' }]]);
  assert.deepStrictEqual(last('wt.rejected').data.outOfScope, ['src/App/Program.cs']);
});

test('wtsync: lockInfo reads lock, pid and liveness; removeWorktree unlocks first', (t) => {
  const w = synced(t);
  const text = ['worktree /r/main', 'HEAD abc', 'branch refs/heads/main', '', 'worktree /r/a b', 'HEAD abc', 'branch refs/heads/forge/feat/wt-1',
    'locked claude agent agent-1 (pid 4411 start 1)', '', 'worktree /r/c', 'HEAD abc', 'detached', 'locked', ''].join('\r\n');
  assert.deepStrictEqual(wtsync.parseWorktrees(text), [
    { path: '/r/main', branch: 'main', locked: false, pid: null, alive: false },
    { path: '/r/a b', branch: 'forge/feat/wt-1', locked: true, pid: 4411, alive: false },
    { path: '/r/c', branch: null, locked: true, pid: null, alive: false },
  ]);
  const dead = w.addWorktree('agent-dead0000');
  w.repo.git(['worktree', 'lock', '--reason', `claude agent agent-live (pid ${process.pid})`, w.dir]);
  w.repo.git(['worktree', 'lock', '--reason', 'claude agent agent-dead (pid 2147483646)', dead]);
  const rows = wtsync.lockInfo(w.repo.top);
  const row = (dir) => rows.find((item) => store.paths.same(item.path, dir));
  assert.deepStrictEqual([row(w.repo.top).locked, row(w.repo.top).branch], [false, 'feature/feat']);
  assert.deepStrictEqual([row(w.dir).locked, row(w.dir).pid, row(w.dir).alive, row(w.dir).branch], [true, process.pid, true, BRANCH]);
  assert.deepStrictEqual([row(dead).locked, row(dead).pid, row(dead).alive], [true, 2147483646, false]);

  write(dead, 'junk.txt', 'x\n');
  assert.deepStrictEqual(wtsync.removeWorktree(w.repo.top, dead), { removed: true, wasLocked: true });
  assert.ok(!fs.existsSync(dead));
  assert.deepStrictEqual(wtsync.removeWorktree(w.repo.top, dead), { removed: false, wasLocked: false });
  assert.deepStrictEqual(wtsync.removeWorktree(w.repo.top, w.dir), { removed: true, wasLocked: true });
  assert.ok(fs.existsSync(w.repo.top));
});
