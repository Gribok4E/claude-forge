'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const live = require('../scripts/lib/live');
const hash = require('../scripts/lib/hash');
const gitdir = require('../scripts/lib/gitdir');
const { makeRepo } = require('./helpers/repo');
const { isolateGit } = require('./helpers/store');

isolateGit();
let top;
test.before(() => { top = fs.mkdtempSync(path.join(os.tmpdir(), 'forge live ')); });
test.after(() => { fs.rmSync(top, { recursive: true, force: true }); });

function put(rel, content) {
  const file = path.join(top, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

test('file key: LF, CRLF, BOM and BOM+CRLF give one hash; it is the document hash, not the raw bytes', () => {
  const text = '# Spec\n\nFirst line\nSecond line\n';
  put('docs/f/lf.md', text);
  put('docs/f/crlf.md', text.replace(/\n/g, '\r\n'));
  put('docs/f/bom.md', '\uFEFF' + text);
  put('docs/f/both.md', '\uFEFF' + text.replace(/\n/g, '\r\n'));
  const want = hash.docHash(text);
  for (const name of ['lf', 'crlf', 'bom', 'both']) assert.strictEqual(live.hashKey(top, `docs/f/${name}.md`), want, name);
  put('docs/f/other.md', text + ' ');
  assert.notStrictEqual(live.hashKey(top, 'docs/f/other.md'), want);
});

test('a missing file, a folder as a file, a path outside the repo and a bad key are null', () => {
  assert.strictEqual(live.hashKey(top, 'docs/f/none.md'), null);
  assert.strictEqual(live.hashKey(top, 'docs/f'), null);
  assert.strictEqual(live.hashKey(top, '../outside.md'), null);
  assert.strictEqual(live.hashKey(top, ''), null);
  assert.strictEqual(live.hashKey(top, undefined), null);
  assert.strictEqual(live.hashKey(top, 'docs/f/none.md#contract'), null);
  assert.strictEqual(live.hashKey(top, 'docs/f/lf.md#unknown'), null);
  assert.strictEqual(live.hashKey(top, 'docs/none/'), null);
});

test('#contract ignores the task cards below the marker', () => {
  const contract = '# Plan\n\n## Milestones\n1. Export\n\n';
  put('docs/f/plan.md', contract + '<!-- forge:tasks -->\n## T-001\ncard\n');
  const first = live.hashKey(top, 'docs/f/plan.md#contract');
  assert.strictEqual(first, hash.docHash(contract));
  put('docs/f/plan.md', contract + '<!-- forge:tasks -->\n## T-001\nchanged card\n## T-002\nnew card\n');
  assert.strictEqual(live.hashKey(top, 'docs/f/plan.md#contract'), first);
  put('docs/f/plan.md', (contract + '<!-- forge:tasks -->\n## T-009\n').replace(/\n/g, '\r\n'));
  assert.strictEqual(live.hashKey(top, 'docs/f/plan.md#contract'), first);
  const indented = contract + '  <!-- forge:tasks -->\n## T-009\n';
  put('docs/f/plan.md', indented);
  assert.strictEqual(live.hashKey(top, 'docs/f/plan.md#contract'), hash.partHash(indented, live.CONTRACT_MARKER).hash, 'same rule as hash.partHash');
  assert.strictEqual(live.hashKey(top, 'docs/f/plan.md#contract'), hash.docHash(indented), 'a marker that is not exact does not cut');
  put('docs/f/plan.md', contract + '<!-- forge:tasks -->\n## T-009\n');
  assert.notStrictEqual(live.hashKey(top, 'docs/f/plan.md'), first);
  put('docs/f/plan.md', contract.replace('Export', 'Import') + '<!-- forge:tasks -->\n## T-001\ncard\n');
  assert.notStrictEqual(live.hashKey(top, 'docs/f/plan.md#contract'), first);
});

test('#contract without a marker hashes the whole text', () => {
  put('docs/f/nomark.md', '# Plan\nall of it\n');
  assert.strictEqual(live.hashKey(top, 'docs/f/nomark.md#contract'), hash.docHash('# Plan\nall of it\n'));
});

test('folder key: changes on a new, removed or edited file; text files ignore line ends, other files do not', () => {
  put('docs/f/ui/approved/kit.html', '<p>kit</p>\n');
  put('docs/f/ui/approved/img/logo.png', Buffer.from([1, 2, 13, 10, 3]));
  const key = 'docs/f/ui/approved/';
  const first = live.hashKey(top, key);
  assert.match(first, /^sha256:[0-9a-f]{64}$/);
  put('docs/f/ui/approved/kit.html', '<p>kit</p>\r\n');
  assert.strictEqual(live.hashKey(top, key), first);
  put('docs/f/ui/approved/img/logo.png', Buffer.from([1, 2, 10, 3]));
  const second = live.hashKey(top, key);
  assert.notStrictEqual(second, first);
  put('docs/f/ui/approved/new.css', 'a{}\n');
  const third = live.hashKey(top, key);
  assert.notStrictEqual(third, second);
  fs.rmSync(path.join(top, 'docs', 'f', 'ui', 'approved', 'new.css'));
  assert.strictEqual(live.hashKey(top, key), second);
  fs.renameSync(path.join(top, 'docs', 'f', 'ui', 'approved', 'kit.html'), path.join(top, 'docs', 'f', 'ui', 'approved', 'kit2.html'));
  assert.notStrictEqual(live.hashKey(top, key), second);
});

test('hashesFor: every key of an approved or proposed record, by gate', () => {
  put('docs/g/spec.md', 'spec\n');
  put('docs/g/design.md', 'design\n');
  const control = { gates: {
    spec: { approved: { hashes: { 'docs/g/spec.md': 'old' } }, proposed: null },
    design: { approved: { hashes: { 'docs/g/design.md': 'a' } }, proposed: { hashes: { 'docs/g/design.md': 'b', 'docs/g/contracts/': 'c' } } },
    m1: { approved: { hashes: {} }, proposed: null },
  } };
  assert.deepStrictEqual(live.hashesFor(top, control), {
    spec: { 'docs/g/spec.md': hash.docHash('spec\n') },
    design: { 'docs/g/design.md': hash.docHash('design\n'), 'docs/g/contracts/': null },
  });
  assert.deepStrictEqual(live.hashesFor(top, null), {});
});

test('tree: the same id after a docs edit, another id after a code edit; changedFiles names the files', () => {
  const repo = makeRepo({ files: { 'src/a.cs': 'a\n', 'src/b.cs': 'b\n', 'docs/f/spec.md': 'spec\n' } });
  try {
    const found = gitdir.findRepo(repo.top);
    const first = live.tree(found, 'docs/f');
    repo.write('docs/f/spec.md', 'changed\n');
    assert.strictEqual(live.tree(found, 'docs/f'), first);
    assert.notStrictEqual(live.tree(found, null), first);
    repo.write('src/a.cs', 'a2\n');
    repo.write('src/new.cs', 'n\n');
    const second = live.tree(found, 'docs/f');
    assert.notStrictEqual(second, first);
    assert.deepStrictEqual(live.changedFiles(found, first, second, 3), { count: 2, names: ['src/a.cs', 'src/new.cs'] });
    assert.deepStrictEqual(live.changedFiles(found, first, second, 1), { count: 2, names: ['src/a.cs'] });
    assert.deepStrictEqual(live.changedFiles(found, first, first, 3), { count: 0, names: [] });
    assert.strictEqual(live.changedFiles(found, '0'.repeat(39) + '1', second, 3), null);
    assert.strictEqual(live.changedFiles(found, null, second, 3), null);
  } finally {
    repo.cleanup();
  }
});

test('head and refSha: read from files, also from packed-refs and in a linked worktree', () => {
  const repo = makeRepo({ files: { 'a.txt': 'a\n' } });
  try {
    const sha = repo.git(['rev-parse', 'HEAD']);
    const found = gitdir.findRepo(repo.top);
    assert.strictEqual(live.head(found), sha);
    assert.strictEqual(live.refSha(found, 'refs/heads/main'), sha);
    assert.strictEqual(live.refSha(found, 'refs/heads/none'), null);
    repo.git(['pack-refs', '--all']);
    assert.strictEqual(live.head(found), sha);
    const next = repo.commit('second');
    assert.strictEqual(live.head(found), next);
    const wt = path.join(repo.root, 'wt');
    repo.git(['worktree', 'add', '-q', '-b', 'side', wt, sha]);
    assert.strictEqual(live.head(gitdir.findRepo(wt)), sha);
    repo.git(['checkout', '-q', '--detach', sha]);
    assert.strictEqual(live.head(found), sha);
  } finally {
    repo.cleanup();
  }
});

const HASHERS = {
  'rules.js': "'use strict';\nconst fs = require('node:fs');\nconst path = require('node:path');\nconst crypto = require('node:crypto');\nmodule.exports = { name: 'rules', hash(top, rel, arg) { const text = fs.readFileSync(path.join(top, rel), 'utf8'); const lines = text.split('\\n').filter((line) => arg.split(',').some((id) => line.startsWith(id))); return 'sha256:' + crypto.createHash('sha256').update(lines.join('\\n')).digest('hex'); } };\n",
  'ui.js': "'use strict';\nmodule.exports = { name: 'ui', hash(top, rel, arg) { return 'sha256:' + (arg === 'kit' ? 'a' : 'b').repeat(64); } };\n",
  'throws.js': "'use strict';\nmodule.exports = { name: 'throws', hash() { throw new Error('boom'); } };\n",
  'badvalue.js': "'use strict';\nmodule.exports = { name: 'badvalue', hash() { return 'not a hash'; } };\n",
  'nohash.js': "'use strict';\nmodule.exports = { name: 'nohash' };\n",
  'syntax.js': "'use strict';\nmodule.exports = {;\n",
  'contract.js': "'use strict';\nmodule.exports = { name: 'contract', hash() { return 'sha256:' + 'c'.repeat(64); } };\n",
};

/** A copy of scripts/lib beside a planted scripts/hashers folder. */
function liveWithHashers(files) {
  const scripts = path.join(fs.mkdtempSync(path.join(top, 'plugin copy ')), 'scripts');
  fs.cpSync(path.join(__dirname, '..', 'scripts', 'lib'), path.join(scripts, 'lib'), { recursive: true });
  if (files) {
    fs.mkdirSync(path.join(scripts, 'hashers'));
    for (const name of Object.keys(files)) fs.writeFileSync(path.join(scripts, 'hashers', name), files[name]);
  }
  return require(path.join(scripts, 'lib', 'live.js'));
}

test('hasher key: path#name:arg is hashed by scripts/hashers/<name>.js', () => {
  const planted = liveWithHashers(HASHERS);
  put('docs/domain.md', 'BR-014 a rule\nBR-015 another\nBR-016 not in the gate\n');
  const key = 'docs/domain.md#rules:BR-014,BR-015';
  const first = planted.hashKey(top, key);
  assert.match(first, /^sha256:[0-9a-f]{64}$/);
  put('docs/domain.md', 'BR-014 a rule\nBR-015 another\nBR-016 changed, not in the gate\n');
  assert.strictEqual(planted.hashKey(top, key), first, 'a rule outside the gate does not change the hash');
  put('docs/domain.md', 'BR-014 a rule, changed\nBR-015 another\n');
  assert.notStrictEqual(planted.hashKey(top, key), first);
  assert.strictEqual(planted.hashKey(top, 'docs/inv/ui/#ui:kit'), 'sha256:' + 'a'.repeat(64), 'a folder path with a hasher');
  assert.strictEqual(planted.hashKey(top, 'docs/inv/ui/#ui:flows'), 'sha256:' + 'b'.repeat(64));
  assert.deepStrictEqual(planted.hashesFor(top, { gates: { spec: { approved: { hashes: { [key]: 'x' } }, proposed: null } } }), { spec: { [key]: planted.hashKey(top, key) } });
});

test('hasher key: any fault of the hasher gives null, so the gate stays locked', () => {
  const planted = liveWithHashers(HASHERS);
  put('docs/domain.md', 'BR-014 a rule\n');
  for (const key of [
    'docs/domain.md#missing:x', 'docs/domain.md#throws:x', 'docs/domain.md#badvalue:x', 'docs/domain.md#nohash:x', 'docs/domain.md#syntax:x',
    'docs/none.md#rules:BR-014', '../outside.md#ui:kit', 'docs/domain.md#../lib/hash:x', 'docs/domain.md#Rules:x',
  ]) {
    assert.strictEqual(planted.hashKey(top, key), null, key);
  }
  assert.strictEqual(liveWithHashers(null).hashKey(top, 'docs/domain.md#rules:BR-014'), null, 'no hashers folder at all');
  assert.strictEqual(live.hashKey(top, 'docs/domain.md#no-such-hasher-in-this-plugin:x'), null);
});

test('hasher key: #contract keeps its own meaning and never loads a hasher', () => {
  const planted = liveWithHashers(HASHERS);
  put('docs/f/plan3.md', 'contract\n<!-- forge:tasks -->\ncards\n');
  assert.strictEqual(planted.hashKey(top, 'docs/f/plan3.md#contract'), hash.docHash('contract\n'));
  assert.strictEqual(planted.hashKey(top, 'docs/f/plan3.md#contract:x'), null);
  assert.strictEqual(planted.hashKey(top, 'docs/f/plan3.md#other'), null);
});

test('hasher key: the shipped hashers rules and ui answer the call of live.hashKey', () => {
  const domain = fs.readFileSync(path.join(__dirname, 'fixtures', '03-intake-discover-spec', 'sample', 'docs', 'domain.md'), 'utf8');
  put('docs/real/domain.md', domain);
  const key = 'docs/real/domain.md#rules:BR-014,BR-015';
  const first = live.hashKey(top, key);
  assert.match(first, /^sha256:[0-9a-f]{64}$/);
  put('docs/real/domain.md', domain + '\ntext after the rules\n');
  assert.match(live.hashKey(top, key), /^sha256:[0-9a-f]{64}$/);
  assert.strictEqual(live.hashKey(top, 'docs/real/domain.md#rules:not-an-id'), null, 'a bad argument');
  assert.strictEqual(live.hashKey(top, 'docs/real/none.md#rules:BR-014'), null, 'a missing file');
  assert.strictEqual(live.hashKey(top, 'docs/real/ui/#ui:kit'), null, 'no UI folder: null, no throw');
  for (const name of ['rules', 'ui']) {
    const mod = require(path.join(__dirname, '..', 'scripts', 'hashers', name + '.js'));
    assert.strictEqual(mod.name, name);
    assert.strictEqual(typeof mod.hash, 'function');
  }
});
