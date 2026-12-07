'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const uiPng = require('../scripts/lib/ui-png');

const CRC = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return (buf) => {
    let c = -1;
    for (const byte of buf) c = table[(c ^ byte) & 255] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
  };
})();

function chunk(type, body) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, 'latin1');
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(CRC(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, tail]);
}

/** A PNG of one colour with some other pixels. options: { alpha, filter, interlace, depth }. */
function png(width, height, pixelAt, options) {
  const opts = Object.assign({ alpha: false, filter: 0, interlace: 0, depth: 8 }, options);
  const channels = opts.alpha ? 4 : 3;
  const raw = Buffer.alloc((width * channels + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * channels + 1);
    raw[row] = opts.filter;
    let left = [0, 0, 0, 0];
    for (let x = 0; x < width; x += 1) {
      const px = pixelAt(x, y).concat(255).slice(0, channels);
      for (let c = 0; c < channels; c += 1) raw[row + 1 + x * channels + c] = opts.filter === 1 ? (px[c] - left[c]) & 255 : px[c];
      left = px;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = opts.depth;
  header[9] = opts.alpha ? 6 : 2;
  header[12] = opts.interlace;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const white = () => [255, 255, 255];

test('ui-png: equal pictures have 0 changed pixels, from files and from buffers', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-png-'));
  try {
    const a = path.join(dir, 'a.png');
    const b = path.join(dir, 'b.png');
    fs.writeFileSync(a, png(50, 40, (x, y) => [x * 5, y * 6, 7]));
    fs.writeFileSync(b, png(50, 40, (x, y) => [x * 5, y * 6, 7], { alpha: true, filter: 1 }));
    const image = uiPng.decode(a);
    assert.deepEqual([image.width, image.height, image.data.length], [50, 40, 50 * 40 * 3]);
    assert.deepEqual([...image.data.subarray(3, 6)], [5, 0, 7]);
    assert.deepEqual(uiPng.diff(a, b), { changed: 0, total: 2000, ratio: 0, sameSize: true }, 'RGB against RGBA with the Sub filter');
    assert.equal(uiPng.diff(fs.readFileSync(a), uiPng.decode(b)).changed, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ui-png: a 1.8 % drift is counted', () => {
  const a = png(100, 50, white);
  const b = png(100, 50, (x, y) => (y < 9 && x < 10 ? [0, 0, 0] : [255, 255, 255]));
  const result = uiPng.diff(a, b);
  assert.equal(result.changed, 90);
  assert.equal(result.total, 5000);
  assert.equal(result.ratio, 0.018);
});

test('ui-png: tolerance hides small channel differences', () => {
  const a = png(10, 10, () => [100, 100, 100]);
  const b = png(10, 10, (x) => (x === 0 ? [110, 100, 100] : x === 1 ? [100, 100, 130] : [100, 100, 100]));
  assert.equal(uiPng.diff(a, b).changed, 10, 'default tolerance 16');
  assert.equal(uiPng.diff(a, b, 5).changed, 20);
  assert.equal(uiPng.diff(a, b, 40).changed, 0);
  assert.equal(uiPng.diff(a, b, 0).changed, 20);
});

test('ui-png: another size counts as all changed', () => {
  assert.deepEqual(uiPng.diff(png(10, 10, white), png(10, 12, white)), { changed: 120, total: 120, ratio: 1, sameSize: false });
});

test('ui-png: files that are not a supported PNG throw EUIPNG', () => {
  assert.throws(() => uiPng.decode(Buffer.from('not a png at all')), { code: 'EUIPNG' });
  assert.throws(() => uiPng.decode(png(4, 4, white, { interlace: 1 })), { code: 'EUIPNG' });
  assert.throws(() => uiPng.decode(png(4, 4, white, { depth: 16 })), { code: 'EUIPNG' });
  const cut = png(4, 4, white);
  assert.throws(() => uiPng.decode(Buffer.concat([cut.subarray(0, 45), Buffer.alloc(30)])), { code: 'EUIPNG' });
  assert.throws(() => uiPng.decode(path.join(os.tmpdir(), 'forge-no-such-file.png')), { code: 'ENOENT' });
});
