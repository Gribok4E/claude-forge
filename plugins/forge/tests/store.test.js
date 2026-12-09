'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const store = require('../scripts/lib/store');
const registry = require('../scripts/lib/registry');
const ledger = require('../scripts/lib/ledger');
const hash = require('../scripts/lib/hash');
const { makeRepo } = require('./helpers/repo');
const helper = require('./helpers/store');

helper.isolateGit();
const LIB = path.join(__dirname, '..', 'scripts', 'lib');
const repos = [];
const newRepo = (files) => {
  const repo = makeRepo({ files: Object.assign({ 'src/a.cs': 'a\n', '.gitignore': 'bin/\n' }, files), branch: 'feature/inv-export' });
  repos.push(repo);
  return repo;
};
test.after(() => { for (const repo of repos) repo.cleanup(); });

const SPEC = 'docs/inv-export/spec.md';
const armData = (extra) => Object.assign({
  feature: 'inv-export', kind: 'feature', program: null, tier: 'S', depth: 'standard', repoType: 'existing',
  docsPath: 'docs/inv-export', domainPath: 'docs/domain.md', base: { ref: 'origin/develop', sha: null }, dirtyAtIntake: [],
  idea: 'Export invoices as CSV', ticket: 'SHOP-812', extra: {},
}, extra);

function armedSmall(repo) {
  repo.write(SPEC, '# Spec\n');
  repo.commit('spec');
  return helper.armFixture(repo, { feature: 'inv-export', tier: 'S', ui: false });
}
function openSmall(repo) {
  const ctx = armedSmall(repo);
  helper.approveFixture(ctx, 'spec', [SPEC]);
  return ctx;
}
const registryOf = (repo) => registry.read(path.join(repo.top, '.git', 'forge'));

test('arm: makes the feature folder, the two events, the registry record and binds the session', () => {
  const repo = newRepo();
  fs.mkdirSync(path.join(repo.top, 'Docs', 'Inv-Export'), { recursive: true });
  const ctx = helper.ctxFor(repo, { origin: 'cli', command: 'intake' });
  const result = store.arm(ctx, armData({ docsPath: 'docs/inv-export', branch: 'feature/inv-export' }));
  assert.deepStrictEqual(result, { seq: 2, feature: 'inv-export' });
  assert.strictEqual(ctx.feature.name, 'inv-export');
  const events = store.events(ctx);
  assert.deepStrictEqual(events.map((e) => [e.seq, e.type, e.by, e.cmd, e.session]), [
    [1, 'feature.armed', 'cli', 'intake', helper.SESSION], [2, 'session.bound', 'cli', 'intake', helper.SESSION],
  ]);
  assert.strictEqual(events[0].head, repo.git(['rev-parse', 'HEAD']));
  assert.strictEqual(events[0].forge, ctx.version);
  assert.strictEqual(events[0].data.home, repo.top);
  assert.strictEqual(events[0].data.idea, 'Export invoices as CSV');
  const onDisk = fs.readdirSync(repo.top).includes('Docs') ? 'Docs/Inv-Export' : 'docs/inv-export';
  assert.strictEqual(ctx.feature.control.docsPath, onDisk);
  const record = registryOf(repo).branches['feature/inv-export'];
  assert.deepStrictEqual([record.feature, record.kind, record.state, record.home], ['inv-export', 'feature', 'armed', repo.top]);
  assert.match(record.since, /^\d{4}-\d\d-\d\dT/);
  assert.ok(store.isBound(ctx.feature.control, helper.SESSION));
  assert.deepStrictEqual(fs.readdirSync(ctx.feature.dir).sort(), ['control.json', 'ledger.jsonl']);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(ctx.feature.paths.control, 'utf8')), ctx.feature.control);
  assert.strictEqual(store.lockState(ctx).code, 'locked');
});

test('arm twice: EEXISTS for the same branch and for the same feature name', () => {
  const repo = newRepo();
  const ctx = helper.armFixture(repo, { feature: 'inv-export' });
  assert.throws(() => store.arm(ctx, armData({ feature: 'other' })), { code: 'EEXISTS' });
  assert.throws(() => store.arm(ctx, armData({ branch: 'feature/second' })), { code: 'EEXISTS' });
  assert.deepStrictEqual(Object.keys(registryOf(repo).branches), ['feature/inv-export']);
  assert.strictEqual(store.events(ctx).length, 2);
  store.arm(ctx, armData({ feature: 'second', branch: 'feature/second' }));
  assert.deepStrictEqual(Object.keys(registryOf(repo).branches).sort(), ['feature/inv-export', 'feature/second']);
});

test('arm: bad and reserved names give ENAME; outside a repository EREPO; nothing is written', () => {
  const repo = newRepo();
  const ctx = helper.ctxFor(repo);
  for (const name of ['', 'Inv', 'a b', '-x', 'a/b', 'x'.repeat(65), undefined, 'tickets', 'logs', 'cache', 'tmp', 'alive', 'registry']) {
    assert.throws(() => store.arm(ctx, armData({ feature: name })), { code: 'ENAME' }, String(name));
  }
  assert.strictEqual(fs.existsSync(ctx.controlRoot), false);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge store '));
  try {
    assert.throws(() => store.arm(helper.ctxFor(outside), armData()), { code: 'EREPO' });
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('arm: a left-over ledger of the same name is never reused', () => {
  const repo = newRepo();
  const ctx = openSmall(repo);
  registry.write(ctx.controlRoot, (reg) => { delete reg.branches['feature/inv-export']; });
  const again = helper.ctxFor(repo);
  assert.throws(() => store.arm(again, armData()), { code: 'EEXISTS' });
  assert.deepStrictEqual(registryOf(repo).branches, {});
});

test('a quick record is never armed; a program record never locks code', () => {
  const repo = newRepo();
  const quick = helper.armFixture(repo, { feature: 'q', kind: 'quick', tier: 'S' });
  assert.strictEqual(registryOf(repo).branches['feature/inv-export'].state, 'quick');
  assert.deepStrictEqual([quick.lookup.armed, quick.feature.control.state, store.lockState(quick).code], [false, 'quick', 'free']);
  assert.deepStrictEqual(store.gateView(repo.top), { armed: false });
  const repo2 = newRepo();
  const program = helper.armFixture(repo2, { feature: 'shop', kind: 'program', tier: 'L' });
  assert.deepStrictEqual([program.lookup.armed, store.lockState(program)], [false, { code: 'free', why: 'program', gate: null, doc: null }]);
});

test('arm: a feature replaces the registry row of a quick record on the branch; the quick ledger stays', () => {
  const repo = newRepo();
  const quick = helper.armFixture(repo, { feature: 'q1', kind: 'quick', tier: 'S' });
  const quickLedger = quick.feature.paths.ledger;
  const ctx = helper.ctxFor(repo);
  assert.throws(() => store.arm(ctx, armData({ feature: 'q2', kind: 'quick' })), { code: 'EEXISTS' });
  assert.throws(() => store.arm(ctx, armData({ feature: 'q1' })), { code: 'EEXISTS' });
  assert.strictEqual(registryOf(repo).branches['feature/inv-export'].feature, 'q1');
  assert.strictEqual(store.arm(ctx, armData()).feature, 'inv-export');
  const row = registryOf(repo).branches['feature/inv-export'];
  assert.deepStrictEqual([row.feature, row.kind, row.state], ['inv-export', 'feature', 'armed']);
  assert.deepStrictEqual([ctx.lookup.armed, ctx.feature.name, store.lockState(ctx).code], [true, 'inv-export', 'locked']);
  assert.ok(ledger.read(quickLedger).events.length > 0);
  assert.throws(() => store.arm(helper.ctxFor(repo), armData({ feature: 'other' })), { code: 'EEXISTS' });
});

test('arm: when the arm over a quick record fails, the quick row comes back', () => {
  const repo = newRepo();
  helper.armFixture(repo, { feature: 'q1', kind: 'quick', tier: 'S' });
  const before = registryOf(repo).branches['feature/inv-export'];
  const ctx = helper.ctxFor(repo);
  fs.writeFileSync(path.join(ctx.controlRoot, 'inv-export'), 'a file where the feature folder must be\n');
  assert.throws(() => store.arm(ctx, armData()));
  assert.deepStrictEqual(registryOf(repo).branches['feature/inv-export'], before);
});

test('append: a typed-only type with origin cli or hook throws ETYPED; with a typed origin it works', () => {
  const repo = newRepo();
  const typed = armedSmall(repo);
  const hashes = { [SPEC]: hash.docHash('# Spec\n') };
  for (const origin of ['cli', 'hook']) {
    const ctx = helper.ctxFor(repo, { origin });
    for (const type of ['gate.approved', 'feature.paused', 'feature.retiered', 'feature.adopted']) {
      assert.throws(() => store.append(ctx, type, { gate: 'spec', hashes }), { code: 'ETYPED' }, origin + ' ' + type);
    }
    assert.strictEqual(store.lockState(helper.ctxFor(repo)).code, 'locked');
  }
  assert.strictEqual(store.events(typed).length, 2);
  for (const origin of ['typed', 'test']) {
    const ctx = helper.ctxFor(repo, { origin, command: 'approve' });
    const result = store.append(ctx, 'gate.approved', { gate: 'spec', hashes, tree: null, lintSet: '1', ui: false });
    assert.strictEqual(store.lastEvent(ctx, 'gate.approved').by, 'typed');
    assert.strictEqual(result.control.gates.spec.approved.seq, result.seq);
    assert.strictEqual(store.lockState(ctx).code, 'open');
  }
});

test('append: by, cmd and the fresh control record; ctx.feature.control is updated', () => {
  const repo = newRepo();
  armedSmall(repo);
  const hook = helper.ctxFor(repo, { origin: 'hook', command: 'PreToolUse' });
  const denied = store.append(hook, 'gate.denied', { tool: 'Write', path: 'src/a.cs', rule: 'G-LOCKED' });
  assert.strictEqual(denied.control.counters.denied, 1);
  assert.strictEqual(hook.feature.control.counters.denied, 1);
  const cli = helper.ctxFor(repo, { origin: 'cli', command: 'note' });
  const note = store.append(cli, 'note.added', { text: 'split T-013 in two' });
  assert.strictEqual(note.seq, denied.seq + 1);
  const last = store.events(cli, { last: 2 });
  assert.deepStrictEqual(last.map((e) => [e.type, e.by, e.cmd]), [['gate.denied', 'hook', 'PreToolUse'], ['note.added', 'cli', 'note']]);
  assert.deepStrictEqual(store.control(cli), note.control);
  assert.strictEqual(store.control(cli).ledger.size, fs.statSync(cli.feature.paths.ledger).size);
  const custom = store.append(cli, 'wave.started', { wave: 1 });
  assert.strictEqual(custom.control.ledger.seq, custom.seq);
});

test('append: EEVENT for a bad type, bad data and a line over 4,000 characters; ENOFEATURE without a feature', () => {
  const repo = newRepo();
  const ctx = armedSmall(repo);
  for (const type of ['note', 'Note.added', 'note.added.x', '', null]) assert.throws(() => store.append(ctx, type, {}), { code: 'EEVENT' }, String(type));
  assert.throws(() => store.append(ctx, 'note.added', 'text'), { code: 'EEVENT' });
  assert.throws(() => store.append(ctx, 'note.added', { text: 'x'.repeat(4000) }), { code: 'EEVENT' });
  store.append(ctx, 'note.added', { text: 'x'.repeat(3000) });
  assert.strictEqual(store.events(ctx).length, 3);
  const other = newRepo();
  const none = helper.ctxFor(other);
  for (const call of [() => store.append(none, 'note.added', {}), () => store.events(none), () => store.lastEvent(none, 'note.added'),
    () => store.control(none), () => store.computed(none), () => store.evidenceState(none, { final: true }), () => store.addChild(none, 'x')]) {
    assert.throws(call, { code: 'ENOFEATURE' });
  }
  assert.deepStrictEqual(store.lockState(none), { code: 'free', why: 'no-feature', gate: null, doc: null });
});

test('append: ELOCKED when the feature lock is held; the event is not written', () => {
  const repo = newRepo();
  const ctx = armedSmall(repo);
  fs.mkdirSync(ctx.feature.paths.lock);
  fs.writeFileSync(path.join(ctx.feature.paths.lock, 'owner.json'), JSON.stringify({ pid: process.pid, time: Date.now(), token: 'held' }));
  assert.throws(() => store.append(ctx, 'gate.denied', { tool: 'Write' }, { waitMs: 100 }), { code: 'ELOCKED' });
  fs.rmSync(ctx.feature.paths.lock, { recursive: true });
  assert.strictEqual(store.events(ctx).length, 2);
});

test('a broken control.json is rebuilt from the ledger', () => {
  const repo = newRepo();
  const ctx = openSmall(repo);
  const good = store.control(ctx);
  for (const text of ['{ "v": 1, "state": "paused", "gates": ', '', '{}']) {
    fs.writeFileSync(ctx.feature.paths.control, text);
    assert.deepStrictEqual(store.control(ctx), good);
    assert.strictEqual(store.gateView(repo.top).lock.code, 'open');
  }
  fs.writeFileSync(ctx.feature.paths.control, '{ "v": 1, "state": "paused", "gates": ');
  const next = helper.ctxFor(repo);
  store.append(next, 'note.added', { text: 'after' });
  assert.strictEqual(JSON.parse(fs.readFileSync(ctx.feature.paths.control, 'utf8')).counters.notes, 1);
  fs.rmSync(ctx.feature.paths.control);
  assert.strictEqual(store.control(next).counters.notes, 1);
});

test('a cut last line of the ledger is repaired by the next append', () => {
  const repo = newRepo();
  const ctx = openSmall(repo);
  fs.appendFileSync(ctx.feature.paths.ledger, '{"v":1,"seq":5,"t":"2026-12-07T10:0');
  assert.strictEqual(store.gateView(repo.top).lock.code, 'open');
  const next = helper.ctxFor(repo);
  assert.strictEqual(next.feature.control.damaged, null);
  const result = store.append(next, 'note.added', { text: 'x' });
  assert.deepStrictEqual(store.events(next, { last: 2 }).map((e) => e.type), ['ledger.repaired', 'note.added']);
  assert.strictEqual(result.control.damaged, null);
  assert.strictEqual(ledger.read(ctx.feature.paths.ledger).tail, false);
});

test('a lost ledger with a registry record is locked: damaged, or missing when the protected store holds the feature', () => {
  const repo = newRepo();
  const ctx = openSmall(repo);
  fs.rmSync(ctx.feature.dir, { recursive: true });
  const view = store.gateView(repo.top);
  assert.deepStrictEqual([view.armed, view.lock.code, view.lock.why, view.control], [true, 'locked', 'missing', null]);
  const next = helper.ctxFor(repo);
  assert.strictEqual(store.lockState(next).why, 'missing');
  assert.strictEqual(next.state().phase, 'damaged');
  fs.rmSync(path.join(ctx.controlRoot, 'approvals', '_features.jsonl'));
  assert.deepStrictEqual(store.gateView(repo.top).lock.why, 'damaged');
  assert.strictEqual(store.lockState(helper.ctxFor(repo)).why, 'damaged');
});

test('a feature folder and its registry row removed: the protected record keeps the branch locked', () => {
  const repo = newRepo();
  const ctx = openSmall(repo);
  const rows = fs.readFileSync(path.join(ctx.controlRoot, 'approvals', '_features.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepStrictEqual(rows.map((r) => [r.feature, r.branch, r.state]), [[ctx.feature.name, ctx.branch, 'armed']]);
  fs.rmSync(ctx.feature.dir, { recursive: true });
  fs.writeFileSync(path.join(ctx.controlRoot, 'registry.json'), '{"v":1,"branches":{}}');
  const found = store.lookup(require('../scripts/lib/gitdir').findRepo(repo.top));
  assert.deepStrictEqual([found.armed, found.feature, found.via, found.missing], [true, ctx.feature.name, 'protected', true]);
  const view = store.gateView(repo.top);
  assert.deepStrictEqual([view.armed, view.feature, view.lock.code, view.lock.why], [true, ctx.feature.name, 'locked', 'missing']);
});

test('the hook view records an armed feature in the protected store; a sealed pause records paused', () => {
  const repo = newRepo();
  const ctx = openSmall(repo);
  const pf = require('../scripts/lib/protected-feature');
  fs.rmSync(path.join(ctx.controlRoot, 'approvals', '_features.jsonl'));
  assert.strictEqual(pf.latest(ctx.controlRoot).size, 0);
  store.gateView(repo.top);
  assert.strictEqual(pf.latest(ctx.controlRoot).get(ctx.feature.name).state, 'armed');
  store.setState(helper.ctxFor(repo), 'paused', {});
  assert.strictEqual(pf.latest(ctx.controlRoot).get(ctx.feature.name).state, 'paused');
  fs.rmSync(ctx.feature.dir, { recursive: true });
  assert.deepStrictEqual(pf.lost(ctx.controlRoot), []);
});

test('the protected record follows the sealed state: a done feature whose folder is removed locks nothing', () => {
  const repo = newRepo();
  const ctx = openSmall(repo);
  const pf = require('../scripts/lib/protected-feature');
  assert.strictEqual(pf.note(ctx.controlRoot, { feature: ctx.feature.name, branch: ctx.branch, state: 'armed' }), false);
  assert.strictEqual(pf.note(ctx.controlRoot, { feature: ctx.feature.name, branch: ctx.branch, state: 'done' }), true);
  fs.rmSync(ctx.feature.dir, { recursive: true });
  fs.writeFileSync(path.join(ctx.controlRoot, 'registry.json'), '{"v":1,"branches":{}}');
  assert.deepStrictEqual(store.gateView(repo.top), { armed: false });
  assert.deepStrictEqual(pf.lost(ctx.controlRoot), []);
});

test('events and lastEvent: type, since, where, last', () => {
  const repo = newRepo();
  const ctx = armedSmall(repo);
  for (const text of ['one', 'two', 'three']) store.append(ctx, 'note.added', { text });
  store.append(ctx, 'playback.confirmed', {});
  assert.deepStrictEqual(store.events(ctx, { type: 'note.added' }).map((e) => e.data.text), ['one', 'two', 'three']);
  assert.deepStrictEqual(store.events(ctx, { type: ['note.added', 'playback.confirmed'], since: 4 }).map((e) => e.seq), [5, 6]);
  assert.deepStrictEqual(store.events(ctx, { where: (e) => e.data.text === 'two' }).map((e) => e.seq), [4]);
  assert.deepStrictEqual(store.events(ctx, { type: 'note.added', last: 2 }).map((e) => e.data.text), ['two', 'three']);
  assert.strictEqual(store.lastEvent(ctx, 'note.added').data.text, 'three');
  assert.strictEqual(store.lastEvent(ctx, 'note.added', (e) => e.data.text !== 'three').data.text, 'two');
  assert.strictEqual(store.lastEvent(ctx, 'gate.approved'), null);
  assert.strictEqual(store.lastEvent(ctx, null).type, 'playback.confirmed');
});

test('computed, lockState and evidenceState follow the documents and the code tree', () => {
  const repo = newRepo();
  const ctx = armedSmall(repo);
  assert.strictEqual(store.computed(ctx).phase, 'discover');
  helper.approveFixture(ctx, 'spec', [SPEC]);
  assert.deepStrictEqual([store.computed(ctx).phase, store.computed(ctx).evidence, store.lockState(ctx).code], ['build', 'none', 'open']);
  assert.strictEqual(store.evidenceState(ctx, { final: true }), 'none');
  const tree = ctx.live.tree();
  store.append(ctx, 'verify.recorded', { scope: 'final', verdict: 'green', tree, counts: { total: 3 }, log: 'logs/v.log' });
  store.append(ctx, 'verify.recorded', { scope: 'task', task: 'T-001', verdict: 'red', tree });
  assert.deepStrictEqual([store.computed(ctx).phase, store.computed(ctx).evidence, store.computed(ctx).next.cmd], ['finish', 'fresh', 'forgectl done; when it prints READY: forgectl propose finish']);
  assert.strictEqual(store.evidenceState(ctx, { final: true }), 'fresh');
  assert.strictEqual(store.evidenceState(ctx, { task: 'T-001' }), 'red');
  assert.strictEqual(store.evidenceState(ctx, { milestone: 1 }), 'none');
  repo.write(SPEC, '# Spec changed\n');
  const edited = helper.ctxFor(repo);
  assert.deepStrictEqual(store.lockState(edited), { code: 'locked', why: 'stale', gate: 'spec', doc: SPEC });
  assert.strictEqual(store.computed(edited).reopened, 'spec');
  repo.write(SPEC, '# Spec\r\n');
  repo.write('src/a.cs', 'changed\n');
  const code = helper.ctxFor(repo);
  assert.strictEqual(store.lockState(code).code, 'open');
  assert.strictEqual(store.computed(code).evidence, 'stale');
  assert.strictEqual(store.evidenceState(code, { final: true }), 'stale');
});

function fakeGitDir(repo) {
  const dir = path.join(repo.root, 'fake bin');
  const marker = path.join(repo.root, 'git-was-started');
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') fs.writeFileSync(path.join(dir, 'git.cmd'), `@echo off\r\necho x> "${marker}"\r\nexit /b 1\r\n`);
  else fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\necho x > "${marker}"\nexit 1\n`, { mode: 0o755 });
  return { dir, marker };
}

function viewWithoutGit(repo, startPath, body) {
  const fake = fakeGitDir(repo);
  fs.rmSync(fake.marker, { force: true });
  const code = body || `const view = require(${JSON.stringify(path.join(LIB, 'store.js'))}).gateView(${JSON.stringify(startPath)}); console.log(JSON.stringify(view));`;
  const env = Object.assign({}, process.env, { PATH: fake.dir, Path: fake.dir });
  const run = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', env });
  return { run, started: fs.existsSync(fake.marker), view: run.status === 0 && !body ? JSON.parse(run.stdout) : null };
}

test('the failing git of the next tests is really the one a child process would start', () => {
  const repo = newRepo();
  const body = `try { require(${JSON.stringify(path.join(LIB, 'git.js'))}).currentBranch(${JSON.stringify(repo.top)}); } catch (err) {}`;
  assert.strictEqual(viewWithoutGit(repo, repo.top, body).started, true);
});

test('gateView: main checkout, deep folder and a file that does not exist yet; no git process', () => {
  const repo = newRepo();
  const ctx = armedSmall(repo);
  for (const target of [repo.top, path.join(repo.top, 'src'), path.join(repo.top, 'src', 'new', 'deep', 'File.cs')]) {
    const got = viewWithoutGit(repo, target);
    assert.strictEqual(got.run.status, 0, got.run.stderr);
    assert.strictEqual(got.started, false);
    assert.deepStrictEqual([got.view.armed, got.view.ambiguous, got.view.feature, got.view.top], [true, false, 'inv-export', repo.top]);
    assert.deepStrictEqual([got.view.via, got.view.branch], ['branch', 'feature/inv-export']);
    assert.strictEqual(got.view.controlRoot, ctx.controlRoot);
    assert.strictEqual(got.view.featureDir, ctx.feature.dir);
    assert.deepStrictEqual([got.view.docsRel, got.view.domainRel], ['docs/inv-export', 'docs/domain.md']);
    assert.deepStrictEqual(got.view.lock, { code: 'locked', why: 'none', gate: 'spec', doc: null });
    assert.deepStrictEqual(got.view.frozen, {});
    assert.strictEqual(got.view.control.feature, 'inv-export');
  }
  helper.approveFixture(ctx, 'spec', [SPEC]);
  store.append(ctx, 'task.red', { task: 'T-001', milestone: 1, tests: { 'tests/ExportTests.cs': 'sha256:9c' } });
  const open = viewWithoutGit(repo, path.join(repo.top, 'src', 'a.cs'));
  assert.deepStrictEqual([open.started, open.view.lock.code, open.view.frozen], [false, 'open', { 'tests/ExportTests.cs': 'sha256:9c' }]);
});

test('gateView: not armed outside a repository, in a repository without a record and on another branch', () => {
  const repo = newRepo();
  assert.deepStrictEqual(store.gateView(repo.top), { armed: false });
  assert.deepStrictEqual(store.gateView(os.tmpdir()), { armed: false });
  armedSmall(repo);
  repo.git(['checkout', '-q', '-b', 'other']);
  const got = viewWithoutGit(repo, repo.top);
  assert.deepStrictEqual([got.started, got.view], [false, { armed: false }]);
});

test('gateView: a linked worktree sees the same control folder', () => {
  const repo = newRepo();
  const ctx = openSmall(repo);
  repo.commit('docs');
  const wt = path.join(repo.root, 'wt task');
  repo.git(['worktree', 'add', '-q', '-b', 'forge/inv-export/T-001', wt]);
  const got = viewWithoutGit(repo, path.join(wt, 'src', 'a.cs'));
  assert.strictEqual(got.started, false);
  assert.deepStrictEqual([got.view.armed, got.view.feature, got.view.top, got.view.controlRoot], [true, 'inv-export', wt, ctx.controlRoot]);
  assert.deepStrictEqual([got.view.via, got.view.branch], ['task-branch', 'forge/inv-export/T-001']);
  assert.strictEqual(got.view.lock.code, 'open');
  fs.writeFileSync(path.join(wt, 'docs', 'inv-export', 'spec.md'), '# other text\n');
  assert.strictEqual(viewWithoutGit(repo, wt).view.lock.code, 'locked');
  assert.strictEqual(viewWithoutGit(repo, repo.top).view.lock.code, 'open');
});

test('gateView: an agent worktree with two armed features is ambiguous and locked', () => {
  const repo = newRepo();
  const ctx = armedSmall(repo);
  store.arm(ctx, armData({ feature: 'tax', branch: 'feature/tax' }));
  const wt = path.join(repo.root, 'wt');
  repo.git(['worktree', 'add', '-q', '-b', 'worktree-agent-zz99', wt]);
  const got = viewWithoutGit(repo, wt);
  assert.deepStrictEqual([got.started, got.view.armed, got.view.ambiguous, got.view.feature, got.view.lock.code, got.view.lock.why], [false, true, true, null, 'locked', 'ambiguous']);
  assert.strictEqual(store.lockState(helper.ctxFor(wt, { env: helper.envFor(repo) })).why, 'ambiguous');
});

test('gateView: during a rebase the feature stays armed (the branch comes from rebase-merge/head-name)', () => {
  const repo = newRepo();
  const ctx = armedSmall(repo);
  store.arm(ctx, armData({ feature: 'tax', branch: 'feature/tax' }));
  repo.write('src/a.cs', 'feature\n');
  repo.commit('feature edit');
  repo.git(['checkout', '-q', '-b', 'base', 'HEAD~1']);
  repo.write('src/a.cs', 'base\n');
  repo.commit('base edit');
  repo.git(['checkout', '-q', 'feature/inv-export']);
  assert.throws(() => repo.git(['rebase', 'base']));
  assert.ok(fs.existsSync(path.join(repo.top, '.git', 'rebase-merge', 'head-name')));
  const got = viewWithoutGit(repo, path.join(repo.top, 'src', 'a.cs'));
  assert.deepStrictEqual([got.started, got.view.armed, got.view.ambiguous, got.view.feature, got.view.lock], [false, true, false, 'inv-export', { code: 'locked', why: 'none', gate: 'spec', doc: null }]);
});

test('gateView: the control folder survives git stash -u and git clean -fdx', () => {
  const repo = newRepo();
  const ctx = openSmall(repo);
  const before = fs.readFileSync(ctx.feature.paths.ledger, 'utf8');
  repo.write('src/untracked.cs', 'u\n');
  repo.write('bin/out.dll', 'ignored\n');
  repo.git(['stash', '-u']);
  let got = viewWithoutGit(repo, repo.top);
  assert.deepStrictEqual([got.started, got.view.armed, got.view.lock.code], [false, true, 'open']);
  repo.write('bin/out.dll', 'ignored\n');
  repo.write('src/untracked.cs', 'u\n');
  repo.git(['clean', '-fdx']);
  assert.strictEqual(fs.existsSync(path.join(repo.top, 'bin')), false);
  got = viewWithoutGit(repo, repo.top);
  assert.deepStrictEqual([got.started, got.view.armed, got.view.lock.code], [false, true, 'open']);
  assert.strictEqual(fs.readFileSync(ctx.feature.paths.ledger, 'utf8'), before);
});

test('gateView throws when the registry is damaged (the caller denies)', () => {
  const repo = newRepo();
  const ctx = armedSmall(repo);
  fs.writeFileSync(path.join(ctx.controlRoot, 'registry.json'), '{ "v": 1, "branches": { "feature/inv-');
  assert.throws(() => store.gateView(repo.top), { code: 'EDAMAGED' });
  assert.strictEqual(store.lockState(helper.ctxFor(repo)).code, 'locked');
});

test('setState: pause needs a typed origin; the state is copied to the registry; illegal moves give ESTATE', () => {
  const repo = newRepo();
  const ctx = openSmall(repo);
  const cli = helper.ctxFor(repo, { origin: 'cli' });
  assert.throws(() => store.setState(cli, 'paused'), { code: 'ETYPED' });
  assert.throws(() => store.setState(cli, 'armed'), { code: 'ESTATE' });
  assert.throws(() => store.setState(ctx, 'reopened'), { code: 'ESTATE' });
  assert.throws(() => store.setState(ctx, 'done'), { code: 'ESTATE' });
  store.setState(ctx, 'paused', { reason: 'hotfix first' });
  assert.strictEqual(registryOf(repo).branches['feature/inv-export'].state, 'paused');
  assert.deepStrictEqual(store.gateView(repo.top), { armed: false });
  assert.deepStrictEqual(store.lockState(helper.ctxFor(repo)), { code: 'free', why: 'paused', gate: null, doc: null });
  assert.throws(() => store.setState(ctx, 'paused'), { code: 'ESTATE' });
  const resumed = helper.ctxFor(repo, { origin: 'cli' });
  store.setState(resumed, 'armed');
  assert.strictEqual(registryOf(repo).branches['feature/inv-export'].state, 'armed');
  assert.strictEqual(store.gateView(repo.top).lock.code, 'open');
  assert.deepStrictEqual(store.events(ctx, { last: 2 }).map((e) => [e.type, e.by]), [['feature.paused', 'typed'], ['feature.resumed', 'cli']]);
});

test('the finish approval sets done in the registry; reopened arms again; removeFeature needs done', () => {
  const repo = newRepo();
  const ctx = openSmall(repo);
  for (const name of ['approved', 'evidence', 'logs']) fs.mkdirSync(path.join(ctx.feature.dir, name, 'x'), { recursive: true });
  fs.writeFileSync(ctx.feature.paths.baseline, '{}');
  fs.writeFileSync(path.join(ctx.feature.dir, 'pr.md'), '# PR text\n');
  assert.throws(() => store.removeFeature(ctx), { code: 'ESTATE' });
  helper.approveFixture(ctx, 'finish', {}, { tree: 't1' });
  assert.strictEqual(registryOf(repo).branches['feature/inv-export'].state, 'done');
  assert.deepStrictEqual(store.gateView(repo.top), { armed: false });
  const removed = store.removeFeature(ctx).removed.map((p) => path.basename(p)).sort();
  assert.deepStrictEqual(removed, ['approved', 'baseline.json', 'evidence', 'logs']);
  assert.deepStrictEqual(fs.readdirSync(ctx.feature.dir).sort(), ['control.json', 'ledger.jsonl', 'pr.md']);
  const fix = helper.ctxFor(repo, { origin: 'cli' });
  store.setState(fix, 'reopened', { reason: 'review comment' });
  assert.strictEqual(registryOf(repo).branches['feature/inv-export'].state, 'armed');
  assert.deepStrictEqual([fix.state().phase, fix.feature.control.gates.finish.approved, store.lockState(fix).code], ['build', null, 'open']);
  helper.approveFixture(ctx, 'finish', {}, { tree: 't2' });
  store.removeFeature(helper.ctxFor(repo), { keepLedger: false });
  assert.strictEqual(fs.existsSync(ctx.feature.dir), false);
  assert.deepStrictEqual(registryOf(repo).branches, {});
});

test('rebranch: moves the record; EEXISTS when the target has one; works from the renamed branch', () => {
  const repo = newRepo();
  const ctx = openSmall(repo);
  store.addChild(ctx, 'forgex/child');
  repo.commit('docs');
  repo.git(['branch', 'feature/tax', 'HEAD~1']);
  store.arm(ctx, armData({ feature: 'tax', branch: 'feature/tax' }));
  assert.throws(() => store.rebranch(ctx, 'feature/tax'), { code: 'EEXISTS' });
  assert.ok(registryOf(repo).branches['feature/inv-export']);
  repo.git(['branch', '-m', 'feature/invoice-export']);
  const renamed = helper.ctxFor(repo, { origin: 'cli' });
  assert.strictEqual(renamed.feature, null);
  assert.deepStrictEqual(store.gateView(repo.top), { armed: false });
  const result = store.rebranch(renamed, 'feature/invoice-export');
  assert.strictEqual(renamed.feature.name, 'inv-export');
  assert.strictEqual(renamed.feature.control.branch, 'feature/invoice-export');
  assert.strictEqual(result.seq, renamed.feature.control.ledger.seq);
  const reg = registryOf(repo);
  assert.deepStrictEqual(Object.keys(reg.branches).sort(), ['feature/invoice-export', 'feature/tax', 'forgex/child']);
  assert.strictEqual(reg.branches['forgex/child'].parent, 'feature/invoice-export');
  assert.deepStrictEqual(store.lastEvent(renamed, 'feature.rebranched').data, { from: 'feature/inv-export', to: 'feature/invoice-export' });
  assert.strictEqual(store.gateView(repo.top).lock.code, 'open');
  assert.strictEqual(store.rebranch(renamed, 'feature/invoice-export').seq, result.seq);
});

test('addChild and removeChild: a child branch is armed through its feature', () => {
  const repo = newRepo();
  const ctx = openSmall(repo);
  assert.strictEqual(store.addChild(ctx, 'task/t-001'), true);
  assert.deepStrictEqual(registryOf(repo).branches['task/t-001'].parent, 'feature/inv-export');
  repo.commit('docs');
  repo.git(['checkout', '-q', '-b', 'task/t-001']);
  assert.deepStrictEqual([store.gateView(repo.top).armed, store.gateView(repo.top).feature], [true, 'inv-export']);
  const child = helper.ctxFor(repo);
  assert.strictEqual(child.feature.name, 'inv-export');
  store.append(child, 'note.added', { text: 'from the child branch' });
  assert.throws(() => store.addChild(child, 'feature/inv-export'), { code: 'EEXISTS' });
  assert.strictEqual(store.removeChild(child, 'task/t-001'), true);
  assert.strictEqual(store.removeChild(child, 'feature/inv-export'), true);
  assert.deepStrictEqual(Object.keys(registryOf(repo).branches), ['feature/inv-export']);
  assert.deepStrictEqual(store.gateView(repo.top), { armed: false });
});

test('bindSession: one event per session; isBound', () => {
  const repo = newRepo();
  const ctx = armedSmall(repo);
  assert.strictEqual(store.bindSession(ctx).seq, 2);
  const other = helper.ctxFor(repo, { env: helper.envFor(repo, { CLAUDE_CODE_SESSION_ID: 'second-session' }), origin: 'cli' });
  assert.strictEqual(store.isBound(other.feature.control, 'second-session'), false);
  assert.strictEqual(store.bindSession(other).seq, 3);
  assert.strictEqual(store.bindSession(other).seq, 3);
  assert.deepStrictEqual(other.feature.control.sessions, [helper.SESSION, 'second-session']);
  assert.strictEqual(store.isBound(other.feature.control, 'second-session'), true);
  assert.strictEqual(store.isBound(other.feature.control, null), false);
  assert.strictEqual(store.isBound(null, 'x'), false);
});

test('listFeatures: one entry per registry record', () => {
  const repo = newRepo();
  assert.deepStrictEqual(store.listFeatures(helper.ctxFor(repo).repo), []);
  const ctx = armedSmall(repo);
  store.arm(ctx, armData({ feature: 'shop', branch: 'main', kind: 'program', tier: 'L' }));
  store.addChild(ctx, 'worktree-agent-a1b2');
  assert.deepStrictEqual(store.listFeatures(ctx.repo), [
    { branch: 'feature/inv-export', feature: 'inv-export', kind: 'feature', state: 'armed', home: repo.top },
    { branch: 'main', feature: 'shop', kind: 'program', state: 'armed', home: repo.top },
    { branch: 'worktree-agent-a1b2', feature: 'inv-export', kind: 'child', state: 'armed', home: null },
  ]);
  assert.deepStrictEqual(store.listFeatures(null), []);
});

test('adopt: typed only; EEXISTS for a healthy record; replaces a damaged record of the same feature', () => {
  const repo = newRepo();
  const ctx = openSmall(repo);
  const hashes = { [SPEC]: hash.docHash('# Spec\n') };
  const data = armData({ approvals: [{ gate: 'spec', hashes, ui: false }] });
  assert.throws(() => store.adopt(helper.ctxFor(repo, { origin: 'cli' }), data), { code: 'ETYPED' });
  assert.throws(() => store.adopt(ctx, data), { code: 'EEXISTS' });
  const lines = fs.readFileSync(ctx.feature.paths.ledger, 'utf8').split('\n');
  lines.splice(1, 1);
  fs.writeFileSync(ctx.feature.paths.ledger, lines.join('\n'));
  const damaged = helper.ctxFor(repo, { origin: 'typed', command: 'approve adopt' });
  assert.strictEqual(store.lockState(damaged).why, 'damaged');
  assert.throws(() => store.arm(damaged, armData()), { code: 'EEXISTS' });
  const result = store.adopt(damaged, data);
  assert.strictEqual(result.feature, 'inv-export');
  assert.strictEqual(damaged.feature.control.damaged, null);
  assert.deepStrictEqual(store.events(damaged).map((e) => e.type), ['feature.adopted', 'session.bound']);
  assert.strictEqual(store.lockState(damaged).code, 'open');
  assert.strictEqual(fs.readdirSync(damaged.feature.dir).filter((name) => /^ledger\.damaged-\d+\.jsonl$/.test(name)).length, 1);
});

test('adopt in a repository without a control folder arms from the committed documents', () => {
  const repo = newRepo({ [SPEC]: '# Spec\n' });
  const ctx = helper.ctxFor(repo, { origin: 'typed' });
  store.adopt(ctx, armData({ approvals: [{ gate: 'spec', hashes: { [SPEC]: hash.docHash('# Spec\n') }, ui: false }] }));
  assert.deepStrictEqual([ctx.state().phase, store.lockState(ctx).code, ctx.state().evidence], ['build', 'open', 'none']);
});

test('the facade re-exports the public functions of the store modules', () => {
  for (const name of ['arm', 'adopt', 'append', 'events', 'lastEvent', 'control', 'computed', 'lockState', 'evidenceState', 'gateView', 'setState',
    'rebranch', 'addChild', 'removeChild', 'bindSession', 'isBound', 'listFeatures', 'removeFeature', 'createCtx', 'readJson', 'writeJsonAtomic',
    'appendLine', 'lookup', 'effectiveBranch', 'gatesFor', 'own', 'lock', 'compute', 'frozen', 'hashKey', 'hashesFor']) {
    assert.strictEqual(typeof store[name], 'function', name);
  }
  for (const name of ['paths', 'registry', 'ledger', 'state', 'live', 'alive', 'config', 'cache', 'eventList', 'LIMITS']) assert.strictEqual(typeof store[name], 'object', name);
});

test('gateView: an agent worktree is told by via, before and after a child record', () => {
  const repo = newRepo();
  const ctx = openSmall(repo);
  repo.commit('docs');
  const wt = path.join(repo.root, 'agent wt');
  repo.git(['worktree', 'add', '-q', '-b', 'worktree-agent-a1b2', wt]);
  const before = store.gateView(path.join(wt, 'src', 'a.cs'));
  assert.deepStrictEqual([before.armed, before.feature, before.via, before.branch], [true, 'inv-export', 'agent-worktree', 'worktree-agent-a1b2']);
  store.addChild(ctx, 'worktree-agent-a1b2');
  const after = store.gateView(path.join(wt, 'src', 'a.cs'));
  assert.deepStrictEqual([after.armed, after.feature, after.via, after.branch], [true, 'inv-export', 'branch', 'worktree-agent-a1b2']);
});

test('arm: the folder names adopt and locks of the control folder are no feature names', () => {
  const repo = newRepo();
  const ctx = helper.ctxFor(repo);
  for (const feature of ['adopt', 'locks']) assert.throws(() => store.arm(ctx, armData({ feature })), { code: 'ENAME' });
});

test('arm on a branch named like an Object member ("constructor", "__proto__") makes an own registry row', () => {
  for (const branch of ['constructor', '__proto__']) {
    const repo = makeRepo({ files: { 'src/a.cs': 'a\n' }, branch });
    repos.push(repo);
    const ctx = helper.armFixture(repo, { feature: 'feat' });
    const reg = registryOf(repo);
    assert.ok(Object.prototype.hasOwnProperty.call(reg.branches, branch), branch);
    assert.strictEqual(registry.row(reg, branch).feature, 'feat');
    assert.strictEqual(Object.getPrototypeOf(reg.branches), Object.prototype);
    assert.strictEqual(ctx.feature.name, 'feat');
    assert.ok(store.addChild(ctx, 'forge/feat/T-001'));
    assert.deepStrictEqual(Object.keys(registryOf(repo).branches).sort(), [branch, 'forge/feat/T-001'].sort());
  }
});
