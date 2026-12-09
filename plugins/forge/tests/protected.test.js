'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const protectedStore = require('../scripts/lib/protected');
const store = require('../scripts/lib/store');
const ledger = require('../scripts/lib/ledger');
const control = require('../scripts/lib/control');
const helper = require('./helpers/store');
const { makeRepo } = require('./helpers/repo');

const made = [];
test.after(() => {
  for (const item of made) item.cleanup();
});

function armed() {
  helper.isolateGit();
  const repo = makeRepo({ files: { 'docs/feat/spec.md': '# Spec\n\nR-001 one rule\n', 'src/app.cs': 'class App {}\n' } });
  made.push(repo);
  const ctx = helper.armFixture(repo, { feature: 'feat', tier: 'S' });
  const featureDir = path.join(ctx.controlRoot, 'feat');
  return { repo, ctx, featureDir, ledgerFile: path.join(featureDir, 'ledger.jsonl') };
}

function cliCtx(item) {
  return helper.ctxFor(item.repo, { origin: 'cli', command: 'test' });
}

function lastLine(file) {
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
}

function forgeLine(item, type, data) {
  const last = lastLine(item.ledgerFile);
  const line = { v: 1, seq: last.seq + 1, t: new Date().toISOString(), type, by: 'typed', cmd: 'approve', session: helper.SESSION, head: null, forge: '1.0.0', data };
  fs.appendFileSync(item.ledgerFile, JSON.stringify(line) + '\n');
  return line;
}

function specHashes(item) {
  return { 'docs/feat/spec.md': store.hashKey(item.repo.top, 'docs/feat/spec.md') };
}

test('paths: the protected folders are <control>/approvals and <personal>/approved; "approvals" is no feature name', () => {
  assert.strictEqual(protectedStore.repoDir(path.join('x', 'forge')), path.join('x', 'forge', 'approvals'));
  assert.strictEqual(protectedStore.personalDir(path.join('h', 'forge')), path.join('h', 'forge', 'approved'));
  assert.strictEqual(require('../scripts/lib/paths').validFeatureName('approvals'), false);
});

test('a gate.approved line appended to the ledger by hand opens nothing: no seal', () => {
  const item = armed();
  store.append(item.ctx, 'gate.proposed', { gate: 'spec', hashes: specHashes(item), tree: null });
  forgeLine(item, 'gate.approved', { gate: 'spec', hashes: specHashes(item), tree: null, lintSet: '1' });
  forgeLine(item, 'feature.paused', {});
  assert.strictEqual(store.gateView(item.repo.top).lock.code, 'locked');
  const ctx = cliCtx(item);
  assert.strictEqual(ctx.feature.control.gates.spec.approved, null);
  assert.strictEqual(ctx.feature.control.state, 'armed');
  assert.deepStrictEqual(store.events(ctx, { type: ['gate.approved', 'feature.paused'] }), []);
  const unsealed = protectedStore.unsealed(item.featureDir, ledger.read(item.ledgerFile));
  assert.deepStrictEqual(unsealed.map((e) => e.type), ['gate.approved', 'feature.paused']);
});

test('a typed append seals the event; the sealed copy counts, also when the ledger line is edited later', () => {
  const item = armed();
  helper.approveFixture(item.ctx, 'spec', ['docs/feat/spec.md']);
  assert.strictEqual(store.gateView(item.repo.top).lock.code, 'open');
  const seals = protectedStore.seals(item.ctx.controlRoot, 'feat');
  assert.deepStrictEqual([...seals.keys()], [lastLine(item.ledgerFile).seq]);
  const lines = fs.readFileSync(item.ledgerFile, 'utf8').trim().split('\n');
  lines.push(lines.pop().replace(/"docs\/feat\/spec.md":"[^"]+"/, '"docs/feat/spec.md":"sha256:forged"'));
  fs.writeFileSync(item.ledgerFile, lines.join('\n') + '\n');
  const ctx = cliCtx(item);
  const event = store.lastEvent(ctx, 'gate.approved');
  assert.deepStrictEqual(event.data.hashes, specHashes(item), 'the sealed copy, not the edited line');
  assert.strictEqual(store.gateView(item.repo.top).lock.code, 'open');
});

test('a seal counts only for the same ledger bytes before the line: a rewritten history drops it', () => {
  const item = armed();
  helper.approveFixture(item.ctx, 'spec', ['docs/feat/spec.md']);
  const text = fs.readFileSync(item.ledgerFile, 'utf8');
  fs.writeFileSync(item.ledgerFile, text.replace('"idea":"fixture feature"', '"idea":"another feature"'));
  assert.strictEqual(store.gateView(item.repo.top).lock.code, 'locked');
  assert.deepStrictEqual(store.events(cliCtx(item), { type: 'gate.approved' }), []);
});

test('a copied approval line under a new seq is not sealed', () => {
  const item = armed();
  helper.approveFixture(item.ctx, 'spec', ['docs/feat/spec.md']);
  const approved = lastLine(item.ledgerFile);
  fs.writeFileSync(path.join(item.repo.top, 'docs', 'feat', 'spec.md'), '# Spec\n\nchanged\n');
  store.append(item.ctx, 'gate.proposed', { gate: 'spec', hashes: specHashes(item), tree: null });
  forgeLine(item, 'gate.approved', Object.assign({}, approved.data, { hashes: specHashes(item) }));
  assert.strictEqual(store.gateView(item.repo.top).lock.code, 'locked');
  assert.strictEqual(store.events(cliCtx(item), { type: 'gate.approved' }).length, 1);
});

test('a forged control.json is not used by the gate: the hook folds the ledger and the seals', () => {
  const item = armed();
  store.append(item.ctx, 'gate.proposed', { gate: 'spec', hashes: specHashes(item), tree: null });
  const file = path.join(item.featureDir, 'control.json');
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  record.gates.spec.approved = { seq: 2, t: record.gates.spec.proposed.t, hashes: specHashes(item), tree: null, forge: '1.0.0', lintSet: '1' };
  record.gates.spec.proposed = null;
  fs.writeFileSync(file, JSON.stringify(record));
  assert.strictEqual(store.gateView(item.repo.top).lock.code, 'locked');
  assert.strictEqual(store.control(cliCtx(item)).gates.spec.approved, null);
  record.sealed = 99;
  fs.writeFileSync(file, JSON.stringify(record));
  assert.strictEqual(control.load(item.featureDir).gates.spec.approved, null, 'a cache with another seal size is folded again');
});

test('a typed append from a process that cannot write the protected folder (the sandbox) fails and counts for nothing', { skip: process.platform === 'win32' || (process.getuid && process.getuid() === 0) ? 'needs folder rights' : false }, () => {
  const item = armed();
  store.append(item.ctx, 'gate.proposed', { gate: 'spec', hashes: specHashes(item), tree: null });
  const dir = protectedStore.repoDir(item.ctx.controlRoot);
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, 0o500);
  try {
    assert.throws(() => store.append(item.ctx, 'gate.approved', { gate: 'spec', hashes: specHashes(item), tree: null, lintSet: '1' }), { code: 'EACCES' });
  } finally {
    fs.chmodSync(dir, 0o700);
  }
  assert.strictEqual(lastLine(item.ledgerFile).type, 'gate.approved', 'the line is in the ledger');
  assert.strictEqual(store.gateView(item.repo.top).lock.code, 'locked');
  assert.deepStrictEqual(protectedStore.unsealed(item.featureDir, ledger.read(item.ledgerFile)).map((e) => e.type), ['gate.approved']);
});

test('a cli origin cannot append a typed-only event at all', () => {
  const item = armed();
  assert.throws(() => store.append(cliCtx(item), 'gate.approved', { gate: 'spec', hashes: {} }), { code: 'ETYPED' });
});

test('seals: broken lines and seals of another type are skipped; of two seals of one seq the one that fits counts', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge protected ')));
  made.push({ cleanup: () => fs.rmSync(root, { recursive: true, force: true }) });
  const featureDir = path.join(root, 'feat');
  const ev = (seq, type, data) => ({ v: 1, seq, t: 't', type, by: 'typed', data });
  protectedStore.seal(root, 'feat', [{ seq: 4, type: 'gate.approved', prefix: 'old', event: ev(4, 'gate.approved', { gate: 'old' }) }]);
  fs.appendFileSync(protectedStore.featureFile(root, 'feat'), 'not json\n{"v":1,"seq":5}\n');
  protectedStore.seal(root, 'feat', [{ seq: 4, type: 'gate.approved', prefix: 'new', event: ev(4, 'gate.approved', { gate: 'new' }) }]);
  assert.strictEqual(protectedStore.verifier(featureDir, { 4: 'new' })(ev(4, 'gate.approved', {})).data.gate, 'new');
  assert.strictEqual(protectedStore.verifier(featureDir, { 4: 'old' })(ev(4, 'gate.approved', {})).data.gate, 'old');
  assert.strictEqual(protectedStore.verifier(featureDir, { 4: 'new' })(ev(4, 'feature.paused', {})), null);
  assert.strictEqual(protectedStore.verifier(featureDir, {})(ev(4, 'gate.approved', {})), null);
  assert.strictEqual(protectedStore.size(root, 'none'), 0);
});

test('lessons: decisions of the user are kept in the protected personal folder', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge protected ')));
  made.push({ cleanup: () => fs.rmSync(root, { recursive: true, force: true }) });
  assert.deepStrictEqual(protectedStore.lessonDecisions(root), []);
  protectedStore.recordLesson(root, { sub: 'accept', ids: ['14'], session: 's', t: 'x' });
  fs.appendFileSync(path.join(root, 'approved', 'lessons.jsonl'), '{"v":1,"sub":"accept"}\n');
  assert.deepStrictEqual(protectedStore.lessonDecisions(root).map((row) => [row.sub, row.ids]), [['accept', ['14']]]);
  protectedStore.recordLesson(root, [{ sub: 'saved', ids: ['L-aaaaaa'] }, { sub: 'leveled', ids: ['L-aaaaaa'], level: 'block' }]);
  protectedStore.recordLesson(root, []);
  assert.deepStrictEqual(protectedStore.lessonDecisions(root).map((row) => [row.v, row.sub, row.level || null]), [[1, 'accept', null], [1, 'saved', null], [1, 'leveled', 'block']]);
});

test('registry.json is not trusted: a row set to "done", a removed row or a removed file keeps the code locked', () => {
  const item = armed();
  const registry = require('../scripts/lib/registry');
  const file = path.join(item.ctx.controlRoot, 'registry.json');
  const branch = item.ctx.branch;
  registry.write(item.ctx.controlRoot, (reg) => { reg.branches[branch].state = 'done'; });
  assert.strictEqual(store.gateView(item.repo.top).lock.code, 'locked');
  assert.strictEqual(cliCtx(item).feature.name, 'feat');
  registry.write(item.ctx.controlRoot, (reg) => { reg.branches.other = reg.branches[branch]; delete reg.branches[branch]; });
  assert.strictEqual(store.gateView(item.repo.top).lock.code, 'locked');
  fs.rmSync(file);
  const view = store.gateView(item.repo.top);
  assert.strictEqual(view.armed, true);
  assert.strictEqual(view.lock.code, 'locked');
  assert.strictEqual(cliCtx(item).lookup.feature, 'feat');
});

test('registry.json: "done" counts only with a sealed finish approval', () => {
  const item = armed();
  forgeLine(item, 'gate.approved', { gate: 'finish', hashes: {}, tree: null, lintSet: '1' });
  const registry = require('../scripts/lib/registry');
  registry.write(item.ctx.controlRoot, (reg) => { reg.branches[item.ctx.branch].state = 'done'; });
  const found = registry.lookup(require('../scripts/lib/gitdir').findRepo(item.repo.top));
  assert.strictEqual(found.state, 'armed');
  assert.strictEqual(found.armed, true);
});

test('control.json is not trusted: a forged spec approval with the right sizes opens nothing and does not survive an append', () => {
  const item = armed();
  const real = control.load(item.featureDir);
  const forged = JSON.parse(JSON.stringify(real));
  forged.gates.spec = { approved: { seq: 1, t: 'x', hashes: specHashes(item), tree: null, forge: null, lintSet: '1' }, proposed: null, proposals: 0 };
  fs.writeFileSync(path.join(item.featureDir, 'control.json'), JSON.stringify(forged));
  assert.strictEqual(cliCtx(item).feature.control.gates.spec, undefined);
  assert.strictEqual(store.lockState(cliCtx(item)).code, 'locked');
  const ctx = cliCtx(item);
  store.append(ctx, 'note.added', { text: 'x' });
  const cache = JSON.parse(fs.readFileSync(path.join(item.featureDir, 'control.json'), 'utf8'));
  assert.strictEqual(cache.gates.spec, undefined);
  assert.strictEqual(cliCtx(item).feature.control.gates.spec, undefined);
});

test('registry.json is not trusted in an agent worktree: a row set to "done" or a removed file keeps the feature armed there', () => {
  const item = armed();
  const registry = require('../scripts/lib/registry');
  const gitdir = require('../scripts/lib/gitdir');
  const wt = path.join(item.repo.root, 'wt agent');
  item.repo.git(['worktree', 'add', '-q', '-b', 'worktree-agent-zz99', wt]);
  const look = () => registry.lookup(gitdir.findRepo(wt));
  assert.deepStrictEqual([look().armed, look().feature], [true, 'feat']);
  registry.write(item.ctx.controlRoot, (reg) => { reg.branches[item.ctx.branch].state = 'done'; });
  assert.deepStrictEqual([look().armed, look().feature], [true, 'feat']);
  fs.rmSync(path.join(item.ctx.controlRoot, 'registry.json'));
  assert.deepStrictEqual([look().armed, look().feature], [true, 'feat']);
});
