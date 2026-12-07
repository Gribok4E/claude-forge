'use strict';
const fs = require('node:fs');
const zlib = require('node:zlib');

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  throw err;
}

function readChunks(bytes, name) {
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(SIGNATURE)) fail('EUIPNG', name + ': not a PNG');
  let offset = 8;
  let header = null;
  const data = [];
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    const body = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') header = { width: body.readUInt32BE(0), height: body.readUInt32BE(4), depth: body[8], colorType: body[9], interlace: body[12] };
    if (type === 'IDAT') data.push(body);
    if (type === 'IEND') break;
    offset += 12 + length;
  }
  return { header, data };
}

function unfilter(raw, width, height, channels) {
  const stride = width * channels;
  if (raw.length < (stride + 1) * height) fail('EUIPNG', 'PNG data is too short');
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? pixels[y * stride + x - channels] : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const upLeft = x >= channels && y > 0 ? pixels[(y - 1) * stride + x - channels] : 0;
      let value = line[x];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      pixels[y * stride + x] = value & 255;
    }
  }
  return pixels;
}

/** Decode an 8-bit RGB or RGBA PNG that is not interlaced (what Chrome writes). file: a path or a Buffer. */
function decode(file) {
  const name = Buffer.isBuffer(file) ? 'buffer' : String(file);
  const bytes = Buffer.isBuffer(file) ? file : fs.readFileSync(file);
  const { header, data } = readChunks(bytes, name);
  if (!header || header.depth !== 8 || header.interlace !== 0 || (header.colorType !== 2 && header.colorType !== 6)) {
    fail('EUIPNG', name + ': unsupported PNG (need 8-bit RGB or RGBA, not interlaced)');
  }
  const channels = header.colorType === 6 ? 4 : 3;
  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(data));
  } catch (cause) {
    fail('EUIPNG', name + ': broken PNG data');
  }
  return { width: header.width, height: header.height, channels, data: unfilter(raw, header.width, header.height, channels) };
}

function asImage(value) {
  return value && value.data && typeof value.width === 'number' ? value : decode(value);
}

/** Count pixels where one colour channel differs by more than tolerance (default 16). Another size counts as all changed. */
function diff(a, b, tolerance) {
  const limit = typeof tolerance === 'number' ? tolerance : 16;
  const one = asImage(a);
  const two = asImage(b);
  const total = Math.max(one.width * one.height, two.width * two.height);
  if (one.width !== two.width || one.height !== two.height) return { changed: total, total, ratio: total ? 1 : 0, sameSize: false };
  let changed = 0;
  for (let p = 0; p < total; p += 1) {
    const ia = p * one.channels;
    const ib = p * two.channels;
    if (Math.abs(one.data[ia] - two.data[ib]) > limit || Math.abs(one.data[ia + 1] - two.data[ib + 1]) > limit
      || Math.abs(one.data[ia + 2] - two.data[ib + 2]) > limit) changed += 1;
  }
  return { changed, total, ratio: total ? changed / total : 0, sameSize: true };
}

module.exports = { decode, diff };
