'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, ctxFor, touchAlive, isolateGit } = require('./helpers/store');
const registry = require('../scripts/lib/registry');

isolateGit();

const check = (name) => require('../scripts/doctor/' + name);
const FIXTURES = path.join(__dirname, 'fixtures', '01');
const NAMES = ['claude-version', 'config', 'control-folder', 'git', 'hooks-alive', 'node', 'path-shadow', 'personal-folder', 'platform', 'plugin'];
const QUICK = ['config', 'control-folder', 'hooks-alive', 'node', 'personal-folder', 'platform', 'plugin'];

function withRepo(fn, options) {
  const repo = makeRepo(Object.assign({ files: { 'src/app.js': 'x\n' } }, options));
  try {
    return fn(repo);
  } finally {
    repo.cleanup();
  }
}

function withDir(fn) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-doctor-')));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function age(file, seconds) {
  const then = new Date(Date.now() - seconds * 1000);
  fs.utimesSync(file, then, then);
}

test('the ten checks exist, are named like their file and mark quick as the spec says', () => {
  for (const name of NAMES) {
    const mod = check(name);
    assert.strictEqual(mod.name, name);
    assert.strictEqual(typeof mod.run, 'function');
    assert.strictEqual(mod.quick === true, QUICK.includes(name), name);
  }
});

test('node: ok for one Node 22 or newer', () => {
  const r = check('node').judge({ cli: { version: 'v22.11.0', path: '/a/node' }, hook: { version: 'v22.11.0', path: '/a/node' }, samePath: true });
  assert.deepStrictEqual(r, { status: 'ok', line: 'Node v22.11.0 for the CLI and the hooks', fix: '' });
  withRepo((repo) => {
    const ctx = armFixture(repo);
    assert.strictEqual(check('node').run(ctx).status, 'ok');
  });
});

test('node: fail for an old CLI Node and for an old hook Node; warn for two paths and for no hook', () => {
  const node = check('node');
  const old = node.judge({ cli: { version: 'v16.20.2', path: '/a/node' }, hook: null, samePath: false });
  assert.strictEqual(old.status, 'fail');
  assert.strictEqual(old.line, 'Node v16.20.2 is too old (need 22)');
  const hook = node.judge({ cli: { version: 'v22.1.0', path: '/a/node' }, hook: { version: 'v14.0.0', path: '/old/node' }, samePath: false });
  assert.strictEqual(hook.status, 'fail');
  assert.strictEqual(hook.line, 'Node v14.0.0 is too old (need 22)');
  assert.match(hook.fix, /\/old\/node/);
  const two = node.judge({ cli: { version: 'v22.1.0', path: '/a/node' }, hook: { version: 'v24.0.0', path: '/b/node' }, samePath: false });
  assert.strictEqual(two.status, 'warn');
  assert.strictEqual(two.line, 'the hooks use /b/node (v24.0.0), the CLI uses /a/node (v22.1.0)');
  assert.strictEqual(node.judge({ cli: { version: 'v20.11.0', path: '/a/node' }, hook: null, samePath: false }).status, 'fail', 'Node 20 is under the floor');
  assert.strictEqual(node.judge({ cli: { version: 'v20.11.0', path: '/a/node' }, hook: null, samePath: false, min: 18 }).status, 'warn', 'the floor comes from plugin.json');
  withRepo((repo) => {
    assert.strictEqual(check('node').run(ctxFor(repo)).status, 'warn');
  });
});

test('hooks-alive: ok after a hook touched the file', () => {
  withRepo((repo) => {
    const r = check('hooks-alive').run(armFixture(repo));
    assert.strictEqual(r.status, 'ok');
    assert.match(r.line, /^a hook ran \d+ s ago$/);
  });
});

test('hooks-alive: fail when the file is old or missing; warn outside a repository', () => {
  const fix = 'start a new session. If it stays: claude plugin list, node --version, then /forge:doctor';
  withRepo((repo) => {
    const ctx = armFixture(repo);
    age(touchAlive(repo), 14 * 60);
    ctx.reload();
    assert.deepStrictEqual(check('hooks-alive').run(ctx), { status: 'fail', line: 'no hook has run in this repository for 14 min', fix });
    age(touchAlive(repo), 61);
    ctx.reload();
    assert.strictEqual(check('hooks-alive').run(ctx).line, 'no hook has run in this repository for 61 s');
  });
  withRepo((repo) => {
    assert.deepStrictEqual(check('hooks-alive').run(ctxFor(repo)), { status: 'fail', line: 'no hook has ever run in this repository', fix });
  });
  withDir((dir) => {
    const r = check('hooks-alive').run(ctxFor(dir, { env: { FORGE_HOME: path.join(dir, 'home') } }));
    assert.strictEqual(r.status, 'warn');
    assert.strictEqual(r.line, 'not in a git repository: hooks cannot be checked here');
  });
});

test('claude-version: reads AI_AGENT first, then the running copy, then claude on PATH', () => {
  const cv = check('claude-version');
  const calls = [];
  const runner = (answers) => (program) => {
    calls.push(program);
    return answers[program] || { code: 127, stdout: '' };
  };
  assert.deepStrictEqual(cv.detect({ AI_AGENT: 'claude-code_2-1-335_agent' }, runner({})), { version: [2, 1, 335], source: 'this session' });
  assert.deepStrictEqual(calls, []);
  const copy = cv.detect({ CLAUDE_CODE_EXECPATH: '/app/claude' }, runner({ '/app/claude': { code: 0, stdout: '2.1.340 (Claude Code)\n' } }));
  assert.deepStrictEqual(copy, { version: [2, 1, 340], source: 'the running copy' });
  calls.length = 0;
  const onPath = cv.detect({ CLAUDE_CODE_EXECPATH: '/app/claude' }, runner({ claude: { code: 0, stdout: '2.1.332 (Claude Code)\n' } }));
  assert.deepStrictEqual(onPath, { version: [2, 1, 332], source: 'claude on PATH' });
  assert.deepStrictEqual(calls, ['/app/claude', 'claude']);
  assert.strictEqual(cv.detect({}, runner({})), null);
});

test('claude-version: ok, too old, not found; the needed version comes from plugin.json', () => {
  const cv = check('claude-version');
  withDir((dir) => {
    assert.strictEqual(cv.needed(dir), null);
    fs.mkdirSync(path.join(dir, '.claude-plugin'));
    fs.writeFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), '\ufeff{"name":"forge","version":"1.0.0","engines":{"claude-code":">=2.1.332"}}\r\n');
    assert.deepStrictEqual(cv.needed(dir), [2, 1, 332]);
  });
  const min = [2, 1, 332];
  assert.deepStrictEqual(cv.judge({ found: { version: [2, 1, 335], source: 'this session' }, min }), { status: 'ok', line: 'Claude Code 2.1.335 (needs >= 2.1.332)', fix: '' });
  assert.strictEqual(cv.judge({ found: { version: [2, 1, 332], source: 'x' }, min }).status, 'ok');
  assert.strictEqual(cv.judge({ found: { version: [2, 2, 0], source: 'x' }, min }).status, 'ok');
  assert.deepStrictEqual(cv.judge({ found: { version: [2, 1, 300], source: 'x' }, min }),
    { status: 'fail', line: 'Claude Code 2.1.300 is older than 2.1.332', fix: 'update Claude Code (desktop app: update the app)' });
  assert.strictEqual(cv.judge({ found: { version: [1, 9, 999], source: 'x' }, min }).status, 'fail');
  const none = cv.judge({ found: null, min });
  assert.strictEqual(none.status, 'warn');
  assert.strictEqual(none.line, 'claude not found on PATH: in the desktop app check the version with /status');
  assert.strictEqual(none.fix, 'forge needs Claude Code >= 2.1.332');
  assert.strictEqual(cv.judge({ found: { version: [2, 1, 335], source: 'x' }, min: null }).status, 'warn');
});

test('git: ok for 2.30 and newer, on this machine too', () => {
  const git = check('git');
  assert.deepStrictEqual(git.judge({ code: 0, stdout: 'git version 2.39.5 (Apple Git-154)\n', reftable: false }), { status: 'ok', line: 'git 2.39.5 (Apple Git-154)', fix: '' });
  assert.strictEqual(git.judge({ code: 0, stdout: 'git version 2.30.0\n', reftable: false }).status, 'ok');
  assert.strictEqual(git.judge({ code: 0, stdout: 'git version 3.0.1\n', reftable: false }).status, 'ok');
  withRepo((repo) => {
    assert.strictEqual(git.run(ctxFor(repo)).status, 'ok');
  });
});

test('git: fail when old or missing; warn on reftable', () => {
  const git = check('git');
  const old = git.judge({ code: 0, stdout: 'git version 2.29.2.windows.1\n', reftable: false });
  assert.strictEqual(old.status, 'fail');
  assert.strictEqual(old.line, 'git 2.29.2.windows.1 is too old (need 2.30)');
  assert.strictEqual(git.judge({ code: 0, stdout: 'git version 1.9.5\n', reftable: false }).status, 'fail');
  assert.deepStrictEqual(git.judge({ code: 127, stdout: '', reftable: false }).line, 'git not found on PATH');
  withRepo((repo) => {
    const ctx = ctxFor(repo);
    assert.strictEqual(git.usesReftable(ctx.repo), false);
    fs.appendFileSync(path.join(ctx.repo.commonDir, 'config'), '[extensions]\r\n\trefStorage = reftable\r\n');
    assert.strictEqual(git.usesReftable(ctx.repo), true);
    const r = git.judge({ code: 0, stdout: 'git version 2.45.0\n', reftable: true });
    assert.strictEqual(r.status, 'warn');
    assert.strictEqual(r.line, 'forge starts git to read the branch here: slower hooks');
    fs.writeFileSync(path.join(ctx.repo.commonDir, 'config'), '[core]\n\tbare = false\n');
  });
});

test('control-folder: ok for an armed feature, for a repo without forge and outside a repo', () => {
  withRepo((repo) => {
    const r = check('control-folder').run(armFixture(repo));
    assert.deepStrictEqual(r, { status: 'ok', line: 'writable, 1 feature record, every ledger reads without damage', fix: '' });
  });
  withRepo((repo) => {
    assert.strictEqual(check('control-folder').run(ctxFor(repo)).status, 'ok');
  });
  withDir((dir) => {
    assert.strictEqual(check('control-folder').run(ctxFor(dir, { env: { FORGE_HOME: path.join(dir, 'home') } })).status, 'ok');
  });
});

test('control-folder: fail on a damaged ledger, a missing ledger and a broken registry', () => {
  for (const [fixture, why] of [['ledger-broken-line.jsonl', /line \d+/], ['ledger-gap.jsonl', /missing/], ['ledger-newer.jsonl', /line \d+/]]) {
    withRepo((repo) => {
      const ctx = armFixture(repo);
      fs.copyFileSync(path.join(FIXTURES, fixture), ctx.feature.paths.ledger);
      const r = check('control-folder').run(ctx);
      assert.strictEqual(r.status, 'fail', fixture);
      assert.match(r.line, /^feature "feat": the ledger is damaged at line \d+ \(/);
      assert.match(r.line, why);
      assert.strictEqual(r.fix, 'the user types: /forge:approve adopt');
    });
  }
  withRepo((repo) => {
    const ctx = armFixture(repo);
    fs.rmSync(ctx.feature.dir, { recursive: true, force: true });
    let r = check('control-folder').run(ctx);
    assert.strictEqual(r.status, 'fail');
    assert.strictEqual(r.line, `feature "feat": the feature folder is missing, but the protected store holds it as armed on branch "${ctx.branch}". Code writes there stay locked`);
    assert.strictEqual(r.fix, `restore the folder ${ctx.feature.dir} from a backup, or the user types: /forge:approve adopt`);
    fs.writeFileSync(path.join(ctx.controlRoot, 'registry.json'), '{"v":1,"branches":{}}');
    r = check('control-folder').run(ctx);
    assert.strictEqual(r.status, 'fail');
    assert.match(r.line, /^feature "feat": the feature folder is missing, but the protected store/);
    fs.rmSync(path.join(ctx.controlRoot, 'approvals', '_features.jsonl'));
    assert.strictEqual(check('control-folder').run(ctx).status, 'ok');
  });
  withRepo((repo) => {
    const ctx = armFixture(repo);
    fs.rmSync(path.join(ctx.controlRoot, 'approvals', '_features.jsonl'));
    fs.rmSync(ctx.feature.dir, { recursive: true, force: true });
    const r = check('control-folder').run(ctx);
    assert.strictEqual(r.status, 'fail');
    assert.strictEqual(r.line, 'feature "feat": the ledger is missing or empty');
  });
  withRepo((repo) => {
    const ctx = armFixture(repo);
    fs.copyFileSync(path.join(FIXTURES, 'registry-broken.json'), path.join(ctx.controlRoot, 'registry.json'));
    const r = check('control-folder').run(ctx);
    assert.strictEqual(r.status, 'fail');
    assert.match(r.line, /^registry\.json is damaged: /);
    assert.match(r.fix, /^forgectl doctor --repair\. The broken file is .+registry\.json$/);
  });
});

test('control-folder: the folder is there but the ledger is empty: fail with the adopt fix, not "folder is missing"', () => {
  withRepo((repo) => {
    const ctx = armFixture(repo);
    fs.writeFileSync(ctx.feature.paths.ledger, '');
    const r = check('control-folder').run(ctx);
    assert.strictEqual(r.status, 'fail');
    assert.strictEqual(r.line, `feature "feat": the feature folder is there, but its ledger is missing or empty, and the protected store holds it as armed on branch "${ctx.branch}". Code writes there stay locked`);
    assert.strictEqual(r.fix, 'the user types: /forge:approve adopt');
  });
});

test('control-folder: warn when an approved copy does not give its approved text', () => {
  withRepo((repo) => {
    const helper = require('./helpers/store');
    const approved = require('../scripts/lib/approved');
    const ctx = armFixture(repo);
    const spec = 'docs/feat/spec.md';
    repo.write(spec, '# Spec\n');
    helper.approveFixture(ctx, 'spec', [spec]);
    const fresh = ctxFor(repo);
    const copy = path.join(approved.dir(fresh, 'spec'), 'docs', 'feat', 'spec.md');
    let r = check('control-folder').run(fresh);
    assert.strictEqual(r.status, 'warn');
    assert.strictEqual(r.line, 'feature "feat": the approved copy of docs/feat/spec.md (gate spec) is missing or does not match the approval');
    assert.strictEqual(r.fix, 'forgectl propose spec, then the user types: /forge:approve spec [<id>]');
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.writeFileSync(copy, '# Spec\n');
    assert.strictEqual(check('control-folder').run(fresh).status, 'ok');
    fs.writeFileSync(copy, '# Spec, edited in the copy\n');
    assert.strictEqual(check('control-folder').run(fresh).status, 'warn');
  });
});

test('control-folder: warn on a stale lock, a temp file and a branch that is gone; an unsealed approval is left to the sandbox check', () => {
  withRepo((repo) => {
    const ctx = armFixture(repo);
    fs.mkdirSync(ctx.feature.paths.lock);
    assert.strictEqual(check('control-folder').run(ctx).status, 'ok');
    age(ctx.feature.paths.lock, 31);
    assert.deepStrictEqual(check('control-folder').run(ctx), { status: 'warn', line: 'stale lock feat/lock', fix: 'forgectl clean' });
    fs.rmdirSync(ctx.feature.paths.lock);
    fs.mkdirSync(path.join(ctx.controlRoot, 'registry.lock'));
    age(path.join(ctx.controlRoot, 'registry.lock'), 31);
    assert.strictEqual(check('control-folder').run(ctx).line, 'stale lock registry.lock');
    fs.rmdirSync(path.join(ctx.controlRoot, 'registry.lock'));
    fs.writeFileSync(path.join(ctx.feature.dir, 'control.json.tmp-123-456'), '{');
    fs.writeFileSync(path.join(ctx.controlRoot, 'registry.json.tmp-1-2'), '{');
    const r = check('control-folder').run(ctx);
    assert.deepStrictEqual(r, { status: 'warn', line: 'temp file registry.json.tmp-1-2 (and 1 more)', fix: 'forgectl clean' });
  });
  withRepo((repo) => {
    const ctx = armFixture(repo);
    registry.write(ctx.controlRoot, (reg) => {
      reg.branches['forge/feat/gone'] = { feature: 'feat', kind: 'child', state: 'armed', parent: 'main', since: 'x' };
    });
    const r = check('control-folder').run(ctx);
    assert.strictEqual(r.status, 'warn');
    assert.strictEqual(r.line, 'feature "feat": its branch "forge/feat/gone" no longer exists');
  });
  withRepo((repo) => {
    const ctx = armFixture(repo);
    fs.copyFileSync(path.join(FIXTURES, 'ledger-forged-approval.jsonl'), ctx.feature.paths.ledger);
    assert.strictEqual(check('control-folder').run(ctx).status, 'ok');
    const found = check('sandbox').forgeries(ctx.controlRoot);
    assert.strictEqual(found[0], 'feature "feat": ledger event 4 (gate.approved)');
    assert.ok(found.slice(1).every((line) => /^feature "feat": the ledger \w+ differs from the protected record$/.test(line)), JSON.stringify(found));
  });
});

test('personal-folder: ok, and it makes the folder', () => {
  withDir((dir) => {
    const ctx = ctxFor(dir, { env: { FORGE_HOME: path.join(dir, 'deep', 'forge home') } });
    const r = check('personal-folder').run(ctx);
    assert.strictEqual(r.status, 'ok');
    assert.match(r.line, /is writable, no config\.json \(defaults\)$/);
    fs.writeFileSync(path.join(ctx.personal, 'config.json'), '\ufeff{ "v": 1, "selfApprove": false }\r\n');
    assert.match(check('personal-folder').run(ctx).line, /is writable, config\.json parses$/);
    assert.deepStrictEqual(fs.readdirSync(ctx.personal), ['config.json']);
  });
});

test('personal-folder: fail on a broken config.json, a folder that cannot be made and a git repository', () => {
  withDir((dir) => {
    const ctx = ctxFor(dir, { env: { FORGE_HOME: path.join(dir, 'home') } });
    fs.mkdirSync(ctx.personal);
    fs.writeFileSync(path.join(ctx.personal, 'config.json'), '{ "selfApprove": tru');
    const r = check('personal-folder').run(ctx);
    assert.strictEqual(r.status, 'fail');
    assert.strictEqual(r.line, 'config.json is broken: forge uses the defaults');
    assert.ok(r.fix.startsWith('fix or delete ' + path.join(ctx.personal, 'config.json') + ': '));
    fs.rmSync(path.join(ctx.personal, 'config.json'));
    fs.mkdirSync(path.join(ctx.personal, '.git'));
    assert.match(check('personal-folder').run(ctx).line, /^the personal folder is a git repository: /);
  });
  withDir((dir) => {
    fs.writeFileSync(path.join(dir, 'a-file'), 'x');
    const r = check('personal-folder').run(ctxFor(dir, { env: { FORGE_HOME: path.join(dir, 'a-file', 'forge') } }));
    assert.strictEqual(r.status, 'fail');
    assert.match(r.line, /^the personal folder is not writable: /);
  });
  withRepo((repo) => {
    const r = check('personal-folder').run(ctxFor(repo, { env: { FORGE_HOME: path.join(repo.top, 'personal') } }));
    assert.strictEqual(r.status, 'warn');
    assert.match(r.line, /^the personal folder is inside the git repository /);
  });
});

function fakeProgram(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name || (process.platform === 'win32' ? 'forgectl.cmd' : 'forgectl'));
  fs.writeFileSync(file, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', { mode: 0o755 });
  return file;
}

test('path-shadow: ok when the first forgectl in PATH is the one of the plugin, or there is none', () => {
  const shadow = check('path-shadow');
  withDir((dir) => {
    const plugin = path.join(dir, 'plug in');
    const own = fakeProgram(path.join(plugin, 'bin'));
    const env = { PATH: [path.join(dir, 'empty'), path.join(plugin, 'bin')].join(path.delimiter) };
    assert.strictEqual(shadow.firstOnPath(env, process.platform), own);
    assert.strictEqual(shadow.judge(own, plugin).status, 'ok');
    assert.strictEqual(shadow.firstOnPath({ PATH: path.join(dir, 'empty') }, process.platform), null);
    assert.strictEqual(shadow.judge(null, plugin).status, 'ok');
  });
});

test('path-shadow: warn when another forgectl is earlier in PATH', () => {
  const shadow = check('path-shadow');
  withDir((dir) => {
    const plugin = path.join(dir, 'plugin');
    fakeProgram(path.join(plugin, 'bin'));
    const other = fakeProgram(path.join(dir, 'usr local', 'bin'));
    const env = { PATH: [path.join(dir, 'usr local', 'bin'), path.join(plugin, 'bin')].join(path.delimiter) };
    const first = shadow.firstOnPath(env, process.platform);
    assert.strictEqual(first, other);
    assert.deepStrictEqual(shadow.judge(first, plugin), {
      status: 'warn', line: `another "forgectl" is earlier in PATH: ${other}`,
      fix: 'remove it or call the plugin one; forge skills may start the wrong program',
    });
    if (process.platform !== 'win32') {
      fs.chmodSync(other, 0o644);
      assert.strictEqual(shadow.firstOnPath(env, process.platform), path.join(plugin, 'bin', 'forgectl'));
    }
  });
});

test('path-shadow: with the pathcheck library a foreign forgectl anywhere in PATH is a warning; a fault of the library is not hidden', () => {
  const shadow = check('path-shadow');
  withDir((dir) => {
    const plugin = path.join(dir, 'plug in');
    const own = fakeProgram(path.join(plugin, 'bin'));
    const env = { PATH: path.join(plugin, 'bin') };
    const calls = [];
    const none = { findForeign(name, givenEnv, ownBin) { calls.push([name, givenEnv, ownBin]); return []; } };
    assert.strictEqual(shadow.inspect(plugin, { env, pathcheck: none }).status, 'ok');
    assert.deepStrictEqual(calls, [['forgectl', env, path.join(plugin, 'bin')]]);
    const later = path.join(dir, 'later', 'forgectl');
    const two = { findForeign: () => [{ dir: path.join(dir, 'later'), file: later }, { dir: path.join(dir, 'third'), file: 'forgectl' }] };
    assert.deepStrictEqual(shadow.inspect(plugin, { env, pathcheck: two }), {
      status: 'warn', line: `another "forgectl" is in PATH: ${later} (and 1 more)`,
      fix: 'remove it or call the plugin one; forge skills may start the wrong program',
    });
    const relative = { findForeign: () => [{ dir: path.join(dir, 'third'), file: 'forgectl' }] };
    assert.strictEqual(shadow.inspect(plugin, { env, pathcheck: relative }).line, `another "forgectl" is in PATH: ${path.join(dir, 'third', 'forgectl')}`);
    assert.strictEqual(shadow.inspect(plugin, { env, pathcheck: null }).status, 'ok', 'no library: the own PATH scan');
    assert.strictEqual(shadow.firstOnPath(env, process.platform), own);
    assert.throws(() => shadow.inspect(plugin, { env, pathcheck: { findForeign() { throw new Error('scan broke'); } } }), /scan broke/);
    assert.ok(['ok', 'warn'].includes(shadow.run({ pluginRoot: plugin }).status), 'run works with or without the library');
  });
});

function pluginAt(root, text) {
  fs.mkdirSync(path.join(root, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), text === undefined ? '{"name":"forge","version":"1.2.3"}\n' : text);
  return root;
}

test('plugin: ok with the version, the install kind and the root', () => {
  const plugin = check('plugin');
  withDir((dir) => {
    const config = path.join(dir, 'config');
    const dev = pluginAt(path.join(dir, 'src', 'forge'));
    assert.deepStrictEqual(plugin.inspect(dev, config), { status: 'ok', line: `forge 1.2.3, install kind plugin-dir, root ${dev}`, fix: '' });
    const cached = pluginAt(path.join(config, 'plugins', 'cache', 'forge', 'forge', '1.2.3'));
    assert.match(plugin.inspect(cached, config).line, /^forge 1\.2\.3, install kind cache, root /);
    const other = pluginAt(path.join(config, 'plugins', 'marketplaces', 'forge', 'plugins', 'forge'));
    assert.match(plugin.inspect(other, config).line, /install kind other/);
    assert.strictEqual(plugin.configDir({ CLAUDE_CONFIG_DIR: config }), config);
  });
});

test('plugin: fail without a readable plugin.json; warn on two forge folders in the cache', () => {
  const plugin = check('plugin');
  withDir((dir) => {
    const config = path.join(dir, 'config');
    const missing = plugin.inspect(path.join(dir, 'nowhere'), config);
    assert.strictEqual(missing.status, 'fail');
    assert.match(missing.line, /^plugin\.json cannot be read: the file is missing$/);
    assert.strictEqual(plugin.inspect(pluginAt(path.join(dir, 'broken'), '{"name":'), config).status, 'fail');
    assert.strictEqual(plugin.inspect(pluginAt(path.join(dir, 'no-version'), '{"name":"forge"}'), config).status, 'fail');
    const first = pluginAt(path.join(config, 'plugins', 'cache', 'forge', 'forge', '1.2.3'));
    pluginAt(path.join(config, 'plugins', 'cache', 'forge', 'forge', '1.2.4'));
    assert.strictEqual(plugin.inspect(first, config).status, 'ok');
    pluginAt(path.join(config, 'plugins', 'cache', 'other-market', 'forge', '1.0.0'));
    const two = plugin.inspect(first, config);
    assert.strictEqual(two.status, 'warn');
    assert.match(two.line, /^2 "forge" plugin folders are in the plugin cache: /);
  });
});

test('platform: ok with the OS, the case rule of the volume and core.autocrlf', () => {
  const platform = check('platform');
  withRepo((repo) => {
    const ctx = armFixture(repo);
    const r = platform.run(ctx);
    assert.strictEqual(r.status, 'ok');
    assert.ok(r.line.startsWith(`${process.platform} ${os.release()} ${process.arch}, volume case-`));
    assert.ok(r.line.endsWith('core.autocrlf in the repo config: false'));
    assert.strictEqual(typeof platform.caseSensitive(ctx.repo), 'boolean');
    assert.strictEqual(platform.autocrlf(ctx.repo), 'false');
  });
  withDir((dir) => {
    const r = platform.run(ctxFor(dir, { env: { FORGE_HOME: path.join(dir, 'home') } }));
    assert.strictEqual(r.status, 'ok');
    assert.match(r.line, /not in a git repository$/);
  });
  assert.strictEqual(platform.judge({ os: 'x', inRepo: true, sensitive: false, autocrlf: null, clash: ['docs', 'Docs'] }).status, 'ok');
});

test('platform: warn on a case-sensitive volume with two docs folders that differ by case only', () => {
  const platform = check('platform');
  const r = platform.judge({ os: 'linux 6 x64', inRepo: true, sensitive: true, autocrlf: 'input', clash: ['docs', 'Docs'] });
  assert.strictEqual(r.status, 'warn');
  assert.strictEqual(r.line, 'two docs folders differ by letter case only: docs, Docs');
  withRepo((repo) => {
    const ctx = ctxFor(repo);
    fs.mkdirSync(path.join(repo.top, 'docs'));
    let made = true;
    try {
      fs.mkdirSync(path.join(repo.top, 'Docs'));
    } catch (err) {
      made = false;
    }
    assert.strictEqual(platform.caseSensitive(ctx.repo), made);
    assert.strictEqual(platform.run(ctx).status, made ? 'warn' : 'ok');
  });
});

test('config: prints selfApprove, the roles and the allow rule; never fails', () => {
  const config = check('config');
  assert.deepStrictEqual(config.judge({ selfApprove: false, roles: {} }, null),
    { status: 'ok', line: 'selfApprove off | roles: none | allow rule to add: Bash(forgectl *)', fix: '' });
  assert.deepStrictEqual(config.judge({ selfApprove: true, roles: { reviewer: 'my-reviewer', builder: 'b' } }, null),
    { status: 'ok', line: 'selfApprove on | roles: builder -> b, reviewer -> my-reviewer', fix: '' });
  withDir((dir) => {
    const ctx = ctxFor(dir, { env: { FORGE_HOME: path.join(dir, 'home') } });
    assert.strictEqual(config.run(ctx).line, 'selfApprove off | roles: none | allow rule to add: Bash(forgectl *)');
    fs.mkdirSync(ctx.personal, { recursive: true });
    fs.writeFileSync(path.join(ctx.personal, 'config.json'), 'not json');
    ctx.reload();
    const broken = config.run(ctx);
    assert.strictEqual(broken.status, 'ok');
    assert.match(broken.line, /config\.json is broken/);
  });
});
