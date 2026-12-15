'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const MUTANTS = [
  { id: 11, name: 'sabotage: faults run although the control is red', file: 'sabotage.js', tests: 'sabotage.test.js',
    find: "    if (control.state !== 'green') return out;\n", put: '' },
  { id: 12, name: 'sabotage: a surviving fault is reported as killed', file: 'sabotage.js', tests: 'sabotage.test.js',
    find: "if (state === 'green') return 'survived';", put: "if (state === 'green') return 'killed';" },
  { id: 13, name: 'sabotage: a fault may edit a test file', file: 'sabotage.js', tests: 'sabotage.test.js',
    find: "  if (isTest(rel)) return 'the file is a test file';\n", put: '' },
  { id: 22, name: 'canary: a green canary counts as pass', file: 'canary.js', tests: 'canary.test.js',
    find: "steps.every((s) => s.state !== 'green')", put: 'steps.every(() => true)' },
  { id: 23, name: 'donelist: an event of another tree id counts as proven', file: 'donelist.js', tests: 'donelist.test.js',
    find: "data.tree === opts.tree ? null : `${part.event} is for another code tree`", put: 'null' },
  { id: 201, name: 'sabotage: the milestone range is ignored and the feature base is used', file: 'sabotage.js', tests: 'sabotage.test.js',
    find: "if (r && r.from) return { from: r.from, to: r.to || 'HEAD' };", put: '' },
  { id: 202, name: 'canary: the recipe step unit-tests is not planted at standard depth', file: 'canary.js', tests: 'canary.test.js',
    find: 'return (STEP_ALIASES[step] || [step]).some((name) => STANDARD_STEPS.includes(name));', put: 'return STANDARD_STEPS.includes(step);' },
  { id: 203, name: 'donelist: a level measurement of the cold start counts as proof', file: 'donelist.js', tests: 'donelist.test.js',
    find: 'const found = latest(events, part.event, part.where, part.has);', put: 'const found = latest(events, part.event, null, part.has);' },
  { id: 204, name: 'donelist: a missing coverage run is open, never not verified', file: 'donelist.js', tests: 'donelist.test.js',
    find: "if (!data && part.missing === 'not-verified')", put: 'if (false)' },
  { id: 205, name: 'donelist: a parity run with no planted change proves the UI sabotage item', file: 'donelist.js', tests: 'donelist.test.js',
    find: 'if ((has || []).some((key) => data[key] === undefined || data[key] === null)) continue;', put: '' },
];

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (entry.isDirectory()) copyDir(path.join(from, entry.name), path.join(to, entry.name));
    else if (entry.isFile()) fs.copyFileSync(path.join(from, entry.name), path.join(to, entry.name));
  }
}

/** A copy of scripts/lib, rules and recipes with one changed line: the folder of the copied lib. */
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

test('mutants-09b: every sabotaged copy of sabotage, canary and donelist fails its tests', async () => {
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
    const lib = sabotagedCopy(base, { id: 0, file: 'donelist.js', find: "'use strict';", put: "'use strict';" });
    assert.strictEqual(await runTests(lib, 'donelist.test.js'), 0);
    assert.strictEqual(await runTests(lib, 'canary.test.js'), 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  }
});
