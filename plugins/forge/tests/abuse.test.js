'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const DATA = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'rules', 'abuse.json'), 'utf8'));
const TAGS = ['money', 'state', 'permissions', 'personal-data'];

test('abuse: 12 categories with known tags and one short hint each', () => {
  assert.deepStrictEqual(DATA.categories.map((row) => row.id), [
    'authz-vertical', 'authz-horizontal', 'state-skip', 'replay', 'race', 'limit-bypass', 'value-tamper', 'enumeration',
    'data-leak', 'time', 'reversal', 'audit-gap',
  ]);
  for (const row of DATA.categories) {
    assert.deepStrictEqual(Object.keys(row).sort(), ['hint', 'id', 'tags']);
    assert.ok(row.tags.length > 0 && row.tags.every((tag) => TAGS.includes(tag)), row.id);
    assert.strictEqual(new Set(row.tags).size, row.tags.length, row.id);
    assert.ok(row.hint.length >= 10 && row.hint.length <= 100 && !/[.\n]/.test(row.hint), row.id);
  }
  for (const tag of TAGS) assert.ok(DATA.categories.some((row) => row.tags.includes(tag)), tag);
});

test('abuse: the tags select the categories of the tested prototype', () => {
  const pick = (tag) => DATA.categories.filter((row) => row.tags.includes(tag)).map((row) => row.id);
  assert.deepStrictEqual(pick('money'), ['replay', 'race', 'limit-bypass', 'value-tamper', 'time', 'reversal', 'audit-gap']);
  assert.deepStrictEqual(pick('state'), ['state-skip', 'replay', 'race', 'time', 'reversal']);
  assert.deepStrictEqual(pick('permissions'), ['authz-vertical', 'authz-horizontal', 'audit-gap']);
  assert.deepStrictEqual(pick('personal-data'), ['authz-horizontal', 'enumeration', 'data-leak']);
});

test('abuse: 4 actors', () => {
  assert.deepStrictEqual(DATA.actors, ['user', 'careless-user', 'insider', 'competitor']);
});
