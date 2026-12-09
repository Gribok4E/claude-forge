'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const uiHash = require('../scripts/lib/ui-hash');
const hasher = require('../scripts/hashers/ui');
const live = require('../scripts/lib/live');
const { makeRepo } = require('./helpers/repo');
const { armFixture } = require('./helpers/store');
const { cleanCopy } = require('./fixtures/10-frontend-track/helper');

function makeUi() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-uihash-')));
  const w = (rel, text) => {
    const file = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  w('brief.md', '# UI brief\nline\n');
  w('formats.json', '{"date":"dd.MM.yyyy","money":"# ##0,00"}');
  w('kit/kit.json', '{"version":1,"origin":"seed"}');
  w('kit/tokens/base.tokens.json', '{"color":{"a":{"$value":"#fff"}},"space":{"1":{"$value":"4px"}}}');
  w('kit/components/button.css', '.kit-button { color: var(--color-a); }\n');
  w('kit/components/button.html', '<button class="kit-button">Save</button>\n');
  w('kit/tokens.css', ':root{}');
  w('kit/runtime/shell.js', '// v1');
  w('kit/looks/a.tokens.json', '{}');
  w('map.json', '{"screens":[],"flows":[]}');
  w('screens/SC-001-list.html', '<!doctype html>\n<html lang="en"></html>\n');
  w('kit/requests.json', '[]');
  w('review/index.html', 'x');
  const both = () => ({ kit: uiHash.gateHash(dir, 'ui-kit').hash, flows: uiHash.gateHash(dir, 'ui-flows').hash });
  return { dir, w, both, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function rawSha(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

test('ui-hash: crlf and bom on every text file move no hash', () => {
  const ui = makeUi();
  try {
    const base = ui.both();
    for (const rel of uiHash.listFiles(ui.dir, '', [])) {
      const file = path.join(ui.dir, ...rel.split('/'));
      fs.writeFileSync(file, '﻿' + fs.readFileSync(file, 'utf8').replace(/\n/g, '\r\n'));
    }
    assert.deepEqual(ui.both(), base);
  } finally {
    ui.cleanup();
  }
});

test('ui-hash: json order and indentation move no hash, a value does', () => {
  const ui = makeUi();
  try {
    const base = ui.both();
    const file = path.join(ui.dir, 'formats.json');
    const rawBefore = rawSha(file);
    ui.w('formats.json', JSON.stringify({ money: '# ##0,00', date: 'dd.MM.yyyy' }, null, 2) + '\n');
    ui.w('kit/tokens/base.tokens.json', JSON.stringify({ space: { 1: { $value: '4px' } }, color: { a: { $value: '#fff' } } }, null, 4));
    assert.notEqual(rawSha(file), rawBefore, 'sabotage check: without the key sort the bytes differ');
    assert.deepEqual(ui.both(), base);
    ui.w('formats.json', '{"date":"yyyy-MM-dd","money":"# ##0,00"}');
    assert.notEqual(ui.both().kit, base.kit);
    ui.w('formats.json', '{ broken');
    assert.match(uiHash.fileHash(file), /^sha256:[0-9a-f]{64}$/, 'a JSON file that does not parse is hashed as text');
  } finally {
    ui.cleanup();
  }
});

test('ui-hash: generated, runtime, look and review files move no hash', () => {
  const ui = makeUi();
  try {
    const base = ui.both();
    ui.w('kit/tokens.css', ':root{--x:1}');
    ui.w('kit/kit.css', '.a{}');
    ui.w('kit/index.html', 'x');
    ui.w('screens.md', 'x');
    ui.w('flows.md', 'x');
    ui.w('cells.json', '{}');
    ui.w('copy.json', '{}');
    ui.w('kit/runtime/shell.js', '// v2');
    ui.w('kit/looks/b.tokens.json', '{}');
    ui.w('review/round-1/x.png', Buffer.from([0, 1, 2]));
    ui.w('handoff/e2e.md', 'x');
    assert.deepEqual(ui.both(), base);
  } finally {
    ui.cleanup();
  }
});

test('ui-hash: additions move only ui-flows; a kit edit moves ui-kit', () => {
  const ui = makeUi();
  try {
    const base = ui.both();
    ui.w('kit/additions/timeline.css', '.kit-timeline{}\n');
    ui.w('kit/additions/timeline.html', '<ol class="kit-timeline"></ol>\n');
    const added = ui.both();
    assert.equal(added.kit, base.kit);
    assert.notEqual(added.flows, base.flows);
    ui.w('kit/components/button.css', '.kit-button { color: var(--color-b); }\n');
    const edited = ui.both();
    assert.notEqual(edited.kit, base.kit);
    assert.equal(edited.flows, added.flows);
  } finally {
    ui.cleanup();
  }
});

test('ui-hash: the design hash moves on a token change and on a flows change; the gate sets do not share it', () => {
  const ui = makeUi();
  try {
    const base = ui.both();
    const design = uiHash.designHash(ui.dir);
    assert.match(design, /^sha256:[0-9a-f]{64}$/);
    assert.notEqual(design, base.flows, 'the tokens are part of the design hash');
    ui.w('kit/tokens/base.tokens.json', JSON.stringify({ color: { a: { $value: '#000' } } }));
    const tokens = ui.both();
    assert.notEqual(uiHash.designHash(ui.dir), design);
    assert.equal(tokens.flows, base.flows, 'the ui-flows gate set holds no tokens');
    const afterTokens = uiHash.designHash(ui.dir);
    ui.w('map.json', '{"screens":[],"flows":[],"now":"x"}');
    assert.notEqual(uiHash.designHash(ui.dir), afterTokens);
    ui.w('kit/components/button.css', '.kit-button { color: var(--color-c); }\n');
    const now = uiHash.designHash(ui.dir);
    ui.w('kit/tokens.css', ':root{--y:2}');
    assert.equal(uiHash.designHash(ui.dir), now, 'generated tokens.css follows its source');
  } finally {
    ui.cleanup();
  }
});

test('ui-hash: trailing space and blank end lines move no hash; binary files are hashed raw', () => {
  const ui = makeUi();
  try {
    const base = ui.both();
    ui.w('screens/SC-001-list.html', '<!doctype html>  \n<html lang="en"></html>\t\n\n\n');
    assert.deepEqual(ui.both(), base);
    ui.w('kit/fonts/a.woff2', Buffer.from([0, 13, 10, 32, 10]));
    const one = uiHash.gateHash(ui.dir, 'ui-kit').hash;
    ui.w('kit/fonts/a.woff2', Buffer.from([0, 10, 32, 10]));
    assert.notEqual(uiHash.gateHash(ui.dir, 'ui-kit').hash, one, 'CRLF inside a binary file is content');
  } finally {
    ui.cleanup();
  }
});

test('ui-hash: manifest is sorted, holds only the set, and 300 screens hash fast', () => {
  const ui = makeUi();
  try {
    assert.deepEqual(uiHash.manifest(ui.dir, 'ui-kit').map((file) => file.path),
      ['brief.md', 'formats.json', 'kit/components/button.css', 'kit/components/button.html', 'kit/kit.json', 'kit/tokens/base.tokens.json']);
    assert.deepEqual(uiHash.manifest(ui.dir, 'ui-flows').map((file) => file.path), ['kit/requests.json', 'map.json', 'screens/SC-001-list.html']);
    assert.equal(uiHash.gateHash(ui.dir, 'ui').files, 9);
    assert.equal(uiHash.gateHash(ui.dir, 'kit').hash, uiHash.gateHash(ui.dir, 'ui-kit').hash);
    assert.throws(() => uiHash.manifest(ui.dir, 'design'), { code: 'EUIGATE' });
    for (let i = 0; i < 300; i += 1) ui.w('screens/SC-' + (i + 100) + '-x.html', '<!doctype html>\n<html lang="en"><body>' + 'x'.repeat(20000) + '</body></html>\n');
    const started = process.hrtime.bigint();
    const result = uiHash.gateHash(ui.dir, 'ui-flows');
    assert.equal(result.files, 303);
    assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 2000);
  } finally {
    ui.cleanup();
  }
});

test('ui-hash: the hasher "ui" answers kit, flows and s, and null for anything else', () => {
  const f = cleanCopy();
  try {
    assert.equal(hasher.name, 'ui');
    assert.equal(hasher.hash(f.root, 'docs/inv/ui/', 'kit'), uiHash.gateHash(f.uiDir, 'ui-kit').hash);
    assert.equal(hasher.hash(f.root, 'docs/inv/ui/', 'flows'), uiHash.gateHash(f.uiDir, 'ui-flows').hash);
    assert.equal(hasher.hash(f.root, 'docs/inv/ui', 's'), uiHash.gateHash(f.uiDir, 'ui').hash);
    assert.equal(hasher.hash(f.root, 'docs/inv/ui/', 'other'), null);
    assert.equal(hasher.hash(f.root, 'docs/none/ui/', 'kit'), null);
    assert.equal(hasher.hash(f.root, 'docs/inv/ui/map.json', 'kit'), null);
    assert.equal(hasher.hash(null, undefined, 'kit'), null);
    assert.equal(live.hashKey(f.root, 'docs/inv/ui/#ui:kit'), uiHash.gateHash(f.uiDir, 'ui-kit').hash, 'live.hashKey loads the hasher');
    const before = live.hashKey(f.root, 'docs/inv/ui/#ui:flows');
    f.replace('screens/SC-001-invoice-list.html', 'Sample data only', 'Sample data');
    assert.notEqual(live.hashKey(f.root, 'docs/inv/ui/#ui:flows'), before);
  } finally {
    f.cleanup();
  }
});

test('ui-hash: cellHash moves with the cell file, the kit and the mock set of its state only', () => {
  const f = cleanCopy();
  try {
    const empty = 'SC-001?state=empty&role=clerk';
    const many = 'SC-001?state=many&role=clerk';
    const detail = 'SC-002?state=default&role=clerk&record=draft';
    const read = () => ({ empty: uiHash.cellHash(f.uiDir, empty), many: uiHash.cellHash(f.uiDir, many), detail: uiHash.cellHash(f.uiDir, detail) });
    const base = read();
    assert.match(base.empty, /^sha256:/);
    assert.notEqual(base.empty, base.many);
    assert.equal(uiHash.cellHash(f.uiDir, 'SC-009?state=default'), null);
    f.replace('mock/invoice.js', '"customer":"Customer 1"', '"customer":"Customer One"');
    const afterMock = read();
    assert.notEqual(afterMock.many, base.many);
    assert.equal(afterMock.empty, base.empty);
    assert.equal(afterMock.detail, base.detail);
    f.replace('screens/SC-002-invoice-detail.html', 'Back to invoices', 'Back');
    assert.notEqual(read().detail, base.detail);
    assert.equal(read().empty, base.empty);
    f.write('kit/components/badge.css', f.read('kit/components/badge.css') + '\n.kit-badge--x {\n  color: var(--color-text);\n}\n');
    assert.notEqual(read().empty, base.empty);
    f.write('kit/runtime/shell.js', '// other');
    f.write('review/x.txt', 'x');
    const again = read();
    f.write('brief.md', '# other\n');
    assert.deepEqual(read(), again);
  } finally {
    f.cleanup();
  }
});

test('ui-hash: uiSources gives the tier S document entry, or null for the modes none and S-text', () => {
  const repo = makeRepo({ files: { 'README.md': 'x\n' } });
  const f = cleanCopy();
  try {
    const ctx = armFixture(repo, { feature: 'inv', tier: 'S' });
    assert.equal(uiHash.uiSources(ctx), null, 'no ui record yet');
    fs.cpSync(f.uiDir, path.join(repo.top, 'docs', 'inv', 'ui'), { recursive: true });
    for (const mode of ['none', 'S-text']) {
      ctx.append('feature.updated', { extra: { ui: { mode } } });
      ctx.reload();
      assert.equal(uiHash.uiSources(ctx), null, mode);
    }
    ctx.append('feature.updated', { extra: { ui: { mode: 'S' } } });
    ctx.reload();
    const entry = uiHash.uiSources(ctx);
    assert.equal(entry.path, 'docs/inv/ui/');
    assert.equal(entry.part, 'ui');
    assert.equal(entry.key, 'docs/inv/ui/#ui:s');
    assert.equal(entry.hash, live.hashKey(repo.top, entry.key));
    assert.ok(entry.files.includes('docs/inv/ui/map.json') && entry.files.includes('docs/inv/ui/kit/kit.json'));
    assert.ok(entry.files.every((rel) => fs.existsSync(path.join(repo.top, ...rel.split('/')))));
    assert.ok(!entry.files.some((rel) => /runtime|review/.test(rel)));
  } finally {
    f.cleanup();
    repo.cleanup();
  }
});
