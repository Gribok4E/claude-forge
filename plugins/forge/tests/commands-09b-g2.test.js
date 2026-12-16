'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { feature } = require('./fixtures/09b/g2-helper');
const { makeRepo } = require('./helpers/repo');
const { ctxFor, envFor, isolateGit } = require('./helpers/store');
const store = require('../scripts/lib/store');
const config = require('../scripts/lib/config');
const diffcheckCmd = require('../scripts/commands/diffcheck');
const coverageCmd = require('../scripts/commands/coverage');

const CLI = path.join(__dirname, '..', 'scripts', 'cli.js');
const FILES = { 'src/Orders/Price.cs': 'class Price\n{\n    int a;\n}\n', 'tests/OrderTests.cs': '[Fact]\npublic void A() {}\n' };

/** Run a command module with a ctx that keeps the printed lines: { code, lines, error }. */
function call(mod, repo, argv, options) {
  let text = '';
  const ctx = ctxFor(repo, Object.assign({ stream: { write(chunk) { text += chunk; return true; } }, maxLines: 40 }, options));
  let code = null;
  let error = null;
  try {
    code = mod.run(ctx, argv);
  } catch (err) {
    if (!Number.isInteger(err.exit)) throw err;
    code = err.exit;
    error = err;
  }
  ctx.out.finish();
  return { code, lines: text.split('\n').filter((line) => line !== ''), error };
}

function cli(repo, args) {
  const home = path.join(repo.root, 'home');
  const env = Object.assign({}, process.env, envFor(repo), {
    HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', FORGE_BG_JOB: '',
  });
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: repo.top, env, encoding: 'utf8', timeout: 60000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('commands-09b: diffcheck prints the result and returns the documented codes', () => {
  const made = feature({ files: FILES });
  try {
    const { repo } = made;
    const many = Array.from({ length: 30 }, (_, i) => `    int a${i}; // eslint-disable-line`);
    repo.write('src/Orders/Price.cs', ['class Price', '{', ...many, '}', ''].join('\n'));
    repo.write('src/obj/a.dll', 'x\n');
    repo.commit('feat: many markers');
    const red = call(diffcheckCmd, repo, []);
    assert.strictEqual(red.code, 1);
    assert.ok(red.lines.length <= 40, `${red.lines.length} lines`);
    assert.match(red.lines[0], /^diffcheck milestone M1 \([0-9a-f]{7,}\.\.HEAD, 2 files\): RED$/);
    assert.ok(red.lines.includes('red 1') && red.lines.includes('  build-output  src/obj/a.dll'));
    assert.ok(red.lines.includes('weakened 30 (shown at the gate; 30 without a reason)'));
    assert.ok(red.lines.some((line) => /^ {2}w:[0-9a-f]{6} suppression eslint-disable {2}src\/Orders\/Price\.cs:3$/.test(line)));
    assert.ok(red.lines.includes('  18 more: see the full result'));
    assert.ok(red.lines[red.lines.length - 1].startsWith('full result: ') && red.lines[red.lines.length - 1].endsWith('diffcheck-milestone.json'));
    const key = /w:[0-9a-f]{6}/.exec(red.lines.find((line) => line.includes('w:')))[0];
    assert.strictEqual(call(diffcheckCmd, repo, ['reason', key, 'vendor', 'code']).code, 0);
    assert.strictEqual(store.lastEvent(made.fresh(), 'weakened.explained').data.text, 'vendor code');
    const bad = call(diffcheckCmd, repo, ['reason', 'w:zzzzzz', 'x']);
    assert.deepStrictEqual([bad.code, bad.error.message], [1, 'diffcheck reason: no weakened item with the key w:zzzzzz in the last run.']);
    repo.git(['rm', '-q', 'src/obj/a.dll']);
    repo.commit('fix: no build output');
    const ok = call(diffcheckCmd, repo, ['--milestone']);
    assert.strictEqual(ok.code, 0);
    assert.ok(ok.lines.some((line) => line.endsWith('reason: vendor code')));
    const json = call(diffcheckCmd, repo, ['--final', '--json']);
    assert.deepStrictEqual([json.code, json.lines.length, JSON.parse(json.lines[0]).scope], [0, 1, 'final']);
    assert.strictEqual(call(diffcheckCmd, repo, ['--task', 'T-001']).code, 0);
    assert.deepStrictEqual([call(diffcheckCmd, repo, ['--task', 'T-777']).code, call(diffcheckCmd, repo, ['--task']).code], [1, 2]);
    for (const argv of [['--bogus'], ['--final', '--milestone'], ['reason', 'w:000000'], ['conventions', 'x'], ['personal'], ['personal', 'on']]) {
      assert.strictEqual(call(diffcheckCmd, repo, argv).code, 2, argv.join(' '));
    }
    repo.write('src/Orders/Price.cs', 'class Price\n{\n}\n');
    const dirty = call(diffcheckCmd, repo, []);
    assert.deepStrictEqual([dirty.code, dirty.error.code], [1, 'EDIRTY']);
  } finally {
    made.repo.cleanup();
  }
});

test('commands-09b: diffcheck conventions and personal', () => {
  const made = feature({ files: Object.assign({ '.editorconfig': 'root = true\n', 'global.json': '{}\n' }, FILES) });
  try {
    const { repo } = made;
    const map = call(diffcheckCmd, repo, ['conventions']);
    assert.strictEqual(map.code, 0);
    assert.match(map.lines[0], /^conventions: 1 tools, 0 CI files\. Rule order: repo-config-and-ci > /);
    assert.ok(map.lines.includes('  format: dotnet format (.editorconfig)  command: dotnet format --verify-no-changes'));
    assert.ok(map.lines.includes('commit messages: none (fewer than 20 commits)'));
    const list = call(diffcheckCmd, repo, ['personal', 'list']);
    assert.deepStrictEqual([list.code, list.lines.length, list.lines[0]], [0, 6, 'personal checks on this machine: 0 on']);
    const on = call(diffcheckCmd, repo, ['personal', 'on', 'cs-no-line-comments,no-comments-in-yml']);
    assert.deepStrictEqual([on.code, on.lines[0]], [0, 'diffcheck personal: 2 on: cs-no-line-comments, no-comments-in-yml']);
    assert.deepStrictEqual(config.get(made.fresh(), 'personalChecks'), ['cs-no-line-comments', 'no-comments-in-yml']);
    assert.deepStrictEqual(store.lastEvent(made.fresh(), 'personal.set').data, { on: ['cs-no-line-comments', 'no-comments-in-yml'], off: [] });
    const unknown = call(diffcheckCmd, repo, ['personal', 'on', 'no-tabs']);
    assert.deepStrictEqual([unknown.code, unknown.error.message], [2, 'diffcheck personal: unknown check "no-tabs". Known: cs-no-line-comments, cs-short-summary, no-comments-in-build-files, no-comments-in-yml, no-comments-in-editorconfig.']);
    const refused = call(diffcheckCmd, repo, ['personal', 'off', 'no-comments-in-yml'], { origin: 'cli' });
    assert.strictEqual(refused.code, 1);
    assert.match(refused.error.message, /only the user turns a check off/);
    assert.strictEqual(config.get(made.fresh(), 'personalChecks').length, 2);
    assert.strictEqual(call(diffcheckCmd, repo, ['personal', 'off', 'no-comments-in-yml']).code, 0);
    assert.deepStrictEqual(config.get(made.fresh(), 'personalChecks'), ['cs-no-line-comments']);
  } finally {
    made.repo.cleanup();
  }
});

test('commands-09b: coverage prints the result and returns the documented codes', () => {
  const made = feature({ files: FILES });
  try {
    const { repo } = made;
    const body = Array.from({ length: 10 }, (_, i) => `    int b${i};`);
    repo.write('src/Orders/Refund.cs', ['class Refund', '{', ...body, '}', ''].join('\n'));
    repo.write('src/Orders/Audit.cs', 'class Audit\n{\n}\n');
    repo.commit('feat: refund');
    const none = call(coverageCmd, repo, []);
    assert.deepStrictEqual([none.code, none.lines], [1, ['coverage: no report found for **/coverage.xml, **/lcov.info. Run the check step first (the line "task:" of "Verify commands"). Result: not verified.']]);
    const da = Array.from({ length: 10 }, (_, i) => `DA:${i + 3},${i < 8 ? 1 : 0}`);
    repo.write('coverage/lcov.info', ['SF:src/Orders/Refund.cs', ...da, 'end_of_record', ''].join('\n'));
    const red = call(coverageCmd, repo, ['--milestone']);
    assert.strictEqual(red.code, 1);
    assert.ok(red.lines.length <= 40);
    assert.strictEqual(red.lines[0], 'coverage milestone M1: 61.5% of 13 added lines (need 90%): RED');
    assert.ok(red.lines.includes('  src/Orders/Audit.cs   not in the report: 0/3'));
    assert.ok(red.lines.includes('  src/Orders/Refund.cs  8/10  missed 11-12'));
    assert.ok(red.lines.some((line) => /^reports: coverage\/lcov\.info \(0 min old\)$/.test(line)));
    const json = call(coverageCmd, repo, ['--final', '--json', '--report', 'coverage/lcov.info']);
    assert.deepStrictEqual([json.code, JSON.parse(json.lines[0]).total], [1, 13]);
    for (const argv of [['--staged'], ['--task'], ['--task', 'one'], ['--report'], ['--final', '--milestone']]) {
      assert.strictEqual(call(coverageCmd, repo, argv).code, 2, argv.join(' '));
    }
    repo.write('coverage/lcov.info', ['SF:src/Orders/Refund.cs', ...da.map((line) => line.replace(/,0$/, ',1')), 'end_of_record', 'SF:src/Orders/Audit.cs', 'DA:1,1', 'DA:2,1', 'DA:3,1', 'end_of_record', ''].join('\n'));
    const ok = call(coverageCmd, repo, []);
    assert.deepStrictEqual([ok.code, ok.lines[0]], [0, 'coverage milestone M1: 100% of 13 added lines (need 90%): OK']);
  } finally {
    made.repo.cleanup();
  }
});

test('commands-09b: the real CLI', () => {
  isolateGit();
  const plain = makeRepo({ files: { 'a.txt': 'a\n' } });
  try {
    plain.write('obj/a.dll', 'x\n');
    plain.git(['add', 'obj']);
    const staged = cli(plain, ['diffcheck', '--staged']);
    assert.strictEqual(staged.code, 1, staged.err);
    assert.match(staged.out, /^diffcheck staged \([0-9a-f]+\.\.index, 1 files\): RED\nred 1\n {2}build-output {2}obj\/a\.dll\n/);
    const none = cli(plain, ['diffcheck']);
    assert.deepStrictEqual([none.code, none.out], [3, '']);
    assert.match(none.err, /no forge feature on branch "main"/);
    assert.strictEqual(cli(plain, ['coverage']).code, 3);
    assert.strictEqual(cli(plain, ['diffcheck', '--nope']).code, 2);
    const help = cli(plain, ['help', 'coverage']);
    assert.match(help.out, /usage: forgectl coverage \[--task T-nnn \| --milestone \| --final\]/);
  } finally {
    plain.cleanup();
  }
  const made = feature({ files: FILES });
  try {
    made.repo.write('src/Orders/Price.cs', 'class Price\n{\n    int b;\n}\n');
    made.repo.commit('feat: price');
    const run = cli(made.repo, ['diffcheck', '--milestone']);
    assert.strictEqual(run.code, 0, run.err + run.out);
    assert.match(run.out, /diffcheck milestone M1 \([0-9a-f]+\.\.HEAD, 1 files\): OK\nred 0\nweakened 0\nwarn 0\nfull result: /);
    assert.ok(fs.existsSync(path.join(made.fresh().feature.paths.evidence, 'diffcheck-milestone.json')));
  } finally {
    made.repo.cleanup();
  }
});
