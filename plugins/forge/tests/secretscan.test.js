'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { isolateGit } = require('./helpers/store');
const secretscan = require('../scripts/lib/secretscan');

isolateGit();

const SAMPLES = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', '02', 'secret-samples.json'), 'utf8'));
const DANGER = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'rules', 'danger.json'), 'utf8'));
const IDS = [
  'private-key', 'aws-key-id', 'github-token', 'slack-token', 'azure-key', 'stripe-live-key', 'google-api-key', 'anthropic-key',
  'npm-token', 'jwt', 'connection-password', 'bearer-token', 'secret-assignment', 'url-credentials',
];
const lineOf = (sample) => sample.parts.join('');
const valueOf = (sample) => sample.value.join('');
const FIRST = SAMPLES.hits.find((sample) => sample.rule === 'connection-password');

function diffOf(file, lines, start) {
  const head = [`diff --git a/${file} b/${file}`, 'index 1111111..2222222 100644', `--- a/${file}`, `+++ b/${file}`, `@@ -${start - 1},0 +${start},${lines.length} @@`];
  return head.concat(lines.map((line) => '+' + line)).join('\n') + '\n';
}

function withRepo(fn, files) {
  const repo = makeRepo({ files: files || { 'src/app.cs': 'class App {}\n', 'appsettings.json': '{\n  "a": 1\n}\n' } });
  try {
    return fn(repo);
  } finally {
    repo.cleanup();
  }
}

function noValue(output) {
  const text = JSON.stringify(output);
  for (const sample of SAMPLES.hits) {
    if (sample.value.length > 0) assert.ok(!text.includes(valueOf(sample)), 'a value is in the output: ' + sample.rule);
  }
}

test('RULES: the ids of danger.json plus env-file', () => {
  assert.deepStrictEqual(DANGER.secrets.map((item) => item.id), IDS);
  assert.deepStrictEqual(secretscan.RULES, IDS.concat(['env-file']).map((id) => ({ id })));
  assert.strictEqual(secretscan.ALLOW_MARKER, 'forge:allow-secret');
});

test('every pattern hits its sample, and the fixture has a sample for every pattern', () => {
  assert.deepStrictEqual([...new Set(SAMPLES.hits.map((sample) => sample.rule))].sort(), IDS.slice().sort());
  for (const sample of SAMPLES.hits) {
    const found = secretscan.scanText('first line\n' + lineOf(sample) + '\nlast line');
    assert.deepStrictEqual(found, [{ line: 2, rule: sample.rule }], sample.rule);
    noValue(found);
  }
});

test('placeholders and plain code are no hit', () => {
  for (const line of SAMPLES.clean) assert.deepStrictEqual(secretscan.scanText(line), [], line);
  assert.deepStrictEqual(secretscan.scanText(SAMPLES.clean.join('\r\n')), []);
  assert.strictEqual(secretscan.isPlaceholder('ChangeMe'), true);
  assert.strictEqual(secretscan.isPlaceholder('Fq7tLm2x9'), false);
});

test('a placeholder first and a real value later on the same line is a hit', () => {
  const line = 'Server=a;Password=changeme; Server=b;' + lineOf(FIRST).split(';').pop();
  assert.deepStrictEqual(secretscan.scanText(line), [{ line: 1, rule: 'connection-password' }]);
});

test('scanDiff: added lines only, with file and line; removed and context lines are not read', () => {
  const secret = lineOf(FIRST);
  const diff = [
    'diff --git a/src/appsettings.json b/src/appsettings.json',
    'index 1111111..2222222 100644',
    '--- a/src/appsettings.json',
    '+++ b/src/appsettings.json',
    '@@ -3,1 +3,0 @@',
    '-' + secret,
    '@@ -10,0 +11,3 @@ class X',
    '+ok line',
    '+' + secret,
    '+++ b/not-a-header ' + secret,
    '\\ No newline at end of file',
    'diff --git a/my file.txt b/my file.txt',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/my file.txt\t',
    '@@ -0,0 +1,2 @@',
    '+plain\r',
    '+' + secret + '\r',
    '',
  ].join('\n');
  const found = secretscan.scanDiff(diff);
  assert.deepStrictEqual(found, {
    hits: [
      { file: 'src/appsettings.json', line: 12, rule: 'connection-password' },
      { file: 'src/appsettings.json', line: 13, rule: 'connection-password' },
      { file: 'my file.txt', line: 2, rule: 'connection-password' },
    ],
    allowed: [],
  });
  noValue(found);
  assert.deepStrictEqual(secretscan.scanDiff(''), { hits: [], allowed: [] });
});

test('scanDiff: the allow marker moves a hit to allowed; own patterns can be given', () => {
  const secret = lineOf(FIRST);
  const found = secretscan.scanDiff(diffOf('a.config', [secret + ' <!-- forge:allow-secret -->', secret], 5));
  assert.deepStrictEqual(found.allowed, [{ file: 'a.config', line: 5, rule: 'connection-password' }]);
  assert.deepStrictEqual(found.hits, [{ file: 'a.config', line: 6, rule: 'connection-password' }]);
  const own = secretscan.scanDiff(diffOf('a.txt', ['zebra-1234', secret], 1), [{ id: 'zebra', re: '(?i)ZEBRA-\\d+' }]);
  assert.deepStrictEqual(own.hits, [{ file: 'a.txt', line: 1, rule: 'zebra' }]);
  assert.throws(() => secretscan.compile([{ id: 'bad', re: '(' }]), { code: 'ERULES' });
});

test('scanPaths: env files by path', () => {
  assert.deepStrictEqual(secretscan.scanPaths(SAMPLES.env.red), SAMPLES.env.red.map((file) => ({ file, line: 0, rule: 'env-file' })));
  assert.deepStrictEqual(secretscan.scanPaths(SAMPLES.env.ok), []);
  assert.deepStrictEqual(secretscan.scanPaths(null), []);
});

test('time: 20,000 lines under 1 s; a 4 MB line is cut', () => {
  const lines = [];
  for (let i = 0; i < 20000; i += 1) lines.push(`    var item${i} = service.Load(request.Id, cancellationToken); // ${'x'.repeat(140)}`);
  const started = Date.now();
  assert.deepStrictEqual(secretscan.scanText(lines.join('\n')), []);
  const long = 'a'.repeat(4 * 1024 * 1024) + ' ' + lineOf(FIRST);
  assert.deepStrictEqual(secretscan.scanText(long), []);
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
});

test('scanStaged: a staged secret is found with file and line; unstaged changes are not read', () => {
  withRepo((repo) => {
    assert.deepStrictEqual(secretscan.scanStaged(repo.top), { ok: true, hits: [], allowed: [], files: [], tooLarge: false });
    repo.write('appsettings.json', '{\r\n  "a": 1,\r\n  "Db": "' + lineOf(FIRST) + '"\r\n}\r\n');
    repo.write('src/app.cs', 'class App { /* ' + lineOf(SAMPLES.hits[2]) + ' */ }\n');
    repo.write('docs/new file.md', 'text\n');
    repo.git(['add', 'appsettings.json', 'docs/new file.md']);
    const found = secretscan.scanStaged(repo.top);
    assert.deepStrictEqual(found, {
      ok: true, hits: [{ file: 'appsettings.json', line: 3, rule: 'connection-password' }], allowed: [],
      files: ['appsettings.json', 'docs/new file.md'], tooLarge: false,
    });
    noValue(found);
    noValue(secretscan.denyText(found));
  });
});

test('scanStaged: all and paths add the tracked changes that are not staged; a staged .env is a hit', () => {
  withRepo((repo) => {
    repo.write('src/app.cs', 'class App { /* ' + lineOf(SAMPLES.hits[2]) + ' */ }\n');
    repo.write('appsettings.json', '{ "k": "' + lineOf(FIRST) + '" }\n');
    repo.write('.env', 'A=1\n');
    repo.write('.env.example', 'A=<value>\n');
    repo.git(['add', '.env', '.env.example']);
    assert.deepStrictEqual(secretscan.scanStaged(repo.top).hits, [{ file: '.env', line: 0, rule: 'env-file' }]);
    const all = secretscan.scanStaged(repo.top, { all: true });
    assert.deepStrictEqual(all.hits.map((hit) => `${hit.file}:${hit.rule}`).sort(), ['.env:env-file', 'appsettings.json:connection-password', 'src/app.cs:aws-key-id']);
    assert.deepStrictEqual(all.files.slice().sort(), ['.env', '.env.example', 'appsettings.json', 'src/app.cs']);
    const some = secretscan.scanStaged(repo.top, { paths: ['src/app.cs'] });
    assert.deepStrictEqual(some.hits.map((hit) => `${hit.file}:${hit.rule}`).sort(), ['.env:env-file', 'src/app.cs:aws-key-id']);
  });
});

test('scanStaged: works before the first commit', () => {
  const repo = makeRepo();
  try {
    repo.write('a.txt', lineOf(FIRST) + '\n');
    repo.git(['add', 'a.txt']);
    assert.deepStrictEqual(secretscan.scanStaged(repo.top).hits, [{ file: 'a.txt', line: 1, rule: 'connection-password' }]);
  } finally {
    repo.cleanup();
  }
});

test('scanStaged: never throws; a git error gives ok false; a large diff gives tooLarge', () => {
  withRepo((repo) => {
    const missing = secretscan.scanStaged(path.join(repo.root, 'no such folder'));
    assert.deepStrictEqual([missing.ok, missing.tooLarge, missing.hits.length, typeof missing.error], [false, false, 0, 'string']);
    const plain = secretscan.scanStaged(repo.root);
    assert.strictEqual(plain.ok, false);
    const bad = secretscan.scanStaged(repo.top, { patterns: [{ id: 'bad', re: '(' }] });
    assert.deepStrictEqual([bad.ok, /bad secret pattern/.test(bad.error)], [false, true]);
    repo.write('big.txt', ('line of text\n').repeat(4000) + lineOf(FIRST) + '\n');
    repo.git(['add', 'big.txt']);
    const big = secretscan.scanStaged(repo.top, { maxBytes: 20000 });
    assert.deepStrictEqual([big.ok, big.tooLarge, big.hits.length], [false, true, 0]);
    assert.strictEqual(secretscan.scanStaged(repo.top).hits.length, 1);
  });
});

test('scanHistory: commits of a range; a bad range is an error result', () => {
  withRepo((repo) => {
    const base = repo.git(['rev-parse', 'HEAD']);
    repo.write('conf/db.txt', 'one\n' + lineOf(FIRST) + '\n');
    repo.commit('add config');
    repo.write('conf/db.txt', 'one\nPassword={{db}}\n');
    repo.commit('fix config');
    const found = secretscan.scanHistory(repo.top, base);
    assert.deepStrictEqual([found.ok, found.hits], [true, [{ file: 'conf/db.txt', line: 2, rule: 'connection-password' }]]);
    assert.deepStrictEqual(found.files, ['conf/db.txt']);
    noValue(found);
    assert.deepStrictEqual(secretscan.scanHistory(repo.top, 'HEAD', 'HEAD').hits, []);
    for (const from of ['--output=x', '', 'a b', null]) assert.strictEqual(secretscan.scanHistory(repo.top, from).ok, false, String(from));
    assert.strictEqual(secretscan.scanHistory(repo.top, 'nosuchref').ok, false);
  });
});

test('denyText: S-SECRET with at most 5 places and no value', () => {
  const one = secretscan.denyText({ hits: [{ file: 'src/appsettings.json', line: 12, rule: 'private-key' }, { file: '.env', line: 0, rule: 'env-file' }] });
  assert.strictEqual(one, 'forge: commit blocked. Possible secret in the staged changes: src/appsettings.json:12 (private-key), .env (env-file). Values are not shown. Replace the value by a name (variable, user-secret, {{token}}), stage again, commit again. False positive: stop and tell the user. Do not use --no-verify or another way.');
  const many = secretscan.denyText({ hits: Array.from({ length: 8 }, (item, i) => ({ file: `f${i}.txt`, line: i + 1, rule: 'jwt' })) });
  assert.ok(many.includes('f4.txt:5 (jwt), and 3 more.'));
  assert.ok(!many.includes('f5.txt'));
});
