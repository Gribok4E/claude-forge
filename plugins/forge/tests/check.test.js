'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const check = require('../scripts/lib/check');
const store = require('../scripts/lib/store');
const registry = require('../scripts/lib/registry');
const { makeRepo } = require('./helpers/repo');
const helper = require('./helpers/store');

helper.isolateGit();
const FIX = path.join(__dirname, 'fixtures', '01');
const SPEC = 'docs/inv-export/spec.md';
const repos = [];
const newRepo = () => {
  const repo = makeRepo({ files: { 'src/a.cs': 'a\n', 'src/b.cs': 'b\n', [SPEC]: '# Spec\n' }, branch: 'feature/inv-export' });
  repos.push(repo);
  return repo;
};
test.after(() => { for (const repo of repos) repo.cleanup(); });

const arm = (repo, options) => helper.armFixture(repo, Object.assign({ feature: 'inv-export', tier: 'S', ui: false }, options));
function open(repo, options) {
  const ctx = arm(repo, options);
  helper.approveFixture(ctx, 'spec', [SPEC]);
  return ctx;
}
function green(repo) {
  const ctx = open(repo);
  store.append(ctx, 'verify.recorded', { scope: 'final', verdict: 'green', tree: ctx.live.tree(), counts: { total: 2 }, log: 'logs/v.log' });
  return ctx;
}
const runCheck = (repo, options) => {
  const ctx = helper.ctxFor(repo, Object.assign({ origin: 'cli', command: 'status' }, options));
  return { ctx, list: check.run(ctx) };
};
const codes = (list) => list.map((item) => item.code);
const mismatches = (ctx) => store.events(ctx, { type: 'check.mismatch' }).map((e) => e.data.code);

test('nothing to report: outside a repository, without a feature, and for a healthy feature', () => {
  const repo = newRepo();
  assert.deepStrictEqual(check.run({ repo: null }), []);
  assert.deepStrictEqual(runCheck(repo).list, []);
  open(repo);
  const { ctx, list } = runCheck(repo);
  assert.deepStrictEqual(list, []);
  assert.deepStrictEqual(mismatches(ctx), []);
  assert.strictEqual(fs.existsSync(path.join(ctx.feature.dir, 'check.json')), false);
});

test('K01: a record written by a newer forge blocks with the update command', () => {
  const repo = newRepo();
  const armed = open(repo);
  const line = fs.readFileSync(path.join(FIX, 'ledger-newer.jsonl'), 'utf8').trim().split('\n').pop();
  fs.appendFileSync(armed.feature.paths.ledger, JSON.stringify(Object.assign(JSON.parse(line), { seq: armed.feature.control.ledger.seq + 1 })) + '\n');
  const { ctx, list } = runCheck(repo);
  assert.deepStrictEqual(codes(list), ['K01']);
  assert.strictEqual(list[0].level, 'block');
  assert.strictEqual(list[0].line, `feature "inv-export" was written by forge 2.3.0. This is forge ${ctx.version}. Run: claude plugin update forge@forge`);
  assert.strictEqual(store.lockState(ctx).why, 'newer');
});

test('K02: a damaged ledger blocks with the adopt line; nothing is appended to it', () => {
  const repo = newRepo();
  const armed = open(repo);
  const lines = fs.readFileSync(armed.feature.paths.ledger, 'utf8').split('\n');
  lines.splice(2, 1);
  fs.writeFileSync(armed.feature.paths.ledger, lines.join('\n'));
  const size = fs.statSync(armed.feature.paths.ledger).size;
  const { list } = runCheck(repo);
  assert.deepStrictEqual(codes(list), ['K02']);
  assert.strictEqual(list[0].level, 'block');
  assert.strictEqual(list[0].line, 'the record of "inv-export" is damaged (event 3 is missing before line 3). Code stays locked. docs/inv-export/spec.md must exist and be committed. Then run: forgectl propose adopt inv-export. Then the user types: /forge:approve adopt');
  assert.strictEqual(list[0].action, '/forge:approve adopt');
  assert.strictEqual(fs.statSync(armed.feature.paths.ledger).size, size);
});

test('K02: a registry record without a feature folder, and a damaged registry', () => {
  const repo = newRepo();
  const armed = open(repo);
  fs.rmSync(armed.feature.dir, { recursive: true });
  let got = runCheck(repo);
  assert.deepStrictEqual(codes(got.list), ['K02']);
  assert.match(got.list[0].line, /^the record of "inv-export" is damaged \(the ledger is missing\)\./);
  fs.writeFileSync(path.join(armed.controlRoot, 'registry.json'), '{ "v": 1, "bran');
  got = runCheck(repo);
  assert.deepStrictEqual(codes(got.list), ['K02']);
  assert.strictEqual(got.list[0].level, 'block');
  assert.match(got.list[0].line, /registry\.json/);
});

test('K03: an approved document changed; the line names the path, the gate and the two ways out; check.mismatch is written once', () => {
  const repo = newRepo();
  open(repo);
  repo.write(SPEC, '# Spec\n\nnew rule\n');
  const first = runCheck(repo);
  assert.deepStrictEqual(codes(first.list), ['K03']);
  assert.strictEqual(first.list[0].level, 'warn');
  assert.strictEqual(first.list[0].line,
    `${SPEC} changed after the approval of gate spec. Code is locked. Undo the edit (forgectl change revert ${SPEC}) or the user types /forge:change <text>`);
  assert.deepStrictEqual(mismatches(first.ctx), ['K03']);
  const second = runCheck(repo);
  assert.deepStrictEqual(codes(second.list), ['K03']);
  assert.deepStrictEqual(mismatches(second.ctx), ['K03']);
  repo.write(SPEC, '# Spec\r\n');
  assert.deepStrictEqual(runCheck(repo).list, []);
  repo.write(SPEC, '# Spec\n\nnew rule\n');
  const third = runCheck(repo);
  assert.deepStrictEqual(mismatches(third.ctx), ['K03', 'K03']);
  fs.rmSync(path.join(repo.top, SPEC));
  assert.deepStrictEqual(codes(runCheck(repo).list), ['K03']);
});

test('K03 is not reported for a paused feature', () => {
  const repo = newRepo();
  const ctx = open(repo);
  store.setState(ctx, 'paused');
  repo.write(SPEC, '# Spec changed\n');
  assert.deepStrictEqual(runCheck(repo).list, []);
});

test('K03 for a program: the line does not say that code is locked, and the lock is free', () => {
  const repo = newRepo();
  const ctx = arm(repo, { kind: 'program', tier: 'L' });
  helper.approveFixture(ctx, 'product', [SPEC]);
  repo.write(SPEC, '# Spec\n\nnew item\n');
  const got = runCheck(repo);
  assert.deepStrictEqual(codes(got.list), ['K03']);
  assert.strictEqual(got.list[0].line,
    `${SPEC} changed after the approval of gate product. Undo the edit (forgectl change revert ${SPEC}) or the user types /forge:change <text>`);
  assert.strictEqual(got.ctx.state().lock.code, 'free');
});

test('K03 while a change is open: the line names the change and the next commands', () => {
  const repo = newRepo();
  const ctx = open(repo);
  fs.writeFileSync(path.join(ctx.feature.dir, 'change.json'), JSON.stringify({ id: 'C-001', state: 'open' }));
  repo.write(SPEC, '# Spec\n\nnew rule\n');
  const got = runCheck(repo);
  assert.deepStrictEqual(codes(got.list), ['K03']);
  assert.strictEqual(got.list[0].line,
    `${SPEC} differs from the approved text of gate spec: change C-001 is open. Next: forgectl change impact, then forgectl propose spec`);
  assert.strictEqual(got.list[0].action, 'forgectl change impact');
  fs.writeFileSync(path.join(ctx.feature.dir, 'change.json'), JSON.stringify({ id: 'C-001', state: 'closed' }));
  assert.match(runCheck(repo).list[0].line, /changed after the approval of gate spec\. Code is locked\./);
});

test('K03 while a change is open and its impact run is fresh: the line names only forgectl propose', () => {
  const repo = newRepo();
  const ctx = open(repo);
  const file = path.join(ctx.feature.dir, 'change.json');
  fs.writeFileSync(file, JSON.stringify({ id: 'C-001', state: 'open' }));
  repo.write(SPEC, '# Spec\n\nnew rule\n');
  const docHashes = require('../scripts/lib/changeimpact').docHashes(runCheck(repo).ctx);
  fs.writeFileSync(file, JSON.stringify({ id: 'C-001', state: 'open', computedAt: '2026-12-09T10:00:00.000Z', docHashes }));
  const got = runCheck(repo);
  assert.strictEqual(got.list[0].line, `${SPEC} differs from the approved text of gate spec: change C-001 is open. Next: forgectl propose spec`);
  assert.strictEqual(got.list[0].action, 'forgectl propose spec');
  repo.write(SPEC, '# Spec\n\nnew rule, edited again\n');
  assert.match(runCheck(repo).list[0].line, /Next: forgectl change impact, then forgectl propose spec$/);
});

test('K03 and K04 are not reported in an agent worktree before wt sync', () => {
  const repo = newRepo();
  open(repo);
  repo.write(SPEC, '# Spec\n\nnew rule\n');
  const ctx = helper.ctxFor(repo, { origin: 'cli', command: 'wt' });
  ctx.lookup = Object.assign({}, ctx.lookup, { via: 'agent-worktree' });
  assert.deepStrictEqual(codes(check.run(ctx)), []);
  assert.deepStrictEqual(codes(runCheck(repo).list), ['K03']);
});

test('K04: a proposed document changed after it was presented', () => {
  const repo = newRepo();
  const ctx = arm(repo);
  store.append(ctx, 'gate.proposed', { gate: 'spec', hashes: { [SPEC]: store.hashKey(repo.top, SPEC) }, tree: null });
  assert.deepStrictEqual(runCheck(repo).list, []);
  repo.write(SPEC, '# Spec v2\n');
  const { list } = runCheck(repo);
  assert.deepStrictEqual(codes(list), ['K04']);
  assert.strictEqual(list[0].line, `${SPEC} changed after it was presented. Run: forgectl propose spec`);
  assert.strictEqual(list[0].level, 'warn');
});

test('K05: a docs-only commit and an amend keep the evidence; an edit and an untracked file make it stale', () => {
  const repo = newRepo();
  green(repo);
  assert.deepStrictEqual(runCheck(repo).list, []);
  repo.write('docs/inv-export/notes.md', 'notes\n');
  repo.commit('docs only');
  assert.deepStrictEqual(codes(runCheck(repo).list), []);
  repo.git(['commit', '-q', '--amend', '-m', 'docs only, amended']);
  assert.deepStrictEqual(codes(runCheck(repo).list).filter((code) => code !== 'K06'), []);
  repo.write('src/a.cs', 'changed\n');
  let got = runCheck(repo);
  assert.deepStrictEqual(codes(got.list).filter((code) => code !== 'K06'), ['K05']);
  const item = got.list.find((entry) => entry.code === 'K05');
  assert.strictEqual(item.line, 'code changed after the green run (1 file: src/a.cs). Run: forgectl verify --final');
  assert.strictEqual(item.level, 'warn');
  repo.write('src/a.cs', 'a\n');
  assert.deepStrictEqual(codes(runCheck(repo).list).filter((code) => code !== 'K06'), []);
  for (const name of ['w', 'x', 'y', 'z']) repo.write(`src/new-${name}.cs`, 'new\n');
  got = runCheck(repo);
  assert.strictEqual(got.list.find((entry) => entry.code === 'K05').line,
    'code changed after the green run (4 files: src/new-w.cs, src/new-x.cs, src/new-y.cs). Run: forgectl verify --final');
});

test('K05: in a milestone the line names verify --milestone; without evidence or a proposal the tree is not computed', () => {
  const repo = newRepo();
  const ctx = arm(repo, { tier: 'M' });
  repo.write('docs/inv-export/design.md', 'design\n');
  repo.write('docs/inv-export/plan.md', 'plan\n<!-- forge:tasks -->\ncards\n');
  helper.approveFixture(ctx, 'spec', [SPEC]);
  helper.approveFixture(ctx, 'design', ['docs/inv-export/design.md']);
  helper.approveFixture(ctx, 'plan', ['docs/inv-export/plan.md#contract'], { milestones: 2 });
  repo.write('src/a.cs', 'work in progress\n');
  const idle = helper.ctxFor(repo, { origin: 'cli' });
  let asked = 0;
  const realTree = idle.live.tree;
  idle.live.tree = () => { asked += 1; return realTree(); };
  assert.deepStrictEqual(check.run(idle), []);
  assert.strictEqual(asked, 0);
  store.append(ctx, 'verify.recorded', { scope: 'milestone', milestone: 1, verdict: 'green', tree: helper.ctxFor(repo).live.tree() });
  assert.deepStrictEqual(runCheck(repo).list, []);
  repo.write('src/b.cs', 'more\n');
  const { list } = runCheck(repo);
  assert.deepStrictEqual(codes(list), ['K05']);
  assert.strictEqual(list[0].line, 'code changed after the green run (1 file: src/b.cs). Run: forgectl verify --milestone');
});

test('K06: a rewritten history is reported as info; a new commit on top is not', () => {
  const repo = newRepo();
  const ctx = open(repo);
  repo.write('src/a.cs', 'second\n');
  repo.commit('second');
  store.append(helper.ctxFor(repo), 'note.added', { text: 'head moves forward' });
  repo.write('src/a.cs', 'third\n');
  repo.commit('third');
  assert.deepStrictEqual(runCheck(repo).list, []);
  store.append(helper.ctxFor(repo), 'note.added', { text: 'records the third commit' });
  repo.git(['reset', '-q', '--hard', 'HEAD~1']);
  const { list } = runCheck(repo);
  assert.deepStrictEqual(codes(list), ['K06']);
  assert.strictEqual(list[0].level, 'info');
  assert.strictEqual(list[0].line, 'history was rewritten since the last forge call. Evidence is checked by the code tree id, nothing is lost.');
  assert.deepStrictEqual(codes(runCheck(repo).list), []);
  assert.strictEqual(store.lockState(ctx).code, 'open');
});

test('K06: not reported in a child, task or agent checkout, where HEAD is not the HEAD of the record', () => {
  const repo = newRepo();
  open(repo);
  repo.write('src/a.cs', 'second\n');
  repo.commit('second');
  store.append(helper.ctxFor(repo), 'note.added', { text: 'records the second commit' });
  repo.git(['reset', '-q', '--hard', 'HEAD~1']);
  for (const side of [{ via: 'agent-worktree' }, { via: 'task-branch' }, { via: 'branch', branch: 'forge/f/wt-1' }]) {
    const ctx = helper.ctxFor(repo, { origin: 'cli', command: 'status' });
    ctx.lookup = Object.assign({}, ctx.lookup, side);
    assert.deepStrictEqual(codes(check.run(ctx)), [], JSON.stringify(side));
  }
  assert.deepStrictEqual(codes(runCheck(repo).list), ['K06']);
});

test('K07: the branch was renamed, or a new branch was cut from the feature branch', () => {
  const repo = newRepo();
  open(repo);
  repo.git(['branch', '-m', 'feature/invoice-export']);
  let got = runCheck(repo);
  assert.deepStrictEqual(codes(got.list), ['K07']);
  assert.strictEqual(got.list[0].level, 'warn');
  assert.strictEqual(got.list[0].line,
    'the feature inv-export belongs to branch feature/inv-export, this is feature/invoice-export. If the branch was renamed, the user types /forge:start to move it. Code on feature/invoice-export is not gated.');
  repo.git(['branch', '-m', 'feature/inv-export']);
  assert.deepStrictEqual(runCheck(repo).list, []);
  repo.git(['checkout', '-q', '-b', 'side']);
  got = runCheck(repo);
  assert.deepStrictEqual(codes(got.list), ['K07']);
  repo.write('src/a.cs', 'side work\n');
  repo.commit('side work');
  assert.deepStrictEqual(runCheck(repo).list, []);
});

test('K08: a git operation in progress', () => {
  const repo = newRepo();
  open(repo);
  const gitDir = path.join(repo.top, '.git');
  for (const [name, kind] of [['MERGE_HEAD', 'merge'], ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert']]) {
    fs.writeFileSync(path.join(gitDir, name), repo.git(['rev-parse', 'HEAD']) + '\n');
    const { list } = runCheck(repo);
    assert.deepStrictEqual(codes(list), ['K08'], name);
    assert.strictEqual(list[0].line, `a ${kind} is in progress. Finish it before verify.`);
    assert.strictEqual(list[0].level, 'info');
    fs.rmSync(path.join(gitDir, name));
  }
  fs.mkdirSync(path.join(gitDir, 'rebase-apply'));
  assert.strictEqual(runCheck(repo).list[0].line, 'a rebase is in progress. Finish it before verify.');
});

test('K09: the plugin version changed; forge.updated is appended once', () => {
  const repo = newRepo();
  const armed = open(repo);
  const plugin = path.join(repo.root, 'newer plugin');
  fs.mkdirSync(path.join(plugin, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'forge', version: '9.9.9' }));
  const first = runCheck(repo, { pluginRoot: plugin });
  assert.deepStrictEqual(codes(first.list), ['K09']);
  assert.strictEqual(first.list[0].level, 'info');
  assert.strictEqual(first.list[0].line, `forge was updated from ${armed.version} to 9.9.9. New lint rules apply to documents approved from now on.`);
  assert.deepStrictEqual(store.lastEvent(first.ctx, 'forge.updated').data, { from: armed.version, to: '9.9.9' });
  assert.deepStrictEqual(runCheck(repo, { pluginRoot: plugin }).list, []);
  assert.strictEqual(store.events(first.ctx, { type: 'forge.updated' }).length, 1);
  assert.deepStrictEqual(mismatches(first.ctx), []);
});

test('K10: the docs folder is missing or has another letter case', () => {
  const repo = newRepo();
  open(repo);
  const docs = path.join(repo.top, 'docs');
  fs.renameSync(path.join(docs, 'inv-export'), path.join(docs, 'inv-export-tmp'));
  fs.renameSync(path.join(docs, 'inv-export-tmp'), path.join(docs, 'Inv-Export'));
  let got = runCheck(repo);
  assert.ok(codes(got.list).includes('K10'));
  const item = got.list.find((entry) => entry.code === 'K10');
  assert.strictEqual(item.line, 'the docs folder docs/inv-export is missing or has another letter case. Run /forge:doctor');
  assert.strictEqual(item.level, 'warn');
  fs.rmSync(path.join(docs, 'Inv-Export'), { recursive: true });
  got = runCheck(repo);
  assert.deepStrictEqual(codes(got.list), ['K03', 'K10']);
});

test('K10 is silent while the docs folder is missing and nothing was proposed yet', () => {
  const repo = newRepo();
  arm(repo);
  fs.rmSync(path.join(repo.top, 'docs'), { recursive: true });
  assert.deepStrictEqual(runCheck(repo).list, []);
});

test('K11: a moved repository folder is fixed silently in the registry', () => {
  const repo = newRepo();
  const armed = open(repo);
  registry.write(armed.controlRoot, (reg) => { reg.branches['feature/inv-export'].home = path.join(repo.root, 'old place'); });
  const { ctx, list } = runCheck(repo);
  assert.deepStrictEqual(list.map((item) => [item.code, item.level, item.line]), [['K11', 'info', null]]);
  assert.strictEqual(registry.read(armed.controlRoot).branches['feature/inv-export'].home, repo.top);
  assert.deepStrictEqual(mismatches(ctx), []);
  assert.deepStrictEqual(runCheck(repo).list, []);
});

test('K12: a control record older than the ledger was refolded; no line', () => {
  const repo = newRepo();
  const armed = open(repo);
  const older = Object.assign({}, armed.feature.control, { ledger: { seq: 2, size: 100 } });
  fs.writeFileSync(armed.feature.paths.control, JSON.stringify(older));
  const { ctx, list } = runCheck(repo);
  assert.deepStrictEqual(list.map((item) => [item.code, item.level, item.line]), [['K12', 'info', null]]);
  assert.strictEqual(ctx.feature.control.ledger.seq, armed.feature.control.ledger.seq);
  store.append(ctx, 'cmd.run', { args: 'status', exit: 0, ms: 3 });
  assert.deepStrictEqual(runCheck(repo).list, []);
});

test('K13: a broken personal config.json is one warn line', () => {
  const repo = newRepo();
  open(repo);
  const env = helper.envFor(repo);
  fs.mkdirSync(env.FORGE_HOME, { recursive: true });
  fs.writeFileSync(path.join(env.FORGE_HOME, 'config.json'), '{ "selfApprove": ');
  const { list } = runCheck(repo, { env });
  assert.deepStrictEqual(list.map((item) => [item.code, item.level]), [['K13', 'warn']]);
  assert.match(list[0].line, /config\.json/);
});

test('every item has code, level, line and action; the list is sorted by code', () => {
  const repo = newRepo();
  green(repo);
  repo.write('src/a.cs', 'changed\n');
  repo.write(SPEC, '# changed\n');
  fs.writeFileSync(path.join(repo.top, '.git', 'MERGE_HEAD'), 'x\n');
  const { list } = runCheck(repo);
  assert.deepStrictEqual(codes(list), ['K03', 'K08']);
  for (const item of list) {
    for (const key of ['code', 'level', 'line', 'action']) assert.ok(key in item, key);
    assert.ok(['info', 'warn', 'block'].includes(item.level));
  }
});
