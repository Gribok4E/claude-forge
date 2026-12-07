'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const wording = require('../scripts/lib/wording');
const catalogue = require('../scripts/lib/catalogue');

const ROOT = path.join(__dirname, '..');
const CAT = {
  wording: {
    banned: { stale: 'out of date', 'converge loop': 'final gap check', 'pre-mortem': 'risk review', incident: 'problem' },
    explain: { tier: 'size', baseline: 'test results before the change' },
  },
};

function kinds(result) {
  return result.faults.map((fault) => `${fault.line}:${fault.kind}:${fault.word}`);
}

function sample() {
  return new Proxy({}, { get: (target, key) => (key === Symbol.toPrimitive ? () => 'x' : typeof 'x'[key] === 'function' ? 'x'[key].bind('x') : 'x') });
}

function textsOf(messages) {
  return Object.keys(messages).map((key) => ({ key, text: String(typeof messages[key] === 'function' ? messages[key](sample()) : messages[key]) }));
}

test('check: clean text is ok', () => {
  const result = wording.check('The design changed.\nShow the change and stop.', CAT);
  assert.deepStrictEqual(result, { ok: true, faults: [] });
});

test('check: a banned word is a fault with its line and the plain word', () => {
  const result = wording.check('First line.\nThe evidence is stale now.', CAT);
  assert.strictEqual(result.ok, false);
  assert.deepStrictEqual(result.faults, [{ line: 2, word: 'stale', use: 'out of date', kind: 'banned' }]);
});

test('check: banned words are found in any case, as a plural, with a hyphen and over two words', () => {
  const text = ['Two Incidents today.', 'A converge  loop ran.', 'The Pre-Mortem is done.', 'STALE text.'].join('\n');
  assert.deepStrictEqual(kinds(wording.check(text, CAT)), ['1:banned:incident', '2:banned:converge loop', '3:banned:pre-mortem', '4:banned:stale']);
});

test('check: every line with a banned word is reported', () => {
  assert.deepStrictEqual(kinds(wording.check('stale\nfine\nstale again', CAT)), ['1:banned:stale', '3:banned:stale']);
});

test('check: a banned word inside another word, a name or a path is no fault', () => {
  const text = ['A coincident change.', 'The event evidence.staled was written.', 'See docs/stale/notes.md and stale-check.', 'The file stale.json is old.'].join('\n');
  assert.deepStrictEqual(wording.check(text, CAT).faults, []);
});

test('check: a banned word at the end of a sentence is a fault', () => {
  assert.deepStrictEqual(kinds(wording.check('The copy is stale. Next.', CAT)), ['1:banned:stale']);
});

test('check: code spans and fenced blocks are not checked', () => {
  const text = ['Run `forgectl incident` now.', '```', 'forgectl baseline run   # stale ' + 'x'.repeat(120), '```', '~~~', 'tier', '~~~', 'Done.'].join('\n');
  assert.deepStrictEqual(wording.check(text, CAT).faults, []);
});

test('check: tier without (size) is a fault', () => {
  const result = wording.check('This is tier M work.', CAT);
  assert.deepStrictEqual(result.faults, [{ line: 1, word: 'tier', use: 'tier (size)', kind: 'explain' }]);
});

test('check: tier with (size) after it passes, later uses need nothing', () => {
  assert.strictEqual(wording.check('The tier (size) is M.\nA higher tier needs more gates.', CAT).ok, true);
  assert.strictEqual(wording.check('It is tier M (size).', CAT).ok, true);
  assert.strictEqual(wording.check('It is tier M (size M: 5 gates).', CAT).ok, true);
  assert.strictEqual(wording.check('Two tiers (size) exist.', CAT).ok, true);
  assert.strictEqual(wording.check('The baseline (test results before the change) is green.', CAT).ok, true);
});

test('check: only the first use counts, and it must carry the plain word', () => {
  assert.deepStrictEqual(kinds(wording.check('The tier is M.\nThe tier (size) is M.', CAT)), ['1:explain:tier']);
  assert.deepStrictEqual(kinds(wording.check('The tier (see below) is M.', CAT)), ['1:explain:tier']);
  assert.deepStrictEqual(kinds(wording.check('The tier is M (size).', CAT)), ['1:explain:tier']);
});

test('check: the first use in a code span does not count', () => {
  assert.deepStrictEqual(kinds(wording.check('Run `forgectl change tier M`.\nThe tier grows.', CAT)), ['2:explain:tier']);
});

test('check: a line over 100 characters is a fault, 100 is fine', () => {
  assert.strictEqual(wording.check('a'.repeat(100), CAT).ok, true);
  const result = wording.check('ok\n' + 'a'.repeat(101), CAT);
  assert.deepStrictEqual(result.faults, [{ line: 2, word: null, use: 'at most 100 characters (101)', kind: 'long' }]);
});

test('check: CRLF and a BOM do not count as characters', () => {
  assert.strictEqual(wording.check('\uFEFF' + 'a'.repeat(100) + '\r\n' + 'b'.repeat(100) + '\r\n', CAT).ok, true);
});

test('check: maxLine 0 switches the length rule off, another number moves it', () => {
  assert.strictEqual(wording.check('a'.repeat(300), CAT, { maxLine: 0 }).ok, true);
  assert.deepStrictEqual(kinds(wording.check('a'.repeat(41), CAT, { maxLine: 40 })), ['1:long:null']);
});

test('check: faults are sorted by line', () => {
  const text = ['a'.repeat(101), 'The tier is M.', 'It is stale.'].join('\n');
  assert.deepStrictEqual(kinds(wording.check(text, CAT)), ['1:long:null', '2:explain:tier', '3:banned:stale']);
});

test('check: takes a list of lines', () => {
  assert.deepStrictEqual(kinds(wording.check(['fine', 'stale'], CAT)), ['2:banned:stale']);
});

test('check: never throws on empty or odd input', () => {
  assert.strictEqual(wording.check('', CAT).ok, true);
  assert.strictEqual(wording.check(null, CAT).ok, true);
  assert.strictEqual(wording.check(undefined, {}).ok, true);
  assert.strictEqual(wording.check('stale tier', { wording: { banned: 'x', explain: null } }).ok, true);
  assert.strictEqual(wording.check('stale', { wording: { banned: { stale: 7, '': 'x' } } }).ok, true);
});

test('check: with no catalogue it reads the shipped word list', () => {
  const result = wording.check('The frontier is stale.');
  assert.deepStrictEqual(result.faults.map((fault) => fault.word).sort(), ['frontier', 'stale']);
});

test('refusal: four parts give the four fixed lines', () => {
  const lines = wording.refusal({
    what: 'edit of src/Export.cs',
    why: 'design.md changed after you approved it (DS-03 Data model)',
    userTypes: '/forge:approve design',
    claudeDoes: 'show the change and stop.',
  });
  assert.deepStrictEqual(lines, [
    'Blocked: edit of src/Export.cs.',
    'Why: design.md changed after you approved it (DS-03 Data model).',
    'The user types: /forge:approve design',
    'You: show the change and stop.',
  ]);
  assert.strictEqual(wording.check(lines, catalogue.load(ROOT)).ok, true);
});

test('refusal: a missing part is left out, a full stop is not doubled', () => {
  assert.deepStrictEqual(wording.refusal({ what: 'the push.', why: 'the user pushes by hand' }), ['Blocked: the push.', 'Why: the user pushes by hand.']);
  assert.deepStrictEqual(wording.refusal({ what: 'the push', userTypes: '', claudeDoes: 'stop.' }), ['Blocked: the push.', 'You: stop.']);
  assert.deepStrictEqual(wording.refusal({ what: 'x', why: null, userTypes: '/forge:pause' }), ['Blocked: x.', 'The user types: /forge:pause']);
});

test('refusal: every part is one line', () => {
  const lines = wording.refusal({ what: 'edit of\r\n  a file', why: 'line one\nline two' });
  assert.deepStrictEqual(lines, ['Blocked: edit of a file.', 'Why: line one line two.']);
});

test('refusal: fewer than 2 lines is an error with a code', () => {
  assert.throws(() => wording.refusal({ why: 'no what' }), { code: 'EWORDING' });
  assert.throws(() => wording.refusal({ what: 'only what' }), { code: 'EWORDING' });
  assert.throws(() => wording.refusal({ what: '  ', why: 'x' }), { code: 'EWORDING' });
  assert.throws(() => wording.refusal(), { code: 'EWORDING' });
});

test('withTitle: the id with its title', () => {
  assert.strictEqual(wording.withTitle('D-014', 'Export format'), 'D-014 Export format');
  assert.strictEqual(wording.withTitle(' DS-03 ', '  Data   model\n'), 'DS-03 Data model');
});

test('withTitle: the title is cut to 6 words', () => {
  assert.strictEqual(wording.withTitle('R-001', 'one two three four five six seven eight'), 'R-001 one two three four five six');
});

test('withTitle: an empty title is shown as missing, an empty id is an error', () => {
  assert.strictEqual(wording.withTitle('D-014', ''), 'D-014 (no title)');
  assert.strictEqual(wording.withTitle('D-014'), 'D-014 (no title)');
  assert.throws(() => wording.withTitle('', 'Export format'), { code: 'EWORDING' });
});

test('shipped text: every skill file passes the word rules', () => {
  const cat = catalogue.load(ROOT);
  const names = catalogue.skillNames(cat);
  assert.ok(names.length > 0);
  for (const name of names) {
    const onDisk = fs.readFileSync(path.join(ROOT, 'skills', name, 'SKILL.md'), 'utf8');
    for (const text of [onDisk, catalogue.renderSkill(cat, name)]) {
      assert.deepStrictEqual(wording.check(text, cat, { maxLine: 0 }).faults, [], `skill ${name}`);
    }
  }
});

test('shipped text: every agent file and RULES.md pass the word rules', () => {
  const cat = catalogue.load(ROOT);
  for (const row of cat.agents) {
    assert.deepStrictEqual(wording.check(catalogue.renderAgent(cat, row.name), cat, { maxLine: 0 }).faults, [], `agent ${row.name}`);
  }
  const rules = fs.readFileSync(path.join(ROOT, 'rules', 'RULES.md'), 'utf8');
  assert.deepStrictEqual(wording.check(rules, cat, { maxLine: 0 }).faults, [], 'RULES.md');
});

test('shipped text: the deny texts of the hooks pass the word rules', () => {
  const cat = catalogue.load(ROOT);
  const sets = {
    gate: require('../scripts/lib/gate').messages,
    shellguard: require('../scripts/lib/shellguard').messages,
    'pre-skill': require('../scripts/hooks/pre-skill').messages,
    'pre-skill-shell': require('../scripts/hooks/pre-skill-shell').messages,
  };
  let count = 0;
  for (const name of Object.keys(sets)) {
    for (const { key, text } of textsOf(sets[name])) {
      count += 1;
      assert.deepStrictEqual(wording.check(text, cat, { maxLine: 0 }).faults, [], `${name} ${key}: ${text}`);
    }
  }
  assert.ok(count >= 10, `only ${count} deny texts were found`);
});

test('shipped text: a banned word in a deny text would be found', () => {
  const cat = catalogue.load(ROOT);
  const text = require('../scripts/lib/gate').messages['G-CHANGED']({ file: 'design.md', gate: 'design' }) + ' The approval is stale.';
  assert.deepStrictEqual(kinds(wording.check(text, cat, { maxLine: 0 })), ['1:banned:stale']);
});
