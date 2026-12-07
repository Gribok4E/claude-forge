'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { makeRepo } = require('./helpers/repo');
const { isolateGit } = require('./helpers/store');

isolateGit();

const P = require('../scripts/lib/privacy');
const kinds = (text, options) => P.findPersonal(text, options).map((hit) => hit.kind);

const MAC = ['', 'Users', 'jsmith'].join('/');
const LINUX = ['', 'home', 'jsmith'].join('/');
const WIN = ['C:', 'Users', 'jsmith'].join('\\');
const WIN_JSON = ['C:', 'Users', 'jsmith'].join('\\\\');
const MAIL = ['john.smith', 'corp-mail.com'].join('@');
const NOREPLY = ['12345+login', 'users.noreply.github.com'].join('@');
const UUID = ['3f2b8c1e', '9a4d', '4e2b', '8f1a', '7c6d5e4f3a2b'].join('-');
const TEMP_MAC = ['', 'private', 'tmp', 'claude-501', 's', '1', 'x'].join('/');
const TEMP_VAR = ['', 'var', 'folders', 'l2', 'abcdefgh123', 'T', ''].join('/');
const MACHINE = [{ source: 'os user name', value: 'zaphod42x' }];

const repos = [];
test.after(() => {
  for (const repo of repos) repo.cleanup();
});

function repoWith(files) {
  const repo = makeRepo({ files });
  repos.push(repo);
  return repo;
}

test('home paths on three systems are found', () => {
  assert.deepStrictEqual(kinds('cd ' + MAC + '/Repos/x'), ['home-path']);
  assert.deepStrictEqual(kinds(LINUX + '/.config'), ['home-path']);
  assert.deepStrictEqual(kinds(WIN + '\\AppData'), ['home-path']);
  assert.deepStrictEqual(kinds('"' + WIN_JSON + '\\\\x"'), ['home-path']);
});

test('placeholders pass: generic users, the tilde form, variables', () => {
  const text = '~/Repos/claude-forge /Users/<name>/x /home/user/x C:\\Users\\USERNAME\\x /Users/$USER/x /home/${name}/x C:\\Users\\%USERNAME%\\x /home/runner/work';
  assert.deepStrictEqual(kinds(text), []);
});

test('temp paths of a machine are found', () => {
  assert.deepStrictEqual(kinds(TEMP_MAC + ' and ' + TEMP_VAR), ['machine-path', 'machine-path']);
});

test('real e-mail is found; example, invalid and the git remote form pass', () => {
  assert.deepStrictEqual(kinds('write to ' + MAIL), ['e-mail']);
  assert.deepStrictEqual(kinds('a@example.com b@x.example c@host.invalid d@unit.test git@github.com:owner/repo.git noreply@anthropic.com forge@forge actions/checkout@v4'), []);
  assert.deepStrictEqual(kinds(NOREPLY), ['e-mail']);
});

test('a UUID is found; the fixture pattern passes', () => {
  assert.deepStrictEqual(kinds('"session_id": "' + UUID + '"'), ['id']);
  assert.deepStrictEqual(kinds('"session_id": "' + UUID.toUpperCase() + '"'), ['id']);
  assert.deepStrictEqual(kinds('"session_id": "00000000-0000-4000-8000-000000000001"'), []);
});

test('machine values are found and never printed', () => {
  const hits = P.findPersonal('line one\r\nowner is Zaphod42x here', { machine: MACHINE });
  assert.deepStrictEqual(hits, [{ kind: 'this machine: os user name', line: 2 }]);
  assert.ok(!JSON.stringify(hits).toLowerCase().includes('zaphod42x'));
});

test('allowed literals are removed before the scan', () => {
  const options = { machine: [{ source: 'git user.name', value: 'Zaphod42x' }], allowLiterals: ['Zaphod42x/claude-forge'] };
  assert.deepStrictEqual(kinds('https://github.com/Zaphod42x/claude-forge', options), []);
  assert.deepStrictEqual(kinds('https://github.com/Zaphod42x/other', options), ['this machine: git user.name']);
});

test('a BOM and CRLF do not move the line numbers', () => {
  assert.deepStrictEqual(P.findPersonal('\uFEFFa\r\nb ' + MAIL + '\r\n'), [{ kind: 'e-mail', line: 2 }]);
});

test('machineValues gives sources; short and generic values are left out', () => {
  const env = { CLAUDE_CODE_USER_EMAIL: 'abc', CLAUDE_CODE_ACCOUNT_UUID: UUID, CLAUDE_CODE_ORGANIZATION_UUID: 'user' };
  const values = P.machineValues(env);
  for (const item of values) {
    assert.ok(item.source.length > 0);
    assert.ok(item.value.length >= 4);
  }
  const fromEnv = values.filter((item) => item.source.startsWith('env '));
  assert.deepStrictEqual(fromEnv, [{ source: 'env CLAUDE_CODE_ACCOUNT_UUID', value: UUID }]);
});

test('machineValues reads the git identity of the repo', () => {
  const repo = repoWith({ 'a.txt': 'a\n' });
  const sources = P.machineValues({}, { cwd: repo.top }).filter((item) => item.source.startsWith('git '));
  assert.deepStrictEqual(sources.map((item) => item.source), ['git user.name', 'git user.email']);
});

test('redact leaves no machine value, home path, e-mail or id', () => {
  const text = ['node: ' + MAC + '/bin/node', 'win: ' + WIN + '\\node.exe', 'mail ' + MAIL + ' id ' + UUID, 'host ZAPHOD42X', 'temp ' + TEMP_MAC, 'keep a@example.com and ~/x'].join('\n');
  const out = P.redact(text, MACHINE);
  assert.deepStrictEqual(P.findPersonal(out, { machine: MACHINE }), []);
  assert.ok(out.includes('node: ~/bin/node'));
  assert.ok(out.includes('win: ~\\node.exe'));
  assert.ok(out.includes('mail <e-mail> id <id>'));
  assert.ok(out.includes('host <redacted>'));
  assert.ok(out.includes('keep a@example.com and ~/x'));
  assert.ok(!out.toLowerCase().includes('jsmith'));
});

test('redact with one argument uses the values of this machine and never throws', () => {
  assert.strictEqual(P.redact('plain text'), 'plain text');
  assert.strictEqual(typeof P.redact(MAC), 'string');
});

test('scanRepo: hits carry file, line and kind, never the value; binary and ignored files are skipped', () => {
  const repo = repoWith({
    'README.md': 'ok\nmail ' + MAIL + '\n',
    'src/a.js': 'const p = "' + MAC + '/x";\n',
    'img.png': Buffer.from([0x89, 0x50, 0, 1, 2]),
    '.gitignore': 'secret.txt\n',
  });
  repo.write('secret.txt', MAIL + '\n');
  repo.write('new.txt', 'id ' + UUID + '\n');
  const result = P.scanRepo(repo.top, { machine: [] });
  assert.deepStrictEqual(result.hits, [
    { file: 'README.md', line: 2, kind: 'e-mail' },
    { file: 'new.txt', line: 1, kind: 'id' },
    { file: 'src/a.js', line: 1, kind: 'home-path' },
  ]);
  assert.strictEqual(result.files, 4);
  assert.ok(!JSON.stringify(result).includes('jsmith'));
});

test('scanRepo: a file that is not committed yet is read too', () => {
  const repo = repoWith({ 'a.txt': 'a\n' });
  repo.write('draft.md', MAIL + '\n');
  assert.deepStrictEqual(P.scanRepo(repo.top, { machine: [] }).hits, [{ file: 'draft.md', line: 1, kind: 'e-mail' }]);
});

test('scanRepo: test data is accepted by file and kind; a value of this machine is a hit in every file', () => {
  const repo = repoWith({ 'tests/fixtures/run.trx': 'id ' + UUID + ' by zaphod42x\n', 'tests/a.test.js': '// ' + MAC + '\n' });
  const allowFiles = [{ file: 'tests/fixtures/', kinds: ['id'] }, { file: 'tests/a.test.js', kinds: ['home-path'] }];
  assert.deepStrictEqual(P.scanRepo(repo.top, { machine: MACHINE, allowFiles }).hits, [{ file: 'tests/fixtures/run.trx', line: 1, kind: 'this machine: os user name' }]);
  assert.strictEqual(P.scanRepo(repo.top, { machine: [], allowFiles: [] }).hits.length, 2);
});

test('scanRepo: a file named like a personal file is listed, but not under tests/fixtures or guides', () => {
  const repo = repoWith({ 'lessons.md': 'x\n', 'plugins/forge/metrics.jsonl': '{}\n', 'plugins/forge/guides/lessons.md': 'x\n', 'plugins/forge/tests/fixtures/08/taste.md': 'x\n' });
  assert.deepStrictEqual(P.scanRepo(repo.top, { machine: [] }).personalNames, ['lessons.md', 'plugins/forge/metrics.jsonl']);
});

test('scanRepo throws EPRIVACY_GIT outside a git repository', () => {
  const repo = repoWith({ 'a.txt': 'a\n' });
  assert.throws(() => P.scanRepo(repo.root + '-missing', { machine: [] }), { code: 'EPRIVACY_GIT' });
});
