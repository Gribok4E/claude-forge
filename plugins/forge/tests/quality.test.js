'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { lib, feature, DESIGN } = require('./fixtures/09b/g2-helper');

const quality = lib('quality');
const ROOT = path.join(__dirname, '..');
const SHELL = [';', '&', '|', '`', '$(', '<', '>'];
const HEAD = ['## DS-01 Quality profile', '', '| check | tool | command | report | source | mode | threshold |', '|---|---|---|---|---|---|---|'];

function design(rows) {
  return HEAD.concat(rows, ['', '## DS-02 Next', '', '| check | x |', '|---|---|', '| lint | y |', '']).join('\n');
}

function messages(text, options) {
  return quality.lintProfile(text, options).map((item) => item.msg);
}

test('quality: the profile table is parsed', () => {
  const parsed = quality.parseProfile(DESIGN);
  assert.deepStrictEqual(parsed.errors, []);
  assert.deepStrictEqual(parsed.rows.map((row) => row.check), ['format', 'coverage', 'secrets']);
  assert.deepStrictEqual(parsed.rows[1], { line: 8, check: 'coverage', tool: 'coverlet', command: 'forgectl coverage', report: '**/coverage.xml, **/lcov.info', source: 'recipe', mode: 'gate', threshold: '90' });
  assert.strictEqual(parsed.rows[2].command, '');
  assert.strictEqual(quality.parseProfile('# Design\n').found, false);
  assert.strictEqual(quality.parseProfile(DESIGN.replace(/\n/g, '\r\n')).rows.length, 3);
  assert.match(quality.parseProfile('## Quality profile\n\ntext only\n').errors[0].msg, /has no table/);
  assert.match(quality.parseProfile('## Quality profile\n\n| check | tool |\n|---|---|\n').errors[0].msg, /no column "command"/);
});

test('quality: the profile lint', () => {
  const recipe = quality.recipe(ROOT, 'generic');
  assert.deepStrictEqual(messages(DESIGN, { tier: 'M', recipe }), []);
  assert.deepStrictEqual(messages('# no profile', { tier: 'S' }), []);
  assert.match(messages('# no profile', { tier: 'M' })[0], /no section "Quality profile"/);
  const bad = design([
    '| format | prettier | npx prettier --check . && echo ok | - | repo | gate | - |',
    '| lint | eslint | npx eslint . | - | me | gate | - |',
    '| lint | eslint | npx eslint . | - | repo | off | - |',
    '| coverage | c8 | npx c8 report | - | recipe | gate | high |',
    '| speed | k6 | k6 run | - | user | none () | - |',
    '| mutation | stryker | - | - | user | none (not installed) | - |',
  ]);
  const found = messages(bad, { tier: 'M', recipe });
  assert.ok(found.some((msg) => /row "format": the command holds "&"/.test(msg)));
  assert.ok(found.some((msg) => /row "lint": source must be repo, recipe or user/.test(msg)));
  assert.ok(found.some((msg) => /row "lint": mode must be gate, report or none \(reason\)/.test(msg)));
  assert.ok(found.some((msg) => /the check "lint" has two rows/.test(msg)));
  assert.ok(found.some((msg) => /row "coverage": threshold must be a number from 1 to 100/.test(msg)));
  assert.ok(found.some((msg) => /row "coverage": the column "report" needs the glob/.test(msg)));
  assert.ok(found.some((msg) => /"speed" is no check key/.test(msg)));
  assert.ok(found.some((msg) => /the check "secrets" of the recipe has no row/.test(msg)));
  assert.ok(!found.some((msg) => /row "mutation"/.test(msg)));
  for (const part of SHELL) {
    const text = design([`| lint | eslint | npx eslint . ${part} x | - | repo | gate | - |`]);
    assert.strictEqual(messages(text, { tier: 'L' }).filter((msg) => /the command holds/.test(msg)).length, 1, part);
  }
  const zero = design(['| coverage | c8 | npx c8 | cov/lcov.info | repo | gate | 0 |']);
  assert.strictEqual(messages(zero, { tier: 'M' }).length, 1);
  assert.deepStrictEqual(quality.modeOf('none (no tool)'), { mode: 'none', reason: 'no tool' });
  assert.strictEqual(quality.modeOf('none').mode, null);
});

test('quality: the template part holds every check key', () => {
  const text = fs.readFileSync(path.join(ROOT, 'templates', 'parts', 'design-quality.md'), 'utf8');
  const parsed = quality.parseProfile(text);
  assert.deepStrictEqual(parsed.errors, []);
  assert.deepStrictEqual(parsed.rows.map((row) => row.check), quality.CHECK_KEYS);
});

test('quality: the recipes', () => {
  for (const name of ['dotnet-sqlserver', 'ts-node-react', 'generic']) {
    const recipe = quality.recipe(ROOT, name);
    const checks = recipe.steps.map((step) => step.check);
    assert.strictEqual(new Set(checks).size, checks.length, name);
    for (const step of recipe.steps) {
      assert.ok(quality.CHECK_KEYS.includes(step.check), `${name}: ${step.check}`);
      assert.ok(Array.isArray(step.command) && step.command.every((part) => typeof part === 'string' && part !== ''), `${name}: ${step.check}`);
      assert.ok(!SHELL.some((part) => step.command.join(' ').includes(part)), `${name}: ${step.check} has a shell operator`);
      assert.ok(['check', 'verify'].includes(step.verb) && ['gate', 'report'].includes(step.mode), `${name}: ${step.check}`);
    }
    for (const canary of recipe.canaries) assert.ok(checks.includes(canary.step) && canary.content.length > 0 && !canary.file.startsWith('/'), name);
    assert.ok(Array.isArray(recipe.worktreeLinks) && Array.isArray(recipe.worktreePrepare) && Array.isArray(recipe.coverage.report));
    if (name === 'generic') assert.deepStrictEqual([checks, recipe.canaries], [['secrets'], []]);
    else assert.deepStrictEqual(checks.slice().sort(), quality.CHECK_KEYS.slice().sort());
  }
  assert.throws(() => quality.recipe(ROOT, '../rules'), { code: 'ERECIPE' });
  assert.throws(() => quality.recipe(ROOT, 'cobol'), { code: 'ERECIPE' });
});

test('quality: the unit test report of a recipe is in the result folder that recipe.md names', () => {
  for (const [name, folder] of [['dotnet-sqlserver', '.dev/results/test/'], ['ts-node-react', '.dev/results/test/']]) {
    const step = quality.recipe(ROOT, name).steps.find((item) => item.check === 'unit-tests');
    const text = fs.readFileSync(path.join(ROOT, 'recipes', name, 'recipe.md'), 'utf8');
    assert.ok(step.report.startsWith(folder), `${name}: ${step.report}`);
    assert.ok(text.includes(folder), `${name}: recipe.md names ${folder}`);
    assert.ok(step.command.join(' ').includes('.dev/results/test'), `${name}: the command writes there`);
  }
});

test('quality: the repo tool wins over the recipe row', () => {
  const recipe = quality.recipe(ROOT, 'ts-node-react');
  const rows = quality.defaults(recipe, { tools: [{ check: 'lint', tool: 'biome', config: 'biome.json', command: 'npm run lint', source: 'biome.json' }, { check: 'e2e', tool: 'playwright', command: 'npm run e2e' }] });
  const lint = rows.find((row) => row.check === 'lint');
  assert.deepStrictEqual([lint.tool, lint.command, lint.source], ['biome', 'npm run lint', 'repo']);
  assert.strictEqual(rows.find((row) => row.check === 'format').source, 'recipe');
  assert.deepStrictEqual([rows.find((row) => row.check === 'coverage').threshold, rows.find((row) => row.check === 'coverage').report], ['90', 'coverage/lcov.info, **/coverage/lcov.info']);
  assert.strictEqual(rows[rows.length - 1].check, 'e2e');
  const text = design(rows.filter((row) => row.check !== 'e2e').map((row) => `| ${row.check} | ${row.tool} | ${row.command || '-'} | ${row.report || '-'} | ${row.source} | ${row.mode} | ${row.threshold || '-'} |`));
  assert.deepStrictEqual(messages(text, { tier: 'M', recipe }), []);
});

test('quality: rules/quality.json', () => {
  const data = quality.data();
  assert.strictEqual(quality.data(), data);
  const long = '// eslint x Skip = [Fact] <PackageReference Include= #pragma warning '.repeat(60).slice(0, 4000);
  const all = [...data.suppressions, ...data.skips, ...data.manifests, ...data.warningPatterns, ...data.personal, { id: 'testDecl', re: data.testDecl }, { id: 'conflict', re: data.conflict }];
  for (const item of all) {
    assert.ok(item.re instanceof RegExp);
    const started = process.hrtime.bigint();
    item.re.test(long);
    item.re.test(' '.repeat(4000));
    assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 50, `${item.id || item.glob} is slow`);
  }
  assert.deepStrictEqual(data.personal.map((rule) => rule.id), ['cs-no-line-comments', 'cs-short-summary', 'no-comments-in-build-files', 'no-comments-in-yml', 'no-comments-in-editorconfig']);
  assert.deepStrictEqual(data.personal.filter((rule) => rule.class === 'warn').map((rule) => rule.id), ['cs-short-summary']);
  const line = data.personal[0].re;
  assert.ok(line.test('    // a comment') && line.test('int a; // why') && !line.test('    /// <summary>') && !line.test('var u = "http://x";'));
  assert.deepStrictEqual(quality.practices().map((item) => item.id), ['P-input', 'P-errors', 'P-timeout', 'P-idempotent', 'P-lists', 'P-settings', 'P-migrations', 'P-contract', 'P-glossary']);
  const isProtected = lib('diff').anyGlob(data.protectedDefaults);
  for (const file of ['.editorconfig', 'src/.editorconfig', 'Directory.Build.props', 'global.json', 'eslint.config.mjs', '.eslintrc.json', 'tsconfig.build.json', '.github/workflows/ci.yml', 'dev', 'dev.cmd', 'compose.override.yaml', 'tests/attack/guard.ts']) {
    assert.ok(isProtected(file), file);
  }
  for (const file of ['src/dev', 'src/app.ts', 'docs/global.json']) assert.ok(!isProtected(file), file);
  const raw = fs.readFileSync(path.join(ROOT, 'rules', 'quality.json'), 'utf8');
  assert.ok(!/\/Users\/|\/home\/|@[a-z0-9-]+\.(com|org)/i.test(raw));
});

test('quality: the coverage row of the approved design', () => {
  const made = feature({});
  try {
    assert.deepStrictEqual(quality.coverageRow(made.fresh()), { min: 90, reports: ['**/coverage.xml', '**/lcov.info'], include: quality.data().codeGlobs, exclude: [], mode: 'gate', reason: '', source: 'design' });
    made.repo.write('docs/feat/design.md', DESIGN.replace('| 90 |', '| 10 |'));
    assert.strictEqual(quality.coverageRow(made.fresh()).min, 90, 'only the approved copy counts');
  } finally {
    made.repo.cleanup();
  }
  const none = feature({ design: DESIGN.replace('| recipe | gate | 90 |', '| recipe | none (no test project) | - |') });
  try {
    const row = quality.coverageRow(none.fresh());
    assert.deepStrictEqual([row.mode, row.reason], ['none', 'no test project']);
  } finally {
    none.repo.cleanup();
  }
  const small = feature({ tier: 'S' });
  try {
    assert.deepStrictEqual([quality.coverageRow(small.fresh()).mode, quality.coverageRow(small.fresh()).source], ['report', 'default']);
  } finally {
    small.repo.cleanup();
  }
});

test('quality: doctor check quality-tools', () => {
  const check = require('../scripts/doctor/quality-tools');
  assert.strictEqual(check.name, 'quality-tools');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-tools-'));
  try {
    fs.writeFileSync(path.join(dir, 'gitleaks'), '');
    fs.writeFileSync(path.join(dir, 'tool.cmd'), '');
    assert.strictEqual(check.onPath('gitleaks', { PATH: dir }, 'linux'), true);
    assert.strictEqual(check.onPath('tool', { Path: `C:\\none;${dir}` }, 'win32'), true);
    assert.strictEqual(check.onPath('dotnet-stryker', { PATH: dir }, 'linux'), false);
    const warn = check.run({ env: { PATH: dir } });
    assert.strictEqual(warn.status, 'warn');
    assert.match(warn.line, /not found: stryker \(mutation tests\)\. The built-in checks still run/);
    assert.match(warn.fix, /not verified/);
    assert.ok(!warn.line.includes('gitleaks'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.deepStrictEqual(check.judge([{ id: 'a', use: 'x', present: true }]), { status: 'ok', line: 'optional quality tools: a', fix: '' });
  assert.notStrictEqual(check.run({ env: { PATH: '' } }).status, 'fail');
});

test('quality: the recipe name of a feature record', () => {
  const name = (extra) => quality.recipeName({ extra }, ROOT);
  assert.strictEqual(name({ recipe: 'ts-node-react', stack: ['dotnet'] }), 'ts-node-react', 'extra.recipe wins');
  assert.strictEqual(name({ stack: 'dotnet-sqlserver' }), 'dotnet-sqlserver', 'a name in extra.stack is used as it is');
  assert.strictEqual(name({ stack: ['dotnet', 'docker'] }), 'dotnet-sqlserver');
  assert.strictEqual(name({ stack: ['typescript', 'node', 'docker'] }), 'ts-node-react');
  assert.strictEqual(name({ stack: ['dotnet', 'typescript'] }), 'dotnet-sqlserver', 'the first tag that a recipe lists decides');
  assert.strictEqual(name({ stack: ['python', 'docker'] }), 'generic');
  assert.strictEqual(name({ stack: ['javascript'] }), 'generic', 'plain JS without package.json or TypeScript gets no TypeScript canary');
  assert.strictEqual(name({ stack: ['javascript', 'node'] }), 'ts-node-react');
  assert.strictEqual(name({ stack: ['javascript', 'typescript'] }), 'ts-node-react');
  assert.strictEqual(name({ stack: [] }), 'generic');
  assert.strictEqual(name({ recipe: '../rules', stack: 7 }), 'generic');
  assert.strictEqual(quality.recipeName(null, ROOT), 'generic');
  assert.strictEqual(quality.recipeName({ extra: { stack: ['dotnet'] } }, path.join(ROOT, 'no-such-root')), 'generic');
});

test('quality: each recipe lists its stack tags and its hot files as repo globs', () => {
  const seen = new Set();
  for (const name of ['dotnet-sqlserver', 'ts-node-react', 'generic']) {
    const recipe = quality.recipe(ROOT, name);
    assert.ok(Array.isArray(recipe.stackTags) && Array.isArray(recipe.hotFiles) && recipe.hotFiles.length > 0, name);
    for (const tag of recipe.stackTags) {
      assert.ok(!seen.has(tag), `${name}: the tag ${tag} is in two recipes`);
      seen.add(tag);
    }
    for (const glob of recipe.hotFiles) assert.ok(typeof glob === 'string' && glob !== '' && !glob.startsWith('/') && !glob.includes('\\') && !glob.split('/').includes('..'), `${name}: ${glob}`);
    assert.strictEqual(new Set(recipe.hotFiles).size, recipe.hotFiles.length, name);
  }
  assert.deepStrictEqual(quality.recipe(ROOT, 'generic').stackTags, []);
});
