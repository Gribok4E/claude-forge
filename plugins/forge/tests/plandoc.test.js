'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { isolateGit } = require('./helpers/store');
const hash = require('../scripts/lib/hash');
const budget = require('../scripts/lib/budget');
const plandoc = require('../scripts/lib/plandoc');
const docs = require('./fixtures/04-design-plan-tiers/docs');
const { makeWorld } = require('./fixtures/04-design-plan-tiers/world');

isolateGit();

const worlds = [];
test.after(() => worlds.forEach((world) => world.repo.cleanup()));

function world(options) {
  const made = makeWorld(options);
  worlds.push(made);
  return made;
}

function ids(problems) {
  return [...new Set(problems.map((item) => item.id))].sort();
}

function lintWith(edit, options) {
  const w = world(options);
  edit(w);
  return plandoc.lintPlan(w.ctx);
}

function has(problems, id, pattern) {
  return problems.some((item) => item.id === id && pattern.test(item.msg));
}

const M = plandoc.MARKER;
const VERIFY = ['```forge-verify', 'task: ./dev test', 'milestone: ./dev verify', 'final: ./dev verify', 'results: TestResults/**/*.trx trx', '```'].join('\n');

function verifyWith(...lines) {
  return ['```forge-verify', ...lines, '```'].join('\n');
}

test('plandoc: contract hash is stable for LF, CRLF and BOM', () => {
  const lf = docs.PLAN;
  const crlf = lf.replace(/\n/g, '\r\n');
  assert.strictEqual(plandoc.contractHash(crlf), plandoc.contractHash(lf));
  assert.strictEqual(plandoc.contractHash('﻿' + lf), plandoc.contractHash(lf));
  assert.match(plandoc.contractHash(lf), /^sha256:[0-9a-f]{64}$/);
});

test('plandoc: a card edit below the marker keeps the hash; an edit above changes it', () => {
  const below = docs.swap(docs.PLAN, '- size: M', '- size: L');
  const above = docs.swap(docs.PLAN, 'tasks-per-milestone: 6', 'tasks-per-milestone: 5');
  assert.strictEqual(plandoc.contractHash(below), plandoc.contractHash(docs.PLAN));
  assert.notStrictEqual(plandoc.contractHash(above), plandoc.contractHash(docs.PLAN));
  assert.notStrictEqual(plandoc.contractHash(docs.PLAN), hash.docHash(docs.PLAN), 'the hash is not the hash of the whole file');
});

test('plandoc: a moved marker changes the hash; with two markers the first counts; an indented marker does not count', () => {
  const moved = docs.swap(docs.PLAN, `\n${M}\n## Tasks\n`, '\n## Tasks\n').replace('### T-002', `${M}\n### T-002`);
  assert.notStrictEqual(plandoc.contractHash(moved), plandoc.contractHash(docs.PLAN));
  const two = docs.PLAN + `\n${M}\nmore\n`;
  assert.strictEqual(plandoc.contractHash(two), plandoc.contractHash(docs.PLAN));
  assert.strictEqual(plandoc.split(two).markers, 2);
  assert.strictEqual(plandoc.split(two).markerLine, plandoc.split(docs.PLAN).markerLine);
  const indented = docs.swap(docs.PLAN, `\n${M}\n`, `\n  ${M}\n`);
  assert.strictEqual(plandoc.split(indented).markers, 0);
  assert.strictEqual(plandoc.split(indented).near.length, 1);
  assert.strictEqual(plandoc.contractHash(indented), hash.docHash(indented));
});

test('plandoc: contractHash equals hash.partHash, and split gives the hashed text', () => {
  for (const text of [docs.PLAN, docs.PLAN.replace(/\n/g, '\r\n'), 'no marker here\n', `${M}\nonly tasks\n`, `a\n${M}`]) {
    assert.strictEqual(plandoc.contractHash(text), hash.partHash(text, M).hash);
    assert.strictEqual(hash.docHash(plandoc.split(text).contract), plandoc.contractHash(text));
  }
  const cut = plandoc.split(docs.PLAN);
  assert.ok(cut.contract.endsWith('(no code of their own)\n\n'));
  assert.ok(cut.tasks.startsWith('## Tasks'));
  assert.deepStrictEqual([plandoc.split('x\n').markers, plandoc.split('x\n').markerLine, plandoc.split('x\n').tasks], [0, null, '']);
});

test('plandoc: tokenize keeps quoted parts and reports an open quote', () => {
  assert.deepStrictEqual(plandoc.tokenize('dotnet test "My App/App.sln" --filter \'a b\' -x ""').tokens, ['dotnet', 'test', 'My App/App.sln', '--filter', 'a b', '-x', '']);
  assert.deepStrictEqual(plandoc.tokenize('  ').tokens, []);
  assert.deepStrictEqual(plandoc.tokenize('echo "a;b"'), { tokens: ['echo', 'a;b'], bare: 'echo ' });
  assert.deepStrictEqual(plandoc.tokenize('echo "open'), { error: 'quote not closed' });
});

test('plandoc: commandProblem refuses shell operators outside quotes, cd and VAR= prefixes', () => {
  assert.strictEqual(plandoc.commandProblem('./dev test --filter "a|b;c"'), null);
  for (const line of ['a && b', 'a | b', 'a; b', 'a > out.txt', 'a < in', 'echo `x`', 'echo $(x)', 'a & b']) {
    assert.strictEqual(plandoc.commandProblem(line), 'shell operator outside quotes', line);
  }
  assert.strictEqual(plandoc.commandProblem('cd src'), 'cd is not allowed: use the cwd key');
  assert.strictEqual(plandoc.commandProblem('CI=1 npm test'), 'VAR=value prefix is not allowed: use the env key');
  assert.strictEqual(plandoc.commandProblem('"x'), 'quote not closed');
  assert.strictEqual(plandoc.commandProblem('   '), 'empty command');
});

test('plandoc: parseVerify reads one-value and many-value keys and the keys of other areas', () => {
  const parsed = plandoc.parseVerify(verifyWith('task: ./dev test', 'milestone: ./dev verify', 'milestone: ./dev e2e', 'final: ./dev verify', 'results: out/**/*.trx trx',
    'results: out/junit.xml junit', 'env: ASPNETCORE_ENVIRONMENT=Development', 'env: DB_PASSWORD=LOCALSECRET-1', 'local-setup: .env.local', 'cwd: src', 'timeout: 900',
    'attack: ./dev attack', 'smoke: ./dev smoke', 'rules-export: tests/rules/', 'attack-tests: tests/attack/', 'route-dump: .dev/routes.txt', 'disposable-db: forge_test',
    'baseline: ./dev test', 'tap: http://localhost:4318', 'monitor-ui: http://localhost:18888'));
  assert.deepStrictEqual(parsed.errors, []);
  assert.strictEqual(parsed.verify.task, './dev test');
  assert.deepStrictEqual(parsed.verify.milestone, ['./dev verify', './dev e2e']);
  assert.deepStrictEqual(parsed.verify.results, ['out/**/*.trx trx', 'out/junit.xml junit']);
  assert.deepStrictEqual(parsed.verify['local-setup'], ['.env.local']);
  assert.deepStrictEqual([parsed.verify.cwd, parsed.verify.timeout, parsed.verify['rules-export'], parsed.verify['attack-tests'], parsed.verify['route-dump']],
    ['src', '900', 'tests/rules/', 'tests/attack/', '.dev/routes.txt']);
  assert.deepStrictEqual([parsed.verify.attack, parsed.verify.smoke, parsed.verify.baseline], [['./dev attack'], ['./dev smoke'], ['./dev test']]);
  const none = plandoc.parseVerify(VERIFY).verify;
  assert.deepStrictEqual([none.cwd, none.baseline, none.env], [null, [], []]);
});

test('plandoc: parseVerify errors: operators, cd, VAR=, unknown key, missing key, secret-like env name, two blocks, no block', () => {
  const msgs = (text) => plandoc.parseVerify(text).errors.map((item) => item.msg);
  assert.deepStrictEqual(msgs(verifyWith('task: ./dev test && echo ok', 'milestone: cd src', 'final: CI=1 ./dev verify', 'results: out/*.trx trx')),
    ['shell operator outside quotes', 'cd is not allowed: use the cwd key', 'VAR=value prefix is not allowed: use the env key']);
  assert.deepStrictEqual(plandoc.parseVerify(verifyWith('task: ./dev test && echo ok')).errors[0].line, 2);
  assert.deepStrictEqual(msgs(verifyWith('task: a', 'milestone: b', 'final: c', 'results: out/*.trx trx', 'deploy: now', 'just text')), ['unknown key deploy', 'not "key: value"']);
  assert.deepStrictEqual(msgs(verifyWith('task: a', 'final: c')), ['missing key milestone', 'missing key results']);
  assert.deepStrictEqual(msgs(verifyWith('task: a', 'task: b', 'milestone: b', 'final: c', 'results: out/*.trx')), ['key task twice', 'results needs "<glob> trx|junit": out/*.trx']);
  assert.deepStrictEqual(msgs(VERIFY + '\n' + VERIFY), ['need exactly one forge-verify block, found 2']);
  assert.deepStrictEqual(msgs('no block'), ['need exactly one forge-verify block, found 0']);
  assert.deepStrictEqual(msgs(verifyWith('task: a', 'milestone: b', 'final: c', 'results: o/*.xml junit', 'env: API_TOKEN=abc', 'env: novalue', 'cwd: ../x', 'timeout: soon')), [
    'env API_TOKEN looks like a secret: only a value that starts with LOCALSECRET is allowed', 'env needs NAME=value', 'cwd must be a path inside the repo', 'timeout needs whole seconds']);
  assert.strictEqual(plandoc.verifyBlock(VERIFY.replace(/\n/g, '\r\n')), VERIFY.split('\n').slice(1, -1).join('\n'));
  assert.strictEqual(plandoc.verifyBlock('none'), null);
});

test('plandoc: parseMilestones reads goal, demo, scope and expanded rows of the contract part only', () => {
  const list = plandoc.parseMilestones(docs.swap(docs.PLAN, '### M2 Customer filter\n', '### M2 Customer filter\n- scope: filter only\n') + '\n### M9 Below the marker\n');
  assert.deepStrictEqual(list.map((item) => [item.id, item.goal, item.demo.via, item.scope]), [['M1', 'Export CSV', 'http', null], ['M2', 'Customer filter', 'http', 'filter only']]);
  assert.deepStrictEqual(list[0].rows[0], { ids: ['AC-001.1', 'AC-001.2'], level: 'e2e', note: '' });
  assert.deepStrictEqual(list[1].rows[1], { ids: ['AC-002.2'], level: 'manual', note: 'needs a real printer' });
});

test('plandoc: coverage: complete map, missing, double, unknown ID, not an ID, bad level, manual without a reason', () => {
  const wanted = ['AC-001.1', 'AC-001.2', 'AC-002.1', 'AC-002.2', 'AB-001', 'S-001'];
  const full = plandoc.coverage(docs.PLAN, wanted);
  assert.deepStrictEqual(full.problems, []);
  assert.deepStrictEqual(full.milestones, ['M1', 'M2']);
  assert.deepStrictEqual(full.map['AC-001.2'], { milestone: 'M1', level: 'e2e' });
  assert.deepStrictEqual(full.map['AC-002.2'], { milestone: 'M2', level: 'manual' });
  const msgs = (text, ids) => plandoc.coverage(text, ids || wanted).problems.map((item) => `${item.rule} ${item.msg}`);
  assert.deepStrictEqual(msgs(docs.PLAN, wanted.concat('AC-003.1', 'AB-002')), ['P4 AC-003.1 has no coverage row', 'P5 AB-002 has no coverage row']);
  assert.deepStrictEqual(msgs(docs.swap(docs.PLAN, '| AC-002.1 | e2e | |', '| AC-002.1, AC-001.1 | e2e | |')), ['P4 AC-001.1 is in two coverage rows (M1 and M2)']);
  assert.deepStrictEqual(msgs(docs.swap(docs.PLAN, '| AC-002.1 | e2e | |', '| AC-002.1, AC-009.1 | e2e | |')), ['P4 AC-009.1 is not in spec.md']);
  assert.deepStrictEqual(msgs(docs.swap(docs.PLAN, '| AB-001 | integration | |', '| AB-001, export | integration | |')), ['P4 M1: not an ID: export']);
  assert.deepStrictEqual(msgs(docs.swap(docs.PLAN, '| AB-001 | integration | |', '| AB-001 | smoke | |')), ['P4 M1: unknown level "smoke" for AB-001: use e2e, integration, unit, manual, nv']);
  assert.deepStrictEqual(msgs(docs.swap(docs.PLAN, '| manual | needs a real printer |', '| nv | |')), ['P4 M2: a nv row needs a reason in the note: AC-002.2']);
  assert.deepStrictEqual(msgs(docs.swap(docs.PLAN, '| AB-001 | integration | |', '| AB-001, R-001 | integration | |')), ['P4 M1: R-001 cannot be in a coverage row: only AC, AB, S and FL']);
});

test('plandoc: coverage: an ID range is expanded, so one missing criterion of the range is found', () => {
  const short = docs.swap(docs.PLAN, '| AC-001.1..2 | e2e | |', '| AC-001.1 | e2e | |');
  const wanted = ['AC-001.1', 'AC-001.2', 'AC-002.1', 'AC-002.2', 'AB-001', 'S-001'];
  assert.deepStrictEqual(plandoc.coverage(short, wanted).problems.map((item) => item.msg), ['AC-001.2 has no coverage row']);
  assert.deepStrictEqual(Object.keys(plandoc.coverage(docs.PLAN, []).map).filter((id) => id.startsWith('AC-001')), ['AC-001.1', 'AC-001.2']);
});

test('plandoc: coverage: demo line, "tests pass" demo, demo via, horizontal milestone, milestone order, flow level', () => {
  const wanted = ['AC-001.1', 'AC-001.2', 'AC-002.1', 'AC-002.2', 'AB-001', 'S-001'];
  const msgs = (text, ids) => plandoc.coverage(text, ids || wanted).problems.map((item) => `${item.rule} ${item.msg}`);
  const demo2 = '- demo: via http: GET /export?customer=7 returns one customer (http/m2.http)';
  assert.deepStrictEqual(msgs(docs.swap(docs.PLAN, demo2, '- demo: via cli: all tests pass')), ['P6 M2: "tests pass" is not a demo']);
  assert.deepStrictEqual(msgs(docs.swap(docs.PLAN, demo2, '- demo: via http: Tests pass.')), ['P6 M2: "tests pass" is not a demo']);
  assert.deepStrictEqual(msgs(docs.swap(docs.PLAN, demo2, '- demo: via curl: GET /export')), ['P6 M2: demo via "curl" is not http|ui|cli|job']);
  assert.deepStrictEqual(msgs(docs.swap(docs.PLAN, demo2 + '\n', '')), ['P6 M2: no demo line "- demo: via http|ui|cli|job: <text>"']);
  assert.deepStrictEqual(msgs(docs.swap(docs.PLAN, '| AC-002.1 | e2e | |', '| AC-002.1 | unit | |')), ['P6 M2: no e2e row (not a vertical slice)']);
  assert.deepStrictEqual(msgs(docs.swap(docs.PLAN, '### M2 Customer', '### M3 Customer')), ['P7 milestone M3 is out of order: use M0 (optional), then M1..Mn without holes']);
  const m0 = docs.swap(docs.PLAN, '### M1 Export CSV', '### M0 Local stack\n- demo: via cli: ./dev up starts the stack\n\n### M1 Export CSV');
  assert.deepStrictEqual(msgs(m0), [], 'M0 needs no e2e row');
  const flow = docs.swap(docs.PLAN, '| AB-001 | integration | |', '| AB-001 | integration | |\n| FL-001 | unit | |');
  assert.deepStrictEqual(msgs(flow, wanted.concat('FL-001')), ['P5 FL-001 is a flow: its level must be e2e']);
  assert.deepStrictEqual(msgs('# Plan\n'), ['P7 the plan has no milestone (### M1 <goal>)'].concat(wanted.map((id) => `${id.startsWith('AC') ? 'P4' : 'P5'} ${id} has no coverage row`)));
});

test('plandoc: parseProtected, parseBudgets, parseGapTable, parseM1Scope, noTaskSections', () => {
  assert.deepStrictEqual(plandoc.parseProtected(docs.swap(docs.PLAN, '- dev.cmd', '- dev.cmd\n- `.github/workflows/**`')), ['dev', 'dev.cmd', '.github/workflows/**']);
  const budgets = plandoc.parseBudgets(docs.PLAN);
  assert.deepStrictEqual([budgets['tasks-per-milestone'], budgets['lines-per-milestone'], budgets['verify-minutes'], budgets['up-seconds'], budgets['size-accepted'], budgets.errors],
    [6, 1500, 20, null, null, []]);
  assert.deepStrictEqual(plandoc.parseBudgets('# no block\n')['tasks-per-milestone'], 6);
  const odd = plandoc.parseBudgets(docs.swap(docs.PLAN, 'tasks-per-milestone: 6', 'tasks-per-milestone: 9\nmemory-mb: 4096\nsize-accepted: D-012\ncolour: red\nup-seconds: fast'));
  assert.deepStrictEqual([odd['tasks-per-milestone'], odd['memory-mb'], odd['size-accepted']], [9, 4096, 'D-012']);
  assert.strictEqual(odd.errors.length, 3);
  assert.match(odd.errors.join('\n'), /unknown key colour[\s\S]*up-seconds needs a whole number[\s\S]*tasks-per-milestone is 9: the highest value is 8/);
  assert.deepStrictEqual(plandoc.parseGapTable(docs.PLAN), [
    { area: 'launcher', found: 'level 2', choice: 'touched', note: '' }, { area: 'old routes', found: 'no tests', choice: 'nv', note: 'asked once' }]);
  assert.strictEqual(plandoc.parseGapTable('# Plan\n'), null);
  assert.deepStrictEqual(plandoc.parseGapTable('## Gap table\n| Gap | Today | Cost (tasks) | Choice |\n|---|---|---|---|\n| e2e tests | none | 2 | now (M0) |\n| seed | none | 1 | later |\n'),
    [{ area: 'e2e tests', found: 'none', choice: 'm0', note: '' }, { area: 'seed', found: 'none', choice: null, note: '' }]);
  assert.deepStrictEqual(plandoc.parseM1Scope('## M1 scope\n| Key | Task or out |\n|---|---|\n| launcher | T-001 |\n| telemetry | out: a library has none |\n| seed | later |\n'),
    [{ key: 'launcher', task: 'T-001', out: null }, { key: 'telemetry', task: null, out: 'a library has none' }, { key: 'seed', task: null, out: null }]);
  assert.strictEqual(plandoc.parseM1Scope(docs.PLAN), null);
  assert.deepStrictEqual(plandoc.noTaskSections(docs.PLAN), ['DS-10', 'DS-11', 'DS-13', 'DS-14']);
  assert.deepStrictEqual(plandoc.noTaskSections('no task: DS-05\n'), [], 'a reason is needed');
});

test('plandoc: parseTasks reads full cards, stubs and tier S list items; cardProblems tells a stub from a full card', () => {
  const tasks = plandoc.parseTasks(docs.PLAN);
  assert.deepStrictEqual(tasks.map((item) => [item.id, item.milestone, item.stub]), [['T-001', 'M1', false], ['T-002', 'M1', false], ['T-003', 'M2', true]]);
  const first = tasks[0];
  assert.deepStrictEqual([first.title, first.covers, first.design.length, first.rules, first.files, first.size, first.risk, first.parallelSafe, first.kit, first.example],
    ['Export handler', ['AC-001.1', 'AC-001.2', 'S-001'], 6, ['BR-001'], ['src/Api/**', 'tests/Api.Tests/**'], 'M', 'low', true, false, 'src/Orders/OrderHandler.cs:1']);
  assert.strictEqual(first.line, docs.PLAN.split('\n').indexOf('### T-001 Export handler') + 1);
  assert.deepStrictEqual(plandoc.cardProblems(first), []);
  assert.deepStrictEqual(plandoc.cardProblems(tasks[2]), ['no files', 'no tests (the tests to write first)', 'size is not S, M or L', 'risk is not low or high', 'parallel-safe is not yes or no']);
  const enabling = plandoc.parseTasks(`${M}\n### T-004 Seed\n- milestone: M1\n- enabling: T-001\n- files: seed/**\n- tests: seed loads\n- size: S\n- risk: low\n- parallel-safe: no\n- kit: yes\n`)[0];
  assert.deepStrictEqual([enabling.enabling, enabling.kit, enabling.parallelSafe, plandoc.cardProblems(enabling)], ['T-001', true, false, []]);
  assert.deepStrictEqual(plandoc.cardProblems(plandoc.parseTasks(`${M}\n### T-005 Bad\n- covers: export\n- size: XL\n`)[0]).slice(0, 3),
    ['no milestone (M<n> or finish)', 'covers holds "export", which is not an ID', 'no files']);
  const fixCard = plandoc.parseTasks(`${M}\n### T-007 Fix total\n- milestone: finish\n- enabling: T-002\n- files: test/x.test.js\n- tests: total is never below 0\n- size: S\n- risk: low\n- parallel-safe: no\n`)[0];
  assert.deepStrictEqual([fixCard.milestone, plandoc.cardProblems(fixCard)], ['finish', []], 'a fix card of the finish phase is a full card');
  assert.deepStrictEqual(plandoc.cardProblems(null), ['the task does not exist']);
  const fixOf = (keys) => plandoc.parseTasks(`### T-008 Fix\n${keys}- files: src/**\n- tests: t\n- size: S\n- risk: low\n- parallel-safe: no\n`)[0];
  assert.deepStrictEqual(plandoc.fixCardProblems(fixOf('- milestone: finish\n- covers: FD-001, FD-002\n')), [], 'a fixes.md card covers findings');
  const named = fixOf('- milestone: finish\n- enabling: T-001\n- finding: FD-003\n');
  assert.deepStrictEqual([named.finding, plandoc.fixCardProblems(named)], [['FD-003'], []], 'an enabling fixes.md card names its finding');
  assert.deepStrictEqual(plandoc.fixCardProblems(fixOf('- milestone: M1\n- covers: AC-001.1\n')), [
    'the milestone of a card of fixes.md is finish',
    'a card of fixes.md covers only findings FD-nnn, not AC-001.1. New behaviour: the user types /forge:change',
    'a card of fixes.md names its finding: "covers: FD-nnn", or "finding: FD-nnn" for an enabling card',
  ]);
  assert.deepStrictEqual(plandoc.fixCardProblems(plandoc.parseTasks('- [ ] T-009 Short (files: src/**)\n')[0]), ['a card of fixes.md is a full card "### T-nnn" with the keys of a plan card']);
  assert.deepStrictEqual([plandoc.FIXES, plandoc.fixCardProblems(null)], ['fixes.md', ['the task does not exist']]);
  const small = plandoc.parseTasks(docs.SPEC_S);
  assert.deepStrictEqual(small.map((item) => [item.id, item.title, item.files, item.done]), [['T-001', 'Round per line', ['src/Reports/**', 'tests/Reports.Tests/**'], false]]);
  assert.strictEqual(plandoc.parseTasks('## Plan\n- [x] T-002 Done thing\n- T-003: plain form\n').map((item) => `${item.id}:${item.done}`).join(' '), 'T-002:true T-003:null');
  assert.strictEqual(plandoc.task(docs.PLAN, 'T-002').title, 'Tenant check');
  assert.strictEqual(plandoc.task(docs.PLAN, 'T-009'), null);
  assert.deepStrictEqual(plandoc.parseTasks(docs.swap(docs.PLAN, `\n${M}\n`, '\n')).map((item) => item.id), ['T-001', 'T-002', 'T-003'], 'no marker: the cards are still read');
});

test('plandoc: lintPlan is green for the good plan and throws EPLAN_NOFILE without the file', () => {
  const w = world();
  assert.deepStrictEqual(plandoc.lintPlan(w.ctx), []);
  fs.rmSync(path.join(w.repo.top, w.rel('plan')));
  assert.throws(() => plandoc.lintPlan(w.ctx), (err) => err.code === 'EPLAN_NOFILE' && /docs\/inv-export\/plan\.md does not exist/.test(err.message));
  assert.throws(() => plandoc.lintPlan({}), (err) => err.code === 'ENOFEATURE');
});

test('plandoc: P1 marker count and P2 budgets', () => {
  assert.deepStrictEqual(ids(lintWith((w) => w.edit('plan', `\n${M}\n`, `\n${M}\n${M}\n`))), ['P1']);
  const none = lintWith((w) => w.edit('plan', `\n${M}\n`, '\n'));
  assert.ok(has(none, 'P1', /no marker line/));
  const indented = lintWith((w) => w.edit('plan', `\n${M}\n`, `\n ${M}\n`));
  assert.ok(has(indented, 'P1', /indent or a trailing space/));
  const filler = Array.from({ length: 200 }, (_, i) => `- filler line ${i}`).join('\n');
  const long = lintWith((w) => w.edit('plan', '## Gap table\n', `${filler}\n\n## Gap table\n`));
  assert.ok(has(long, 'P2', /plan\.md has \d+ prose lines, budget 200/));
  const PROSE = 13;
  assert.strictEqual(budget.count(docs.PLAN, { untilMarker: M }).prose, PROSE, 'the fixture plan: table rows, fences and the cards are not prose');
  const room = 200 - PROSE;
  const exact = lintWith((w) => w.edit('plan', '## Gap table\n', `${Array.from({ length: room }, (_, i) => `- filler line ${i}`).join('\n')}\n\n## Gap table\n`));
  assert.deepStrictEqual(exact, [], 'exactly 200 prose lines pass: table rows and the verify block are not prose');
  const below = lintWith((w) => w.write('plan', w.read('plan') + '\n' + filler + '\n'));
  assert.deepStrictEqual(below, [], 'lines below the marker are not counted');
  const rows = Array.from({ length: 17 }, (_, i) => `| area ${i} | none | touched parts only | |`).join('\n');
  assert.ok(has(lintWith((w) => w.edit('plan', '| launcher | level 2 | touched parts only | |', rows)), 'P2', /has 18 rows, at most 16/));
});

test('plandoc: P3 verify block and P4, P5 coverage against spec.md, design.md and ui/', () => {
  assert.ok(has(lintWith((w) => w.edit('plan', 'task: ./dev test', 'task: ./dev test | tee log')), 'P3', /verify block line \d+: shell operator outside quotes/));
  assert.ok(has(lintWith((w) => w.edit('plan', 'final: ./dev verify\n', '')), 'P3', /verify block: missing key final/));
  const missing = lintWith((w) => w.edit('spec', '- AC-002.1:', '- AC-002.3: Given x, when y, then z.\n- AC-002.1:'));
  assert.deepStrictEqual(missing.map((item) => `${item.id} ${item.msg}`), ['P4 AC-002.3 has no coverage row']);
  const withdrawn = lintWith((w) => {
    w.edit('spec', '- AC-002.1: Given a customer filter, when the accountant exports, then the file holds only that customer.', '- AC-002.1 (withdrawn)');
    w.edit('plan', '| AC-002.1 | e2e | |', '| AC-002.2 | e2e | |');
    w.edit('plan', '| AC-002.2 | manual | needs a real printer |\n', '');
    w.edit('plan', '- covers: AC-002.1, AC-002.2', '- covers: AC-002.2');
  });
  assert.deepStrictEqual(withdrawn, [], 'a withdrawn criterion needs no row');
  const abuse = lintWith((w) => {
    w.edit('plan', '| AB-001 | integration | |\n', '');
    w.edit('plan', '- covers: AB-001', '- enabling: T-001');
  });
  assert.deepStrictEqual(abuse.map((item) => `${item.id} ${item.msg}`), ['P5 AB-001 has no coverage row']);
  const signal = lintWith((w) => w.edit('design', '| S-001 | metric | export.done | result{ok\\|fail} | R-001 | no | yes |', '| S-001 | metric | export.done | result{ok\\|fail} | R-001 | no | yes |\n| S-002 | log | export.failed | tenant | R-001 | no | no (log only) |'));
  assert.deepStrictEqual(signal.map((item) => `${item.id} ${item.msg}`), ['P5 S-002 has no coverage row']);
  const flow = lintWith((w) => w.repo.write('docs/inv-export/ui/flows.md', '# Flows\n\n## FL-001 Export\n\nSee FL-002 later.\n'));
  assert.deepStrictEqual(flow.map((item) => `${item.id} ${item.msg}`), ['P5 FL-001 has no coverage row']);
});

test('plandoc: P6, P7 and P8 through lintPlan', () => {
  assert.deepStrictEqual(ids(lintWith((w) => w.edit('plan', '- demo: via http: GET /export?customer=7 returns one customer (http/m2.http)', '- demo: via cli: tests pass'))), ['P6']);
  const hole = lintWith((w) => {
    w.edit('plan', '### M2 Customer filter', '### M3 Customer filter');
    w.edit('plan', '### T-003 Customer filter\n- milestone: M2', '### T-003 Customer filter\n- milestone: M3');
  });
  assert.deepStrictEqual(ids(hole), ['P7']);
  const card = (n) => `### T-1${n}0 Extra ${n}\n- milestone: M2\n- enabling: T-003\n`;
  const many = lintWith((w) => w.write('plan', w.read('plan') + '\n' + [1, 2, 3, 4, 5, 6].map(card).join('\n')));
  assert.deepStrictEqual(many.map((item) => `${item.id} ${item.msg}`), ['P8 M2 has 7 tasks, at most 6']);
  const raised = lintWith((w) => {
    w.edit('plan', 'tasks-per-milestone: 6', 'tasks-per-milestone: 9');
    w.write('plan', w.read('plan') + '\n' + [1, 2, 3, 4, 5, 6, 7, 8].map(card).join('\n'));
  });
  assert.ok(has(raised, 'P8', /budgets block: tasks-per-milestone is 9: the highest value is 8/));
  assert.ok(has(raised, 'P8', /M2 has 9 tasks, at most 8/));
  const empty = lintWith((w) => {
    w.edit('plan', '### T-003 Customer filter\n- milestone: M2\n- covers: AC-002.1, AC-002.2\n', '');
  });
  assert.ok(has(empty, 'P8', /M2 has no task/));
});

test('plandoc: P9 size needs a decision the user answered', () => {
  const extra = [3, 4, 5].map((n) => `### M${n} More ${n}\n- demo: via http: GET /more/${n} answers\n\n| Covers | Level | Note |\n|---|---|---|\n| AC-00${n}.1 | e2e | |\n`).join('\n');
  const reqs = [3, 4, 5].map((n) => `### R-00${n} More ${n}\nsource: D-001\nuser-visible: yes\nSignals: none (same)\n- AC-00${n}.1: Given a, when b, then c.\n`).join('\n');
  const cards = [3, 4, 5].map((n) => `### T-01${n} More ${n}\n- milestone: M${n}\n- covers: AC-00${n}.1\n`).join('\n');
  const big = (w) => {
    w.edit('spec', '## Rule changes', reqs + '\n## Rule changes');
    w.edit('design', 'The export of R-001 and R-002', 'The export of R-001, R-002, R-003, R-004 and R-005');
    w.edit('plan', '## Gap table', extra + '\n## Gap table');
    w.write('plan', w.read('plan') + '\n' + cards);
  };
  const red = lintWith(big);
  assert.deepStrictEqual(red.map((item) => item.id), ['P9']);
  assert.match(red[0].msg, /the plan has 5 milestones and 6 tasks \(limits: 4 and 15\)\. Split the feature/);
  const accepted = (d) => (w) => {
    big(w);
    w.edit('plan', 'verify-minutes: 20', `verify-minutes: 20\nsize-accepted: ${d}`);
  };
  assert.ok(has(lintWith(accepted('D-006')), 'P9', /D-006 is not recorded by the user\. .*: \/forge:approve D-006 [0-9a-f]{6}$/), 'BK-025: the row alone does not accept the size');
  assert.deepStrictEqual(lintWith((w) => {
    accepted('D-006')(w);
    require('./helpers/store').recordDecision(w.ctx, 'D-006');
  }), []);
  assert.ok(has(lintWith(accepted('D-008')), 'P9', /D-008 is not an answered decision/), 'a decision of forge does not accept the size');
  assert.ok(has(lintWith(accepted('D-099')), 'P9', /D-099 is not an answered decision/));
  assert.strictEqual(plandoc.sizeProblem(docs.PLAN, () => false), null);
});

test('plandoc: a withdrawn card is no task; its "merged-into" must name a task of the plan', () => {
  const msgs = (edit) => lintWith(edit).map((item) => `${item.id} ${item.msg}`);
  const add = (card) => (w) => w.write('plan', w.read('plan') + '\n' + card);
  assert.deepStrictEqual(msgs(add('### T-004 (withdrawn) Helper\n- merged-into: T-001\n')), []);
  assert.deepStrictEqual(msgs(add('### T-004 (withdrawn) Helper\n')), ['P10 T-004 is withdrawn: write "- merged-into: T-nnn" below it, the task that does its work now']);
  assert.deepStrictEqual(msgs(add('### T-004 (withdrawn)\n- merged-into: T-009\n')), ['P10 T-004: merged-into names T-009, which is not a task of the plan']);
  assert.deepStrictEqual(msgs(add('### T-001 (withdrawn)\n- merged-into: T-002\n')), ['P10 T-001 is withdrawn and is also a task: give the new task a new ID']);
  const text = '<!-- forge:tasks -->\n### T-001 (withdrawn) A\n- merged-into: T-002, T-003\n\n### T-002 B\n- milestone: M1\n';
  assert.deepStrictEqual(plandoc.parseTasks(text).map((card) => card.id), ['T-002']);
  assert.deepStrictEqual(plandoc.withdrawnTasks(text).map((item) => [item.id, item.mergedInto]), [['T-001', ['T-002', 'T-003']]]);
});

test('plandoc: a milestone whose tests go only into files of an earlier milestone gets a warning', () => {
  const withFiles = (first, second) => lintWith((w) => {
    w.write('plan', w.read('plan').replace(/(### T-001 [\s\S]*?- files: )[^\n]*/, `$1${first}`).replace(/(### T-003 [\s\S]*?- covers: [^\n]*\n)/, `$1- files: ${second}\n`));
  }).filter((item) => /has no test file of its own/.test(item.msg));
  const hit = withFiles('src/a.js, tests/app.test.js', 'src/b.js, tests/app.test.js');
  assert.deepStrictEqual(hit.map((item) => [item.id, item.level]), [['P12', 'warn']]);
  assert.match(hit[0].msg, /^M2 has no test file of its own: tests\/app\.test\.js is in a card of an earlier milestone/);
  assert.deepStrictEqual(withFiles('src/a.js, tests/app.test.js', 'src/b.js, tests/app.test.js, tests/filter.test.js'), []);
  assert.deepStrictEqual(withFiles('src/a.js, tests/app.test.js', 'src/b.js, tests/**'), []);
});

test('plandoc: P10 task references and P11 covered IDs', () => {
  const msgs = (edit) => lintWith(edit).map((item) => `${item.id} ${item.msg}`);
  assert.deepStrictEqual(msgs((w) => w.edit('plan', '### T-003 Customer filter\n- milestone: M2', '### T-003 Customer filter\n- milestone: M7')), [
    'P8 M2 has no task', 'P10 T-003: milestone "M7" is not a milestone of the plan',
    'P11 AC-002.1 is in a coverage row of M2 but in the covers of no task of M2', 'P11 AC-002.2 is in a coverage row of M2 but in the covers of no task of M2']);
  assert.deepStrictEqual(msgs((w) => w.edit('plan', '- covers: AB-001', '- covers: AB-001, AC-007.1')), ['P10 T-002: covers names AC-007.1, which does not exist']);
  assert.deepStrictEqual(msgs((w) => w.edit('plan', '- design: DS-01, DS-02', '- design: DS-22, DS-01, DS-02')), ['P10 T-001: design names DS-22, which is not a section of design.md']);
  assert.deepStrictEqual(msgs((w) => w.edit('plan', '- covers: AB-001\n- rules: BR-001', '- covers: AB-001\n- rules: BR-077')), ['P10 T-002: rules names BR-077, which is not in the domain file']);
  assert.deepStrictEqual(msgs((w) => w.write('plan', w.read('plan') + '\n### T-004 Helper\n- milestone: M2\n')), ['P10 T-004: needs "covers: <IDs>" or "enabling: T-nnn"']);
  assert.deepStrictEqual(msgs((w) => w.write('plan', w.read('plan') + '\n### T-004 Helper\n- milestone: M2\n- enabling: T-009\n')), ['P10 T-004: enabling names T-009, which is not another task']);
  assert.deepStrictEqual(msgs((w) => w.write('plan', w.read('plan') + '\n### T-004 Helper\n- milestone: M2\n- enabling: T-001\n')), ['P10 T-004: T-001 must be in the same or the next milestone']);
  assert.deepStrictEqual(msgs((w) => w.write('plan', w.read('plan') + '\n### T-007 Fix\n- milestone: finish\n- enabling: T-001\n')), [], 'a finish card needs no plan milestone');
  assert.deepStrictEqual(msgs((w) => w.write('plan', w.read('plan') + '\n### T-003 Again\n- milestone: M2\n- enabling: T-003\n'))[0], 'P10 T-003 is defined twice');
  assert.deepStrictEqual(msgs((w) => w.edit('plan', '- covers: AC-002.1, AC-002.2', '- covers: AC-002.1')), ['P11 AC-002.2 is in a coverage row of M2 but in the covers of no task of M2']);
});

test('plandoc: P10 a fix card may cover a recorded finding FD-nnn; an unknown one is refused with the way out', () => {
  const store = require('../scripts/lib/store');
  const card = '\n### T-004 Fix the filter\n- milestone: M2\n- covers: FD-001\n- files: src/b.js, tests/filter.test.js\n';
  const msgs = (record) => lintWith((w) => {
    if (record) store.append(w.ctx, 'finding.added', { id: 'FD-001', severity: 'major', title: 'Filter drops rows', source: 'review' });
    w.write('plan', w.read('plan') + card);
  }).map((item) => `${item.id} ${item.msg}`);
  assert.deepStrictEqual(msgs(true), []);
  assert.deepStrictEqual(msgs(false), ['P10 T-004: covers names FD-001, which is not a recorded finding of this feature. Use an ID that "forgectl review-check list" prints.']);
});

test('plandoc: P10 a "rules:" line with rows is refused with the right form', () => {
  const line = (rules) => lintWith((w) => w.edit('plan', '- covers: AB-001\n- rules: BR-001', `- covers: AB-001\n- rules: ${rules}`)).map((item) => `${item.id} ${item.msg}`);
  assert.deepStrictEqual(line('BR-001 (BR-001.1 to BR-001.3)'), ['P10 T-002: the "rules:" line takes whole rules only. Write "- rules: BR-001" and name the rows in the tests line: "- tests: rows BR-001.1 to BR-001.3; ..."']);
  assert.deepStrictEqual(line('BR-001 (BR-001.1, BR-001.3), BR-002'), ['P10 T-002: the "rules:" line takes whole rules only. Write "- rules: BR-001, BR-002" and name the rows in the tests line: "- tests: rows BR-001.1, BR-001.3; ..."']);
  assert.deepStrictEqual(line('BR-001, BR-002'), []);
});

test('plandoc: P10 rows that a later milestone names need the rule in a card there, as the milestone verify reads it', () => {
  const plan = (edit) => lintWith(edit).map((item) => `${item.id} ${item.msg}`);
  const note = (w) => w.edit('plan', '| AC-002.1 | e2e | |', '| AC-002.1 | e2e | rows BR-001.4 to BR-001.6 |');
  const refused = ['P10 M2 names BR-001.4, BR-001.5, BR-001.6, but no card of M2 has the rule: the verify of M1 will want these tests. Write "- rules: BR-001" into the card of M2 that proves them.'];
  assert.deepStrictEqual(plan(note), refused);
  assert.deepStrictEqual(plan((w) => w.edit('plan', '### T-003 Customer filter\n', '### T-003 Customer filter\n- tests: rows BR-001.4 to BR-001.6\n')), refused);
  assert.deepStrictEqual(plan((w) => {
    note(w);
    w.edit('plan', '### T-003 Customer filter\n', '### T-003 Customer filter\n- rules: BR-001\n');
  }), []);
  assert.deepStrictEqual(plan((w) => w.edit('plan', '| AB-001 | integration | |', '| AB-001 | integration | rows BR-001.1 to BR-001.3 |')), [], 'rows of the milestone that has the rule');
});

test('plandoc: P12 full cards for M0 and M1, P13 design sections need a task', () => {
  const stub = lintWith((w) => w.edit('plan', '- tests: Ab_001 with two tenants\n- size: S\n', ''));
  assert.deepStrictEqual(stub.map((item) => `${item.id} ${item.msg}`), ['P12 T-002 (M1) must be a full card: no tests (the tests to write first); size is not S, M or L']);
  const later = lintWith((w) => w.edit('plan', '### T-003 Customer filter\n', '### T-003 Customer filter\n- risk: medium\n'));
  assert.deepStrictEqual(later.map((item) => item.id), ['P12'], 'a stub may leave a key out, but not give it a wrong value');
  const unnamed = lintWith((w) => w.edit('plan', 'no task: DS-10, DS-11, DS-13, DS-14 (no code of their own)', 'no task: DS-10, DS-11, DS-14 (no code of their own)'));
  assert.deepStrictEqual(unnamed.map((item) => `${item.id} ${item.msg}`), ['P13 DS-13 is in the design of no task. Name it in a task, or write "no task: DS-13 (reason)" above the marker.']);
  const na = lintWith((w) => w.edit('plan', '- design: DS-01, DS-02, DS-03, DS-04, DS-06, DS-12', '- design: DS-01, DS-02, DS-03, DS-04, DS-05, DS-06, DS-12'));
  assert.deepStrictEqual(na, [], 'an n/a section may be named and needs no task');
});

test('plandoc: P12 warns when a word of the "tests" line looks like a path (run 3)', () => {
  const viaRequire = lintWith((w) => w.edit('plan', '- tests: Ab_001 with two tenants', "- tests: Ab_001 called through require('../src')"));
  assert.deepStrictEqual(viaRequire.map((item) => `${item.id} ${item.level} ${item.msg}`), [
    'P12 warn T-002: tests names "require(\'../src", which looks like a path. The tests line is free text and gives no test file. List test files under files.']);
  const viaEntry = lintWith((w) => w.edit('plan', '- tests: Ab_001 with two tenants', '- tests: Ab_001 through the package entry src/index.js, see https://example.com/a'));
  assert.deepStrictEqual(viaEntry.map((item) => `${item.id} ${item.level} ${item.msg}`), [
    'P12 warn T-002: tests names "src/index.js", which looks like a path. The tests line is free text and gives no test file. List test files under files.']);
  const bare = lintWith((w) => w.edit('plan', '- tests: Ab_001 with two tenants', '- tests: Ab_001 in orders.test.ts, version 1.2, Object.prototype.coupon'));
  assert.deepStrictEqual(bare.map((item) => `${item.id} ${item.level}`), ['P12 warn']);
  assert.ok(bare[0].msg.includes('"orders.test.ts"') && !bare[0].msg.includes('coupon'));
});

test('plandoc: P14 M1 scope for a new product, P15 gap table for an existing repo', () => {
  const scope = ['launcher', 'stack', 'seed', 'e2e', 'health', 'telemetry', 'check-pipeline', 'ci-line', 'cold-start'].map((key) => `| ${key} | T-001 |`).join('\n');
  const table = `## M1 scope\n\n| Key | Task or out |\n|---|---|\n${scope}\n| verify-canary | out: asked, D-006 |\n\n`;
  const asNew = (text) => (w) => w.edit('plan', '## Gap table\n\n| Area | Found | Choice | Note |\n|---|---|---|---|\n| launcher | level 2 | touched parts only | |\n| old routes | no tests | not verified | asked once |\n\n', text);
  assert.deepStrictEqual(lintWith(asNew(table), { repoType: 'new' }), []);
  const noTable = lintWith(asNew(''), { repoType: 'new' });
  assert.deepStrictEqual(noTable.map((item) => `${item.id} ${item.msg}`), ['P14 a new product needs the table "## M1 scope" (Key | Task or out)']);
  const bad = lintWith(asNew(table.replace('| seed | T-001 |\n', '').replace('| health | T-001 |', '| health | T-003 |').replace('| stack | T-001 |', '| stack | soon |')), { repoType: 'new' });
  assert.deepStrictEqual(bad.map((item) => `${item.id} ${item.msg}`), [
    'P14 M1 scope row "stack" needs T-nnn or "out: <reason>"', 'P14 the M1 scope table has no row "seed"', 'P14 M1 scope row "health": T-003 is not a task of M1']);
  assert.ok(plandoc.weakened(docs.swap(docs.PLAN, '## Gap table', table + '## Gap table')).includes('M1 scope verify-canary: out (asked, D-006)'));
  const later = lintWith(asNew(''), { repoType: 'new', program: 'billing', extra: { roadmapItem: 'F-02' } });
  assert.deepStrictEqual(later, [], 'a program feature after F-00 needs no M1 scope');
  assert.deepStrictEqual(lintWith(asNew(''), { repoType: 'existing' }).map((item) => item.id), ['P15']);
  const m0 = lintWith((w) => w.edit('plan', '| launcher | level 2 | touched parts only | |', '| launcher | level 2 | now (M0) | |'));
  assert.deepStrictEqual(m0.map((item) => `${item.id} ${item.msg}`), ['P15 a gap row has the choice "now (M0)", but the plan has no milestone M0']);
  const noRow = lintWith((w) => {
    w.edit('plan', '### M1 Export CSV', '### M0 Local stack\n- demo: via cli: ./dev up starts the stack\n\n### M1 Export CSV');
    w.write('plan', w.read('plan') + '\n### T-000 Launcher\n- milestone: M0\n- enabling: T-001\n- files: dev, dev.cmd\n- tests: cold start\n- size: S\n- risk: low\n- parallel-safe: no\n');
  });
  assert.deepStrictEqual(noRow.map((item) => `${item.id} ${item.msg}`), ['P15 the plan has a milestone M0, but no gap row has the choice "now (M0)"']);
  assert.ok(has(lintWith((w) => w.edit('plan', '| old routes | no tests | not verified | asked once |', '| old routes | no tests | maybe | |')), 'P15', /gap row "old routes": the choice must be/));
});

test('plandoc: P16 protected files hold the launcher, the CI file and the files named in DS-05 and DS-07; a new UI kit needs a kit task', () => {
  const noLauncher = lintWith((w) => w.edit('plan', '- dev\n- dev.cmd\n', '- dev.cmd\n'));
  assert.deepStrictEqual(noLauncher.map((item) => `${item.id} ${item.msg}`), ['P16 protected files do not hold dev (the launcher of the verify commands)']);
  const none = lintWith((w) => w.edit('plan', '- dev\n- dev.cmd\n', ''));
  assert.ok(has(none, 'P16', /the plan has no protected files/));
  const ci = { '.github/workflows/ci.yml': 'name: ci\n' };
  assert.deepStrictEqual(lintWith(() => {}, { files: ci }).map((item) => item.msg), ['protected files do not hold .github/workflows/ci.yml (the CI file)']);
  assert.deepStrictEqual(lintWith((w) => w.edit('plan', '- dev.cmd\n', '- dev.cmd\n- .github/workflows/**\n'), { files: ci }), []);
  const stack = lintWith((w) => {
    w.edit('design', 'n/a: no new component', 'The stack is in `compose.yaml` with the image `redis:7.4.1`.');
    w.edit('design', 'n/a: the profile of the repo stays', 'Analyzers are set in `.editorconfig` and `Directory.Build.props`.');
    w.edit('design', '| node | command |', '| redis | image | 7.4.1 | 40 MB | nothing | BSD-3 | no | docker pull redis:7.4.1 | must | cache |\n| node | command |');
    w.edit('plan', '- design: DS-01, DS-02', '- design: DS-05, DS-07, DS-01, DS-02');
    w.edit('plan', '- dev.cmd\n', '- dev.cmd\n- .editorconfig\n');
  });
  assert.deepStrictEqual(stack.map((item) => `${item.id} ${item.msg}`), [
    'P16 protected files do not hold compose.yaml (a stack file of DS-05)', 'P16 protected files do not hold Directory.Build.props (a config file of DS-07)']);
  const ui = { extra: { ui: { kitMode: 'new' } }, files: { 'docs/inv-export/ui/flows.md': '## FL-001 Export\n' } };
  const withFlow = (kit) => (w) => {
    w.edit('plan', '| AC-002.1 | e2e | |', '| AC-002.1 | e2e | |\n| FL-001 | e2e | |');
    w.edit('plan', '- covers: AC-002.1, AC-002.2', `- covers: AC-002.1, AC-002.2, FL-001${kit}`);
  };
  const kitWorld = (kit) => {
    const w = world(ui);
    require('./helpers/store').approveFixture(w.ctx, 'spec', {}, { ui: true });
    w.ctx.reload();
    withFlow(kit)(w);
    return plandoc.lintPlan(w.ctx);
  };
  assert.deepStrictEqual(kitWorld('').map((item) => `${item.id} ${item.msg}`), ['P16 a new UI kit needs one task of M2 with "kit: yes"']);
  assert.deepStrictEqual(kitWorld('\n- kit: yes'), []);
});

test('plandoc: tier S lints the plan part of spec.md with P2, P3 and P4 only', () => {
  const s = world({ tier: 'S' });
  assert.deepStrictEqual(plandoc.lintPlan(s.ctx, { tier: 'S' }), []);
  assert.deepStrictEqual(plandoc.lintPlan(s.ctx), [], 'the tier of the record is the default');
  s.edit('spec', '| AC-001.1..2 | unit | |', '| AC-001.1 | unit | |\n| AC-001.3 | manual | |');
  s.edit('spec', 'final: ./dev verify\n', '');
  s.edit('spec', '### Design notes\n\nnone', '### Design notes\n\n' + Array.from({ length: 11 }, (_, i) => `- note ${i}`).join('\n'));
  assert.deepStrictEqual(plandoc.lintPlan(s.ctx, { tier: 'S' }).map((item) => `${item.id} ${item.msg}`), [
    'P3 verify block: missing key final',
    'P4 a manual row needs a reason in the note: AC-001.3',
    'P4 AC-001.3 is not in spec.md',
    'P4 AC-001.2 has no coverage row',
    'P2 the design notes have 11 lines, at most 10. More design means tier M.',
  ]);
  const long = world({ tier: 'S' });
  long.edit('spec', '- no new report', Array.from({ length: 120 }, (_, i) => `- no goal ${i}`).join('\n'));
  assert.ok(has(plandoc.lintPlan(long.ctx, { tier: 'S' }), 'P2', /spec\.md has \d+ prose lines, budget 120/));
});

test('plandoc: loadContract reads the working file, or the approved copy and never the working file', () => {
  const w = world();
  const draft = plandoc.loadContract(w.ctx);
  assert.deepStrictEqual([draft.source, draft.gate, draft.verify.task, draft.protected, draft.milestones.length, draft.budgets['tasks-per-milestone']], ['plan.md', 'plan', './dev test', ['dev', 'dev.cmd'], 2, 6]);
  assert.deepStrictEqual(draft.coverage['AB-001'], { milestone: 'M1', level: 'integration' });
  assert.strictEqual(draft.hash, plandoc.contractHash(docs.PLAN));
  assert.strictEqual(draft.verifyBlock, 'task: ./dev test\nmilestone: ./dev verify\nfinal: ./dev verify\nresults: TestResults/**/*.trx trx\ntap: http://localhost:4318\nmonitor-ui: http://localhost:18888');
  assert.throws(() => plandoc.loadContract(w.ctx, { approved: true }), (err) => err.code === 'EPLAN_NOFILE' && /no approved copy of docs\/inv-export\/plan\.md \(gate plan\)/.test(err.message));
  w.approve('plan', 'plan', w.rel('plan') + '#contract');
  w.edit('plan', 'task: ./dev test', 'task: ./dev other');
  assert.strictEqual(plandoc.loadContract(w.ctx, { approved: true }).verify.task, './dev test');
  assert.strictEqual(plandoc.loadContract(w.ctx).verify.task, './dev other');
  const s = world({ tier: 'S' });
  s.approve('spec', 'spec');
  const small = plandoc.loadContract(s.ctx, { approved: true });
  assert.deepStrictEqual([small.source, small.gate, small.milestones, small.coverage['AC-001.2'], small.verify['local-setup']], ['spec.md', 'spec', [], { milestone: null, level: 'unit' }, []]);
});

test('plandoc: lastGapChoices finds the newest gap table of a plan.md at HEAD', () => {
  const w = world();
  assert.deepStrictEqual(plandoc.lastGapChoices(w.repo.top, 'docs').path, 'docs/inv-export/plan.md');
  assert.strictEqual(plandoc.lastGapChoices(w.repo.top, 'docs').rows.length, 2);
  assert.strictEqual(plandoc.lastGapChoices(w.repo.top, 'other'), null);
  w.repo.write('docs/zz-new/plan.md', '## Gap table\n| Area | Found | Choice | Note |\n|---|---|---|---|\n| launcher | level 3 | now (M0) | |\n');
  assert.strictEqual(plandoc.lastGapChoices(w.repo.top, 'docs').path, 'docs/inv-export/plan.md', 'a file that is not committed does not count');
  w.repo.git(['add', '-A']);
  execFileSync('git', ['-C', w.repo.top, 'commit', '-q', '-m', 'later'], { env: Object.assign({}, process.env, { GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' }), stdio: 'ignore' });
  assert.deepStrictEqual(plandoc.lastGapChoices(w.repo.top, 'docs'), { path: 'docs/zz-new/plan.md', rows: [{ area: 'launcher', found: 'level 3', choice: 'm0', note: '' }] });
});

test('plandoc: summaryLines and weakened for plan.md and for a tier S plan part', () => {
  assert.deepStrictEqual(plandoc.summaryLines(docs.PLAN), [
    'milestones: M1 Export CSV (2), M2 Customer filter (1). 3 tasks, 2 full cards',
    'coverage: 4 AC, 1 AB, 0 FL, 1 S. manual: AC-002.2 (needs a real printer). nv: none',
    'verify: task "./dev test", milestone "./dev verify", final "./dev verify"; results TestResults/**/*.trx',
    'protected files: 2 globs.  budgets: 6 tasks and 1500 lines per milestone',
    'gap table: launcher -> touched parts only; old routes -> not verified',
  ]);
  assert.deepStrictEqual(plandoc.summaryLines(docs.SPEC_S), [
    'tasks: 1 (T-001)',
    'coverage: 2 AC, 0 AB, 0 FL, 0 S. manual: none. nv: none',
    'verify: task "./dev test", milestone "./dev verify", final "./dev verify"; results TestResults/**/*.trx',
  ]);
  assert.strictEqual(plandoc.summaryLines('# empty\n')[2], 'verify: no forge-verify block');
  assert.deepStrictEqual(plandoc.weakened(docs.swap(docs.PLAN, 'verify-minutes: 20', 'verify-minutes: 20\nsize-accepted: D-006')), [
    'gap old routes: not verified', 'AC-002.2: manual (needs a real printer)', 'plan size accepted (D-006)']);
  assert.deepStrictEqual(plandoc.weakened(docs.swap(docs.SPEC_S, '| AC-001.1..2 | unit | |', '| AC-001.1..2 | nv | no test tool |')), ['AC-001.1, AC-001.2: nv (no test tool)']);
});

test('plandoc: the shipped templates parse: plan.md has one marker and a good verify block; plan-part-s.md too', () => {
  const dir = path.join(__dirname, '..', 'templates');
  const plan = fs.readFileSync(path.join(dir, 'plan.md'), 'utf8');
  assert.strictEqual(plandoc.split(plan).markers, 1);
  assert.deepStrictEqual(plandoc.parseVerify(plan).errors, []);
  assert.deepStrictEqual(plandoc.parseBudgets(plan).errors, []);
  assert.deepStrictEqual(plandoc.parseMilestones(plan).map((item) => [item.id, item.demo.via, item.rows.length]), [['M1', 'http', 1]]);
  assert.deepStrictEqual(plandoc.parseTasks(plan).map((item) => [item.id, item.stub, plandoc.cardProblems(item).length]), [['T-001', false, 0], ['T-002', false, 0], ['T-003', true, 5]]);
  assert.deepStrictEqual(plandoc.parseProtected(plan), ['dev', 'dev.cmd']);
  assert.strictEqual(plandoc.parseM1Scope(plan).length, 10);
  assert.strictEqual(plandoc.parseGapTable(plan)[0].choice, 'touched');
  const part = fs.readFileSync(path.join(dir, 'plan-part-s.md'), 'utf8');
  assert.deepStrictEqual(plandoc.parseVerify(part).errors, []);
  assert.deepStrictEqual(plandoc.coverage(part, ['AC-001.1', 'AC-001.2'], { tier: 'S' }).problems, []);
  assert.strictEqual(plandoc.parseTasks(part).length, 1);
  for (const text of [plan, part]) assert.ok(!/[^\x00-\x7F]/.test(text) && !text.includes('\r'));
});
