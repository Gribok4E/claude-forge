'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { ctxFor, isolateGit } = require('./helpers/store');
const catalogue = require('../scripts/lib/catalogue');
const guides = require('../scripts/lib/guides');
const wording = require('../scripts/lib/wording');
const store = require('../scripts/lib/store');
const intake = require('../scripts/commands/intake');
const lint = require('../scripts/commands/lint');

isolateGit();

const ROOT = path.join(__dirname, '..');
const NAME = 'discover-product';
const SLUG = '20261206-billing';
const SHAPE_L = 'features=3,req=9,areas=3,data=additive,contract=add,component=yes,ui=none';
const cat = catalogue.load(ROOT);
const TEXT = fs.readFileSync(path.join(ROOT, 'guides', NAME + '.md'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const LINES = TEXT.replace(/\n$/, '').split('\n');

const cleanups = [];
test.after(() => cleanups.forEach((fn) => fn()));

function spans() {
  return TEXT.match(/`forgectl [^`]+`/g) || [];
}

function stepLine(n) {
  return LINES.find((line) => line.startsWith(n + '. ')) || '';
}

function run(repo, command, argv) {
  const chunks = [];
  const ctx = ctxFor(repo, { command: command === intake ? 'intake' : 'lint', origin: 'cli', stream: { write(text) { chunks.push(String(text)); return true; } } });
  let code;
  let err = '';
  try {
    code = command.run(ctx, argv);
    if (!Number.isInteger(code)) code = 0;
  } catch (cause) {
    if (!Number.isInteger(cause.exit)) throw cause;
    code = cause.exit;
    err = cause.message;
  }
  ctx.out.finish();
  return { code, err, lines: chunks.join('').split('\n').slice(0, -1) };
}

function program() {
  const repo = makeRepo({ files: { 'README.md': '# app\n' }, branch: 'develop' });
  cleanups.push(repo.cleanup);
  const armed = run(repo, intake, ['arm', '--slug', SLUG, '--title', 'Billing', '--tier', 'L', '--depth', 'standard', '--shape', SHAPE_L, '--stay']);
  assert.strictEqual(armed.code, 0, armed.err);
  return repo;
}

/** A decisions file as the guide tells to write it: the coverage lines of tier L, one decision each. */
function decisions(coverage) {
  const log = coverage.map((name, i) => {
    const id = `D-${String(i + 1).padStart(3, '0')}`;
    return `- ${id} scope decided 2026-12-06 round-1\n  Q: What about ${name}? A: As the user said.\n  picked: free; basis: none; check: n/a; carrier: no effect (product level)`;
  });
  return [
    '# Decisions: Billing', '', '<!-- forge:doc decisions v1 -->', '', '## Idea', '', 'A billing product.', '', '## Context', '', '## Coverage', '',
    ...coverage.map((name, i) => `- ${name}: answered (D-${String(i + 1).padStart(3, '0')})`),
    '', '## Log', '', ...log, '',
  ].join('\n');
}

// #region Form

test('the guide is the phase guide of area 03, stage 4, and has the three header lines', () => {
  const row = cat.guides.find((item) => item.name === NAME);
  assert.deepStrictEqual([row.area, row.kind, row.stage], ['03', 'phase', 4]);
  assert.match(LINES[0], /^Used by: .*size L/);
  assert.match(LINES[1], /^Reads: \S/);
  assert.strictEqual(LINES[2], 'Exit: forgectl intake confirm');
});

test('the steps are numbered 1..14 with no gap', () => {
  const steps = LINES.filter((line) => /^\d+\. /.test(line)).map((line) => Number(line.split('.')[0]));
  assert.deepStrictEqual(steps, Array.from({ length: 14 }, (_, i) => i + 1));
});

test('it fits the line limit for a new product and an existing repo, and holds no filter mark', () => {
  assert.ok(LINES.length <= cat.budget.guideLines, `${LINES.length} lines`);
  assert.ok(!/forge:(if|end)/.test(TEXT));
  for (const repo of ['new', 'existing']) {
    for (const depth of ['standard', 'deep']) {
      const read = guides.read({ pluginRoot: ROOT, feature: null }, NAME, { tier: 'L', depth, repo, ui: 'no' });
      assert.strictEqual(read.cut, false, `${repo} ${depth}`);
    }
  }
});

test('no banned word, no line of RULES.md, no personal data', () => {
  const rules = fs.readFileSync(path.join(ROOT, 'rules', 'RULES.md'), 'utf8').split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 40);
  assert.deepStrictEqual(wording.check(TEXT, cat, { maxLine: 0 }).faults.filter((fault) => fault.kind === 'banned'), []);
  for (const line of LINES) assert.ok(!rules.includes(line.trim()), `repeats a rule line: ${line}`);
  assert.ok(!/\/Users\/|\/home\/|C:\\Users|@[a-z0-9-]+\.[a-z]{2,}/i.test(TEXT));
});

// #endregion

// #region Names

test('every command, skill and agent it names is in the catalogue', () => {
  const commands = cat.commands.map((row) => row.name);
  const skills = cat.skills.map((row) => row.name);
  const agents = cat.agents.map((row) => row.name);
  for (const match of TEXT.matchAll(/\bforgectl ([a-z][a-z0-9-]*)/g)) assert.ok(commands.includes(match[1]), `forgectl ${match[1]}`);
  for (const match of TEXT.matchAll(/(\/?)forge:([a-z][a-z0-9-]*)/g)) {
    assert.ok((match[1] === '/' ? skills : agents).includes(match[2]), match[0]);
  }
  for (const match of TEXT.matchAll(/`forgectl guide ([a-z][a-z0-9-]*)`/g)) {
    assert.ok(cat.guides.some((row) => row.name === match[1]), `guide ${match[1]}`);
  }
});

test('commands are single plain calls and their flags exist in the usage text', () => {
  for (const span of spans()) {
    assert.ok(!/&&|\|\||;|\$|\bcd\b|(^|\s)\d?>{1,2}\s*[^\s>]/.test(span.replace(/<[^<>\s]*>/g, 'X')), span);
    const words = span.slice(1, -1).split(/\s+/);
    const file = path.join(ROOT, 'scripts', 'commands', words[1] + '.js');
    if (!fs.existsSync(file)) continue;
    const usage = require(file).usage;
    for (const word of words.slice(2)) {
      if (word.startsWith('--')) assert.ok(usage.includes(word), `${span}: ${word}`);
    }
    const sub = words[2];
    if (sub && /^[a-z][a-z-]*$/.test(sub) && !['guide', 'brief', 'propose'].includes(words[1])) {
      assert.ok(new RegExp(`forgectl ${words[1]} (\\[)?${sub}\\b`).test(usage) || usage.includes(` ${sub} `) || usage.includes(`${sub}|`) || usage.includes(`|${sub}`), span);
    }
  }
});

test('it never tells to run a command that refuses on a program record', () => {
  assert.ok(!spans().some((span) => /intake retier|lint spec|lint all|propose spec/.test(span)), 'a program has no tier to change and no spec.md');
  assert.ok(TEXT.includes('Do not run `forgectl propose product` from this guide'));
});

// #endregion

// #region Content

test('the limits of size L are those of the catalogue and of the discover guide', () => {
  const lines = cat.coverageLines.L;
  assert.ok(TEXT.includes(`| Question rounds | at most ${cat.tiers.L.rounds} |`));
  assert.ok(TEXT.includes('with its 8 lines') && lines.length === 8);
  assert.ok(TEXT.includes(`| Coverage lines | ${lines.length}: ${lines.join(', ')} |`));
  assert.ok(TEXT.includes('| Scouts | at most 2, only with existing code |'));
  assert.ok(TEXT.includes('| Gap rounds after the playback | at most 2 |'));
  const block = LINES.filter((line) => /^   - [a-z-]+:$/.test(line)).map((line) => line.trim().slice(2, -1));
  assert.deepStrictEqual(block, lines, 'the coverage block of step 1');
  const general = fs.readFileSync(path.join(ROOT, 'guides', 'discover.md'), 'utf8');
  assert.ok(general.includes(`| Question rounds | 1 | at most 4 | at most ${cat.tiers.L.rounds} |`));
});

test('the decisions template, the intake guide and the discover guide carry what a program start needs', () => {
  const template = fs.readFileSync(path.join(ROOT, 'templates', 'decisions.md'), 'utf8');
  assert.ok(template.includes(`<!-- Size L (a program): replace the 12 lines by these 8: ${cat.coverageLines.L.join(', ')}. Size S: ${cat.coverageLines.S.join(', ')}. -->`));
  const block = template.split('\n').filter((line) => /^- [a-z-]+:$/.test(line)).map((line) => line.slice(2, -1));
  assert.deepStrictEqual(block, cat.coverageLines.M, 'the lines of the template stay those of size M');
  const intake = fs.readFileSync(path.join(ROOT, 'guides', 'intake.md'), 'utf8');
  assert.ok(intake.includes('Size L: the same steps.') && intake.includes('`forgectl guide discover-product`'));
  const general = fs.readFileSync(path.join(ROOT, 'guides', 'discover.md'), 'utf8');
  assert.ok(general.includes('`forgectl intake set --product-kind <service|cli|library>`'));
});

test('the product documents and the roadmap prefix are named as the catalogue has them', () => {
  for (const name of cat.tiers.L.documents) assert.ok(TEXT.includes('`' + name + '`'), name);
  const prefix = cat.prefixes.find((row) => row.id === 'F');
  for (const match of TEXT.matchAll(/\bF-\d+\b/g)) assert.match(match[0], new RegExp(`^${prefix.pattern}$`));
  assert.ok(TEXT.includes('`F-00`'));
});

test('order: read first, the data targets before any run, rounds, the feature list, the playback, confirm, next', () => {
  const order = ['`forgectl facts`', '`forgectl targets`', 'Until then nothing runs repo code', '`forgectl guide asking`', '`forgectl cite`', '`forgectl lint decisions`', '`forgectl intake confirm`', '`forgectl next`'];
  const at = order.map((item) => TEXT.indexOf(item));
  assert.ok(at.every((pos) => pos > 0), JSON.stringify(at));
  assert.deepStrictEqual(at.slice().sort((a, b) => a - b), at);
});

test('a new product gets no scouts, the material question and the three confirm rounds', () => {
  assert.ok(TEXT.includes('`Do you have notes, a brief, mockups, sample data, a similar product, or laws that apply?`'));
  const step = TEXT.slice(TEXT.indexOf('\n6. '), TEXT.indexOf('\n7. '));
  assert.ok(step.includes('New product: no scouts.'));
  assert.ok(step.includes('at most 2 scouts') && step.includes('`forgectl brief scout --part <question>`'));
  const at = ['glossary and actors', 'main entities with their states', '5 to 10 user journeys'].map((item) => TEXT.indexOf(item));
  assert.ok(at.every((pos) => pos > 0) && at[0] < at[1] && at[1] < at[2], JSON.stringify(at));
  assert.ok(TEXT.includes('one worked example each (real values: names, amounts, dates)'));
  assert.ok(TEXT.includes('gets an `N-` with the owner who must confirm it'));
  assert.ok(TEXT.includes('unverified (user is the only source)'));
});

test('asking: a pick needs a basis, no answer is no answer, forge picks no winner', () => {
  assert.ok(TEXT.includes('`Suggested (no source: my guess)`'));
  assert.ok(TEXT.includes('No answer is no answer: never go on with your own pick.'));
  assert.ok(TEXT.includes('Forge never picks the winner of a conflict.'));
  assert.ok(TEXT.includes('`by: user-delegated`'));
});

test('the feature list: each feature ships alone, has size S or M, and the first release is asked', () => {
  const text = TEXT.slice(TEXT.indexOf('11. '), TEXT.indexOf('13. '));
  assert.ok(text.includes('can ship alone'));
  assert.ok(text.includes('size S or M'));
  assert.ok(text.includes('first release'));
  assert.ok(text.includes('The platform is not a feature of this list'));
  assert.ok(TEXT.includes('Product level only.'));
});

test('the playback shows the 8 lines, asks the fixed question and hands over to the program guide', () => {
  const start = TEXT.indexOf('13. Playback');
  const playback = TEXT.slice(start);
  for (const part of ['a summary of at most 6 lines', 'the coverage table', 'the feature list', '"Taken from sources"', '"Defaults for veto"', '"Accepted without evidence"', 'the data targets']) {
    assert.ok(playback.includes(part), part);
  }
  assert.ok(playback.includes('`Is this right? Corrections now are cheap.`'));
  assert.ok(playback.includes('`forgectl guide program`'));
  assert.ok(TEXT.includes('/forge:pause'));
});

// #endregion

// #region The exit command on a program record

test('guide command: the guide prints whole, inside 150 lines', () => {
  const read = guides.read({ pluginRoot: ROOT, feature: null }, NAME, { tier: 'L', depth: 'standard', repo: 'new', ui: 'no' });
  const text = read.lines.join('\n');
  assert.ok(text.includes('Exit: forgectl intake confirm'));
  assert.ok(text.includes(stepLine(14).slice(0, 40)));
});

test('a program: lint decisions and intake confirm pass with the coverage lines of the guide', () => {
  const repo = program();
  repo.write(`docs/${SLUG}/decisions.md`, decisions(cat.coverageLines.L));
  const linted = run(repo, lint, ['decisions']);
  assert.strictEqual(linted.code, 0, linted.err || linted.lines.join('\n'));
  const ok = run(repo, intake, ['confirm']);
  assert.strictEqual(ok.code, 0, ok.err);
  assert.deepStrictEqual(ok.lines.slice(0, 2), ['intake confirm: OK', 'playback    confirmed, tier L']);
  assert.strictEqual(store.events(ctxFor(repo), { type: 'playback.confirmed' }).length, 1);
});

test('a program: a missing coverage line of size L keeps confirm closed', () => {
  const repo = program();
  repo.write(`docs/${SLUG}/decisions.md`, decisions(cat.coverageLines.L.filter((name) => name !== 'first-release')));
  const refused = run(repo, intake, ['confirm']);
  assert.strictEqual(refused.code, 1);
  assert.match(refused.err, /lint decisions is red/);
  assert.strictEqual(store.events(ctxFor(repo), { type: 'playback.confirmed' }).length, 0);
});

test('a program: intake retier refuses, so the guide must not name it', () => {
  const repo = program();
  const refused = run(repo, intake, ['retier', '--shape', SHAPE_L]);
  assert.deepStrictEqual([refused.code, refused.err], [1, 'A program has no tier to change.']);
});

// #endregion
