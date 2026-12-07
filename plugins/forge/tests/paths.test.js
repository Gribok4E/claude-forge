'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const paths = require('../scripts/lib/paths');

let dir;
let caseBlind = false;
test.before(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge paths ')));
  fs.mkdirSync(path.join(dir, 'Docs', 'Inv-Export'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Docs', 'Inv-Export', 'Spec.md'), 'x');
  caseBlind = fs.existsSync(path.join(dir, 'docs'));
});
test.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

test('featurePaths: the entries of the feature folder', () => {
  const root = path.join(dir, '.git', 'forge');
  const p = paths.featurePaths(root, 'inv-export');
  assert.strictEqual(p.dir, path.join(root, 'inv-export'));
  assert.strictEqual(p.control, path.join(root, 'inv-export', 'control.json'));
  assert.strictEqual(p.ledger, path.join(root, 'inv-export', 'ledger.jsonl'));
  assert.strictEqual(p.lock, path.join(root, 'inv-export', 'lock'));
  assert.deepStrictEqual(Object.keys(p).sort(), ['approved', 'baseline', 'control', 'created', 'dir', 'evidence', 'held', 'ledger', 'lock', 'logs']);
  assert.strictEqual(paths.controlRootOf({ commonDir: path.join(dir, '.git') }), root);
});

test('personalRoot: FORGE_HOME, then CLAUDE_CONFIG_DIR, then the home folder', () => {
  const a = path.join(dir, 'fh');
  const b = path.join(dir, 'cc');
  assert.strictEqual(paths.personalRoot({ FORGE_HOME: a, CLAUDE_CONFIG_DIR: b }), a);
  assert.strictEqual(paths.personalRoot({ CLAUDE_CONFIG_DIR: b }), path.join(b, 'forge'));
  assert.strictEqual(paths.personalRoot({}), path.join(os.homedir(), '.claude', 'forge'));
});

test('repoHash and tempRoot: 12 hex characters, the same for another spelling of the common dir', () => {
  const repo = { commonDir: path.join(dir, 'Docs') };
  const hash = paths.repoHash(repo);
  assert.match(hash, /^[0-9a-f]{12}$/);
  assert.strictEqual(paths.repoHash({ commonDir: path.join(dir, 'Docs', 'Inv-Export', '..') }), hash);
  assert.notStrictEqual(paths.repoHash({ commonDir: dir }), hash);
  assert.strictEqual(paths.tempRoot(repo), path.join(os.tmpdir(), 'forge-' + hash));
});

test('canon: lower case, forward slashes, real parent, works for a path that does not exist', () => {
  const c = paths.canon(path.join(dir, 'Docs', 'New Folder', 'File.MD'));
  assert.strictEqual(c, (dir.replace(/\\/g, '/') + '/Docs/New Folder/File.MD').toLowerCase());
  assert.strictEqual(paths.canon('Docs\\Inv-Export', dir), (dir.replace(/\\/g, '/') + '/docs/inv-export').toLowerCase());
});

test('canon: a symlinked parent gives the real path', { skip: process.platform === 'win32' }, () => {
  fs.symlinkSync(path.join(dir, 'Docs'), path.join(dir, 'link'));
  assert.strictEqual(paths.canon(path.join(dir, 'link', 'new.md')), paths.canon(path.join(dir, 'Docs', 'new.md')));
  assert.ok(paths.same(path.join(dir, 'link', 'Inv-Export'), path.join(dir, 'Docs', 'Inv-Export')));
});

test('same and isInside compare canonical forms', () => {
  assert.ok(paths.same(path.join(dir, 'DOCS', 'x.md'), path.join(dir, 'docs', 'X.md')));
  assert.ok(!paths.same(path.join(dir, 'Docs'), path.join(dir, 'Docs2')));
  assert.ok(paths.isInside(path.join(dir, 'Docs', 'a', 'b.md'), path.join(dir, 'docs')));
  assert.ok(paths.isInside(path.join(dir, 'Docs'), path.join(dir, 'Docs')));
  assert.ok(!paths.isInside(path.join(dir, 'Docs2', 'a'), path.join(dir, 'Docs')));
  assert.ok(!paths.isInside(dir, path.join(dir, 'Docs')));
  assert.strictEqual(paths.inside, paths.isInside);
});

test('toRel: repo-relative, forward slashes, null outside', () => {
  assert.strictEqual(paths.toRel(dir, path.join(dir, 'Docs', 'Inv-Export', 'Spec.md')), 'Docs/Inv-Export/Spec.md');
  assert.strictEqual(paths.toRel(dir, path.join(dir, 'src', 'New.cs')), 'src/New.cs');
  assert.strictEqual(paths.toRel(dir, dir), '');
  assert.strictEqual(paths.toRel(path.join(dir, 'Docs'), path.join(dir, 'other.txt')), null);
});

test('toRel: gives the letter case on disk', () => {
  if (!caseBlind) return;
  assert.strictEqual(paths.toRel(dir, path.join(dir, 'docs', 'inv-export', 'spec.md')), 'Docs/Inv-Export/Spec.md');
});

test('findDir: the spelling on disk, null when missing or not a folder', () => {
  assert.deepStrictEqual(paths.findDir(dir, 'docs/inv-export'), { rel: 'Docs/Inv-Export', clash: [] });
  assert.deepStrictEqual(paths.findDir(dir, 'Docs\\Inv-Export/'), { rel: 'Docs/Inv-Export', clash: [] });
  assert.strictEqual(paths.findDir(dir, 'docs/none').rel, null);
  assert.strictEqual(paths.findDir(dir, 'docs/inv-export/spec.md').rel, null);
  assert.strictEqual(paths.findDir(dir, '../x').rel, null);
  assert.strictEqual(paths.findDir(dir, '').rel, null);
});

test('findDir: two folders that differ by case only are a clash', () => {
  if (caseBlind) return;
  fs.mkdirSync(path.join(dir, 'docs', 'inv-export'), { recursive: true });
  const found = paths.findDir(dir, 'docs/inv-export');
  assert.strictEqual(found.rel, 'docs/inv-export');
  assert.deepStrictEqual(found.clash.sort(), ['Docs', 'docs']);
});

test('validFeatureName: pattern and reserved names', () => {
  for (const name of ['inv-export', 'a', '9lives', 'x'.repeat(64)]) assert.ok(paths.validFeatureName(name), name);
  for (const name of ['', 'Inv', '-a', 'a_b', 'a/b', 'x'.repeat(65), 'tickets', 'logs', 'cache', 'tmp', 'alive', 'registry', 'adopt', 'locks', 'approvals', null, 7]) {
    assert.ok(!paths.validFeatureName(name), String(name));
  }
});

test('docType: documents, UI files only under ui/, the rest is other', () => {
  assert.strictEqual(paths.docType('spec.md'), 'doc');
  assert.strictEqual(paths.docType('http/Export.HTTP'), 'doc');
  assert.strictEqual(paths.docType('ui/kit/index.html'), 'ui');
  assert.strictEqual(paths.docType('index.html'), 'other');
  assert.strictEqual(paths.docType('src/Export.cs'), 'other');
});
