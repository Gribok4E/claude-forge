'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const catalogue = require('../scripts/lib/catalogue');
const guides = require('../scripts/lib/guides');
const wording = require('../scripts/lib/wording');
const tierLib = require('../scripts/lib/tier');

const ROOT = path.join(__dirname, '..');
const NAMES = ['intake', 'discover', 'spec'];
const cat = catalogue.load(ROOT);

function textOf(name) {
  return fs.readFileSync(path.join(ROOT, 'guides', name + '.md'), 'utf8').replace(/\r\n/g, '\n');
}

function steps(text) {
  return text.split('\n').filter((line) => /^\d+\. /.test(line)).map((line) => Number(line.split('.')[0]));
}

function usageOf(command) {
  return require(path.join(ROOT, 'scripts', 'commands', command + '.js')).usage;
}

test('the three guides of area 03 are phase guides of the catalogue and name their exit command', () => {
  const exits = { intake: 'Exit: forgectl intake arm', discover: 'Exit: forgectl intake confirm', spec: 'Exit: forgectl propose spec' };
  for (const name of NAMES) {
    const row = cat.guides.find((item) => item.name === name);
    assert.deepStrictEqual([row.area, row.kind, row.stage], ['03', 'phase', 1], name);
    assert.strictEqual(textOf(name).split('\n')[2], exits[name]);
  }
});

test('the steps are numbered 1..n with no gap', () => {
  const counts = { intake: 12, discover: 13, spec: 15 };
  for (const name of NAMES) {
    assert.deepStrictEqual(steps(textOf(name)), Array.from({ length: counts[name] }, (_, i) => i + 1), name);
  }
});

test('every guide fits 150 lines for each size, depth and repo type, and holds no filter mark', () => {
  for (const name of NAMES) {
    assert.ok(!/forge:(if|end)/.test(textOf(name)), name);
    for (const tier of ['S', 'M', 'L']) {
      for (const repo of ['new', 'existing']) {
        const read = guides.read({ pluginRoot: ROOT, feature: null }, name, { tier, depth: 'standard', repo, ui: 'no' });
        assert.strictEqual(read.cut, false, `${name} ${tier} ${repo}`);
      }
    }
  }
});

test('no banned word, no line of RULES.md, plain commands only', () => {
  const rules = fs.readFileSync(path.join(ROOT, 'rules', 'RULES.md'), 'utf8').split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 40);
  for (const name of NAMES) {
    const text = textOf(name);
    assert.deepStrictEqual(wording.check(text, cat, { maxLine: 0 }).faults.filter((fault) => fault.kind === 'banned'), [], name);
    for (const line of text.split('\n')) assert.ok(!rules.includes(line.trim()), `${name} repeats a rule line`);
    for (const span of text.match(/`forgectl [^`]+`/g) || []) assert.ok(!/[|;&$]|\bcd\b/.test(span.replace(/yes\|no|pii\|secret|<S\|M>|<service\|cli\|library>/g, '')), `${name}: ${span}`);
  }
});

test('every flag and sub-command a guide names exists in the usage text of its command', () => {
  for (const name of NAMES) {
    for (const span of textOf(name).match(/`forgectl [^`]+`/g) || []) {
      const words = span.slice(1, -1).split(/\s+/);
      const usage = usageOf(words[1]);
      for (const word of words.slice(2)) {
        if (word.startsWith('--')) assert.ok(usage.includes(word), `${name}: ${span}: ${word} is not in "${usage.slice(0, 80)}..."`);
      }
      const sub = words[2];
      if (sub && /^[a-z][a-z-]*$/.test(sub) && words[1] !== 'guide' && words[1] !== 'brief' && words[1] !== 'propose') {
        assert.ok(new RegExp(`forgectl ${words[1]} (\\[)?${sub}\\b`).test(usage) || usage.includes(` ${sub} `) || usage.includes(`${sub}|`) || usage.includes(`|${sub}`), `${name}: ${span}`);
      }
    }
  }
});

test('intake: the idea never stands on a command line and arming needs no question', () => {
  const text = textOf('intake');
  assert.ok(text.includes('It never stands on a command line.'));
  assert.ok(text.includes('Do not ask first'));
  assert.ok(text.includes('`forgectl intake set --depth deep`'));
  assert.ok(text.includes('Forge never fetches.'));
  const shape = /--shape ([^ `]+)`/.exec(text);
  assert.ok(shape, 'step 4 shows the shape syntax');
  assert.strictEqual(tierLib.formatShape(tierLib.parseShape(shape[1])), shape[1], 'the shape example parses');
});

test('discover: read first, the data targets before any run, the limits per size, the playback', () => {
  const text = textOf('discover');
  assert.ok(text.includes('| Question rounds | 1 | at most 4 | at most 6 |'));
  assert.ok(text.includes(`| Coverage lines | ${cat.coverageLines.S.length} | ${cat.coverageLines.M.length} | ${cat.coverageLines.L.length} |`));
  assert.ok(text.includes('Until then nothing runs repo code: no build, no test, no app start.'));
  assert.ok(text.includes('`forgectl targets confirm --accept "<name>" --decision D-nnn`'));
  assert.ok(text.includes('`forgectl brief scout --part <question>`'));
  assert.ok(text.includes('Forge never picks the winner of a conflict.'));
  assert.ok(text.includes('Only when you find none: ask once here whether forge adds one.'));
  assert.ok(!text.includes('no test project in the output of `forgectl facts`'));
  assert.ok(text.indexOf('`forgectl intake retier') < text.indexOf('`forgectl intake confirm`'));
});

test('spec: lint, both checkers, the commit for size M and L, propose and stop', () => {
  const text = textOf('spec');
  const order = ['`forgectl lint all`', '`forgectl brief spec-checker --gate spec`', '`forgectl brief attacker --gate spec`', '`forgectl propose spec`', '/forge:approve spec'];
  const at = order.map((item) => text.indexOf(item));
  assert.ok(at.every((pos) => pos > 0), JSON.stringify(at));
  assert.deepStrictEqual(at.slice().sort((a, b) => a - b), at);
  assert.ok(text.includes('The gate refuses documents that are not committed.'));
  assert.ok(text.includes('Never renumber.'));
  assert.ok(text.includes('After 3 rejections stop patching'));
  const personal = text.split('\n').find((line) => line.includes('"Personal data and secrets"'));
  assert.ok(personal.startsWith('7. Size M and L:'), 'the section is asked only where the template has it');
  const template = (name) => fs.readFileSync(path.join(ROOT, 'templates', name), 'utf8');
  assert.ok(template('spec.md').includes('## Personal data and secrets'));
  assert.ok(!template('spec-s.md').includes('## Personal data and secrets'));
});
