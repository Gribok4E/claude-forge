'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { lib } = require('./fixtures/09b/g2-helper');
const { makeRepo } = require('./helpers/repo');
const { isolateGit } = require('./helpers/store');

const conventions = lib('conventions');

function tool(map, check, name) {
  return map.tools.find((item) => item.check === check && (!name || item.tool === name));
}

test('conventions: the rule order', () => {
  assert.deepStrictEqual(conventions.RULE_ORDER, ['repo-config-and-ci', 'repo-written-rules', 'user-claude-md', 'neighbour-code', 'forge-recipe']);
});

test('conventions: a .NET repo', () => {
  isolateGit();
  const repo = makeRepo({ files: {
    '.editorconfig': 'root = true\n',
    '.globalconfig': 'is_global = true\n',
    'global.json': '{"sdk":{"version":"8.0.100"}}\n',
    'Directory.Build.props': '<Project>\r\n  <PropertyGroup>\r\n    <TreatWarningsAsErrors>true</TreatWarningsAsErrors>\r\n  </PropertyGroup>\r\n</Project>\r\n',
    'stryker-config.json': '{}\n',
    '.gitleaks.toml': 'title = "x"\n',
    '.github/workflows/ci.yml': 'jobs:\r\n  build:\r\n    steps:\r\n      - run: dotnet build -warnaserror\r\n      - name: test\r\n        run: dotnet test\r\n      - run: |\r\n          echo many\r\n',
    'azure-pipelines.yml': 'steps:\n  - script: dotnet test\n',
  } });
  try {
    const map = conventions.detect(repo.top);
    assert.deepStrictEqual(tool(map, 'format'), { check: 'format', tool: 'dotnet format', config: '.editorconfig', command: 'dotnet format --verify-no-changes', source: '.editorconfig' });
    assert.strictEqual(tool(map, 'build-warnings').config, 'Directory.Build.props');
    assert.strictEqual(tool(map, 'lint').config, '.globalconfig');
    assert.strictEqual(tool(map, 'mutation').tool, 'stryker');
    assert.strictEqual(tool(map, 'secrets').tool, 'gitleaks');
    assert.deepStrictEqual(map.ci, [{ file: '.github/workflows/ci.yml', lines: ['dotnet build -warnaserror', 'dotnet test'] }, { file: 'azure-pipelines.yml', lines: ['dotnet test'] }]);
    assert.ok(map.notes.some((note) => /global\.json pins the \.NET SDK/.test(note)));
    assert.deepStrictEqual(map.commitFormat, { id: 'none', reason: 'fewer than 20 commits' });
  } finally {
    repo.cleanup();
  }
});

test('conventions: a Node repo, and no repo code runs', () => {
  isolateGit();
  const repo = makeRepo({ files: {
    'package.json': JSON.stringify({ scripts: { lint: 'eslint .', test: 'node -e "require(\'fs\').writeFileSync(\'ran.txt\',\'x\')"', 'format:check': 'prettier --check .', typecheck: 'tsc --noEmit' } }),
    'eslint.config.mjs': 'require("fs").writeFileSync("ran.txt", "x");\n',
    '.prettierrc.json': '{}\n',
    'tsconfig.json': '{}\n',
    '.husky/pre-commit': 'npm test\n',
  } });
  try {
    for (let i = 0; i < 25; i += 1) repo.git(['commit', '-q', '--allow-empty', '-m', `ABC-${i}: step`]);
    const map = conventions.detect(repo.top);
    assert.deepStrictEqual([tool(map, 'lint').tool, tool(map, 'lint').command, tool(map, 'lint').source], ['eslint', 'npm run lint', 'eslint.config.mjs']);
    assert.strictEqual(tool(map, 'format').command, 'npm run format:check');
    assert.strictEqual(tool(map, 'build-warnings').command, 'npm run typecheck');
    assert.strictEqual(tool(map, 'unit-tests').command, 'npm test');
    assert.strictEqual(map.commitFormat.id, 'ticket-prefix');
    assert.ok(map.notes.some((note) => /\.husky/.test(note)) && map.notes.includes('no CI file found'));
    assert.strictEqual(fs.existsSync(path.join(repo.top, 'ran.txt')), false);
  } finally {
    repo.cleanup();
  }
});

test('conventions: an empty repo and a broken package.json', () => {
  isolateGit();
  const repo = makeRepo({ files: { 'package.json': '{ not json' } });
  try {
    const map = conventions.detect(repo.top);
    assert.deepStrictEqual(map.tools, []);
    assert.deepStrictEqual(map.ci, []);
  } finally {
    repo.cleanup();
  }
  assert.strictEqual(conventions.followsFormat('conventional', 'fix(api): x'), true);
  assert.strictEqual(conventions.followsFormat('conventional', 'did x'), false);
  assert.strictEqual(conventions.followsFormat('conventional', 'Merge branch a'), true);
  assert.strictEqual(conventions.followsFormat('none', 'did x'), true);
});
