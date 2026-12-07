'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PLUGIN = path.resolve(__dirname, '..');
const COPIED = ['scripts', 'rules', 'templates', '.claude-plugin'];
const FIXTURES = ['05-build-verify', '05b-task-loop', '05c-verify-gate-done'];
const WORKERS = 4;
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge sabotage 05 ')));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

/** One case: break one rule in a copy of the plugin; the named test must then fail. [name, file, test file, test name pattern, from, to] */
const CASES = [
  ['down-line-skipped-after-red', 'scripts/commands/verify.js', 'verify', 'stops at the first red', 'if (stopped && !step.always) {', 'if (stopped) {'],
  ['final-runs-in-the-working-tree', 'scripts/commands/verify.js', 'verify', 'an ignored file cannot make it green', 'codeTop = room.dir;', 'codeTop = top;'],
  ['tree-change-during-the-run-ignored', 'scripts/commands/verify.js', 'verify', 'a code change during the run', 'if (record.treeEnd !== tree) stopped =', 'if (false) stopped ='],
  ['state-rules-off', 'scripts/commands/verify.js', 'verify', 'the state rules refuse', 'if (problem) throw refuse(problem);', ''],
  ['dirty-tree-allowed', 'scripts/commands/verify.js', 'verify', 'the state rules refuse', 'if (dirty.length > 0) return `uncommitted code', 'if (false) return `uncommitted code'],
  ['milestone-order-off', 'scripts/commands/verify.js', 'verify', 'the state rules refuse', "if (!approved(ctx, 'm' + k)) return `M${k} is not approved.", 'if (false) return `M${k} is not approved.'],
  ['changed-contract-allowed', 'scripts/commands/verify.js', 'verify', 'the state rules refuse', 'if (working !== contract.hash) throw', 'if (false) throw'],
  ['lock-off', 'scripts/commands/verify.js', 'verify', 'the state rules refuse', 'if (holder) return holder.pid > 1 && isRunning(holder.pid) && !(age !== null && age > LOCK_MAX_MS) ? holder : null;', 'if (holder) return null;'],
  ['mixed-rule-off', 'scripts/commands/verify.js', 'verify', 'then mixed', 'verdict.applyMixed(record, earlier);', ''],
  ['red-event-says-ok', 'scripts/commands/verify.js', 'verify', 'stops at the first red', "ok: record.status === 'green', tree: record.tree,", 'ok: true, tree: record.tree,'],
  ['no-result-file-is-green', 'scripts/lib/steps.js', 'verify', 'no result file is red', "if (status === 'green' && step.needResults &&", "if (false && step.needResults &&"],
  ['missing-step-counts-as-green', 'scripts/lib/steps.js', 'verify', 'a missing module is skipped', "return { status: 'skipped', reasons: [], notVerified: [`${step.id} is not installed`] };", "return { status: 'green', reasons: [] };"],
  ['later-stage-counts-as-green', 'scripts/lib/steps.js', 'steps', 'runStep of an adapter', "return { status: 'skipped', reasons: [], notVerified: [`${step.id}: not verified (forge stage ${adapter.stage})`] };", "return { status: 'green', reasons: [] };"],
  ['throwing-check-is-green', 'scripts/lib/steps.js', 'verify', 'a throw is an error', "return { status: 'error', reasons: [cut(err && err.message ? err.message : err, TEXT_CHARS)] };\n  }\n}\n\n// #endregion\n\n// #region Own steps", "return { status: 'green', reasons: [] };\n  }\n}\n\n// #endregion\n\n// #region Own steps"],
  ['trace-step-always-green', 'scripts/lib/steps.js', 'gate-milestone', 'lints are red without', 'const ok = missing.length === 0;', 'const ok = true;\n  if (ok) return { status: \'green\', reasons: [] };'],
  ['gate-ignores-the-code-tree', 'scripts/gates/milestone.js', 'gate-milestone', 'canApprove is false after a code change', 'if (fresh && greenRecord(ctx, n)) return { ok: true, lines: [] };', 'return { ok: true, lines: [] };'],
  ['gate-ignores-the-done-list', 'scripts/gates/milestone.js', 'gate-milestone', 'lints are red without', 'return { ok: lines.length === 0, lines, short };', 'return { ok: true, lines: [], short: [] };'],
  ['cold-start-event-is-enough', 'scripts/gates/milestone.js', 'gate-milestone', 'a cold start event is no proof', 'if (cold) lines.push(cold);', ''],
  ['attack-runs-without-its-environment', 'scripts/lib/steps.js', 'steps', 'an attack line gets', 'if (!extra.ok) {', 'if (false) {'],
  ['base-commit-not-given-to-stacklint', 'scripts/lib/steps.js', 'steps', 'runStep of an adapter', "changed: env.tier === 'S' && env.range && env.range.from ? env.range.from : null", "changed: env.tier === 'S'"],
  ['verifymd-short-approvals', 'scripts/lib/verifymd.js', 'verifymd', 'reads the run facts and the full hashes back', "${approved ? hashPairs(approved.hashes) : ''}", ''],
  ['rework-records-nothing', 'scripts/commands/rework.js', 'rework', 'stale evidence', "ctx.append('rework.started', { milestone: m, reason: reason.slice(0, REASON_CHARS), count });", ''],
  ['done-with-open-items', 'scripts/lib/done.js', 'done', 'not-done, ready, done', 'if (open.length === 0) state =', 'if (true) state ='],
  ['done-without-fresh-evidence', 'scripts/lib/done.js', 'done', 'not-done, ready, done', "state = approved && finalState === 'fresh' ? 'done' : 'ready';", "state = approved ? 'done' : 'ready';\n  if (approved) return { state: 'done', open: [], notVerified: 0, total: rows.length, reports };"],
  ['done-ready-with-staled-final', 'scripts/lib/done.js', 'done', 'a final run staled by a change', "if (finalRow && finalState !== 'fresh' &&", "if (finalRow && finalState === 'never' &&"],
  ['stale-proof-is-not-open', 'scripts/lib/done.js', 'done', 'not-done, ready, done', "(row.state === 'open' || row.state === 'stale')).map((row) => ({ id: row.id, key: row.key, text: text(row) }));\n  const reports", "(row.state === 'open')).map((row) => ({ id: row.id, key: row.key, text: text(row) }));\n  const reports"],
  ['guide-step-without-expected', 'scripts/lib/testguide.js', 'testguide', 'a step without Expected', 'return steps.filter((step) => !step.expected).map(', 'return steps.filter(() => false).map('],
  ['guide-foreign-host-allowed', 'scripts/lib/testguide.js', 'testguide', 'a host that is not local', "if (host.includes('{{') || LOCAL_HOSTS.has(host) || host.endsWith('.localhost')) continue;", 'if (host) continue;'],
  ['verifymd-keeps-typed-text', 'scripts/lib/verifymd.js', 'verifymd', 'same input, same bytes', "if (before === text) return { path: file, changed: false };", "if (before !== null) return { path: file, changed: before !== text };"],
];

function copyPlugin(to, testNames) {
  for (const dir of COPIED) fs.cpSync(path.join(PLUGIN, dir), path.join(to, dir), { recursive: true });
  fs.cpSync(path.join(PLUGIN, 'tests', 'helpers'), path.join(to, 'tests', 'helpers'), { recursive: true });
  for (const name of FIXTURES) fs.cpSync(path.join(PLUGIN, 'tests', 'fixtures', name), path.join(to, 'tests', 'fixtures', name), { recursive: true });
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

test('sabotage 05: each broken rule of verify, gate, rework and done makes its test fail', async () => {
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

test('sabotage 05: the same tests pass on a copy that is not broken', async () => {
  const dir = path.join(root, 'clean copy');
  const names = [...new Set(CASES.map((item) => item[2]))];
  copyPlugin(dir, names);
  const codes = await Promise.all(names.map((name) => runTest(dir, name, '.')));
  assert.deepStrictEqual(codes, names.map(() => 0), names.join(', '));
});
