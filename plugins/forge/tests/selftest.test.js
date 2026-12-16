'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ctxFor, isolateGit } = require('./helpers/store');
const realSelftest = require('../scripts/commands/selftest');
const selfwalk = require('../scripts/lib/selfwalk');

isolateGit();

const ROOT = path.resolve(__dirname, '..');
const WORK = path.join(os.tmpdir(), 'forge-selftest-' + process.pid);
const OWN = {
  commands: ['doctor.js', 'selftest.js', 'facts.js'],
  doctor: ['claude-version.js', 'config.js', 'control-folder.js', 'git.js', 'hooks-alive.js', 'node.js', 'path-shadow.js', 'personal-folder.js', 'platform.js', 'plugin.js'],
  entries: ['doctor.js'],
};
const HOOK_ENTRY = [
  "'use strict';",
  "const fs = require('node:fs');",
  "const store = require('./lib/store');",
  "const input = JSON.parse(fs.readFileSync(0, 'utf8'));",
  "const view = store.gateView(input.tool_input.file_path);",
  "if (process.argv[2] === 'PreToolUse' && input.tool_name === 'Write' && view.armed && view.lock.code === 'locked') {",
  "  process.stderr.write('forge: code is locked\\n');",
  "  process.exit(2);",
  "}",
  "process.exit(0);",
].join('\n');

/** A small copy of the plugin: the whole lib, the modules of this group, a bin file, a hooks file and a gate hook. */
function makeCopy() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-selftest-copy-')));
  const root = path.join(dir, 'plug in');
  fs.cpSync(path.join(ROOT, 'scripts', 'lib'), path.join(root, 'scripts', 'lib'), { recursive: true });
  for (const kind of Object.keys(OWN)) {
    fs.mkdirSync(path.join(root, 'scripts', kind));
    for (const name of OWN[kind]) fs.copyFileSync(path.join(ROOT, 'scripts', kind, name), path.join(root, 'scripts', kind, name));
  }
  fs.mkdirSync(path.join(root, 'bin'));
  fs.writeFileSync(path.join(root, 'bin', 'forgectl'), "#!/usr/bin/env node\nrequire('../scripts/cli.js').main(process.argv.slice(2));\n", { mode: 0o755 });
  fs.mkdirSync(path.join(root, 'hooks'));
  const hook = { type: 'command', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/scripts/hook-entry.js', 'PreToolUse'], timeout: 10 };
  fs.writeFileSync(path.join(root, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Write', hooks: [hook] }] } }));
  fs.writeFileSync(path.join(root, 'scripts', 'hook-entry.js'), HOOK_ENTRY);
  fs.mkdirSync(path.join(root, '.claude-plugin'));
  fs.writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), '{"name":"forge","version":"0.0.1"}\n');
  return { dir, root };
}

function runOn(copy, argv, options) {
  const io = { out: '', err: '' };
  const ctx = ctxFor(copy.dir, {
    command: 'selftest', pluginRoot: copy.root, env: { FORGE_HOME: path.join(copy.dir, 'home') },
    stream: { write(t) { io.out += t; return true; } },
  });
  ctx.stderr = { write(t) { io.err += t; return true; } };
  const selftest = require(path.join(copy.root, 'scripts', 'commands', 'selftest.js'));
  const code = selftest.run(ctx, argv || [], options);
  ctx.out.finish();
  return { code, lines: io.out.split('\n').filter(Boolean), out: io.out, err: io.err };
}

function withCopy(fn) {
  const copy = makeCopy();
  try {
    return fn(copy);
  } finally {
    fs.rmSync(copy.dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

function edit(file, from, to) {
  const before = fs.readFileSync(file, 'utf8');
  const after = before.replace(from, to);
  assert.notStrictEqual(after, before, 'the sabotage did not change ' + path.basename(file));
  fs.writeFileSync(file, after);
}

test('module shape', () => {
  assert.strictEqual(realSelftest.name, 'selftest');
  assert.strictEqual(realSelftest.usage, 'forgectl selftest [--full]');
  assert.deepStrictEqual(realSelftest.needs, { repo: false, feature: false, alive: 'never' });
});

test('passes on a complete copy of the plugin and removes its temp folder', () => {
  withCopy((copy) => {
    const r = runOn(copy);
    assert.deepStrictEqual(r.lines.map((line) => line.replace(/Node \S+;/, 'Node N;')), [
      process.platform === 'win32' ? 'ok   1 node and bin: Node N; the executable bit is not used on Windows' : 'ok   1 node and bin: Node N; bin/forgectl is executable',
      'ok   2 modules: 14 modules load and have the right shape',
      'ok   3 hooks file: hooks/hooks.json parses; 1 script path exists',
      'ok   4 store walk: 7 steps: temp repo, arm, proposal, approval needs a typed command, typed approval, edit of the approved document, pause',
      'ok   5 gate probe: the gate hook denies a code edit in a locked repository (exit 2)',
      'selftest: 5 ok, 0 warn, 0 fail',
    ]);
    assert.strictEqual(r.code, 0);
    assert.strictEqual(fs.existsSync(WORK), false);
    assert.strictEqual(fs.existsSync(path.join(copy.dir, 'home', 'config.json')), false);
  });
});

test('fails when one command module is renamed', () => {
  withCopy((copy) => {
    fs.renameSync(path.join(copy.root, 'scripts', 'commands', 'facts.js'), path.join(copy.root, 'scripts', 'commands', 'fakts.js'));
    const r = runOn(copy);
    assert.strictEqual(r.code, 1);
    assert.strictEqual(r.lines[1], 'FAIL 2 modules: scripts/commands/fakts.js has the name "facts", the file name says "fakts"');
    assert.strictEqual(r.lines[r.lines.length - 1], 'selftest: 4 ok, 0 warn, 1 fail');
  });
});

test('fails on a module that does not load or has the wrong shape', () => {
  const cases = [
    ['commands/broken.js', 'this is not javascript (', /^FAIL 2 modules: scripts\/commands\/broken\.js does not load: /],
    ['commands/plain.js', "module.exports = { name: 'plain', summary: 's', run() {} };", /scripts\/commands\/plain\.js has no "usage"$/],
    ['doctor/lazy.js', "module.exports = { name: 'lazy' };", /scripts\/doctor\/lazy\.js has no function "run"$/],
    ['entries/start.js', "module.exports = { name: 'begin', run() {} };", /scripts\/entries\/start\.js has the name "begin", the file name says "start"$/],
    ['gates/spec.js', 'module.exports = { documents() {}, lints() {}, summary() {} };', /scripts\/gates\/spec\.js has no function "canApprove"$/],
  ];
  for (const [rel, source, expected] of cases) {
    withCopy((copy) => {
      const file = path.join(copy.root, 'scripts', ...rel.split('/'));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, source);
      const r = runOn(copy);
      assert.strictEqual(r.code, 1, rel);
      assert.match(r.lines[1], expected);
    });
  }
  withCopy((copy) => {
    fs.mkdirSync(path.join(copy.root, 'scripts', 'gates'));
    fs.writeFileSync(path.join(copy.root, 'scripts', 'gates', 'spec.js'), 'module.exports = { documents() {}, lints() {}, summary() {}, canApprove() {} };');
    const r = runOn(copy);
    assert.strictEqual(r.code, 0);
    assert.strictEqual(r.lines[1], 'ok   2 modules: 15 modules load and have the right shape');
  });
});

test('fails on a missing or broken hooks file and on a script path with another letter case', () => {
  const hooks = (copy) => path.join(copy.root, 'hooks', 'hooks.json');
  withCopy((copy) => {
    fs.rmSync(hooks(copy));
    const r = runOn(copy);
    assert.strictEqual(r.code, 1);
    assert.strictEqual(r.lines[2], 'FAIL 3 hooks file: hooks/hooks.json is missing');
  });
  withCopy((copy) => {
    fs.writeFileSync(hooks(copy), '{ "hooks": ');
    assert.match(runOn(copy).lines[2], /^FAIL 3 hooks file: hooks\/hooks\.json does not parse: /);
  });
  withCopy((copy) => {
    edit(hooks(copy), 'scripts/hook-entry.js', 'scripts/Hook-Entry.js');
    const r = runOn(copy);
    assert.strictEqual(r.code, 1);
    assert.strictEqual(r.lines[2], 'FAIL 3 hooks file: hooks/hooks.json names "scripts/Hook-Entry.js", which does not exist with this exact letter case');
  });
  withCopy((copy) => {
    fs.writeFileSync(hooks(copy), '{ "hooks": {} }');
    assert.strictEqual(runOn(copy).lines[2], 'FAIL 3 hooks file: hooks/hooks.json names no script of the plugin');
  });
});

test('existsExact compares every segment with the exact letter case', () => {
  withCopy((copy) => {
    assert.strictEqual(realSelftest.existsExact(copy.root, 'scripts/lib/store.js'), true);
    assert.strictEqual(realSelftest.existsExact(copy.root, 'scripts\\lib\\store.js'), true);
    assert.strictEqual(realSelftest.existsExact(copy.root, 'scripts/Lib/store.js'), false);
    assert.strictEqual(realSelftest.existsExact(copy.root, 'scripts/lib/Store.js'), false);
    assert.strictEqual(realSelftest.existsExact(copy.root, 'scripts/lib/none.js'), false);
  });
});

test('the store walk fails when the store lets a CLI call approve', () => {
  withCopy((copy) => {
    edit(path.join(copy.root, 'scripts', 'lib', 'events.js'), /return Boolean\(EVENTS\[type\] && EVENTS\[type\]\.typed\);/, 'return false;');
    const r = runOn(copy);
    assert.strictEqual(r.code, 1);
    assert.strictEqual(r.lines[3], 'FAIL 4 store walk: step "approval needs a typed command": an approval with origin "cli" was accepted');
  });
});

test('the store walk fails when an edited approved document keeps the lock open', () => {
  withCopy((copy) => {
    edit(path.join(copy.root, 'scripts', 'lib', 'state.js'), /function sameHashes\(recorded, current\) \{/, 'function sameHashes(recorded, current) {\n  return true;');
    const r = runOn(copy);
    assert.strictEqual(r.code, 1);
    assert.match(r.lines[3], /^FAIL 4 store walk: step "edit of the approved document": the code lock is "open" \(approved\), expected "locked" \(stale\)$/);
  });
});

test('gate probe: a missing hook entry is a warning, a hook that allows is a failure', () => {
  withCopy((copy) => {
    fs.renameSync(path.join(copy.root, 'scripts', 'hook-entry.js'), path.join(copy.root, 'scripts', 'other.js'));
    edit(path.join(copy.root, 'hooks', 'hooks.json'), 'scripts/hook-entry.js', 'scripts/other.js');
    const r = runOn(copy);
    assert.strictEqual(r.code, 0);
    assert.strictEqual(r.lines[4], 'warn 5 gate probe: scripts/hook-entry.js is missing: the gate hook was not probed');
    assert.strictEqual(r.lines[5], 'selftest: 4 ok, 1 warn, 0 fail');
  });
  withCopy((copy) => {
    fs.writeFileSync(path.join(copy.root, 'scripts', 'hook-entry.js'), 'process.exit(0);\n');
    const r = runOn(copy);
    assert.strictEqual(r.code, 1);
    assert.strictEqual(r.lines[4], 'FAIL 5 gate probe: the gate hook exited 0 for a code edit in a locked repository, expected 2');
  });
  withCopy((copy) => {
    fs.writeFileSync(path.join(copy.root, 'scripts', 'hook-entry.js'), "throw new Error('crash');\n");
    assert.match(runOn(copy).lines[4], /^FAIL 5 gate probe: the gate hook exited 1 /);
  });
});

test('step 1 fails on an old Node and on a bin file that is not executable', { skip: process.platform === 'win32' }, () => {
  withCopy((copy) => {
    assert.strictEqual(runOn(copy, [], { nodeVersion: '16.20.2' }).lines[0], 'FAIL 1 node and bin: Node 16.20.2 is too old (need 22)');
    fs.chmodSync(path.join(copy.root, 'bin', 'forgectl'), 0o644);
    const r = runOn(copy);
    assert.strictEqual(r.code, 1);
    assert.match(r.lines[0], /^FAIL 1 node and bin: bin\/forgectl is not executable/);
    fs.rmSync(path.join(copy.root, 'bin', 'forgectl'));
    assert.strictEqual(runOn(copy).lines[0], 'FAIL 1 node and bin: bin/forgectl is missing');
    assert.match(runOn(copy, [], { platform: 'win32' }).lines[0], /^ok   1 node and bin: /);
  });
});

test('--full runs the shipped tests and prints the counts; claude is skipped when it is not found', () => {
  withCopy((copy) => {
    const full = { claude: 'forge-no-such-program-' + process.pid };
    const first = runOn(copy, ['--full'], full);
    assert.strictEqual(first.lines[5], 'ok   6 tests: skipped: this copy ships no tests folder');
    assert.strictEqual(first.lines[6], 'ok   7 plugin validate: skipped: claude was not found on PATH');
    fs.mkdirSync(path.join(copy.root, 'tests'));
    const pass = "const test = require('node:test');\ntest('one', () => {});\ntest('two', () => {});\n";
    fs.writeFileSync(path.join(copy.root, 'tests', 'a.test.js'), pass);
    const r = runOn(copy, ['--full'], full);
    assert.strictEqual(r.code, 0);
    assert.strictEqual(r.lines[5], 'ok   6 tests: 2 tests run, 0 failed');
    assert.strictEqual(r.lines[7], 'selftest: 7 ok, 0 warn, 0 fail');
    fs.writeFileSync(path.join(copy.root, 'tests', 'b.test.js'), "require('node:test')('bad', () => { throw new Error('no'); });\n");
    const bad = runOn(copy, ['--full'], full);
    assert.strictEqual(bad.code, 1);
    assert.strictEqual(bad.lines[5], 'FAIL 6 tests: 1 of 3 tests failed (exit 1)');
  });
});

test('an unknown argument is a usage error', () => {
  withCopy((copy) => {
    const r = runOn(copy, ['--fast']);
    assert.strictEqual(r.code, 2);
    assert.strictEqual(r.err, 'forgectl selftest: usage: forgectl selftest [--full]\n');
    assert.strictEqual(r.out, '');
  });
});

test('selfwalk.walk: seven ok steps inside the work folder; a bad work folder gives a failed step, no throw', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-selfwalk-')));
  try {
    const walked = selfwalk.walk(dir);
    assert.strictEqual(walked.ok, true);
    assert.strictEqual(walked.steps.length, 7);
    assert.ok(walked.top.startsWith(dir));
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['forge-home', 'walk']);
    fs.writeFileSync(path.join(dir, 'a-file'), 'x');
    const bad = selfwalk.walk(path.join(dir, 'a-file'));
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.steps.length, 1);
    assert.strictEqual(bad.steps[0].ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

const complete = ['bin/forgectl', 'hooks/hooks.json', 'scripts/hook-entry.js'].every((rel) => fs.existsSync(path.join(ROOT, rel)));

test('passes on this repository', { skip: complete ? false : 'the plugin is not complete yet: bin/forgectl, hooks/hooks.json or scripts/hook-entry.js is missing' }, () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-selftest-real-')));
  try {
    let out = '';
    const ctx = ctxFor(dir, { command: 'selftest', env: { FORGE_HOME: path.join(dir, 'home') }, stream: { write(t) { out += t; return true; } } });
    const code = realSelftest.run(ctx, []);
    ctx.out.finish();
    assert.strictEqual(code, 0, out);
    assert.ok(out.split('\n').filter(Boolean).length <= 40);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
