'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { isolateGit } = require('./helpers/store');
const manifest = require('../scripts/lib/manifest');

isolateGit();

function withRepo(files, fn) {
  const repo = makeRepo({ files });
  try {
    return fn(repo);
  } finally {
    repo.cleanup();
  }
}

test('isManifest: the names of the list, at most 4 segments deep', () => {
  for (const name of ['Shop.sln', 'a.slnx', 'src/Api/Api.csproj', 'x/y.fsproj', 'global.json', 'Directory.Build.props',
    'Directory.Packages.props', 'web/package.json', 'pnpm-workspace.yaml', 'tsconfig.json', 'compose.yml', 'compose.dev.yaml',
    'docker-compose.yml', 'docker-compose.override.yaml', 'Makefile', 'dev', 'dev.cmd', 'pyproject.toml', 'go.mod', 'Cargo.toml',
    'a/b/c/package.json']) {
    assert.strictEqual(manifest.isManifest(name), true, name);
  }
  for (const name of ['package-lock.json', 'pnpm-lock.yaml', 'src/app.js', 'README.md', 'a/b/c/d/package.json', 'makefile',
    'mycompose.yml', 'tsconfig.base.json', 'x.csproj.user']) {
    assert.strictEqual(manifest.isManifest(name), false, name);
  }
});

test('compute: lists only tracked manifest files, sorted', () => {
  withRepo({ 'package.json': '{}\n', 'src/app.js': 'x\n', 'web/tsconfig.json': '{}\n', 'package-lock.json': '{}\n' }, (repo) => {
    repo.write('api/go.mod', 'module x\n');
    const found = manifest.compute(repo.top);
    assert.deepStrictEqual(found.files, ['package.json', 'web/tsconfig.json']);
    assert.match(found.hash, /^sha256:[0-9a-f]{64}$/);
  });
});

test('compute: the hash changes on an edit, a new file and a removed file; not on a code edit', () => {
  withRepo({ 'package.json': '{}\n', 'src/app.js': 'x\n' }, (repo) => {
    const first = manifest.compute(repo.top).hash;
    repo.write('src/app.js', 'y\n');
    assert.strictEqual(manifest.compute(repo.top).hash, first);
    repo.write('package.json', '{"name":"a"}\n');
    const edited = manifest.compute(repo.top).hash;
    assert.notStrictEqual(edited, first);
    repo.write('tsconfig.json', '{}\n');
    repo.git(['add', 'tsconfig.json']);
    const added = manifest.compute(repo.top).hash;
    assert.notStrictEqual(added, edited);
    fs.rmSync(path.join(repo.top, 'tsconfig.json'));
    assert.notStrictEqual(manifest.compute(repo.top).hash, added);
  });
});

test('compute: CRLF, LF and a BOM give one hash', () => {
  withRepo({ 'package.json': '{\n"a": 1\n}\n' }, (repo) => {
    const lf = manifest.compute(repo.top).hash;
    repo.write('package.json', '\ufeff{\r\n"a": 1\r\n}\r\n');
    assert.strictEqual(manifest.compute(repo.top).hash, lf);
  });
});

test('compute: a folder that is not a repository throws EGIT; a folder that does not exist has no files', () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'forge-manifest-'));
  try {
    assert.throws(() => manifest.compute(dir), (err) => err.code === 'EGIT');
    const none = manifest.compute(path.join(dir, 'not here'));
    assert.deepStrictEqual(none.files, []);
    assert.match(none.hash, /^sha256:[0-9a-f]{64}$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
