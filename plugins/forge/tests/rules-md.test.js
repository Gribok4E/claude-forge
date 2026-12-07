'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const catalogue = require('../scripts/lib/catalogue');
const { REAL_ROOT, shipped } = require('./fixtures/12/plugin');

const cat = catalogue.load(REAL_ROOT);
const FIXTURES = path.join(__dirname, 'fixtures', '12');
const TEXT = fs.readFileSync(path.join(REAL_ROOT, 'rules', 'RULES.md'), 'utf8');
const STRICT = process.env.FORGE_STAGE_CHECK === '1';

function fixture(name) {
  return fs.readFileSync(path.join(FIXTURES, name), 'utf8');
}

test('RULES.md: 12 rules, at most 300 words, every rule names its proof', () => {
  const rules = catalogue.ruleLines(TEXT);
  assert.deepStrictEqual(rules.map((rule) => rule.n), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.ok(TEXT.split(/\s+/).filter(Boolean).length <= 300);
  for (const rule of rules) {
    assert.ok(rule.proofs.length >= 1 && rule.proofs.length <= 2, `rule ${rule.n}`);
    assert.match(rule.text, / proof: `[^`]+`(, `[^`]+`)?$/, `rule ${rule.n}`);
  }
  assert.deepStrictEqual(catalogue.checkRules(TEXT, cat), []);
  assert.deepStrictEqual(catalogue.checkRules(TEXT.replace(/\n/g, '\r\n'), cat), [], 'a CRLF checkout reads the same');
});

test('every proof is a hook, typed.js or a forgectl command of the catalogue list', () => {
  const commands = new Map(cat.commands.map((row) => [row.name, row]));
  const proofs = new Set(catalogue.ruleLines(TEXT).flatMap((rule) => rule.proofs));
  assert.ok(proofs.has('hook:gate') && proofs.has('hook:shell') && proofs.has('typed.js'));
  for (const proof of proofs) {
    if (['hook:gate', 'hook:shell', 'typed.js'].includes(proof)) continue;
    const found = /^forgectl ([a-z][a-z0-9-]*)$/.exec(proof);
    assert.ok(found && commands.has(found[1]), proof);
  }
  assert.ok(fs.existsSync(path.join(REAL_ROOT, 'scripts', 'typed.js')));
  assert.ok(fs.existsSync(path.join(REAL_ROOT, 'scripts', 'hooks', 'pre-write.js')) && fs.existsSync(path.join(REAL_ROOT, 'scripts', 'hooks', 'pre-shell.js')));
});

test('the command file of every proof exists up to the stage of plugin.json (strict with FORGE_STAGE_CHECK=1)', (t) => {
  const stage = catalogue.pluginStage(REAL_ROOT);
  const open = [];
  for (const proof of new Set(catalogue.ruleLines(TEXT).flatMap((rule) => rule.proofs))) {
    const found = /^forgectl (.+)$/.exec(proof);
    const row = found ? cat.commands.find((item) => item.name === found[1]) : null;
    if (row && row.stage <= stage && !fs.existsSync(path.join(REAL_ROOT, 'scripts', 'commands', row.name + '.js'))) open.push(row.name);
  }
  if (STRICT) assert.deepStrictEqual(open, [], `stage ${stage}: proof commands without a file`);
  else if (open.length > 0) t.diagnostic(`stage ${stage}: proof commands that are not built yet: ${open.sort().join(', ')}`);
  assert.ok(fs.existsSync(path.join(REAL_ROOT, 'scripts', 'commands', 'propose.js')));
});

test('the heading "## Core" holds the 3 rule lines that the entry command prints for every skill', () => {
  const lines = TEXT.replace(/\r\n/g, '\n').split('\n');
  const at = lines.indexOf('## Core');
  assert.ok(at > 0);
  const core = [];
  for (let i = at + 1; i < lines.length && core.length < 3 && !/^#{1,6}\s/.test(lines[i]); i += 1) {
    if (lines[i].trim() !== '') core.push(lines[i]);
  }
  assert.deepStrictEqual(core.map((line) => line.slice(0, 3)), ['1. ', '2. ', '3. ']);
  assert.ok(core[0].startsWith('1. Ask, do not guess.') && core[1].startsWith('2. Never say "done"') && core[2].startsWith('3. Test first'));
  assert.ok(core.every((line) => line.length <= 200));
  assert.strictEqual(lines[0], '# Forge rules');
  assert.ok(lines.length <= 25, 'the start skill prints the whole file');
});

test('the rules use the CLI name forgectl and name no private data', () => {
  assert.ok(!/(^|[\s`])forge (next|done|verify|task|trace|propose|change|targets|lint|cite|diffcheck)\b/.test(TEXT));
  assert.ok(!/\/Users\/|\/home\/|@[a-z0-9-]+\.(com|org|net)/i.test(TEXT));
  for (const word of ['approves, pauses, adopts and accepts lessons', 'Never push, deploy, publish or install.', '"ok" or a closed question card is no approval']) {
    assert.ok(TEXT.includes(word), word);
  }
});

test('sabotage: 13 rules, an unknown proof, a missing proof, a wrong number and a lost Core heading are faults', () => {
  assert.deepStrictEqual(catalogue.checkRules(fixture('rules-13.md'), cat), ['RULES.md has 13 rules (limit 12)']);
  assert.deepStrictEqual(catalogue.checkRules(TEXT + '\nOne more line of words makes it too long.\n', cat), ['RULES.md has 301 words (limit 300)']);
  assert.deepStrictEqual(catalogue.checkRules(fixture('rules-bad-proof.md'), cat), ['RULES.md rule 9: proof "forgectl nosuch" names a command that the catalogue does not list']);
  assert.deepStrictEqual(catalogue.checkRules(TEXT.replace(' proof: `hook:shell`\n8.', '\n8.'), cat), ['RULES.md rule 7 has no proof']);
  assert.deepStrictEqual(catalogue.checkRules(TEXT.replace('proof: `hook:gate`', 'proof: `hook:stop`'), cat), ['RULES.md rule 6: proof "hook:stop" is not hook:gate, hook:shell, typed.js or forgectl <command>']);
  assert.deepStrictEqual(catalogue.checkRules(TEXT.replace('\n5. Never', '\n6. Never'), cat), ['RULES.md line 12: the rule number is 6, not 5']);
  assert.deepStrictEqual(catalogue.checkRules(TEXT.replace('## Core\n\n', ''), cat), ['RULES.md needs the heading "## Core" with exactly 3 rules under it']);
  assert.deepStrictEqual(catalogue.checkRules(TEXT.replace('\n## Always\n', ''), cat), ['RULES.md needs the heading "## Core" with exactly 3 rules under it']);
  assert.deepStrictEqual(catalogue.checkRules('# Forge rules\n', cat), ['RULES.md has no numbered rule', 'RULES.md needs the heading "## Core" with exactly 3 rules under it']);
});

test('a proof command that leaves the catalogue list turns the rules red', () => {
  const data = shipped();
  data.commands = data.commands.filter((row) => row.name !== 'diffcheck');
  assert.deepStrictEqual(catalogue.checkRules(TEXT, data), [3, 4, 5, 8].map((n) => `RULES.md rule ${n}: proof "forgectl diffcheck" names a command that the catalogue does not list`));
});
