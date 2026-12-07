'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PLUGIN = path.resolve(__dirname, '..');
const COPIED = ['scripts', 'rules', 'bin', '.claude-plugin'];
const TEST_FILES = ['targets', 'version-rule', 'privacy', 'pathcheck'];
const WORKERS = 4;
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge sabotage11 ')));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const TARGETS = 'scripts/lib/targets.js';
const VERSION = 'scripts/lib/version-rule.js';
const PRIVACY = 'scripts/lib/privacy.js';
const PATHCHECK = 'scripts/lib/pathcheck.js';

/** One case: break one rule in a copy of the plugin; the named test must then fail. [name, file, test file, test name pattern, from, to] */
const CASES = [
  ['private-ip-local', TARGETS, 'targets', 'private and link-local addresses are not local',
    "if (isPrivateIp(h)) return ['not-local', 'private-ip'];", "if (isPrivateIp(h)) return ['local', 'private-ip'];"],
  ['json-line-comment-kept', TARGETS, 'targets', 'JSON with comments and a trailing comma',
    "if (c === '/' && d === '/') {", "if (c === '/' && d === '/' && false) {"],
  ['json-block-comment-kept', TARGETS, 'targets', 'JSON with comments and a trailing comma',
    "if (c === '/' && d === '*') {", "if (c === '/' && d === '*' && false) {"],
  ['json-trailing-comma-kept', TARGETS, 'targets', 'JSON with comments and a trailing comma',
    "return out.replace(/,(\\s*[}\\]])/g, '$1');", 'return out;'],
  ['broken-pin-ignored', TARGETS, 'targets', 'a launch profile that selects Production',
    "counted: t.layer === 'run' || pinBroken", "counted: t.layer === 'run'"],
  ['shadow-some', TARGETS, 'targets', 'shadowed value: counted when one',
    'has: (key) => sets.every((set) => set.has(key))', 'has: (key) => sets.some((set) => set.has(key))'],
  ['attack-allowed', TARGETS, 'targets', 'never attack',
    "if (kind === 'attack') return answer(false,", "if (kind === 'no kind') return answer(false,"],
  ['not-raised-never', VERSION, 'version-rule', 'committed change without a raise',
    'if (changed && order === 0) {', 'if (changed && order === 0 && false) {'],
  ['untracked-ignored', VERSION, 'version-rule', 'new untracked plugin file',
    'const changed = differs || untracked;', 'const changed = differs;'],
  ['tags-as-text', VERSION, 'version-rule', '0.10.0 > 0.9.0',
    '.sort((a, b) => cmp(a.v, b.v))', '.sort((a, b) => (a.tag < b.tag ? -1 : 1))'],
  ['shallow-check-off', VERSION, 'version-rule', 'shallow clone',
    "=== 'true') {", "=== 'no value') {"],
  ['mail-hits-dropped', PRIVACY, 'privacy', 'real e-mail is found',
    "if (!isAllowedMail(found)) hit('e-mail');", "if (!isAllowedMail(found) && false) hit('e-mail');"],
  ['uuid-check-off', PRIVACY, 'privacy', 'a UUID is found',
    "if (!FIXTURE_UUID.test(found[0])) hit('id');", "if (!FIXTURE_UUID.test(found[0]) && false) hit('id');"],
  ['windows-home-removed', PRIVACY, 'privacy', 'home paths on three systems',
    '|[A-Za-z]:[\\\\\\\\/]{1,2}Users[\\\\\\\\/]{1,2})(', ')('],
  ['own-bin-not-excluded', PATHCHECK, 'pathcheck', 'own bin is not a hit',
    'if (key === own || seen.has(key)) continue;', 'if (seen.has(key)) continue;'],
];

function copyPlugin(to) {
  for (const dir of COPIED) fs.cpSync(path.join(PLUGIN, dir), path.join(to, dir), { recursive: true });
  fs.cpSync(path.join(PLUGIN, 'tests', 'helpers'), path.join(to, 'tests', 'helpers'), { recursive: true });
  fs.cpSync(path.join(PLUGIN, 'tests', 'fixtures', '11-sharing'), path.join(to, 'tests', 'fixtures', '11-sharing'), { recursive: true });
  for (const name of TEST_FILES) fs.copyFileSync(path.join(PLUGIN, 'tests', name + '.test.js'), path.join(to, 'tests', name + '.test.js'));
}

function runTest(dir, testName, pattern) {
  const env = Object.assign({}, process.env);
  delete env.NODE_TEST_CONTEXT;
  delete env.FORGE_TARGETS_LIB;
  const args = ['--test'];
  if (pattern) args.push('--test-name-pattern', pattern);
  args.push(path.join(dir, 'tests', testName + '.test.js'));
  return new Promise((resolve) => {
    let text = '';
    const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    child.stdout.on('data', (chunk) => {
      text = (text + chunk.toString('utf8')).slice(-4000);
    });
    child.on('error', () => resolve({ code: null, ran: 0 }));
    child.on('close', (code) => {
      const found = /^(?:#|ℹ)\s+pass\s+(\d+)\s*$/m.exec(text);
      const failed = /^(?:#|ℹ)\s+fail\s+(\d+)\s*$/m.exec(text);
      resolve({ code, ran: (found ? Number(found[1]) : 0) + (failed ? Number(failed[1]) : 0) });
    });
  });
}

function problemOf(item, result) {
  if (result.code === null) return 'the test process did not start';
  if (result.ran === 0) return `no test of ${item[2]} has a name with "${item[3]}"`;
  return result.code === 0 ? `the test "${item[3]}" still passes` : null;
}

async function runCase(item, index) {
  const [name, file] = item;
  const dir = path.join(root, 'case ' + index);
  copyPlugin(dir);
  const target = path.join(dir, ...file.split('/'));
  const text = fs.readFileSync(target, 'utf8');
  if (!text.includes(item[4])) return { name, problem: 'the code to break was not found in ' + file };
  fs.writeFileSync(target, text.replace(item[4], () => item[5]));
  const result = await runTest(dir, item[2], item[3]);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  return { name, problem: problemOf(item, result) };
}

test('sabotage: each broken rule of area 11 makes its named test fail', async () => {
  const results = [];
  let next = 0;
  async function worker() {
    while (next < CASES.length) {
      const index = next;
      next += 1;
      results[index] = await runCase(CASES[index], index);
    }
  }
  await Promise.all(Array.from({ length: WORKERS }, worker));
  assert.deepStrictEqual(results.filter((item) => item.problem).map((item) => `${item.name}: ${item.problem}`), []);
  assert.strictEqual(results.length, CASES.length);
});

test('sabotage: the named tests pass on a copy that is not broken', async () => {
  const dir = path.join(root, 'clean copy');
  copyPlugin(dir);
  const seen = new Set();
  for (const item of CASES) {
    const key = item[2] + '\n' + item[3];
    if (seen.has(key)) continue;
    seen.add(key);
    const result = await runTest(dir, item[2], item[3]);
    assert.deepStrictEqual({ test: item[3], code: result.code, ran: result.ran > 0 }, { test: item[3], code: 0, ran: true });
  }
});

test('sabotage: a case whose code is not found is reported, not passed', async () => {
  const result = await runCase(['gone', PATHCHECK, 'pathcheck', 'own bin', 'this text is in no file', ''], 99);
  assert.match(result.problem, /was not found/);
});

test('sabotage: the table covers the four libraries', () => {
  assert.deepStrictEqual([...new Set(CASES.map((item) => item[1]))].sort(), [PATHCHECK, PRIVACY, TARGETS, VERSION].sort());
  assert.ok(CASES.length >= 13);
});
