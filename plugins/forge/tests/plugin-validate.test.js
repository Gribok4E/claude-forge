'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { judge, BIN_WARNING, STRICT_END } = require('../scripts/lib/plugin-validate');

const BIN = `  ❯ ${BIN_WARNING} To publish there, move the files to another folder and run them by path.`;
const OTHER = '  ❯ hooks: unknown event';
const ONE = '⚠ Found 1 warning:';
const RED = { ok: false, binWarning: false };

function output(found, items, end) {
  return [
    'Validating plugin: x', '', ...found, '', ...items, '', 'Provides:', '', '  ❯ bin: forgectl', '',
    '✘ Found 1 problem the plugin directory refuses a submission for:', '', '  ❯ LICENSE: License missing', '', end || STRICT_END,
  ].join('\n');
}

test('judge: exit 0 passes, and exit 1 passes only for the warning about bin/', () => {
  assert.deepStrictEqual(judge(0, ''), { ok: true, binWarning: false });
  assert.deepStrictEqual(judge(1, output([ONE], [BIN])), { ok: true, binWarning: true });
  assert.deepStrictEqual(judge(1, output([ONE], [BIN]).replace(/\n/g, '\r\n')), { ok: true, binWarning: true });
});

test('judge: any other warning or error, and any unknown output, is red', () => {
  assert.deepStrictEqual(judge(1, output([ONE], [OTHER])), RED);
  assert.deepStrictEqual(judge(1, output(['⚠ Found 2 warnings:'], [BIN, OTHER])), RED);
  assert.deepStrictEqual(judge(1, output(['✘ Found 1 error:', ONE], [OTHER, BIN])), RED);
  assert.deepStrictEqual(judge(1, output([ONE], [BIN], '✘ Validation failed')), RED);
  assert.deepStrictEqual(judge(1, output([ONE], [BIN]).replace('Provides:', 'Parts:')), RED);
  assert.deepStrictEqual(judge(2, output([ONE], [BIN])), RED);
  assert.deepStrictEqual(judge(1, undefined), RED);
});
