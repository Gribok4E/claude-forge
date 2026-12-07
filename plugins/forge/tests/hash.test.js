'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalize, docHash, fileDocHash, partHash } = require('../scripts/lib/hash');

const BOM = '\uFEFF';

test('normalize removes a leading BOM and turns CRLF into LF, nothing else', () => {
  assert.strictEqual(normalize(BOM + 'a\r\nb\r\n'), 'a\nb\n');
  assert.strictEqual(normalize('a\rb'), 'a\rb');
  assert.strictEqual(normalize('a' + BOM + 'b'), 'a' + BOM + 'b');
  assert.strictEqual(normalize('  a \t\n\n'), '  a \t\n\n');
  assert.strictEqual(normalize('a\r\r\nb'), 'a\r\nb');
  assert.strictEqual(normalize(Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a])), 'a\n');
  assert.strictEqual(normalize(''), '');
});

test('normalize rejects other input types', () => {
  assert.throws(() => normalize(null), TypeError);
  assert.throws(() => normalize(42), TypeError);
});

test('docHash has the form sha256:<64 hex> and is SHA-256 of the UTF-8 bytes', () => {
  const expected = 'sha256:' + crypto.createHash('sha256').update(Buffer.from('a\nb\n', 'utf8')).digest('hex');
  assert.strictEqual(docHash('a\nb\n'), expected);
  assert.match(docHash('x'), /^sha256:[0-9a-f]{64}$/);
  assert.strictEqual(docHash('abc'), 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('LF and CRLF give the same hash', () => {
  assert.strictEqual(docHash('line 1\r\nline 2\r\n'), docHash('line 1\nline 2\n'));
});

test('BOM and no BOM give the same hash', () => {
  assert.strictEqual(docHash(BOM + 'text\n'), docHash('text\n'));
});

test('one changed character gives another hash', () => {
  assert.notStrictEqual(docHash('text\n'), docHash('test\n'));
  assert.notStrictEqual(docHash('text\n'), docHash('text'));
  assert.notStrictEqual(docHash('text\n'), docHash('text \n'));
});

test('Buffer and string input agree, also for non-ASCII text', () => {
  const text = 'Привіт, 世界 — naïve 🙂\r\nдруга\n';
  assert.strictEqual(docHash(Buffer.from(text, 'utf8')), docHash(text));
  assert.strictEqual(docHash(Buffer.from(BOM + text, 'utf8')), docHash(text));
  const expected = 'sha256:' + crypto.createHash('sha256').update('Привіт, 世界 — naïve 🙂\nдруга\n', 'utf8').digest('hex');
  assert.strictEqual(docHash(text), expected);
});

test('empty input', () => {
  const empty = 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  assert.strictEqual(docHash(''), empty);
  assert.strictEqual(docHash(Buffer.alloc(0)), empty);
  assert.strictEqual(docHash(BOM), empty);
  assert.deepStrictEqual(partHash('', '## Log'), { hash: empty, markerLine: null });
});

test('fileDocHash hashes the file content and returns null for a missing file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge hash-'));
  try {
    const lf = path.join(dir, 'lf.md');
    const crlf = path.join(dir, 'crlf bom.md');
    fs.writeFileSync(lf, '# Title\ntext é\n');
    fs.writeFileSync(crlf, BOM + '# Title\r\ntext é\r\n');
    assert.strictEqual(fileDocHash(lf), docHash('# Title\ntext é\n'));
    assert.strictEqual(fileDocHash(crlf), fileDocHash(lf));
    assert.strictEqual(fileDocHash(path.join(dir, 'missing.md')), null);
    assert.strictEqual(fileDocHash(path.join(dir, 'no', 'such', 'dir.md')), null);
    assert.throws(() => fileDocHash(dir), (err) => err.code === 'EISDIR');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('partHash hashes the text before the marker line and reports the line', () => {
  const doc = '# Spec\nrule one\n## Log\nentry 1\n';
  const part = partHash(doc, '## Log');
  assert.deepStrictEqual(part, { hash: docHash('# Spec\nrule one\n'), markerLine: 3 });
});

test('partHash ignores changes below the marker and sees changes above it', () => {
  const base = partHash('# Spec\nrule one\n## Log\nentry 1\n', '## Log');
  assert.strictEqual(partHash('# Spec\nrule one\n## Log\nentry 1\nentry 2\n', '## Log').hash, base.hash);
  assert.strictEqual(partHash('# Spec\nrule one\n## Log', '## Log').hash, base.hash);
  assert.strictEqual(partHash('\uFEFF# Spec\r\nrule one\r\n## Log\r\nother\r\n', '## Log').hash, base.hash);
  const changed = partHash('# Spec\nrule two\n## Log\nentry 1\n', '## Log');
  assert.notStrictEqual(changed.hash, base.hash);
  assert.strictEqual(changed.markerLine, 3);
});

test('partHash: the marker must be a whole line, the first one wins, a missing one hashes all', () => {
  const doc = 'a\n## Log x\n ## Log\ntext ## Log\nb\n';
  assert.deepStrictEqual(partHash(doc, '## Log'), { hash: docHash(doc), markerLine: null });
  assert.strictEqual(partHash('a\n## Log\nb\n## Log\nc\n', '## Log').markerLine, 2);
  assert.deepStrictEqual(partHash('## Log\nb\n', '## Log'), { hash: docHash(''), markerLine: 1 });
  assert.deepStrictEqual(partHash(Buffer.from('a\r\n## Log\r\n'), '## Log'), { hash: docHash('a\n'), markerLine: 2 });
});
