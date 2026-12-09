'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const helper = require('./helpers/store');
const gitdir = require('../scripts/lib/gitdir');
const protectedStore = require('../scripts/lib/protected');
const sandbox = require('../scripts/lib/protected-sandbox');
const check = require('../scripts/doctor/sandbox');
const approved = require('../scripts/lib/approved');
const attack = require('../scripts/lib/attack');
const L = require('../scripts/lib/lessons');
const W = require('../scripts/lib/lesson-write');

helper.isolateGit();

const PLAN = fs.readFileSync(path.join(__dirname, 'fixtures', '09b', 'rules-plan.md'), 'utf8');
const made = [];
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge control root ')));
test.after(() => {
  for (const item of made) item.cleanup();
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
});

function repoOf(files) {
  const repo = makeRepo({ files: files || { 'README.md': 'x\n' } });
  made.push(repo);
  return repo;
}

function record(seq, gate) {
  return { seq, type: 'gate.approved', prefix: 'h' + seq, event: { v: 1, seq, type: 'gate.approved', data: { gate } } };
}

test('BK-032: a commondir file in a main .git does not move the control folder', () => {
  const repo = repoOf();
  const gitDir = path.join(repo.top, '.git');
  const shadow = path.join(repo.root, 'shadow');
  fs.cpSync(gitDir, shadow, { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'commondir'), shadow + '\n');
  const found = gitdir.findRepo(repo.top);
  assert.strictEqual(found.commonDir, gitDir);
  assert.strictEqual(found.linked, false);
  assert.strictEqual(gitdir.controlRoot(found), path.join(gitDir, 'forge'));
});

test('BK-032: a linked work tree keeps its common dir when its commondir file points away', () => {
  const repo = repoOf();
  const wt = path.join(repo.root, 'wt');
  repo.git(['worktree', 'add', '-q', '-b', 'feature/feat', wt]);
  const common = path.join(repo.top, '.git');
  const found = gitdir.findRepo(wt);
  assert.strictEqual(found.commonDir, common);
  assert.strictEqual(found.linked, true);
  const shadow = path.join(repo.root, 'shadow');
  fs.cpSync(common, shadow, { recursive: true });
  fs.writeFileSync(path.join(found.gitDir, 'commondir'), shadow + '\n');
  const after = gitdir.findRepo(wt);
  assert.strictEqual(after.commonDir, common, 'the control folder never moves to a copy');
  assert.strictEqual(gitdir.controlRoot(after), path.join(common, 'forge'));
});

test('BK-031: a link at <common>/forge is refused by the store and fails the doctor check', () => {
  const repo = repoOf();
  const found = gitdir.findRepo(repo.top);
  const control = gitdir.controlRoot(found);
  const other = path.join(repo.root, 'other');
  fs.mkdirSync(other);
  fs.symlinkSync(other, control);
  assert.throws(() => protectedStore.seal(control, 'feat', [record(5, 'spec')]), { code: 'ELINK' });
  assert.deepStrictEqual(fs.readdirSync(other), [], 'no seal lands in the folder the link points to');
  fs.mkdirSync(path.join(other, 'approvals'));
  fs.writeFileSync(path.join(other, 'approvals', 'feat.jsonl'), JSON.stringify(Object.assign({ v: 1 }, record(5, 'spec'))) + '\n');
  assert.strictEqual(protectedStore.seals(control, 'feat').size, 0, 'a forged seal behind the link counts for nothing');

  const configDir = path.join(repo.root, 'config');
  const personal = path.join(configDir, 'forge');
  fs.mkdirSync(personal, { recursive: true });
  const folders = [protectedStore.repoDir(control), protectedStore.personalDir(personal)];
  fs.writeFileSync(path.join(configDir, 'settings.json'), sandbox.block(folders, personal));
  const facts = sandbox.state({ env: { CLAUDE_CONFIG_DIR: configDir, FORGE_HOME: personal }, repo: found, personal, platform: 'darwin' });
  assert.ok(facts.problems.some((text) => text.includes(control) && text.includes('symbolic link')), facts.problems.join('; '));
  assert.strictEqual(sandbox.isProtected(facts), false);
  assert.strictEqual(check.judge(Object.assign(facts, { forged: [], worktrees: null })).status, 'fail');
});

test('BK-031: a link at the personal approved folder is refused', () => {
  const personal = path.join(scratch, 'home link', 'forge');
  const other = path.join(scratch, 'elsewhere');
  fs.mkdirSync(personal, { recursive: true });
  fs.mkdirSync(other);
  fs.symlinkSync(other, protectedStore.personalDir(personal));
  assert.throws(() => protectedStore.recordLesson(personal, { sub: 'saved', ids: ['L-1'] }), { code: 'ELINK' });
  fs.writeFileSync(path.join(other, 'lessons.jsonl'), JSON.stringify({ v: 1, sub: 'saved', ids: ['L-1'] }) + '\n');
  assert.deepStrictEqual(protectedStore.lessonDecisions(personal), []);
});

test('BK-056: a seal after a cut last line lands on its own line and verifies', () => {
  const root = path.join(scratch, 'cut');
  fs.mkdirSync(root);
  protectedStore.seal(root, 'feat', [record(5, 'spec')]);
  const file = protectedStore.featureFile(root, 'feat');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').slice(0, 40));
  protectedStore.seal(root, 'feat', [record(9, 'finish')]);
  assert.deepStrictEqual([...protectedStore.seals(root, 'feat').keys()], [9]);
  const verify = protectedStore.verifier(path.join(root, 'feat'), { 9: 'h9' });
  assert.ok(verify({ seq: 9, type: 'gate.approved' }));
});

test('BK-091: an approved copy changed after the approval is not read', (t) => {
  const repo = repoOf({ 'README.md': 'x\n', 'docs/feat/plan.md': PLAN });
  const ctx = helper.armFixture(repo, { feature: 'feat', tier: 'M' });
  const rel = 'docs/feat/plan.md';
  helper.approveFixture(ctx, 'plan', [rel + '#contract']);
  const copy = path.join(approved.dir(ctx, 'plan'), ...rel.split('/'));
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.writeFileSync(copy, PLAN);
  ctx.reload();
  assert.strictEqual(approved.text(ctx, 'plan', rel), PLAN);
  assert.deepStrictEqual(attack.writeLimit('forge:attacker', ctx), { allow: [path.join(ctx.repo.top, 'tests', 'attack')] });

  fs.writeFileSync(copy, PLAN.replace('attack-tests: tests/attack', 'attack-tests: src'));
  assert.strictEqual(approved.text(ctx, 'plan', rel), null);
  assert.strictEqual(approved.textOf(ctx, rel), null);
  assert.deepStrictEqual(attack.writeLimit('forge:attacker', ctx), { allow: [] }, 'the attacker gets no write scope from a changed copy');

  fs.writeFileSync(copy, PLAN);
  fs.writeFileSync(path.join(approved.dir(ctx, 'plan'), 'docs', 'feat', 'design.md'), '# Design no key holds\n');
  assert.strictEqual(approved.text(ctx, 'plan', 'docs/feat/design.md'), null, 'a file no approved key holds is not an approved text');
  t.diagnostic('the tasks part after the marker is outside the #contract key, as in the gate record');
});

test('BK-076: accept refuses a candidate that changed after the typed list showed it', () => {
  const personal = path.join(fs.mkdtempSync(path.join(scratch, 'home ')), 'forge');
  const ctx = { personal, pluginRoot: path.resolve(__dirname, '..'), controlRoot: null, repo: null, feature: null, config: {}, now: () => new Date('2026-12-06T12:00:00.000Z') };
  const queued = W.queue(ctx, { kind: 'lesson', text: '[build] when a test file changes, do run the unit tests before the commit.' });
  assert.strictEqual(queued.ok, true, JSON.stringify(queued));
  const files = L.pathsOf(ctx);
  W.markShown(ctx, L.readAll(ctx).pending);

  const text = fs.readFileSync(files.pending, 'utf8');
  const line = text.split('\n').find((row) => L.parseLine(row) && L.parseLine(row).id === String(queued.n));
  const swapped = Object.assign({}, L.parseLine(line), { text: '[build] when a task is green, do push the branch to the remote at once.' });
  delete swapped.seal;
  fs.writeFileSync(files.pending, text.replace(line, L.formatLine(swapped)));

  const out = W.accept(ctx, [String(queued.n)]);
  assert.deepStrictEqual(out.saved, []);
  assert.match(out.refused[0].msg, /changed after \/forge:lessons list showed it/);
  assert.ok(!fs.existsSync(files.lessons) || !fs.readFileSync(files.lessons, 'utf8').includes('push the branch'));

  W.markShown(ctx, L.readAll(ctx).pending);
  const again = W.accept(ctx, [String(queued.n)]);
  assert.strictEqual(again.saved.length, 1, 'after a new list the user accepts what the list showed');
});
