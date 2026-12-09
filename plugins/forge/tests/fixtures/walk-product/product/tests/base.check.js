'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { vatOf } = require('../src/vat');

test('base: an invoice without lines has no VAT', () => {
  assert.strictEqual(vatOf([], 0.2), 0);
});
