'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const loop = require('./fixtures/05b-task-loop/loop');
const brief = require('../scripts/commands/brief');
const builder = require('../scripts/briefs/builder');
const author = require('../scripts/briefs/test-author');
const guides = require('../scripts/lib/guides');
const git = require('../scripts/lib/git');

const PLUGIN = path.join(__dirname, '..');
const home = loop.isolateHome();
const toys = [];
test.after(() => {
  for (const toy of toys) toy.cleanup();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

function make(options) {
  const toy = loop.makeLoop(options);
  toys.push(toy);
  toy.commit('docs: plan');
  return toy;
}

function ownLines(result) {
  return ['task', 'inputs', 'limits', 'output'].flatMap((name) => result.sections[name]);
}

function exitOf(fn) {
  try {
    fn();
  } catch (err) {
    return [err.exit, err.message];
  }
  return null;
}

function compose(ctx, args) {
  return brief.compose(ctx, Object.assign({ task: null, gate: null, range: null, part: null, mode: null, inline: false }, args));
}

test('briefs: builder gives the task card with the text of the named IDs only', () => {
  const toy = make();
  const result = builder.build(toy.ctx, { task: 'T-002' });
  assert.strictEqual(builder.role, 'builder');
  assert.strictEqual(result.mode, 'task');
  assert.strictEqual(result.base, git.headSha(toy.top));
  const { task, inputs, limits, output } = result.sections;
  assert.deepStrictEqual(task.slice(0, 3), ['# T-002 Store the value', 'Build this one task. This card is your only source.', '### Covers']);
  assert.ok(task.includes('- AC-001.1: Given no value, when the clerk stores "new", then the value is "new".'));
  assert.ok(task.includes('- AC-001.2: [fail] Given a stored value, when the clerk stores an empty text, then the store refuses it.'));
  assert.ok(inputs.includes('DS-04 Contracts'));
  assert.ok(inputs.includes('- store(text) writes src/value.txt and refuses an empty text.'));
  assert.ok(inputs.includes('| BR-001.1 | empty | refused | edge |'));
  assert.deepStrictEqual(inputs.slice(-2), ['### Tests first', 'tests/**']);
  assert.deepStrictEqual(limits.slice(0, 3), ['### Files', '- src/**', '- tests/**']);
  assert.deepStrictEqual(output.slice(0, 7), [
    '### Commands', '1. forgectl task start T-002', '2. Write the failing tests. Each test name carries its ID.', '3. forgectl task red T-002',
    '4. Write the smallest code that passes.', '5. forgectl task green T-002', '6. One commit with explicit paths. The subject starts with "T-002".',
  ]);
  assert.ok(output.includes('STATUS: DONE | DONE_WITH_CONCERNS | NEEDS_CONTEXT | BLOCKED'), 'the output block of agents/builder.md');

  const all = ownLines(result).join('\n');
  for (const foreign of ['AC-001.3', 'AC-002.1', 'AC-003.1', 'the clerk reads it', 'printer', 'exports it', 'DS-01', 'One store module', 'A clerk can store one value']) {
    assert.ok(!all.includes(foreign), `the card must not hold "${foreign}"`);
  }
  assert.ok(ownLines(result).length <= builder.MAX_LINES);
});

test('briefs: the headings of the builder card are those of templates/task-card.md', () => {
  const template = fs.readFileSync(path.join(PLUGIN, 'templates', 'task-card.md'), 'utf8');
  const headings = template.split(/\r?\n/).filter((line) => line.startsWith('## ')).map((line) => line.slice(3));
  assert.deepStrictEqual(headings, ['Covers', 'Design', 'Rules', 'Files', 'Tests first', 'Commands', 'Lessons']);
  assert.strictEqual(template.split(/\r?\n/)[0], '# <T> <title>');
  assert.deepStrictEqual(builder.HEADINGS, headings.slice(0, 6));
  const toy = make();
  const used = ownLines(builder.build(toy.ctx, { task: 'T-002' })).filter((line) => line.startsWith('### ')).map((line) => line.slice(4));
  assert.deepStrictEqual(used, headings.slice(0, 3).concat(['Tests first', 'Files', 'Commands']));
});

test('briefs: builder for an enabling task, an unknown task, no task, a missing text', () => {
  const toy = make();
  const result = builder.build(toy.ctx, { task: 'T-001' });
  assert.ok(result.sections.task.includes('none: an enabling task for T-002. It needs no red record.'));
  assert.ok(!result.sections.output.some((line) => line.includes('task red')), 'an enabling task has no red step');
  assert.deepStrictEqual(result.sections.output.slice(1, 3), ['1. forgectl task start T-001', '2. Write the smallest code that passes.']);
  assert.deepStrictEqual(exitOf(() => builder.build(toy.ctx, {})), [2, 'forgectl brief: builder needs --task T-nnn']);
  assert.deepStrictEqual(exitOf(() => builder.build(toy.ctx, { task: 'T-099' })), [1, 'unknown task T-099']);

  const odd = make({ cards: loop.card('T-001 Odd', ['milestone: M1', 'covers: AC-009.9', 'design: DS-09', 'rules: BR-077', 'files: src/**', 'tests: tests/**']) });
  const lines = ownLines(builder.build(odd.ctx, { task: 'T-001' }));
  assert.ok(lines.includes('- AC-009.9: no text found in spec.md. Report it under Questions.'));
  assert.ok(lines.includes('DS-09: not found in design.md. Report it under Questions.'));
  assert.ok(lines.includes('BR-077: no text found in docs/domain.md or spec.md. Report it under Questions.'));
});

test('briefs: a big card stays at 120 lines and the whole brief under the limit of the catalogue', () => {
  const ids = Array.from({ length: 60 }, (unused, i) => `AC-001.${i + 1}`);
  const acs = ids.map((id) => `- ${id}: Given a state, when step ${id} runs, then a long result text follows that fills the line well.`).join('\n');
  const design = Array.from({ length: 80 }, (unused, i) => `- contract line ${i + 1}`).join('\n');
  const toy = make({ cards: loop.card('T-001 Big', ['milestone: M1', `covers: ${ids.join(', ')}`, 'design: DS-04', 'rules: BR-001', 'files: src/**', 'tests: tests/**']) });
  const docs = path.join(toy.top, 'docs', 'toy');
  fs.writeFileSync(path.join(docs, 'spec.md'), loop.SPEC.replace('- AC-001.1: Given no value, when the clerk stores "new", then the value is "new".', acs));
  fs.writeFileSync(path.join(docs, 'design.md'), loop.DESIGN + design + '\n');
  const result = builder.build(toy.ctx, { task: 'T-001' });
  assert.ok(ownLines(result).length <= builder.MAX_LINES, `${ownLines(result).length} lines`);
  assert.ok(result.sections.task.includes('(30 more lines were cut)'));
  assert.ok(result.sections.inputs.some((line) => /^\(\d+ more lines were cut\)$/.test(line)));
  const whole = compose(toy.ctx, { role: 'builder', task: 'T-001' });
  assert.ok(whole.lineCount <= whole.limit, `${whole.lineCount} of ${whole.limit}`);
});

test('briefs: test-author gets the criteria of the milestone, the rule rows, the contracts and the task line', () => {
  const toy = make();
  const result = author.build(toy.ctx, { part: 'M1' });
  assert.strictEqual(author.role, 'test-author');
  assert.strictEqual(result.mode, 'acceptance');
  assert.strictEqual(result.base, git.headSha(toy.top));
  const { task, inputs, limits, output } = result.sections;
  assert.deepStrictEqual(task.slice(1, 6), [
    'Criteria of M1:',
    '- AC-001.1 (unit): Given no value, when the clerk stores "new", then the value is "new".',
    '- AC-001.2 (unit): [fail] Given a stored value, when the clerk stores an empty text, then the store refuses it.',
    '- AC-001.3 (unit): Given a stored value, when the clerk reads it, then the same text comes back.',
    '- AC-002.1: no test (manual)',
  ]);
  assert.ok(task.includes('Rules by example (one test per row):'));
  assert.ok(task.includes('| BR-001.2 | filled | stored | normal |'));
  assert.ok(inputs.includes('- read() returns the text of src/value.txt.'));
  assert.ok(inputs.includes('Test files go under: tests/**'));
  assert.ok(inputs.includes('Build and run command: ./dev check. It must write a result file. The new tests must fail.'));
  assert.deepStrictEqual(limits, [
    'Write only test files of the task cards of M1: T-001, T-002, T-003.',
    'Change no code file. Write no product code and no document.',
    'A test file that exists: add your tests to it. Do not change or remove a test that is there.',
    'Do not write under docs/toy/. Do not commit.',
  ]);
  assert.strictEqual(output[0], 'STATUS: DONE | BLOCKED');
  const all = ownLines(result).join('\n');
  for (const foreign of ['AC-003.1', 'exports it', 'DS-01', 'One store module', 'the paper shows the value']) {
    assert.ok(!all.includes(foreign), `the brief must not hold "${foreign}"`);
  }
  assert.ok(ownLines(result).length <= author.MAX_LINES);
  assert.deepStrictEqual(author.build(toy.ctx, { part: 'm2' }).sections.task.slice(1, 3), [
    'Criteria of M2:', '- AC-003.1 (e2e): Given a stored value, when the clerk exports it, then a file holds the value.',
  ]);
});

test('briefs: test-author refuses no milestone, tier S, a milestone without rows and a plan that is not approved', () => {
  const toy = make();
  assert.deepStrictEqual(exitOf(() => author.build(toy.ctx, {})), [2, 'forgectl brief: test-author needs --part M<n> (the milestone), "M<n> R-nnn ..." or "M<n> level:<level>"']);
  assert.deepStrictEqual(exitOf(() => author.build(toy.ctx, { part: 'the first' })), [2, 'forgectl brief: test-author needs --part M<n> (the milestone), "M<n> R-nnn ..." or "M<n> level:<level>"']);
  assert.deepStrictEqual(exitOf(() => author.build(toy.ctx, { part: 'M7' })), [1, 'M7 has no coverage rows in the approved plan.']);
  const small = make({ tier: 'S' });
  assert.deepStrictEqual(exitOf(() => author.build(small.ctx, { part: 'M1' })), [1, 'Tier S has no test author: the tests are written inside each task.']);
  const none = make({ plan: false });
  const refused = exitOf(() => author.build(none.ctx, { part: 'M1' }));
  assert.strictEqual(refused[0], 1);
  assert.match(refused[1], /^No approved plan: /);
});

test('briefs: forgectl brief writes both briefs with the role limits and a base commit', () => {
  const toy = make();
  for (const args of [{ role: 'builder', task: 'T-002' }, { role: 'test-author', part: 'M1' }]) {
    const whole = compose(toy.ctx, args);
    assert.strictEqual(whole.agent, 'forge:' + args.role);
    assert.strictEqual(whole.base, git.headSha(toy.top));
    assert.ok(whole.lineCount <= whole.limit);
    const text = whole.textFor(args.role + '-1');
    for (const heading of ['## Task', '## Inputs', '## Limits', '## Lessons', '## Output']) assert.ok(text.includes(`\n${heading}\n`), heading);
    assert.ok(!/\/Users\/|\\Users\\|@[a-z0-9-]+\.[a-z]{2,}/i.test(text.replace(toy.repo.root, '')), 'no home path and no e-mail');
  }
});

test('guides: build and debug keep the header lines, the tier blocks and the commands of the task loop', () => {
  const read = (name, vars) => guides.read({ pluginRoot: PLUGIN }, name, vars).lines;
  const build = read('build', { tier: 'M', depth: 'standard', repo: 'existing', ui: 'no' });
  assert.match(build[0], /^Used by: phase build/);
  assert.match(build[1], /^Reads: /);
  assert.strictEqual(build[2], 'Exit: forgectl guide milestone (tier S: forgectl guide finish)');
  for (const command of ['forgectl task start <T>', 'forgectl task red <T>', 'forgectl task green <T>', 'forgectl task hold <M> --from <worktreePath>', 'forgectl brief test-author --part <M>', 'forgectl task reopen-test <file> --reason "<why>"', 'forgectl task retry <T> --decision D-nnn', 'forgectl guide debug']) {
    assert.ok(build.some((line) => line.includes('`' + command + '`')), command);
  }
  const small = read('build', { tier: 'S', depth: 'standard', repo: 'new', ui: 'no' });
  assert.ok(!small.some((line) => line.includes('test-author') || line.includes('task hold')), 'tier S has no test author step');
  assert.ok(small.some((line) => line.includes('`forgectl verify --final`')));
  assert.ok(!small.some((line) => line.includes('Existing repo')));
  assert.ok(build.length <= 60 && small.length <= 60);

  const debug = read('debug', {});
  assert.strictEqual(debug[2], 'Exit: forgectl task green <T>');
  assert.deepStrictEqual(debug.filter((line) => /^\d\. /.test(line)).length, 6);
  assert.ok(debug.some((line) => line.includes('Do not change the test.')));
  assert.ok(debug.some((line) => line.includes('`forgectl task retry <T> --decision D-nnn`')));
  assert.ok(debug.length <= 30);
});

test('briefs: test-author takes the parts of "forgectl wave authors": requirements or one test level', () => {
  const toy = make();
  assert.deepStrictEqual(author.partOf('M2'), { name: 'M2', requirements: [], level: null });
  assert.deepStrictEqual(author.partOf(' m1 R-001 r-002 '), { name: 'M1', requirements: ['001', '002'], level: null });
  assert.deepStrictEqual(author.partOf('M1 level:E2E'), { name: 'M1', requirements: [], level: 'e2e' });
  for (const bad of ['', 'R-001', 'M1 extra', 'M1 level:unit R-001', 'M1 level:unit level:e2e', 'M1 AC-001.1']) assert.strictEqual(author.partOf(bad), null, bad);
  assert.strictEqual(author.milestoneOf('M1 level:unit'), 'M1');

  const one = author.build(toy.ctx, { part: 'M1 R-001' }).sections.task;
  assert.strictEqual(one[1], 'Your part: only R-001. Another author writes the other tests of M1. Write no test for another criterion.');
  assert.strictEqual(one[2], 'Criteria of M1 (R-001):');
  assert.deepStrictEqual(one.slice(3, 6).map((line) => line.slice(2, 10)), ['AC-001.1', 'AC-001.2', 'AC-001.3']);
  assert.ok(!one.join('\n').includes('AC-002.1'));
  const manual = author.build(toy.ctx, { part: 'M1 R-002' }).sections.task;
  assert.deepStrictEqual(manual.slice(2, 4), ['Criteria of M1 (R-002):', '- AC-002.1: no test (manual)']);
  const level = author.build(toy.ctx, { part: 'M1 level:unit' }).sections.task;
  assert.strictEqual(level[2], 'Criteria of M1 (level unit):');
  assert.ok(level.join('\n').includes('AC-001.3') && !level.join('\n').includes('AC-002.1'));
  assert.throws(() => author.build(toy.ctx, { part: 'M1 level:e2e' }), (err) => err.exit === 1 && err.message === 'M1 has no coverage row for level e2e in the approved plan.');
  assert.throws(() => author.build(toy.ctx, { part: 'M1 R-009' }), (err) => err.exit === 1 && /no coverage row for R-009/.test(err.message));
  assert.throws(() => author.build(toy.ctx, { part: 'M1 what' }), (err) => err.exit === 2);
});

test('briefs: no test author run that could store nothing: plan.md not committed, or every test file frozen by an earlier milestone', () => {
  const toy = make();
  const plan = `${toy.ctx.feature.docsRel}/plan.md`;
  const refusal = () => exitOf(() => author.build(toy.ctx, { part: 'M2' }));
  const text = toy.repo.read(plan);
  const exact = text.replace('- files: src/export/**, tests/**', '- files: src/export/**, tests/value.cases');
  assert.notStrictEqual(exact, text);
  toy.write(plan, exact);
  assert.match(refusal()[1], /plan\.md has uncommitted edits\. .* Commit plan\.md first\.$/);
  toy.commit('docs: card');
  assert.strictEqual(refusal(), null, 'the file is not frozen');
  toy.ctx.append('task.started', { task: 'T-002', milestone: 1, enabling: false, checkout: '.', tests: { 'tests/value.cases': 'sha256:00' } });
  assert.deepStrictEqual(refusal(), [1, 'every test file of the cards of M2 is frozen by an earlier task: tests/value.cases (T-002). The test author may not write there. Add a new test file to the "files" of the cards of M2 in plan.md and commit it.']);
  toy.write(plan, exact.replace('tests/value.cases', 'tests/value.cases, tests/export.cases'));
  toy.commit('docs: new test file');
  assert.strictEqual(refusal(), null);
  assert.ok(author.build(toy.ctx, { part: 'M2' }).sections.limits.includes('Frozen by a task, closed for you: tests/value.cases. Put new tests into another test file of the cards.'));
});

test('briefs: the builder card of a task in an open wave ends its limits with the wave lines of area 06', () => {
  const toy = make();
  const wavestore = require('../scripts/lib/wavestore');
  const before = builder.build(toy.ctx, { task: 'T-002' }).sections.limits;
  assert.ok(!before.some((line) => line.startsWith('Wave ')));
  wavestore.saveWave(toy.ctx, {
    id: 'w1', state: 'open', milestone: 1, base: 'abc1234def', hot: ['dev'],
    tasks: [{ task: 'T-002', files: ['src/value.txt'] }, { task: 'T-003', files: ['src/other.txt'] }],
  });
  const limits = builder.build(toy.ctx, { task: 'T-002' }).sections.limits;
  assert.deepStrictEqual(limits.slice(before.length), wavestore.cardLines(toy.ctx, 'T-002'));
  assert.strictEqual(limits.length, before.length + 4);
  assert.match(limits[before.length], /^Wave w1, base abc1234\. Never change: any docs file; dev \(hot\); files of other tasks: src\/other\.txt$/);
  assert.strictEqual(limits[limits.length - 1], 'Last command: forgectl wt check --final');
  assert.deepStrictEqual(builder.build(toy.ctx, { task: 'T-001' }).sections.limits.filter((line) => line.startsWith('Wave ')), [], 'a task outside the wave gets no wave line');
  assert.ok(ownLines(builder.build(toy.ctx, { task: 'T-002' })).length <= builder.MAX_LINES);
});
