'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const compat = require('../scripts/lib/compat');

function pluginWith(t, manifest) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-compat-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  if (manifest !== undefined) {
    fs.mkdirSync(path.join(root, '.claude-plugin'));
    fs.writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  }
  return root;
}

test('parseVersion: only N.N.N', () => {
  assert.deepStrictEqual(compat.parseVersion('2.1.332'), [2, 1, 332]);
  assert.deepStrictEqual(compat.parseVersion(' 0.10.0 '), [0, 10, 0]);
  for (const bad of ['1.2', '1.2.3.4', 'v1.2.3', '1.2.3-beta', '1.2.x', '', null, undefined, 123, '>=1.2.3']) {
    assert.strictEqual(compat.parseVersion(bad), null, String(bad));
  }
});

test('compare: by number, not by text', () => {
  assert.strictEqual(compat.compare('0.10.0', '0.9.0'), 1);
  assert.strictEqual(compat.compare('0.9.0', '0.10.0'), -1);
  assert.strictEqual(compat.compare('1.0.0', '1.0.0'), 0);
  assert.strictEqual(compat.compare('2.0.0', '1.99.99'), 1);
  assert.strictEqual(compat.compare('1.2.3', '1.2.10'), -1);
  assert.throws(() => compat.compare('1.2', '1.2.0'), { code: 'EVERSION' });
});

test('satisfies: the range form is >=N.N.N only', () => {
  assert.strictEqual(compat.satisfies('2.1.335', '>=2.1.332'), true);
  assert.strictEqual(compat.satisfies('2.1.332', '>=2.1.332'), true);
  assert.strictEqual(compat.satisfies('2.1.300', '>=2.1.332'), false);
  assert.strictEqual(compat.satisfies('2.1.1000', '>= 2.1.332'), true);
  for (const range of ['^2.1.0', '2.1.332', '>2.1.332', '>=2.1', '>=2.1.332 <3.0.0', '', undefined]) {
    assert.throws(() => compat.satisfies('2.1.335', range), { code: 'ERANGE_FORM' }, String(range));
  }
  assert.throws(() => compat.satisfies('2.1', '>=2.1.332'), { code: 'EVERSION' });
});

test('pluginVersion: version and the lowest Claude Code version of plugin.json', (t) => {
  assert.deepStrictEqual(compat.pluginVersion(pluginWith(t, { version: '0.3.0', engines: { 'claude-code': '>=2.1.332' } })), { version: '0.3.0', minClaude: '2.1.332' });
  assert.deepStrictEqual(compat.pluginVersion(pluginWith(t, { version: '1.0.0' })), { version: '1.0.0', minClaude: null });
  assert.deepStrictEqual(compat.pluginVersion(pluginWith(t, { version: '1.0.0', engines: { 'claude-code': '^2.1.0' } })), { version: '1.0.0', minClaude: null });
  assert.deepStrictEqual(compat.pluginVersion(pluginWith(t, '\ufeff{"version":"1.2.3","engines":{"claude-code":">=2.2.0"}}\r\n')), { version: '1.2.3', minClaude: '2.2.0' });
  assert.throws(() => compat.pluginVersion(pluginWith(t)), { code: 'EMANIFEST' });
  assert.throws(() => compat.pluginVersion(pluginWith(t, '{ broken')), { code: 'EMANIFEST' });
  assert.throws(() => compat.pluginVersion(pluginWith(t, { version: '1.0' })), { code: 'EMANIFEST' });
});

test('minNode: the N of engines "node", or 22', (t) => {
  assert.strictEqual(compat.minNode(pluginWith(t, { version: '1.0.0', engines: { node: '>=24' } })), 24);
  assert.strictEqual(compat.minNode(pluginWith(t, { version: '1.0.0', engines: { node: '>=23.1.0' } })), 23);
  assert.strictEqual(compat.minNode(pluginWith(t, { version: '1.0.0', engines: { node: '^20' } })), 22);
  assert.strictEqual(compat.minNode(pluginWith(t, { version: '1.0.0' })), 22);
  assert.strictEqual(compat.minNode(pluginWith(t)), 22);
  assert.strictEqual(compat.minNode(path.join(__dirname, '..')), 22);
});

test('pluginVersion: the shipped plugin.json has both values', () => {
  const found = compat.pluginVersion(path.join(__dirname, '..'));
  assert.ok(compat.parseVersion(found.version));
  assert.ok(compat.parseVersion(found.minClaude));
});

test('checkRecord: a record newer by minor or major refuses with the update text', () => {
  const message = 'This feature was written by forge 0.3.0. This machine has forge 0.2.5. Run: claude plugin update forge@forge, then start a new session.';
  assert.deepStrictEqual(compat.checkRecord('0.3.0', '0.2.5'), { ok: false, message });
  assert.strictEqual(compat.checkRecord('1.0.0', '0.9.9').ok, false);
  assert.strictEqual(compat.checkRecord('2.0.0', '1.5.0').ok, false);
});

test('checkRecord: an older record, the same version and a newer patch pass', () => {
  assert.deepStrictEqual(compat.checkRecord('0.1.0', '0.2.0'), { ok: true });
  assert.deepStrictEqual(compat.checkRecord('0.2.0', '0.2.0'), { ok: true });
  assert.deepStrictEqual(compat.checkRecord('0.2.9', '0.2.1'), { ok: true }, 'a patch does not change the record format');
  assert.deepStrictEqual(compat.checkRecord('0.9.0', '1.0.0'), { ok: true });
  assert.deepStrictEqual(compat.checkRecord('0.10.0', '1.2.0'), { ok: true });
});

test('checkRecord: a version that cannot be read is no proof of a newer forge', () => {
  assert.deepStrictEqual(compat.checkRecord(undefined, '0.2.0'), { ok: true });
  assert.deepStrictEqual(compat.checkRecord('dev', '0.2.0'), { ok: true });
});
