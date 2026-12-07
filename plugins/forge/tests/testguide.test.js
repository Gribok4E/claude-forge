'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const testguide = require('../scripts/lib/testguide');

const GUIDE = [
  '# Manual test guide: inv-export',
  '',
  '## M1: Export works',
  '',
  '### Build and run        (exact commands, start folder)',
  'In the repo root: `./dev up`.',
  '### Setup',
  'Run `./dev reset`. Log in as clerk.',
  '### Steps',
  '1. Open http://localhost:5080/invoices and press Export.',
  '   Expected: a file invoices.csv is downloaded.',
  '2. Open the file.',
  '   - Expected: 3 rows.',
  '### Check the data',
  '`select count(*) from Exports` gives 1.',
  '### Negative cases',
  '- Export with no invoice. Expected: the text "Nothing to export".',
  '### Request file',
  'http/m1.http, environment local.',
  '### Clean up',
  '`./dev down`',
  '',
  '## M2: Export of many rows',
  '',
  '### Steps',
  '1. Do it.',
  '',
].join('\n');

function without(text, heading) {
  const lines = text.split('\n');
  const at = lines.findIndex((line) => line.startsWith('### ' + heading));
  return lines.slice(0, at).concat(lines.slice(at + 2)).join('\n');
}

test('testguide: a full part passes, also with CRLF and a BOM', () => {
  assert.deepStrictEqual(testguide.check(GUIDE, 'M1', { httpFiles: ['m1.http'] }), { ok: true, problems: [] });
  assert.deepStrictEqual(testguide.check('﻿' + GUIDE.replace(/\n/g, '\r\n'), 'm1', { httpFiles: ['M1.http'] }), { ok: true, problems: [] });
});

test('testguide: each missing heading is named', () => {
  for (const heading of testguide.HEADINGS) {
    const result = testguide.check(without(GUIDE, heading), 'M1', { httpFiles: ['m1.http'] });
    assert.strictEqual(result.ok, false, heading);
    assert.ok(result.problems.includes(`the heading "### ${heading}" is missing`), heading + ': ' + result.problems.join(' / '));
  }
  const m2 = testguide.check(GUIDE, 'M2', {});
  assert.strictEqual(m2.problems.filter((line) => /is missing$/.test(line)).length, 6);
  assert.ok(m2.problems.includes('step 1 has no line that starts with "Expected:"'));
});

test('testguide: a missing part, a step without Expected, no step, no negative case', () => {
  assert.deepStrictEqual(testguide.check(GUIDE, 'M3', {}).problems, ['the guide has no part for M3 (a "## M3: <title>" heading)']);
  assert.deepStrictEqual(testguide.check('# Guide\n', null, {}).problems, ['the guide has no part (a "## " heading)']);
  const noExpected = GUIDE.replace('   - Expected: 3 rows.\n', '');
  assert.deepStrictEqual(testguide.check(noExpected, 'M1', { httpFiles: ['m1.http'] }).problems, ['step 2 has no line that starts with "Expected:"']);
  const noStep = GUIDE.replace(/1\. Open http[^\n]*\n[^\n]*\n2\. Open the file\.\n[^\n]*\n/, 'Just try it.\n');
  assert.deepStrictEqual(testguide.check(noStep, 'M1', { httpFiles: ['m1.http'] }).problems, ['"Steps" has no numbered step']);
  const noCase = GUIDE.replace('- Export with no invoice. Expected: the text "Nothing to export".', 'none');
  assert.deepStrictEqual(testguide.check(noCase, 'M1', { httpFiles: ['m1.http'] }).problems, ['"Negative cases" has no case']);
});

test('testguide: a host that is not local, a missing request file, a secret', () => {
  const foreign = GUIDE.replace('http://localhost:5080/invoices', 'https://shop.example.com/invoices and {{baseUrl}}/x and http://127.0.0.1:1/y');
  assert.deepStrictEqual(testguide.check(foreign, 'M1', { httpFiles: ['m1.http'] }).problems, ['the URL host "shop.example.com" is not local']);
  assert.deepStrictEqual(testguide.check(GUIDE, 'M1', { httpFiles: [] }).problems, ['the request file http/m1.http does not exist']);
  const key = ['-----BEGIN RSA PRIVATE', 'KEY-----'].join(' ');
  const secret = testguide.check(GUIDE.replace('Run `./dev reset`.', key), 'M1', { httpFiles: ['m1.http'] });
  assert.strictEqual(secret.ok, false);
  assert.match(secret.problems[0], /^text that looks like a secret \([a-z-]+\) in line \d+ of the part: use a variable$/);
});

test('testguide: tier S reads the first part; the template has the seven headings', () => {
  assert.strictEqual(testguide.check(GUIDE, null, { httpFiles: ['m1.http'] }).ok, true);
  const template = fs.readFileSync(path.join(__dirname, '..', 'templates', 'test-guide.md'), 'utf8');
  const result = testguide.check(template, null, { httpFiles: ['<m>.http'] });
  assert.deepStrictEqual(result.problems.filter((line) => /heading|Expected|numbered|Negative/.test(line)), []);
  const request = fs.readFileSync(path.join(__dirname, '..', 'templates', 'request.http'), 'utf8');
  assert.match(request, /^### <M> step 1: /);
  assert.match(request, /^# expect: 200$/m);
  assert.match(request, /^# manual$/m);
});
