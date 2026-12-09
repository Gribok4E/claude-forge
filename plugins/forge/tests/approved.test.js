'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const helper = require('./helpers/store');
const approved = require('../scripts/lib/approved');
const gates = require('../scripts/commands/propose').lib;

const FILES = {
  'src/app.cs': 'class App {}\n',
  'docs/feat/spec.md': '# Spec\r\n\r\nR-001 one rule\r\n',
  'docs/feat/design.md': '# Design\n',
  'docs/feat/ui/kit/page.html': '<p>kit</p>\n',
};

let repo;
let ctx;

function put(dir, rel, text) {
  const file = path.join(dir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function approve(gate, rel, text, work) {
  if (work !== undefined) repo.write(rel, work);
  helper.approveFixture(ctx, gate, [rel]);
  put(approved.dir(ctx, gate), rel, text);
  ctx.reload();
}

test.before(() => {
  helper.isolateGit();
  repo = makeRepo({ files: FILES });
  ctx = helper.armFixture(repo, { feature: 'feat', tier: 'M' });
});
test.after(() => repo.cleanup());

test('dir: the folders of propose and of the typed approval', () => {
  assert.strictEqual(approved.dir(ctx, 'spec'), path.join(ctx.feature.paths.approved, 'spec'));
  assert.strictEqual(approved.dir(ctx, 'spec'), gates.approvedDir(ctx, 'spec'));
  assert.strictEqual(approved.dir(ctx, 'spec', 'approved'), approved.dir(ctx, 'spec'));
  assert.strictEqual(approved.dir(ctx, 'm2', 'presented'), gates.presentedDir(ctx, 'm2'));
  assert.strictEqual(approved.dir(ctx, 'M2', 'presented'), gates.presentedDir(ctx, 'm2'));
});

test('dir: a bad gate name or kind throws with a code', () => {
  for (const gate of ['', '..', '../x', 'a/b', 'a\\b', null, undefined, 7, 'spec ']) {
    assert.throws(() => approved.dir(ctx, gate), { code: 'EGATE' }, String(gate));
  }
  assert.throws(() => approved.dir(ctx, 'spec', 'logs'), { code: 'EKIND' });
  const bare = helper.ctxFor(makeBare());
  assert.throws(() => approved.dir(bare, 'spec'), { code: 'ENOFEATURE' });
});

let bareRepo = null;
function makeBare() {
  bareRepo = bareRepo || makeRepo({ files: { 'a.txt': 'a\n' } });
  return bareRepo;
}
test.after(() => bareRepo && bareRepo.cleanup());

test('text: null before an approval, the stored copy after it', () => {
  assert.strictEqual(approved.text(ctx, 'spec', 'docs/feat/spec.md'), null);
  approve('spec', 'docs/feat/spec.md', '# Spec\n\nR-001 one rule\n');
  assert.strictEqual(approved.text(ctx, 'spec', 'docs/feat/spec.md'), '# Spec\n\nR-001 one rule\n');
  assert.strictEqual(approved.text(ctx, 'spec', 'docs\\feat\\spec.md'), '# Spec\n\nR-001 one rule\n');
  assert.strictEqual(approved.text(ctx, 'spec', 'docs/feat/design.md'), null);
  assert.strictEqual(approved.text(ctx, 'design', 'docs/feat/spec.md'), null);
});

test('text: the copy is read, not the work tree', () => {
  repo.write('docs/feat/spec.md', '# Spec\n\nchanged after the approval\n');
  assert.strictEqual(approved.text(ctx, 'spec', 'docs/feat/spec.md'), '# Spec\n\nR-001 one rule\n');
});

test('text: a path that leaves the folder, a folder, a bad gate and a ctx without a feature give null', () => {
  put(ctx.feature.dir, 'secret.txt', 'not an approved text\n');
  for (const rel of ['../../secret.txt', '../secret.txt', '/etc/hosts', path.join(ctx.feature.dir, 'secret.txt'), '', '.', 'docs/feat', null, undefined, 7]) {
    assert.strictEqual(approved.text(ctx, 'spec', rel), null, String(rel));
  }
  assert.strictEqual(approved.text(ctx, '../presented', 'docs/feat/spec.md'), null);
  assert.strictEqual(approved.text(helper.ctxFor(makeBare()), 'spec', 'a.txt'), null);
});

test('text: a BOM is removed', () => {
  approve('bom', 'docs/feat/bom.md', '\uFEFF# Bom\n', '# Bom\n');
  assert.strictEqual(approved.text(ctx, 'bom', 'docs/feat/bom.md'), '# Bom\n');
});

test('textOf: the newest approved gate that holds the file', () => {
  assert.strictEqual(approved.textOf(ctx, 'docs/feat/design.md'), null);
  approve('design', 'docs/feat/design.md', '# Design\n');
  assert.deepStrictEqual(approved.textOf(ctx, 'docs/feat/design.md'), { gate: 'design', text: '# Design\n' });
  assert.deepStrictEqual(approved.textOf(ctx, 'docs/feat/spec.md'), { gate: 'spec', text: '# Spec\n\nR-001 one rule\n' });
  put(approved.dir(ctx, 'design'), 'docs/feat/spec.md', '# Spec no key of the design gate holds\n');
  assert.deepStrictEqual(approved.textOf(ctx, 'docs/feat/spec.md'), { gate: 'spec', text: '# Spec\n\nR-001 one rule\n' });
  approve('design', 'docs/feat/spec.md', '# Spec as shown at the design gate\n', '# Spec as shown at the design gate\n');
  assert.deepStrictEqual(approved.textOf(ctx, 'docs/feat/spec.md'), { gate: 'design', text: '# Spec as shown at the design gate\n' });
  approve('spec', 'docs/feat/spec.md', '# Spec, approved again\n', '# Spec, approved again\n');
  assert.deepStrictEqual(approved.textOf(ctx, 'docs/feat/spec.md'), { gate: 'spec', text: '# Spec, approved again\n' });
});

test('textOf: a folder of a gate that is not approved is not read', () => {
  repo.write('docs/feat/plan.md', '# Plan\n');
  require('../scripts/lib/store').append(ctx, 'gate.proposed', { gate: 'plan', hashes: {}, tree: null });
  ctx.reload();
  assert.ok(ctx.feature.control.gates.plan && ctx.feature.control.gates.plan.approved === null);
  put(approved.dir(ctx, 'plan'), 'docs/feat/plan.md', '# Plan, proposed and never approved\n');
  assert.strictEqual(approved.textOf(ctx, 'docs/feat/plan.md'), null);
  assert.strictEqual(approved.text(ctx, 'plan', 'docs/feat/plan.md'), null, 'a gate that is not approved has no approved text');
  assert.strictEqual(approved.textOf(ctx, '../../secret.txt'), null);
  assert.strictEqual(approved.textOf(helper.ctxFor(makeBare()), 'a.txt'), null);
});

test('presented: every file of the proposal, sorted, without the manifest', () => {
  assert.deepStrictEqual(approved.presented(ctx, 'plan'), []);
  const dir = approved.dir(ctx, 'plan', 'presented');
  put(dir, 'docs/feat/plan.md', '# Plan\n');
  put(dir, 'docs/feat/ui/kit/page.html', '<p>kit</p>\n');
  put(dir, gates.MANIFEST, '{}\n');
  assert.deepStrictEqual(approved.presented(ctx, 'plan'), [
    { rel: 'docs/feat/plan.md', text: '# Plan\n' },
    { rel: 'docs/feat/ui/kit/page.html', text: '<p>kit</p>\n' },
  ]);
  assert.deepStrictEqual(approved.presented(ctx, '../approved/spec'), []);
  assert.deepStrictEqual(approved.presented(helper.ctxFor(makeBare()), 'plan'), []);
});

test('presented: the copies that propose writes are found', () => {
  gates.copyInto(ctx.repo.top, ['docs/feat/design.md'], gates.presentedDir(ctx, 'design'));
  assert.deepStrictEqual(approved.presented(ctx, 'design'), [{ rel: 'docs/feat/design.md', text: '# Design\n' }]);
});

test('the module starts no child process and writes nothing', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'lib', 'approved.js'), 'utf8');
  assert.ok(!/child_process|writeFile|mkdir|rmSync|appendFile/.test(text));
});
