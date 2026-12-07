'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const markers = require('../scripts/lib/markers');

const PII = 'PIICANARY-' + 't1' + '-7';
const LOCAL = 'LOCALSECRET-' + '0123456789abcdef01234567';
const dirs = [];
test.after(() => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

function fileWith(text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge markers-'));
  dirs.push(dir);
  const file = path.join(dir, 'app.log');
  fs.writeFileSync(file, text);
  return file;
}

test('markers: hit is reported without the value', async () => {
  const file = fileWith(['start', `user ${PII} logged in`, 'ok', `db password ${LOCAL} and ${PII}`, ''].join('\n'));
  const hits = await markers.scanFile(file, { label: '.dev/logs/app.log' });
  assert.deepStrictEqual(hits, [
    { file: '.dev/logs/app.log', line: 2, class: 'PIICANARY' },
    { file: '.dev/logs/app.log', line: 4, class: 'PIICANARY' },
    { file: '.dev/logs/app.log', line: 4, class: 'LOCALSECRET' },
  ]);
  const text = JSON.stringify(hits);
  assert.ok(!text.includes(PII) && !text.includes(LOCAL) && !text.includes('t1-7'));
});

test('markers: a clean file and a missing file give no hit', async () => {
  assert.deepStrictEqual(await markers.scanFile(fileWith('PIICANARY is a word\nLOCALSECRET-short\n')), []);
  assert.deepStrictEqual(await markers.scanFile(path.join(os.tmpdir(), 'forge-no-such-file.log')), []);
});

test('markers: CRLF files keep the line numbers', async () => {
  const hits = await markers.scanFile(fileWith(`a\r\nb\r\n${PII}\r\n`));
  assert.deepStrictEqual(hits.map((hit) => [hit.line, hit.class]), [[3, 'PIICANARY']]);
});

test('markers: mask replaces each marker by its class', () => {
  const masked = markers.mask(`a ${PII} b ${LOCAL} c ${PII}`);
  assert.strictEqual(masked, 'a <PIICANARY> b <LOCALSECRET> c <PIICANARY>');
  assert.strictEqual(markers.mask('plain text'), 'plain text');
  assert.strictEqual(markers.mask(null), '');
});

test('markers: a secret shape is a hit of class SECRET and is masked', async (t) => {
  let scanner = null;
  try {
    scanner = require('../scripts/lib/secretscan');
  } catch (err) {
    scanner = null;
  }
  if (!scanner) return t.skip('scripts/lib/secretscan.js is not built');
  const key = ['-----BEGIN RSA', 'PRIVATE KEY-----'].join(' ');
  if (scanner.scanText(key).length === 0) return t.skip('the secret scanner has no private-key rule');
  const hits = await markers.scanFile(fileWith(`ok\n${key}\n`), { label: 'out.txt' });
  assert.deepStrictEqual(hits, [{ file: 'out.txt', line: 2, class: 'SECRET' }]);
  assert.strictEqual(markers.mask(`ok\n${key}`), 'ok\n<SECRET>');
  return undefined;
});
