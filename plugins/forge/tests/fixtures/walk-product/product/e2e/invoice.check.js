'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { vatOf } = require('..');

test('e2e: the package entry computes the VAT of one invoice', () => {
  assert.strictEqual(vatOf([{ net: 10 }, { net: 5 }], 0.2), 3);
});
