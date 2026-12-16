'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PLUGIN = path.resolve(__dirname, '..');
const COPIED = ['scripts', 'rules', 'templates', '.claude-plugin'];
const WORKERS = 4;
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge sabotage 04 ')));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

/** One case: break one rule in a copy of the plugin; the named test must then fail. [name, file, test file, test name pattern, from, to] */
const CASES = [
  ['hash-of-whole-file', 'scripts/lib/plandoc.js', 'plandoc', 'card edit below the marker', 'return hash.partHash(text, MARKER).hash;', 'return hash.docHash(text);'],
  ['last-marker-wins', 'scripts/lib/plandoc.js', 'plandoc', 'moved marker', 'markerLine: hits[0] + 1,', 'markerLine: hits[hits.length - 1] + 1,'],
  ['no-crlf-normalisation', 'scripts/lib/plandoc.js', 'plandoc', 'contractHash equals hash.partHash',
    "return hash.normalize(typeof text === 'string' ? text : '').split('\\n');", "return (typeof text === 'string' ? text : '').split('\\n');"],
  ['range-not-expanded', 'scripts/lib/docdelta.js', 'plandoc', 'ID range is expanded', 'if (range && Number(range[3])', 'if (false && Number(range[3])'],
  ['range-not-expanded-delta', 'scripts/lib/docdelta.js', 'docdelta', 'ranges in a first cell', 'if (range && Number(range[3])', 'if (false && Number(range[3])'],
  ['quotes-ignored', 'scripts/lib/plandoc.js', 'plandoc', 'commandProblem', '.test(parsed.bare)) return', '.test(String(line))) return'],
  ['shell-operators-allowed', 'scripts/lib/plandoc.js', 'plandoc', 'parseVerify errors', "return 'shell operator outside quotes';", 'return null;'],
  ['double-coverage-allowed', 'scripts/lib/plandoc.js', 'plandoc', 'coverage: complete map', "else if (map[id]) add('P4',", "else if (false) add('P4',"],
  ['missing-ac-allowed', 'scripts/lib/plandoc.js', 'plandoc', 'P3 verify block and P4', "if (!map[id]) add(prefixOf(id) === 'AC'", "if (false) add(prefixOf(id) === 'AC'"],
  ['tests-pass-is-a-demo', 'scripts/lib/plandoc.js', 'plandoc', 'P6, P7 and P8', '.test(milestone.demo.text)) return', '.test(milestone.demo.text) && false) return'],
  ['tables-counted-as-prose', 'scripts/lib/specdoc.js', 'plandoc', 'P1 marker count and P2', "if (fence || trimmed === '' || trimmed.startsWith('|') || isComment(trimmed) || STRUCTURE_LINE.test(trimmed)) continue;",
    "if (fence || trimmed === '' || isComment(trimmed) || STRUCTURE_LINE.test(trimmed)) continue;"],
  ['secret-env-allowed', 'scripts/lib/plandoc.js', 'plandoc', 'secret-like env name', "if (SECRET_NAME.test(m[1]) && !m[2].startsWith('LOCALSECRET')) return", 'if (false) return'],
  ['stub-allowed-in-m1', 'scripts/lib/plandoc.js', 'plandoc', 'P12 full cards', "const problems = first ? cardProblems(item) : valueProblems(item);", 'const problems = valueProblems(item);'],
  ['stub-with-wrong-value-allowed', 'scripts/lib/plandoc.js', 'plandoc', 'P12 full cards', "const problems = first ? cardProblems(item) : valueProblems(item);", 'const problems = first ? cardProblems(item) : [];'],
  ['size-accepted-by-forge', 'scripts/lib/decisions.js', 'plandoc', 'P9 size', "return Boolean(row) && row.state === 'decided' && row.picked !== 'default';", "return Boolean(row) && row.state === 'decided';"],
  ['size-accepted-without-record', 'scripts/lib/decisions.js', 'plandoc', 'P9 size', 'if (!row || isRecorded(ctx, row)) return null;', 'return null;'],
  ['destructive-without-record', 'scripts/lib/designdoc.js', 'designdoc', 'D8 a destructive change', "else if (row.kind === 'destructive' && unrecorded(row.d)) add", 'else if (false) add'],
  ['approved-reads-working-file', 'scripts/lib/plandoc.js', 'plandoc', 'loadContract', "const text = approved ? require('./approved').text(ctx, gate, rel) :", "const text = approved && false ? require('./approved').text(ctx, gate, rel) :"],
  ['baseline-accepts-zero-tests', 'scripts/lib/baseline.js', 'baseline-lib', 'zero tests is red', "if (total === 0) return 'no tests ran';", ''],
  ['baseline-mutating-ok', 'scripts/lib/baseline.js', 'baseline-lib', 'zero tests is red', "return 'command changes tracked files: use its check form';", 'return null;'],
  ['is-fresh-always-ok', 'scripts/lib/baseline.js', 'baseline-lib', 'isFresh needs a record', "if (!record) return { ok: false, reason: 'no baseline is recorded' };", 'if (ctx) return { ok: true, reason: null };'],
  ['flaky-ignored', 'scripts/lib/baseline.js', 'baseline-lib', 'is flaky, not failed', 'const flaky = runs.length > 1 ? flakyOf(runs[0], last) : [];', 'const flaky = [];'],
  ['baseline-skips-targets-check', 'scripts/commands/baseline.js', 'baseline', 'refuses before targets', 'if (!guard.ok) throw', 'if (false) throw'],
  ['baseline-one-run-only', 'scripts/lib/baseline-worker.js', 'baseline', 'runs twice', 'const RUNS = 2;', 'const RUNS = 1;'],
  ['d4-ignores-always-ask', 'scripts/lib/designdoc.js', 'designdoc', 'D4 a forge-decided topic', 'else if (entry.topic && alwaysAsk.includes(entry.topic)) add', 'else if (false) add'],
  ['d3-forge-decided-is-answered', 'scripts/lib/designdoc.js', 'designdoc', 'D3 a costly decision', "answered: item.state === 'decided' && !forge,", "answered: item.state === 'decided',"],
  ['d6-here-not-compared', 'scripts/lib/designdoc.js', 'designdoc', 'D6 tools list', 'else if (now && !now.unchecked && now.here !== row.here) {', 'else if (false) {'],
  ['d8-destructive-without-d', 'scripts/lib/designdoc.js', 'designdoc', 'D8 a destructive change', "if (row.kind === 'destructive' && !(entry && entry.answered)) add", 'if (false) add'],
  ['lower-tier-allowed', 'scripts/lib/tiercheck.js', 'tiercheck', 'move refuses a lower tier', 'if (RANK[target] < RANK[from]) return { ok: false, msg: LOWER };', ''],
  ['small-with-13-ac', 'scripts/lib/tiercheck.js', 'tiercheck', '13 acceptance criteria', 'if (acs > MAX_AC_SMALL) add', 'if (acs > 99) add'],
  ['migration-ignored', 'scripts/lib/tiercheck.js', 'tiercheck', 'migration glob', "const RULE_KEYS = ['manifest', 'migration', 'contract'];", "const RULE_KEYS = ['manifest', 'contract'];"],
  ['envcheck-pulls', 'scripts/lib/envcheck.js', 'envcheck', 'never starts a download', "['image', 'inspect', '--format', '{{.Id}}', row.name]", "['pull', row.name]"],
  ['envcheck-runs-commands', 'scripts/lib/envcheck.js', 'envcheck', 'a command that is on PATH', "return { here: file !== null, found: file === null ? null : 'on PATH' };",
    "(deps.run || proc.run)(row.name, ['--version'], { env });\n  return { here: file !== null, found: file === null ? null : 'on PATH' };"],
];

function copyPlugin(to, testNames) {
  for (const dir of COPIED) fs.cpSync(path.join(PLUGIN, dir), path.join(to, dir), { recursive: true });
  fs.cpSync(path.join(PLUGIN, 'tests', 'helpers'), path.join(to, 'tests', 'helpers'), { recursive: true });
  fs.cpSync(path.join(PLUGIN, 'tests', 'fixtures', '04-design-plan-tiers'), path.join(to, 'tests', 'fixtures', '04-design-plan-tiers'), { recursive: true });
  for (const name of testNames) fs.copyFileSync(path.join(PLUGIN, 'tests', name + '.test.js'), path.join(to, 'tests', name + '.test.js'));
}

function runTest(dir, testName, pattern) {
  const env = Object.assign({}, process.env);
  delete env.NODE_TEST_CONTEXT;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--test', '--test-name-pattern', pattern, path.join(dir, 'tests', testName + '.test.js')], { env, stdio: 'ignore', windowsHide: true });
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code));
  });
}

async function runCase(item, index) {
  const [name, file, testName, pattern, from, to] = item;
  const dir = path.join(root, 'case ' + index);
  copyPlugin(dir, [testName]);
  const target = path.join(dir, ...file.split('/'));
  const text = fs.readFileSync(target, 'utf8');
  if (!text.includes(from)) return { name, problem: 'the code to break was not found in ' + file };
  fs.writeFileSync(target, text.replace(from, to));
  const code = await runTest(dir, testName, pattern);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  return { name, problem: code === 0 ? `the tests of ${testName} still pass` : code === null ? 'the test process did not start' : null };
}

test('sabotage 04: each broken rule makes its test fail', async () => {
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

test('sabotage 04: the same tests pass on a copy that is not broken', async () => {
  const dir = path.join(root, 'clean copy');
  const names = [...new Set(CASES.map((item) => item[2]))];
  copyPlugin(dir, names);
  for (const name of names) assert.strictEqual(await runTest(dir, name, '.'), 0, name);
});
