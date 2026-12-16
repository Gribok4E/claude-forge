'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { isolateGit, ctxFor, approveFixture } = require('./helpers/store');
const store = require('../scripts/lib/store');
const approved = require('../scripts/lib/approved');
const lint = require('../scripts/commands/lint');
const mutations = require('./fixtures/03-intake-discover-spec/mutations');
const { makeWorld, runCommand, forgectl } = require('./fixtures/03-intake-discover-spec/world');

isolateGit();

const SPEC = `docs/${mutations.FEATURE}/spec.md`;
const SHAPE = '(5 R, 12 AC, 4 tables, 18 rows, 1 state table, 4 abuse rows, 68 prose lines)';
const worlds = [];
test.after(() => worlds.forEach((world) => world.repo.cleanup()));

function world(options) {
  const made = makeWorld(options);
  worlds.push(made);
  return made;
}

/** Record the playback and the two checker runs, as intake and the hooks do. */
function checked(w) {
  const ctx = ctxFor(w.repo);
  store.append(ctx, 'playback.confirmed', { decisionsHash: 'sha256:00', tier: 'M', shape: null });
  for (const role of ['spec-checker', 'attacker']) store.append(ctx, 'agent.stopped', { role, task: null, status: 'done', blocked: false });
  return w;
}

test('the module has the command shape', () => {
  assert.strictEqual(lint.name, 'lint');
  assert.strictEqual(typeof lint.summary, 'string');
  assert.match(lint.usage, /^forgectl lint spec \[--draft\] \| forgectl lint decisions \| /);
  assert.strictEqual(typeof lint.checkSpec, 'function');
});

test('lint spec on the sample: red until the playback and the checker runs are recorded, then exit 0', () => {
  const w = world();
  const first = runCommand(w, 'lint', ['spec']);
  assert.strictEqual(first.code, 1);
  assert.deepStrictEqual(first.lines, [
    `lint spec: FAIL  3 problems  ${SHAPE}`,
    'L03 the user has not confirmed the playback (no playback.confirmed event). Show the playback, then run forgectl intake confirm.',
    'L04 no finished forge:spec-checker run since intake. Start the spec-checker.',
    'L04 attacker: due. No finished forge:attacker run since intake. Start the attacker.',
  ]);
  const green = runCommand(checked(w), 'lint', ['spec']);
  assert.deepStrictEqual([green.code, green.lines], [0, [`lint spec: OK  ${SHAPE}`]]);
  assert.strictEqual(store.events(green.ctx, { type: 'cites.checked' }).length, 0, 'lint spec writes nothing');
});

test('lint spec on one mutation: exit 1 and the rule code with a way out', () => {
  const w = checked(world());
  w.edit('spec', '| BR-014.5 | Paid | * | exported | normal |\n', '');
  const run = runCommand(w, 'lint', ['spec']);
  assert.strictEqual(run.code, 1);
  assert.match(run.lines[0], /^lint spec: FAIL {2}2 problems {2}\(5 R, 12 AC, 4 tables, 17 rows, /);
  assert.ok(run.lines.slice(1).every((line) => /^L42 BR-014: no row for status=Paid, includeVoided=(yes|no)\. /.test(line)), run.lines.join('\n'));
});

test('lint spec --draft: only the table rules, each problem ends with a question', () => {
  const w = world();
  assert.deepStrictEqual(runCommand(w, 'lint', ['spec', '--draft']).lines, ['lint spec --draft: OK  no table gap']);
  w.edit('spec', '| BR-014.5 | Paid | * | exported | normal |\n', '');
  const run = runCommand(w, 'lint', ['spec', '--draft']);
  assert.strictEqual(run.code, 1);
  assert.strictEqual(run.lines[0], 'lint spec --draft: FAIL  2 questions');
  assert.ok(run.lines.slice(1).every((line) => /^L42 .*\?$/.test(line)), run.lines.join('\n'));
  assert.ok(!run.lines.some((line) => /^L0[34]/.test(line)), 'no playback or checker rule in a draft');
});

test('lint decisions: the coverage count and the open lines', () => {
  const w = world();
  const run = runCommand(w, 'lint', ['decisions']);
  assert.deepStrictEqual([run.code, run.lines], [0, ['lint decisions: OK  (coverage: 11 of 12 lines closed)', 'open: data-lifecycle open (N-001)']]);
  w.edit('decisions', 'picked: recommended; basis: FIN-1234; check: n/a; carrier: R-001', 'picked: recommended; check: n/a; carrier: R-001');
  const bad = runCommand(w, 'lint', ['decisions']);
  assert.strictEqual(bad.code, 1);
  assert.match(bad.lines[0], /^lint decisions: FAIL {2}1 problem /);
  assert.match(bad.lines[1], /^L23 /);
});

test('lint domain: the counts; --area prints the rules of one area and the glossary', () => {
  const w = world();
  assert.deepStrictEqual(runCommand(w, 'lint', ['domain']).lines, ['lint domain: OK  (4 rules, 3 glossary lines)']);
  const area = runCommand(w, 'lint', ['domain', '--area', 'permissions']);
  assert.strictEqual(area.code, 0);
  assert.strictEqual(area.lines[1], 'Rules of the area "permissions" (1):');
  assert.ok(area.lines[2].startsWith('- BR-017 [permissions, personal-data] '));
  assert.ok(area.lines.includes('Glossary (3):'));
  assert.ok(area.lines.length <= 40);
  assert.deepStrictEqual(runCommand(w, 'lint', ['domain', '--area', 'billing']).lines.slice(1), ['no rule in the area "billing". Areas: invoicing, permissions']);
  w.repo.write('docs/domain.md', w.repo.read('docs/domain.md') + '- BR-017 [state] A second rule with the same ID.\n  status: confirmed (D-001, 2026-12-05); source: user; area: invoicing\n');
  const twice = runCommand(w, 'lint', ['domain']);
  assert.strictEqual(twice.code, 1);
  assert.ok(twice.lines.some((line) => /^L31 /.test(line)), twice.lines.join('\n'));
});

test('lint all: the four parts, one cites.checked event, red when one part is red', () => {
  const w = checked(world());
  const run = runCommand(w, 'lint', ['all']);
  assert.strictEqual(run.code, 0, run.lines.join('\n'));
  assert.deepStrictEqual(run.lines, [
    'lint all: OK  spec ok, trace ok, budget ok, cite ok, rules ok',
    `lint spec: OK  ${SHAPE}`,
    'trace: OK  (defined 53 IDs, 52 references)',
    'budget: OK',
    'cite: OK  4 rules: 2 verified, 2 unverified, 0 conflict',
    'rules: OK',
  ]);
  const events = store.events(run.ctx, { type: 'cites.checked' });
  assert.strictEqual(events.length, 1);
  assert.deepStrictEqual(events[0].data, { rules: 4, verified: 2, unverified: 2, conflict: 0, stale: 0, notChecked: ['domain', 'code', 'ticket'] });
  assert.ok(fs.existsSync(path.join(run.ctx.feature.dir, 'cites.jsonl')), 'the quotes are stored');

  w.edit('spec', 'source: D-006', 'source: D-099');
  const red = runCommand(w, 'lint', ['all']);
  assert.strictEqual(red.code, 1);
  assert.match(red.lines[0], /^lint all: FAIL {2}spec ok, trace FAIL, budget ok, cite ok, rules ok$/);
  assert.ok(red.lines.some((line) => /^T\d\d .*D-099/.test(line)), red.lines.join('\n'));
});

test('lint spec and lint decisions name the missing checked entry and the text to write after it', () => {
  const w = checked(world());
  w.edit('decisions', 'domain BR-015 agrees', 'domain somewhere');
  for (const argv of [['spec'], ['decisions']]) {
    const run = runCommand(w, 'lint', argv);
    assert.strictEqual(run.code, 1);
    assert.ok(run.lines.some((line) => /^L22 .*not proven yet\. Add a readable "checked:" entry for domain, then write "check: verified"/.test(line)), run.lines.join('\n'));
  }
});

test('lint all: an open conflict of a cite is red', () => {
  const w = checked(world());
  w.edit('decisions', '  resolved: user 2026-12-05 (over: code src/Reports/ReportBuilder.cs:3)\n', '');
  const run = runCommand(w, 'lint', ['all']);
  assert.strictEqual(run.code, 1);
  assert.match(run.lines[0], /cite FAIL, rules ok$/);
  assert.ok(run.lines.some((line) => /^D-002 conflict: .* Ask the user\.$/.test(line)), run.lines.join('\n'));
  w.edit('decisions', 'basis: src/Reports/ReportBuilder.cs:3; check: verified', 'basis: src/Reports/ReportBuilder.cs:3; check: conflict');
  const honest = runCommand(w, 'lint', ['all']);
  assert.strictEqual(honest.code, 1);
  assert.ok(!honest.lines.some((line) => line.startsWith('C03 ')), honest.lines.join('\n'));
  assert.ok(honest.lines.includes('cite: FAIL  4 rules: 1 verified, 2 unverified, 1 conflict'), 'a conflict is red even when the text says "conflict"');
});

test('lint next: the next free ID; BR also reads the domain file of every local branch', () => {
  const w = world();
  assert.deepStrictEqual(runCommand(w, 'lint', ['next', 'R']).lines, ['R-006']);
  assert.deepStrictEqual(runCommand(w, 'lint', ['next', 'D']).lines, ['D-009']);
  assert.deepStrictEqual(runCommand(w, 'lint', ['next', 'BR']).lines, ['BR-018  (read docs/domain.md of 1 local ref; no network)']);
  w.repo.git(['switch', '-q', '-c', 'feature/other']);
  w.repo.write('docs/domain.md', w.repo.read('docs/domain.md') + '- BR-030 [state] A rule of another feature.\n  status: confirmed (D-001, 2026-12-05); source: user; area: invoicing\n');
  w.repo.commit('other');
  w.repo.git(['switch', '-q', 'main']);
  assert.deepStrictEqual(runCommand(w, 'lint', ['next', 'BR']).lines, ['BR-031  (read docs/domain.md of 2 local refs; no network)']);
  assert.ok(!w.repo.read('docs/domain.md').includes('BR-030'), 'the working tree was not changed');
});

test('usage refusals: exit 2 and the usage text; nothing is printed to stdout', () => {
  const w = world();
  const cases = [
    [[], /^forgectl lint: usage: forgectl lint spec /],
    [['build'], /^forgectl lint: unknown target "build"\. usage: /],
    [['spec', '--fast'], /^forgectl lint: usage: /],
    [['decisions', 'now'], /^forgectl lint: usage: /],
    [['domain', '--area'], /^forgectl lint: --area needs a name\. usage: /],
    [['domain', '--area', 'a;b'], /^forgectl lint: --area needs a name\. usage: /],
    [['all', '--x'], /^forgectl lint: usage: /],
    [['next'], /^forgectl lint: next needs one prefix\. usage: /],
    [['next', 'br'], /^forgectl lint: next needs one prefix\. usage: /],
    [['next', 'ZZ'], /^forgectl lint: unknown prefix "ZZ"\. Prefixes: /],
    [['next', 'AC'], /^forgectl lint: unknown prefix "AC"\. /],
    [['constructor'], /^forgectl lint: unknown target "constructor"\. /],
  ];
  for (const [argv, text] of cases) {
    const run = runCommand(w, 'lint', argv);
    assert.deepStrictEqual([run.code, run.lines], [2, []], argv.join(' '));
    assert.match(run.err, text, argv.join(' '));
  }
});

test('a missing document: exit 1 and the template to start from', () => {
  const w = world();
  fs.rmSync(path.join(w.repo.top, 'docs', mutations.FEATURE, 'decisions.md'));
  const decisions = runCommand(w, 'lint', ['decisions']);
  assert.deepStrictEqual([decisions.code, decisions.err], [1, `docs/${mutations.FEATURE}/decisions.md does not exist. Create it from templates/decisions.md (forgectl guide discover).`]);
  fs.rmSync(path.join(w.repo.top, ...SPEC.split('/')));
  for (const target of ['spec', 'all']) {
    const run = runCommand(w, 'lint', [target]);
    assert.deepStrictEqual([run.code, run.err], [1, `${SPEC} does not exist. Create it from templates/spec.md (forgectl guide spec).`], target);
  }
  const small = world({ tier: 'S', ticket: null });
  fs.rmSync(path.join(small.repo.top, ...SPEC.split('/')));
  assert.strictEqual(runCommand(small, 'lint', ['spec']).err, `${SPEC} does not exist. Create it from templates/spec-s.md (forgectl guide spec).`);
  fs.rmSync(path.join(small.repo.top, 'docs', 'domain.md'));
  assert.strictEqual(runCommand(small, 'lint', ['domain']).err, 'docs/domain.md does not exist. Create it from templates/domain.md (forgectl guide discover).');
});

test('a rule code that the approval did not hold is printed as a warning and does not fail', () => {
  const w = world();
  const ctx = ctxFor(w.repo);
  store.append(ctx, 'playback.confirmed', { decisionsHash: 'sha256:00', tier: 'M', shape: null });
  approveFixture(ctx, 'spec', [SPEC], { lintSet: ['L01', 'L03', 'L42'] });
  const run = runCommand(w, 'lint', ['spec']);
  assert.strictEqual(run.code, 0, run.lines.join('\n'));
  assert.match(run.lines[0], /^lint spec: OK {2}2 problems /);
  assert.strictEqual(run.lines[1], 'L04 (warning) no finished forge:spec-checker run since intake. Start the spec-checker.');
  w.edit('spec', '| BR-014.5 | Paid | * | exported | normal |\n', '');
  assert.strictEqual(runCommand(w, 'lint', ['spec']).code, 1, 'L42 is in the approved set: it stays an error');
});

test('an approval with lint names of an older form gives no downgrade', () => {
  const w = world();
  const ctx = ctxFor(w.repo);
  store.append(ctx, 'playback.confirmed', { decisionsHash: 'sha256:00', tier: 'M', shape: null });
  approveFixture(ctx, 'spec', [SPEC], { lintSet: ['spec', 'trace'] });
  assert.strictEqual(runCommand(w, 'lint', ['spec']).code, 1);
});

test('L02: an ID of the approved spec that is gone is red (never renumber)', () => {
  const w = checked(world());
  const ctx = ctxFor(w.repo);
  approveFixture(ctx, 'spec', [SPEC]);
  const copy = path.join(approved.dir(ctxFor(w.repo), 'spec'), ...SPEC.split('/'));
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.writeFileSync(copy, w.repo.read(SPEC));
  assert.strictEqual(runCommand(w, 'lint', ['spec']).code, 0);
  w.edit('spec', '- AC-005.1:', '- AC-005.9:');
  const run = runCommand(w, 'lint', ['spec']);
  assert.strictEqual(run.code, 1);
  assert.ok(run.lines.some((line) => /^L02 AC-005\.1 was used before and is gone\. Never renumber/.test(line)), run.lines.join('\n'));
});

test('the real CLI: at most 40 lines, the log path, exit codes 1, 2 and 3', () => {
  const w = world();
  const rows = Array.from({ length: 60 }, (_, i) => `### R-${String(100 + i)} Filler ${i}\n`).join('\n');
  w.edit('spec', '## Rule changes', rows + '\n## Rule changes');
  const run = forgectl(w, ['lint', 'spec']);
  assert.strictEqual(run.code, 1, run.err);
  assert.ok(run.lines.length <= 40, `${run.lines.length} lines`);
  assert.match(run.lines[0], /^lint spec: FAIL {2}\d+ problems /);
  const last = run.lines[run.lines.length - 1];
  const log = /(\S*logs\S*)$/.exec(last.trim());
  assert.ok(log, last);
  const file = log[1].replace(/[).]+$/, '');
  assert.ok(fs.readFileSync(file, 'utf8').split('\n').length > 60, 'the full list is in the log file');

  const usage = forgectl(w, ['lint', 'nothing']);
  assert.deepStrictEqual([usage.code, usage.out], [2, '']);
  assert.match(usage.err, /^forgectl lint: unknown target "nothing"\. usage: /);

  w.repo.git(['switch', '-q', '-c', 'plain']);
  const off = forgectl(w, ['lint', 'spec']);
  assert.strictEqual(off.code, 3);
  assert.match(off.err, /no forge feature on branch "plain"/);
});

test('BK-123: lint spec of tier S checks the verify block of the plan part', () => {
  const PLAN_PART = [
    '## Plan', '', '### Design notes', '', 'none', '', '### Coverage', '',
    '| Covers | Level | Note |', '|---|---|---|', '| AC-001.1..2 | unit | |', '',
    '### Verify commands', '', '```forge-verify', 'task: ./dev test', 'milestone: ./dev verify', 'final: ./dev verify',
    'results: TestResults/**/*.trx trx', '```', '', '### Tasks', '', '- [ ] T-001 Round per line (files: src/Reports/**)', '',
  ].join('\n');
  const w = world({ tier: 'S', ticket: null });
  const text = w.repo.read(SPEC);
  w.repo.write(SPEC, text.slice(0, text.indexOf('## Plan')) + PLAN_PART);
  const ctx = ctxFor(w.repo);
  for (const role of ['spec-checker', 'attacker']) store.append(ctx, 'agent.stopped', { role, task: null, status: 'done', blocked: false });
  const good = runCommand(w, 'lint', ['spec']);
  assert.strictEqual(good.code, 0, good.lines.join('\n'));
  assert.ok(!good.lines.some((line) => line.startsWith('P3 ')), good.lines.join('\n'));
  w.repo.write(SPEC, w.repo.read(SPEC).replace('task: ./dev test', 'tsk: ./dev test'));
  const line = w.repo.read(SPEC).split('\n').indexOf('tsk: ./dev test') + 1;
  const bad = runCommand(w, 'lint', ['spec']);
  assert.strictEqual(bad.code, 1, bad.lines.join('\n'));
  assert.match(bad.lines[0], /^lint spec: FAIL {2}2 problems {2}\(/);
  assert.ok(bad.lines.includes(`P3 plan part, verify block at spec.md line ${line}: unknown key tsk`), bad.lines.join('\n'));
  assert.ok(bad.lines.includes('P3 plan part, verify block: missing key task'), bad.lines.join('\n'));
});
