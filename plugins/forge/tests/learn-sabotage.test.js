'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PLUGIN = path.resolve(__dirname, '..');
const COPIED = ['scripts', 'rules', 'lessons', '.claude-plugin'];
const WORKERS = 4;
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge sabotage ')));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

/** One case: break one rule in a copy of the plugin; the named test must then fail. [name, file, test file, test name pattern, from, to] */
const CASES = [
  ['burst-off', 'scripts/lib/incidents.js', 'incidents', 'incidents-without-the-model', 'if (bursts.has(key)) {', 'if (bursts.has(key) && false) {'],
  ['slots-4', 'scripts/lib/incidents.js', 'incidents', 'retro-slots', 'const MAX_SLOTS = 3;', 'const MAX_SLOTS = 4;'],
  ['recur-without-load', 'scripts/lib/incidents.js', 'incidents', 'retro-slots',
    'if ((loaded || []).some((item) => item.seq < first && item.ids.includes(lesson.id))) ids.push(lesson.id);', 'ids.push(lesson.id);'],
  ['user-not-first', 'scripts/lib/incidents.js', 'incidents', 'retro-slots', '? 100 : 0;', '? 0 : 0;'],
  ['trend-any-n', 'scripts/lib/metrics.js', 'metrics', 'trend-needs-5', "if (list.length < MIN_TREND) return '';", ''],
  ['tombstone-forever', 'scripts/lib/metrics.js', 'metrics', 'tombstones', 'later.get(cause) < TOMBSTONE_RETROS', 'later.get(cause) < 99'],
  ['lock-off', 'scripts/lib/lesson-write.js', 'lesson-write', 'two-writers',
    "return withLockSync(path.join(personalOf(ctx), 'locks', 'lessons.lock'), fn, LOCK);", 'return fn();'],
  ['cap-off', 'scripts/lib/lesson-write.js', 'lesson-write', 'cap-30', '>= lessons.CAP) return { msg: TEXT.cap };', '>= 999) return { msg: TEXT.cap };'],
  ['src-text-ignored', 'scripts/lib/lesson-write.js', 'lesson-write', 'text-only-evidence',
    "group.incidents.every((incident) => incident.src === 'text')", 'false'],
  ['add-allowed', 'scripts/lib/lessons-typed.js', 'lessons-typed', 'subcommands', "if (sub === 'add') return result(1, [TEXT.add]);", ''],
  ['busy-throws', 'scripts/lib/lessons-typed.js', 'lessons-typed', 'held lock', "if (err && err.code === 'ELOCKED') return result(1, [TEXT.busy]);", ''],
  ['loaded-every-time', 'scripts/lib/lesson-deliver.js', 'lesson-deliver', 'subagent-text', 'if (last && sameIds(last.data.ids, ids)) return;', ''],
  ['text-cap-off', 'scripts/lib/lesson-deliver.js', 'lesson-deliver', 'subagent-text', 'const MAX_CHARS = 1500;', 'const MAX_CHARS = 150000;'],
  ['card-no-cap', 'scripts/cards/lessons.js', 'lesson-deliver', 'card module', 'const RESUME_LINES = 3;', 'const RESUME_LINES = 9;'],
  ['missed-by-off', 'scripts/commands/incident.js', 'learn-commands', 'incident-refusals', "if (opts.cause === 'review.missed' && !opts['missed-by']) {", 'if (false) {'],
  ['secret-off', 'scripts/commands/incident.js', 'learn-commands', 'incident-refusals', "if (lint.lint(what, 'what').length > 0) throw", 'if (false) throw'],
  ['close-any-seq', 'scripts/commands/retro.js', 'learn-commands', 'retro-flow', 'if (to === null || to !== printed) {', 'if (to === null) {'],
  ['close-twice', 'scripts/commands/retro.js', 'learn-commands', 'retro-flow', 'if (to !== null && to <= window.from) {', 'if (false) {'],
  ['match-not-recorded', 'scripts/commands/lessons.js', 'learn-commands', 'lessons-list', 'if (isArmed(ctx) && found.ids.length > 0) lessons.match(ctx, q);', ''],
  ['lint-errors-pass', 'scripts/commands/lessons.js', 'learn-commands', 'lessons-queue', '    return 1;\n  }\n  ctx.out.line(`queued as', '    return 0;\n  }\n  ctx.out.line(`queued as'],
  ['hand-edit-unseen', 'scripts/doctor/lessons.js', 'doctor-lessons', 'edited by hand', 'const lost = all.unsealed + all.bad;', 'const lost = 0;'],
  ['proof-off', 'scripts/lib/lesson-checks.js', 'lesson-checks', 'check-proof', 'result.ok = result.bad && result.good;', 'result.ok = true;'],
  ['forbid-any-file', 'scripts/lib/lesson-checks.js', 'lesson-checks', 'check-engine', 'lessons.globMatch(check.b, row.file) && String(row.text).includes(check.a))', 'String(row.text).includes(check.a))'],
  ['closed-finding-twice', 'scripts/lib/incidents.js', 'incidents', 'finding-closed', "? 'finding|' + String(dataOf(event).id)", "? rule.rule + '|' + String(dataOf(event).id)"],
  ['level-coldstart-counts', 'rules/causes.json', 'causes', 'findRule', '"ok":false,"mode":"full"', '"ok":false'],
  ['lacks-not-printed', 'scripts/commands/lessons.js', 'learn-commands', 'lessons-check', "hit.missing ? ` lacks \"${hit.missing}\"` : ''", "''"],
  ['inside-repo-unseen', 'scripts/doctor/lessons.js', 'doctor-lessons', 'git work tree', 'if (outer) return warn(', 'if (false) return warn('],
];

function copyPlugin(to, testName) {
  for (const dir of COPIED) fs.cpSync(path.join(PLUGIN, dir), path.join(to, dir), { recursive: true });
  fs.cpSync(path.join(PLUGIN, 'tests', 'helpers'), path.join(to, 'tests', 'helpers'), { recursive: true });
  fs.cpSync(path.join(PLUGIN, 'tests', 'fixtures', '08-learn'), path.join(to, 'tests', 'fixtures', '08-learn'), { recursive: true });
  fs.copyFileSync(path.join(PLUGIN, 'tests', testName + '.test.js'), path.join(to, 'tests', testName + '.test.js'));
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
  copyPlugin(dir, testName);
  const target = path.join(dir, ...file.split('/'));
  const text = fs.readFileSync(target, 'utf8');
  if (!text.includes(from)) return { name, problem: 'the code to break was not found in ' + file };
  fs.writeFileSync(target, text.replace(from, to));
  const code = await runTest(dir, testName, pattern);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  return { name, problem: code === 0 ? `the tests of ${testName} still pass` : code === null ? 'the test process did not start' : null };
}

test('sabotage: each broken rule makes its test fail', async () => {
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

test('sabotage: the same tests pass on a copy that is not broken', async () => {
  const dir = path.join(root, 'clean copy');
  copyPlugin(dir, 'incidents');
  fs.copyFileSync(path.join(PLUGIN, 'tests', 'doctor-lessons.test.js'), path.join(dir, 'tests', 'doctor-lessons.test.js'));
  assert.strictEqual(await runTest(dir, 'incidents', '.'), 0);
  assert.strictEqual(await runTest(dir, 'doctor-lessons', '.'), 0);
});
