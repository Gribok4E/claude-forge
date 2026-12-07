'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ledger = require('../scripts/lib/ledger');

const FIX = path.join(__dirname, 'fixtures', '01');
const LIB = path.join(__dirname, '..', 'scripts', 'lib', 'ledger.js');
let root;
let n = 0;

test.before(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge ledger ')); });
test.after(() => { fs.rmSync(root, { recursive: true, force: true }); });

function featureDir(fixture) {
  const dir = path.join(root, 'feature ' + (n += 1));
  fs.mkdirSync(dir);
  if (fixture) fs.copyFileSync(path.join(FIX, fixture), path.join(dir, 'ledger.jsonl'));
  return dir;
}
const event = (type, data) => ({ t: '2026-12-07T10:00:00.000Z', type, by: 'cli', cmd: 'test', session: 's1', head: null, forge: '1.0.0', data: data || {} });
const fixture = (name) => ledger.read(path.join(FIX, name));

test('read: a missing file has no events and no damage', () => {
  assert.deepStrictEqual(ledger.read(path.join(root, 'none.jsonl')), { events: [], size: 0, damage: null, tail: false, keep: 0, missing: true, marks: {} });
});

test('read: the good fixture', () => {
  const r = fixture('ledger-good.jsonl');
  assert.deepStrictEqual(r.events.map((e) => e.seq), [1, 2, 3, 4, 5]);
  assert.strictEqual(r.size, fs.statSync(path.join(FIX, 'ledger-good.jsonl')).size);
  assert.strictEqual(r.damage, null);
  assert.strictEqual(r.tail, false);
  assert.strictEqual(r.keep, r.size);
});

test('read: CRLF line ends and a BOM are accepted', () => {
  const file = path.join(root, 'crlf.jsonl');
  fs.writeFileSync(file, '\uFEFF' + fs.readFileSync(path.join(FIX, 'ledger-good.jsonl'), 'utf8').replace(/\n/g, '\r\n'));
  const r = ledger.read(file);
  assert.strictEqual(r.damage, null);
  assert.strictEqual(r.events.length, 5);
  assert.strictEqual(r.tail, false);
});

test('read: a cut last line is a leftover, not damage', () => {
  const r = fixture('ledger-cut-tail.jsonl');
  assert.strictEqual(r.damage, null);
  assert.strictEqual(r.tail, true);
  assert.strictEqual(r.events.length, 5);
  assert.strictEqual(r.keep, fs.statSync(path.join(FIX, 'ledger-good.jsonl')).size);
  assert.ok(r.size > r.keep);
});

test('read: a broken line in the middle is damage with its line number', () => {
  const r = fixture('ledger-broken-line.jsonl');
  assert.deepStrictEqual(r.damage, { line: 3, why: 'line 3 cannot be read' });
  assert.strictEqual(r.tail, false);
});

test('read: a gap in seq is damage', () => {
  const r = fixture('ledger-gap.jsonl');
  assert.strictEqual(r.damage.line, 3);
  assert.match(r.damage.why, /event 3 is missing/);
});

test('read: a repeated seq is damage', () => {
  const r = fixture('ledger-repeat.jsonl');
  assert.strictEqual(r.damage.line, 3);
  assert.match(r.damage.why, /event 2 is repeated/);
});

test('read: a line with v 2 is damage of the kind "newer" and is not folded', () => {
  const r = fixture('ledger-newer.jsonl');
  assert.strictEqual(r.damage.line, 6);
  assert.strictEqual(r.damage.code, 'newer');
  assert.strictEqual(r.damage.forge, '2.3.0');
  assert.strictEqual(r.events.length, 5);
});

test('read: a ledger that does not start at seq 1 is damage', () => {
  const file = path.join(root, 'late.jsonl');
  fs.writeFileSync(file, fs.readFileSync(path.join(FIX, 'ledger-good.jsonl'), 'utf8').split('\n').slice(2).join('\n'));
  assert.match(ledger.read(file).damage.why, /events 1 to 2 are missing/);
});

test('appendRaw: sets v and seq, keeps the field order, writes one line per event', () => {
  const dir = featureDir(null);
  const first = ledger.appendRaw(dir, [event('feature.armed', { feature: 'f' }), event('session.bound', { session: 's1' })], { fsync: true });
  assert.strictEqual(first.seq, 2);
  assert.strictEqual(first.before, 0);
  const second = ledger.appendRaw(dir, [event('note.added', { text: 'ä ü → ok' })]);
  assert.strictEqual(second.seq, 3);
  assert.strictEqual(second.before, first.size);
  const text = fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8');
  assert.strictEqual(second.size, Buffer.byteLength(text));
  const lines = text.split('\n');
  assert.strictEqual(lines.length, 4);
  assert.deepStrictEqual(Object.keys(JSON.parse(lines[0])), ['v', 'seq', 't', 'type', 'by', 'cmd', 'session', 'head', 'forge', 'data']);
  assert.deepStrictEqual(ledger.read(path.join(dir, 'ledger.jsonl')).events.map((e) => [e.v, e.seq, e.type]),
    [[1, 1, 'feature.armed'], [1, 2, 'session.bound'], [1, 3, 'note.added']]);
  assert.strictEqual(fs.existsSync(path.join(dir, 'lock')), false);
});

test('appendRaw: then() runs inside the lock and its value is returned', () => {
  const dir = featureDir(null);
  const result = ledger.appendRaw(dir, [event('note.added')], {
    then: (r) => ({ locked: fs.existsSync(path.join(dir, 'lock', 'owner.json')), seq: r.seq, types: r.written.map((e) => e.type) }),
  });
  assert.deepStrictEqual(result.value, { locked: true, seq: 1, types: ['note.added'] });
});

test('appendRaw: a cut last line is dropped and ledger.repaired is written', () => {
  const dir = featureDir('ledger-cut-tail.jsonl');
  const goodSize = fs.statSync(path.join(FIX, 'ledger-good.jsonl')).size;
  const cut = fs.statSync(path.join(dir, 'ledger.jsonl')).size - goodSize;
  const result = ledger.appendRaw(dir, [event('note.added', { text: 'after the crash' })]);
  assert.strictEqual(result.repaired, cut);
  assert.strictEqual(result.before, goodSize);
  assert.strictEqual(result.seq, 7);
  const r = ledger.read(path.join(dir, 'ledger.jsonl'));
  assert.strictEqual(r.damage, null);
  assert.strictEqual(r.tail, false);
  assert.deepStrictEqual(r.events.slice(-2).map((e) => [e.seq, e.type, e.data]),
    [[6, 'ledger.repaired', { bytes: cut }], [7, 'note.added', { text: 'after the crash' }]]);
});

test('appendRaw: a last line of garbage that ends with a line end is dropped too', () => {
  const dir = featureDir('ledger-good.jsonl');
  fs.appendFileSync(path.join(dir, 'ledger.jsonl'), '{"v":1,"seq":6,"t":"2026\n');
  assert.strictEqual(ledger.read(path.join(dir, 'ledger.jsonl')).tail, true);
  const result = ledger.appendRaw(dir, [event('note.added')]);
  assert.strictEqual(result.seq, 7);
  assert.strictEqual(ledger.read(path.join(dir, 'ledger.jsonl')).damage, null);
});

test('appendRaw: ELOCKED when the lock is held', () => {
  const dir = featureDir(null);
  fs.mkdirSync(path.join(dir, 'lock'));
  fs.writeFileSync(path.join(dir, 'lock', 'owner.json'), JSON.stringify({ pid: process.pid, time: Date.now(), token: 'x' }));
  assert.throws(() => ledger.appendRaw(dir, [event('note.added')], { timeoutMs: 150 }), { code: 'ELOCKED' });
  assert.strictEqual(fs.existsSync(path.join(dir, 'ledger.jsonl')), false);
});

function worker(dir, id, count) {
  const code = `
    const ledger = require(${JSON.stringify(LIB)});
    for (let i = 0; i < ${count}; i += 1) {
      ledger.appendRaw(${JSON.stringify(dir)}, [{ t: new Date().toISOString(), type: 'note.added', by: 'cli', cmd: 'w', session: null, head: null, forge: '1.0.0', data: { worker: ${id}, i } }], { timeoutMs: 60000 });
    }`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => (status === 0 ? resolve() : reject(new Error('worker ' + id + ' failed: ' + stderr))));
  });
}

test('8 processes x 50 appends: seq 1..400, no gap, no loss, no leftover files', async () => {
  const dir = featureDir(null);
  await Promise.all([0, 1, 2, 3, 4, 5, 6, 7].map((id) => worker(dir, id, 50)));
  const r = ledger.read(path.join(dir, 'ledger.jsonl'));
  assert.strictEqual(r.damage, null);
  assert.strictEqual(r.tail, false);
  assert.deepStrictEqual(r.events.map((e) => e.seq), Array.from({ length: 400 }, (_, i) => i + 1));
  for (let id = 0; id < 8; id += 1) {
    const mine = r.events.filter((e) => e.data.worker === id).map((e) => e.data.i);
    assert.deepStrictEqual(mine, Array.from({ length: 50 }, (_, i) => i), 'worker ' + id);
  }
  assert.deepStrictEqual(fs.readdirSync(dir), ['ledger.jsonl']);
});

test('marks: the append gives each typed-only event the hash of the ledger bytes before it; read finds the same hash', () => {
  const dir = featureDir(null);
  const file = path.join(dir, 'ledger.jsonl');
  const first = ledger.appendRaw(dir, [event('feature.armed', { feature: 'f' }), event('gate.proposed', { gate: 'spec' })]);
  assert.deepStrictEqual(first.prefixes, {});
  const approved = ledger.appendRaw(dir, [event('note.added'), event('gate.approved', { gate: 'spec' }), event('feature.paused')]);
  const sha = (bytes) => require('node:crypto').createHash('sha256').update(bytes).digest('hex');
  const text = fs.readFileSync(file);
  const lineStart = (seq) => text.indexOf(Buffer.from(`{"v":1,"seq":${seq},`));
  assert.deepStrictEqual(approved.prefixes, { 4: sha(text.subarray(0, lineStart(4))), 5: sha(text.subarray(0, lineStart(5))) });
  assert.deepStrictEqual(ledger.read(file).marks, approved.prefixes);
  fs.writeFileSync(file, text.toString('utf8').replace('"gate":"spec"}}\n{"v":1,"seq":3', '"gate":"spec2"}}\n{"v":1,"seq":3'));
  assert.notStrictEqual(ledger.read(file).marks[4], approved.prefixes[4], 'an edit before the line changes its mark');
});
