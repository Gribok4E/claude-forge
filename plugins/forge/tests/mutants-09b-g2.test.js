'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const MUTANTS = [
  { id: 4, name: 'diffcheck: a deleted test is not listed', file: 'diffcheck.js', tests: 'diffcheck.test.js',
    find: "if (file.status === 'D' && w.isTest(file.path)) weak(", put: 'if (false) weak(' },
  { id: 5, name: 'diffcheck: skipped tests are not listed', file: 'diffcheck.js', tests: 'diffcheck.test.js',
    find: 'for (const rule of w.data.skips) if (rule.re.test(text))', put: 'for (const rule of w.data.skips) if (false)' },
  { id: 6, name: 'diffcheck: whitespace-only changes pass', file: 'diffcheck.js', tests: 'diffcheck.test.js',
    find: "=== 0) out.red.push({ kind: 'whitespace-only', file });", put: '=== 0) out.red.push();' },
  { id: 7, name: 'diffcheck: a dependency outside the design passes', file: 'diffcheck.js', tests: 'diffcheck.test.js',
    find: 'if (hit && !design.includes(hit[1].toLowerCase()))', put: 'if (false)' },
  { id: 8, name: 'diffcheck: personal checks run without approval', file: 'diffcheck.js', tests: 'diffcheck.test.js',
    find: 'data.personal.filter((rule) => names.includes(rule.id))', put: 'data.personal.filter(() => true)' },
  { id: 9, name: 'coverage: a file missing from the report counts as covered', file: 'coverage.js', tests: 'coverage.test.js',
    find: "        total += lines.length;\n        files.push({ file, state: 'not-in-report'", put: "        files.push({ file, state: 'not-in-report'" },
  { id: 10, name: 'coverage: the threshold is ignored', file: 'coverage.js', tests: 'coverage.test.js',
    find: 'pass: total === 0 || pct >= min', put: 'pass: true' },
  { id: 101, name: 'diffcheck: a secret is not red', file: 'diffcheck.js', tests: 'diffcheck.test.js',
    find: '  scan.hits.forEach(add);', put: '' },
  { id: 102, name: 'coverage: a stale report is accepted', file: 'coverage.js', tests: 'coverage.test.js',
    find: 'if (opts.checkStale !== false) staleCheck(', put: 'if (false) staleCheck(' },
  { id: 103, name: 'quality: a shell operator in a profile command passes', file: 'quality.js', tests: 'quality.test.js',
    find: 'const bad = SHELL_PARTS.find((part) => row.command.includes(part));', put: 'const bad = null;' },
];

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (entry.isDirectory()) copyDir(path.join(from, entry.name), path.join(to, entry.name));
    else if (entry.isFile()) fs.copyFileSync(path.join(from, entry.name), path.join(to, entry.name));
  }
}

/** A copy of scripts/lib and rules with one changed line: the folder of the copied lib. */
function sabotagedCopy(base, mutant) {
  const dir = path.join(base, 'm' + mutant.id);
  copyDir(path.join(ROOT, 'scripts', 'lib'), path.join(dir, 'scripts', 'lib'));
  copyDir(path.join(ROOT, 'rules'), path.join(dir, 'rules'));
  copyDir(path.join(ROOT, 'recipes'), path.join(dir, 'recipes'));
  const file = path.join(dir, 'scripts', 'lib', mutant.file);
  const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  assert.ok(text.includes(mutant.find), `mutant ${mutant.id}: the line to change is not in ${mutant.file}`);
  fs.writeFileSync(file, text.replace(mutant.find, mutant.put));
  return path.join(dir, 'scripts', 'lib');
}

function runTests(libDir, testFile) {
  return new Promise((resolve) => {
    const env = Object.assign({}, process.env, { FORGE_09B_LIB: libDir });
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, ['--test', path.join(__dirname, testFile)], { env, stdio: 'ignore', windowsHide: true });
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code));
  });
}

test('mutants-09b: every sabotaged copy of diffcheck, coverage and quality fails its tests', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-mutants-'));
  try {
    const runs = MUTANTS.map((mutant) => runTests(sabotagedCopy(base, mutant), mutant.tests).then((code) => ({ mutant, code })));
    for (const { mutant, code } of await Promise.all(runs)) {
      assert.notStrictEqual(code, null, `mutant ${mutant.id}: the test run did not start`);
      assert.notStrictEqual(code, 0, `mutant ${mutant.id} survived: ${mutant.name}`);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('mutants-09b: the copy without a change passes (the harness itself works)', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-mutants-'));
  try {
    const lib = sabotagedCopy(base, { id: 0, file: 'quality.js', find: "'use strict';", put: "'use strict';" });
    assert.strictEqual(await runTests(lib, 'quality.test.js'), 0);
    assert.strictEqual(await runTests(lib, 'coverage.test.js'), 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  }
});
