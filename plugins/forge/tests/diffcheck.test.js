'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { lib, feature } = require('./fixtures/09b/g2-helper');
const { makeRepo } = require('./helpers/repo');
const { ctxFor, isolateGit } = require('./helpers/store');

const diffcheck = lib('diffcheck');
const config = lib('config');

const SECRET_VALUE = ['Zx9kQ2mP7', 'vL4tR8wB3n'].join('');
const SECRET_LINE = `{"db": "Server=db;User Id=app;Pass${'word'}=${SECRET_VALUE};"}`;
const TESTS = '[Fact]\npublic void A() {}\n[Fact]\npublic void B() {}\n';
const BASE = {
  'src/Orders/Price.cs': 'class Price\n{\n    int a;\n}\n',
  'src/Api/Api.csproj': '<Project>\n  <ItemGroup>\n  </ItemGroup>\n</Project>\n',
  'tests/OrderTests.cs': TESTS,
  'tests/OldTests.cs': TESTS,
  'tests/MovedTests.cs': '[Fact]\npublic void Moved() {}\n// a long line that keeps the rename similar enough for git to see it\n',
  'Migrations/001_init.sql': 'create table a (id int);\n',
  '.editorconfig': 'root = true\n',
  'build/quality.ruleset': '<RuleSet />\n',
};

function kinds(list) {
  return list.map((item) => item.kind).sort();
}

function find(list, kind) {
  return list.find((item) => item.kind === kind);
}

function withFeature(options, fn) {
  const made = feature(Object.assign({ files: BASE }, options));
  try {
    return fn(made);
  } finally {
    made.repo.cleanup();
  }
}

test('diffcheck: weakened items', () => {
  withFeature({}, ({ repo, fresh }) => {
    repo.git(['rm', '-q', 'tests/OldTests.cs']);
    repo.git(['mv', 'tests/MovedTests.cs', 'src/Orders/Moved.cs']);
    repo.write('tests/OrderTests.cs', '[Fact(Skip = "later")]\npublic void A() {}\n');
    repo.write('src/Orders/Price.cs', '#pragma warning disable CS0169\nclass Price\n{\n    int a;\n}\n');
    repo.write('.editorconfig', 'root = true\nindent_size = 2\n');
    repo.write('build/quality.ruleset', '<RuleSet Name="x" />\n');
    repo.commit('feat: weaker');
    const result = diffcheck.run(fresh(), { scope: 'milestone' });
    assert.deepStrictEqual(kinds(result.weakened), ['protected-changed', 'protected-changed', 'suppression', 'test-deleted', 'test-deleted', 'test-edited', 'test-removed', 'test-skipped']);
    assert.deepStrictEqual(result.red.map((item) => `${item.kind} ${item.file}`).sort(), ['out-of-scope tests/MovedTests.cs', 'out-of-scope tests/OldTests.cs'], 'files outside every card');
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.milestone, 1);
    assert.match(result.weakened.find((item) => item.note).note, /^renamed to src\/Orders\/Moved\.cs$/);
    assert.strictEqual(find(result.weakened, 'test-skipped').rule, 'xunit-skip');
    assert.strictEqual(find(result.weakened, 'test-skipped').line, 1);
    assert.strictEqual(find(result.weakened, 'suppression').rule, 'cs-pragma');
    assert.strictEqual(find(result.weakened, 'test-removed').count, 1);
    assert.deepStrictEqual(result.weakened.filter((item) => item.kind === 'protected-changed').map((item) => item.file).sort(), ['.editorconfig', 'build/quality.ruleset']);
    for (const item of result.weakened) assert.match(item.key, /^w:[0-9a-f]{6}$/);
  });
});

test('diffcheck: red items', () => {
  withFeature({}, ({ repo, ctx, fresh }) => {
    repo.write('src/Orders/Merge.cs', 'class M\n{\n<<<<<<< HEAD\n    int a;\n=======\n    int b;\n>>>>>>> other\n}\n');
    repo.write('src/Api/obj/project.assets.json', '{}\n');
    repo.write('src/Orders/Price.cs', 'class Price\n{\n\tint a;\n}\n');
    repo.write('Migrations/001_init.sql', 'create table a (id bigint);\n');
    repo.write('Migrations/002_more.sql', 'create table b (id int);\n');
    repo.write('src/Api/Api.csproj', '<Project>\n  <ItemGroup>\n    <PackageReference Include="Polly" Version="8.0.0" />\n    <PackageReference Include="Serilog" Version="3.0.0" />\n  </ItemGroup>\n</Project>\n');
    repo.write('src/Api/appsettings.json', SECRET_LINE + '\n');
    repo.write('src/Api/.env', 'A=1\n');
    repo.write('docs/feat/.forge-in/faults.json', '{}\n');
    repo.write('docs/feat/notes.md', SECRET_LINE + '\n');
    repo.commit('feat: red');
    const result = diffcheck.run(fresh(), { scope: 'milestone' });
    assert.strictEqual(result.ok, false);
    assert.deepStrictEqual([...new Set(kinds(result.red))], ['build-output', 'conflict-marker', 'dependency-not-in-design', 'forge-input-file', 'migration-changed', 'out-of-scope', 'secret', 'whitespace-only']);
    assert.strictEqual(result.red.filter((item) => item.kind === 'conflict-marker').length, 3);
    assert.deepStrictEqual(result.red.filter((item) => item.kind === 'dependency-not-in-design').map((item) => item.name), ['Polly']);
    assert.deepStrictEqual(result.red.filter((item) => item.kind === 'migration-changed').map((item) => item.file), ['Migrations/001_init.sql']);
    assert.deepStrictEqual(result.red.filter((item) => item.kind === 'secret').map((item) => `${item.rule} ${item.file}`).sort(),
      ['connection-password docs/feat/notes.md', 'connection-password src/Api/appsettings.json', 'env-file src/Api/.env']);
    assert.strictEqual(find(result.red, 'whitespace-only').file, 'src/Orders/Price.cs');
    const saved = fs.readFileSync(path.join(ctx.feature.paths.evidence, 'diffcheck-milestone.json'), 'utf8');
    assert.ok(!saved.includes(SECRET_VALUE), 'the evidence file holds no secret value');
    assert.strictEqual(JSON.parse(saved).red.length, result.red.length);
    const event = lib('store').lastEvent(fresh(), 'diffcheck.run');
    assert.strictEqual(event.data.ok, false);
    assert.strictEqual(event.data.red, result.red.length);
    assert.strictEqual(event.data.milestone, 1);
    assert.strictEqual(event.data.tree, result.tree);
    assert.ok(!JSON.stringify(event).includes(SECRET_VALUE));
  });
});

test('diffcheck: clean change; personal checks only when enabled', () => {
  withFeature({}, ({ repo, fresh }) => {
    repo.write('src/Orders/Price.cs', 'class Price\n{\n    int a;\n    // the tax is added later\n    int b;\n}\n');
    repo.write('src/Orders/Doc.cs', '/// <summary>\n/// one\n/// two\n/// three\n/// four\n/// </summary>\nclass Doc\n{\n}\n');
    repo.write('tests/OrderTests.cs', TESTS + '[Fact]\npublic void C() {}\n');
    repo.commit('feat: clean');
    const clean = diffcheck.run(fresh(), { scope: 'milestone' });
    assert.deepStrictEqual([clean.red, clean.weakened, clean.warn], [[], [], []]);
    assert.strictEqual(clean.files, 3);
    config.set(fresh(), 'personalChecks', ['cs-no-line-comments', 'cs-short-summary']);
    const strict = diffcheck.run(fresh(), { scope: 'milestone' });
    assert.deepStrictEqual(strict.red, [{ kind: 'personal', rule: 'cs-no-line-comments', file: 'src/Orders/Price.cs', line: 4 }]);
    assert.deepStrictEqual(strict.warn, [{ kind: 'long-summary', file: 'src/Orders/Doc.cs', line: 1, lines: 4 }]);
  });
});

test('diffcheck: task scope', () => {
  withFeature({}, ({ repo, fresh }) => {
    repo.write('src/Orders/Price.cs', 'class Price\n{\n    int a;\n    int b;\n}\n');
    repo.write('src/Orders/New.cs', 'class New\n{\n}\n');
    repo.write('src/Billing/Tax.cs', 'class Tax\n{\n}\n');
    repo.write('tests/PriceTests.cs', '[Fact]\npublic void Price_is_rounded() {}\n');
    repo.write('tests/OtherTests.cs', '[Fact]\npublic void Other() {}\n');
    repo.write('docs/feat/.forge-in/input.json', '{}\n');
    repo.write('.claude/worktrees/agent-a1/src/Other.cs', 'class Other\n{\n}\n');
    const result = diffcheck.run(fresh(), { scope: 'task', task: 'T-001' });
    assert.deepStrictEqual(result.red.map((item) => `${item.kind} ${item.file}`).sort(), ['out-of-scope src/Billing/Tax.cs', 'out-of-scope tests/OtherTests.cs', 'out-of-scope tests/PriceTests.cs']);
    assert.strictEqual(result.task, 'T-001');
    assert.strictEqual(result.to, 'worktree');
    assert.throws(() => diffcheck.run(fresh(), { scope: 'task', task: 'T-009' }), { code: 'ENOTASK' });
    assert.throws(() => diffcheck.run(fresh(), { scope: 'task', task: 'nine' }), { code: 'ENOTASK' });
  });
});

test('BK-010: diffcheck task scope: a card with no files line puts every code file out of scope', () => {
  const plan = ['# Plan', '', '### T-001 Price rule', '- milestone: M1', '- covers: AC-001', '- tests: PriceTests.Price_is_rounded', '- size: S', '- risk: low', '- parallel-safe: yes', ''].join('\n');
  withFeature({ plan }, ({ repo, fresh }) => {
    repo.write('src/Orders/Price.cs', 'class Price\n{\n    int a;\n    int b;\n}\n');
    repo.write('tests/PriceTests.cs', '[Fact]\npublic void Price_is_rounded() {}\n');
    const result = diffcheck.run(fresh(), { scope: 'task', task: 'T-001' });
    assert.deepStrictEqual(result.red.filter((item) => item.kind === 'out-of-scope').map((item) => item.file).sort(), ['src/Orders/Price.cs', 'tests/PriceTests.cs']);
    assert.strictEqual(result.ok, false);
  });
});

test('BK-010: diffcheck milestone scope: one card with no files line does not switch the card check off', () => {
  const card = (id, files) => [`### ${id} Price rule`, '- milestone: M1', '- covers: AC-001', ...(files ? ['- files: ' + files] : []), '- tests: PriceTests.Price_is_rounded', '- size: S', '- risk: low', '- parallel-safe: yes', ''].join('\n');
  withFeature({ plan: ['# Plan', '', card('T-001', 'src/Orders/**'), card('T-002', null)].join('\n') }, ({ repo, fresh }) => {
    repo.write('src/Orders/Price.cs', 'class Price\n{\n    int a;\n    int b;\n}\n');
    repo.write('src/Billing/Tax.cs', 'class Tax {}\n');
    repo.commit('feat: price');
    const result = diffcheck.run(fresh(), { scope: 'final' });
    assert.deepStrictEqual(result.red.filter((item) => item.kind === 'out-of-scope').map((item) => item.file), ['src/Billing/Tax.cs']);
  });
});

test('diffcheck: case clash and binary file', () => {
  withFeature({}, ({ repo, fresh }) => {
    const blob = repo.git(['hash-object', '-w', 'src/Orders/Price.cs']);
    repo.git(['update-index', '--add', '--cacheinfo', `100644,${blob},src/Orders/price.CS`]);
    if (!fs.existsSync(path.join(repo.top, 'src', 'Orders', 'price.CS'))) fs.copyFileSync(path.join(repo.top, 'src', 'Orders', 'Price.cs'), path.join(repo.top, 'src', 'Orders', 'price.CS'));
    fs.writeFileSync(path.join(repo.top, 'src', 'Orders', 'logo.bin'), Buffer.from([0, 1, 2, 0, 255]));
    const result = diffcheck.run(fresh(), { scope: 'task', task: 'T-001', record: false });
    const clash = find(result.red, 'case-clash');
    assert.deepStrictEqual([clash.file, clash.other].sort(), ['src/Orders/Price.cs', 'src/Orders/price.CS']);
    assert.deepStrictEqual(result.warn, [{ kind: 'binary-added', file: 'src/Orders/logo.bin' }]);
  });
});

test('diffcheck: attack host', () => {
  withFeature({}, ({ repo, fresh }) => {
    repo.write('tests/attack/Probe.cs', [
      'var a = "https://api.example.com/orders";',
      'var b = "http://api:8080/orders";',
      'var c = "http://localhost:5000/x";',
      'var d = "http://127.0.0.1/x";',
      'var e = "http://[::1]:8080/x";',
      'var f = "http://user@evil.example.org:8080/x";',
      '',
    ].join('\n'));
    repo.write('src/Orders/Link.cs', 'class Link { string a = "https://api.example.com"; }\n');
    repo.commit('test: attack');
    const result = diffcheck.run(fresh(), { scope: 'milestone' });
    assert.deepStrictEqual(result.red.map((item) => `${item.kind} ${item.host} ${item.line}`), ['attack-host api.example.com 1', 'attack-host evil.example.org 6']);
    assert.strictEqual(diffcheck.localHost('db'), true);
    assert.strictEqual(diffcheck.localHost('db.internal'), false);
  });
});

test('diffcheck: weakened keys are stable, a reason sticks, the list is open until the approval', () => {
  withFeature({}, ({ repo, fresh }) => {
    repo.write('src/Orders/Price.cs', 'class Price\n{\n    int a; // eslint-disable-line\n}\n');
    repo.commit('feat: marker');
    const first = diffcheck.run(fresh(), { scope: 'milestone' });
    const key = first.weakened[0].key;
    assert.throws(() => diffcheck.explain(fresh(), 'w:000000', 'x'), { code: 'EKEY' });
    assert.throws(() => diffcheck.explain(fresh(), key, '  '), { code: 'ETEXT' });
    diffcheck.explain(fresh(), key, 'vendor code,   D-021');
    repo.write('src/Orders/Other.cs', 'class Other\n{\n}\n');
    repo.commit('feat: more');
    const second = diffcheck.run(fresh(), { scope: 'milestone' });
    assert.deepStrictEqual(second.weakened.map((item) => [item.key, item.reason]), [[key, 'vendor code, D-021']]);
    assert.deepStrictEqual(diffcheck.weakenedOpen(fresh()), [{ key, kind: 'suppression', rule: 'eslint-disable', file: 'src/Orders/Price.cs', line: 3, reason: 'vendor code, D-021' }]);
    assert.deepStrictEqual(diffcheck.mdSection(fresh()).slice(2), [`| ${key} | suppression eslint-disable | src/Orders/Price.cs:3 | vendor code, D-021 | open |`]);
    require('./helpers/store').approveFixture(fresh(), 'm1', {}, { weakenedKeys: [key] });
    assert.deepStrictEqual(diffcheck.weakenedOpen(fresh()), []);
    assert.deepStrictEqual(diffcheck.mdSection(fresh()).slice(2), [`| ${key} | suppression eslint-disable | src/Orders/Price.cs:3 | vendor code, D-021 | approved at m1 |`]);
    require('fs').rmSync(fresh().feature.paths.evidence, { recursive: true, force: true });
    assert.deepStrictEqual(diffcheck.mdSection(fresh()).slice(2), [`| ${key} | unknown | - | vendor code, D-021 | approved at m1 |`]);
  });
});

test('diffcheck: an approval without weakened keys covers nothing in verify.md', () => {
  withFeature({}, ({ repo, fresh }) => {
    repo.write('src/Orders/Price.cs', 'class Price\n{\n    int a; // eslint-disable-line\n}\n');
    repo.commit('feat: marker');
    diffcheck.run(fresh(), { scope: 'milestone' });
    require('./helpers/store').approveFixture(fresh(), 'm1', {});
    assert.deepStrictEqual(diffcheck.weakenedApproved(fresh()), []);
    assert.deepStrictEqual(diffcheck.mdSection(fresh()), ['Weakened checks: none.']);
  });
});

test('diffcheck: dirty tree refused in milestone scope, unknown scope, final scope', () => {
  withFeature({}, ({ repo, fresh }) => {
    repo.write('src/Orders/Price.cs', 'class Price\n{\n    int b;\n}\n');
    assert.throws(() => diffcheck.run(fresh(), { scope: 'milestone' }), { code: 'EDIRTY', message: /uncommitted changes outside docs\/feat\/: commit the task first, or use --task T-nnn\./ });
    assert.throws(() => diffcheck.run(fresh(), { scope: 'final' }), { code: 'EDIRTY' });
    assert.throws(() => diffcheck.run(fresh(), { scope: 'all' }), { code: 'ESCOPE' });
    repo.write('src/Orders/Price.cs', BASE['src/Orders/Price.cs']);
    repo.write('docs/feat/notes.md', 'draft\n');
    repo.write('src/Api/appsettings.json', SECRET_LINE + '\n');
    repo.commit('feat: a secret');
    repo.git(['rm', '-q', 'src/Api/appsettings.json']);
    repo.commit('fix: take it out');
    repo.write('.claude/worktrees/agent-ta1/src/Orders/Price.cs', 'class Price\n{\n    int left;\n}\n');
    const result = diffcheck.run(fresh(), { scope: 'final' });
    assert.deepStrictEqual(result.red.map((item) => `${item.kind} ${item.rule}`), ['secret connection-password'], 'a secret of an older commit of the branch is found');
    assert.strictEqual(result.milestone, null);
  });
});

test('diffcheck: no open milestone', () => {
  withFeature({ tier: 'S' }, ({ repo, fresh }) => {
    assert.throws(() => diffcheck.run(fresh(), { scope: 'milestone' }), { code: 'ENOMILESTONE', message: 'diffcheck: no open milestone. Use --final or --task T-nnn.' });
    repo.write('src/Api/Api.csproj', '<Project>\n  <ItemGroup>\n    <PackageReference Include="Polly" Version="8.0.0" />\n    <PackageReference Include="serilog" Version="3.0.0" />\n  </ItemGroup>\n</Project>\n');
    const result = diffcheck.run(fresh(), { scope: 'task', task: 'T-001' });
    assert.deepStrictEqual(result.red.map((item) => `${item.kind} ${item.name || item.file}`).sort(), ['dependency-not-in-design Polly', 'out-of-scope src/Api/Api.csproj']);
  });
});

test('diffcheck: staged scope runs the fast set and needs no feature', () => {
  isolateGit();
  const repo = makeRepo({ files: { 'a.txt': 'a\n', 'tests/OldTests.cs': TESTS } });
  try {
    repo.write('src/appsettings.json', SECRET_LINE + '\n');
    repo.write('src/obj/x.dll', 'x\n');
    repo.write('src/Skip.test.js', 'it.skip("x", () => {});\n');
    repo.write('left.txt', SECRET_LINE + '\n');
    repo.git(['add', 'src']);
    repo.git(['rm', '-q', 'tests/OldTests.cs']);
    const result = diffcheck.run(ctxFor(repo), { scope: 'staged' });
    assert.deepStrictEqual(kinds(result.red), ['build-output', 'secret']);
    assert.deepStrictEqual([result.weakened, result.warn, result.to], [[], [], 'index']);
    const tree = diffcheck.run(ctxFor(repo), { scope: 'worktree' });
    assert.strictEqual(tree.red.filter((item) => item.kind === 'secret').length, 2);
    assert.deepStrictEqual(kinds(tree.weakened), ['test-deleted', 'test-skipped']);
    assert.throws(() => diffcheck.run(ctxFor(repo), { scope: 'milestone' }), { code: 'ENOFEATURE' });
  } finally {
    repo.cleanup();
  }
});

test('diffcheck: commit message format of the repo', () => {
  isolateGit();
  const made = feature({ files: BASE, gates: false });
  try {
    const { repo } = made;
    for (let i = 0; i < 21; i += 1) repo.git(['commit', '-q', '--allow-empty', '-m', `feat(orders): step ${i}`]);
    const { approveFixture } = require('./helpers/store');
    approveFixture(made.fresh(), 'spec', ['docs/feat/spec.md']);
    approveFixture(made.fresh(), 'design', ['docs/feat/design.md']);
    approveFixture(made.fresh(), 'plan', ['docs/feat/plan.md#contract'], { milestones: 1 });
    repo.write('src/Orders/Price.cs', 'class Price\n{\n    int b;\n}\n');
    repo.commit('fix: a good subject');
    repo.write('src/Orders/Price.cs', 'class Price\n{\n    int c;\n}\n');
    repo.commit('changed the price');
    const result = diffcheck.run(made.fresh(), { scope: 'milestone' });
    assert.strictEqual(result.red.length, 1);
    assert.deepStrictEqual([result.red[0].kind, result.red[0].rule], ['commit-message', 'conventional']);
    assert.match(result.red[0].commit, /^[0-9a-f]{7,}$/);
  } finally {
    made.repo.cleanup();
  }
});

test('diffcheck: CI line of the plan', () => {
  const plan = ['# Plan', '', '## Verify commands', '', '```forge-verify', 'task: ./dev check', 'milestone: ./dev check', 'final: ./dev verify', 'results: .dev/results/*.trx trx', '```', ''].join('\n');
  withFeature({ plan, files: Object.assign({ '.github/workflows/ci.yml': 'jobs:\n  a:\n    steps:\n      - run: npm test\n' }, BASE) }, ({ repo, fresh }) => {
    repo.write('src/Orders/Price.cs', 'class Price\n{\n    int b;\n}\n');
    repo.commit('feat: price');
    const red = diffcheck.run(fresh(), { scope: 'milestone' });
    assert.deepStrictEqual(red.red, [{ kind: 'ci-line-mismatch', file: '.github/workflows/ci.yml', want: './dev verify' }]);
    repo.write('.github/workflows/ci.yml', 'jobs:\n  a:\n    steps:\n      - run: ./dev verify\n');
    repo.commit('ci: run the verify line');
    const next = diffcheck.run(fresh(), { scope: 'milestone' });
    assert.deepStrictEqual(next.red, []);
    assert.deepStrictEqual(kinds(next.weakened), ['protected-changed']);
    const item = { kind: 'ci-line-mismatch', file: 'README.md', want: './dev verify' };
    const final = diffcheck.run(fresh(), { scope: 'final' });
    assert.deepStrictEqual([final.ok, final.red, final.warn.filter((w) => w.kind === item.kind)], [true, [], [item]], 'existing repo: a missing README line is a warning');
    assert.strictEqual(diffcheck.itemLine(item), 'ci-line-mismatch  README.md  must hold the line: ./dev verify');
    const asNew = fresh();
    asNew.feature.control.repoType = 'new';
    assert.deepStrictEqual(diffcheck.run(asNew, { scope: 'final', record: false }).red, [item], 'new repo: red');
    repo.write('README.md', '# app\n\n    ./dev verify\n');
    repo.commit('docs: the verify line');
    const done = fresh();
    done.feature.control.repoType = 'new';
    const clean = diffcheck.run(done, { scope: 'final', record: false });
    assert.deepStrictEqual([clean.red, clean.warn.filter((w) => w.kind === item.kind)], [[], []]);
  });
});

test('diffcheck: message format, new warnings, protected hash', () => {
  const subjects = (n, text) => Array.from({ length: n }, (_, i) => `${text} ${i}`);
  assert.deepStrictEqual(diffcheck.messageFormat(subjects(30, 'feat: step')), { id: 'conventional', share: 100 });
  assert.deepStrictEqual(diffcheck.messageFormat(subjects(24, 'ABC-12 step').concat(subjects(6, 'misc'))), { id: 'ticket-prefix', share: 80 });
  assert.strictEqual(diffcheck.messageFormat(subjects(5, 'feat: step')).id, 'none');
  assert.strictEqual(diffcheck.messageFormat(subjects(30, 'did things')).id, 'none');
  const patterns = lib('quality').data().warningPatterns;
  const log = ['/work/repo/src/Orders/Price.cs(4,9): warning CS0168: unused [/work/repo/src/Api.csproj]', '/work/repo/src/Orders/Old.cs(9,1): warning CS0168: unused', 'Build succeeded.'].join('\n');
  const added = [{ file: 'src/Orders/Price.cs', line: 4, text: 'int b;' }];
  assert.deepStrictEqual(diffcheck.newWarnings(log, added, 2, patterns), [{ kind: 'new-warning', rule: 'msbuild', file: 'src/orders/price.cs', line: 4 }]);
  assert.deepStrictEqual(diffcheck.newWarnings(log, [], 1, patterns), [{ kind: 'new-warning', rule: 'above-baseline', file: '(warning log)', count: 2, baseline: 1 }]);
  withFeature({}, ({ repo, fresh }) => {
    const before = diffcheck.protectedHash(fresh());
    assert.match(before, /^sha256:[0-9a-f]{64}$/);
    repo.write('src/Orders/Price.cs', 'class Price\n{\n    int z;\n}\n');
    repo.commit('feat: code only');
    assert.strictEqual(diffcheck.protectedHash(fresh()), before);
    repo.write('build/quality.ruleset', '<RuleSet Name="y" />\n');
    repo.commit('build: rules');
    assert.notStrictEqual(diffcheck.protectedHash(fresh()), before);
  });
});
