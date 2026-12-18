'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, ctxFor, isolateGit } = require('./helpers/store');
const doctor = require('../scripts/commands/doctor');
const entry = require('../scripts/entries/doctor');

isolateGit();

const CHECKS = {
  'a-ok': "module.exports = { name: 'a-ok', quick: true, run() { return { status: 'ok', line: 'fine', fix: '' }; } };",
  'b-warn': "module.exports = { name: 'b-warn', run() { return { status: 'warn', line: 'look at this', fix: 'do that' }; } };",
  'c-fail': "module.exports = { name: 'c-fail', quick: true, run: async () => ({ status: 'fail', line: 'it is broken', fix: 'repair it' }) };",
  'd-throws': "module.exports = { name: 'd-throws', run() { throw new Error('boom'); } };",
  'e-hangs': "module.exports = { name: 'e-hangs', run() { return new Promise(() => {}); } };",
  'f-no-run': "module.exports = { name: 'f-no-run' };",
  'g-bad-status': "module.exports = { name: 'g-bad-status', run() { return { status: 'green' }; } };",
  'h-ok': "module.exports = { name: 'h-ok', run() { return { status: 'ok', line: 'also fine' }; } };",
};

function setup(names, options) {
  const repo = makeRepo({ files: { 'src/app.js': 'x\n' } });
  const dir = path.join(repo.root, 'checks');
  fs.mkdirSync(dir);
  for (const name of names) fs.writeFileSync(path.join(dir, name + '.js'), (options && options.source && options.source[name]) || CHECKS[name]);
  const io = { out: '', err: '' };
  const ctx = (options && options.arm ? armFixture : ctxFor)(repo, options && options.arm ? { feature: 'inv-export', ctx: { stream: { write(t) { io.out += t; return true; } } } } : { stream: { write(t) { io.out += t; return true; } } });
  ctx.stderr = { write(t) { io.err += t; return true; } };
  const call = async (argv, extra) => {
    const code = await doctor.run(ctx, argv, Object.assign({ dir, timeoutMs: 150 }, extra));
    ctx.out.finish();
    return { code, lines: io.out.split('\n').filter(Boolean), out: io.out, err: io.err };
  };
  return { repo, ctx, call, dir };
}

test('module shape', () => {
  assert.strictEqual(doctor.name, 'doctor');
  assert.strictEqual(doctor.usage, 'forgectl doctor [--quick] [--report] [--json] [--repair] | forgectl doctor --sandbox-block');
  assert.deepStrictEqual(doctor.needs, { repo: false, feature: false, alive: 'never' });
  assert.strictEqual(doctor.TIMEOUT_MS, 5000);
  assert.strictEqual(entry.name, 'doctor');
});

test('output: fail first, then warn, then one ok line and the counts; exit 1', async () => {
  const { repo, call } = setup(Object.keys(CHECKS));
  try {
    const r = await call([]);
    assert.strictEqual(r.code, 1);
    const again = 'run /forge:doctor again. If it stays, report it with: forgectl doctor --report';
    assert.deepStrictEqual(r.lines, [
      'FAIL c-fail: it is broken',
      '  fix: repair it',
      'FAIL d-throws: the check itself failed: boom',
      '  fix: ' + again,
      'FAIL e-hangs: the check itself failed: it ran longer than 0.15 s',
      '  fix: ' + again,
      'FAIL f-no-run: the check itself failed: the module has no run function',
      '  fix: ' + again,
      'FAIL g-bad-status: the check itself failed: it returned no status',
      '  fix: ' + again,
      'warn b-warn: look at this',
      '  fix: do that',
      'ok   2 checks: a-ok, h-ok',
    'allow rule to add: Bash(forgectl *)',
      'doctor: 5 fail, 1 warn, 2 ok',
    ]);
  } finally {
    repo.cleanup();
  }
});

test('a check that hangs is cut by the 5 s limit of the runner', async () => {
  const { repo, call } = setup(['e-hangs']);
  try {
    const started = Date.now();
    const r = await call([], { timeoutMs: undefined });
    assert.ok(Date.now() - started >= 4900);
    assert.strictEqual(r.lines[0], 'FAIL e-hangs: the check itself failed: it ran longer than 5 s');
    assert.strictEqual(r.code, 1);
  } finally {
    repo.cleanup();
  }
});

test('exit 0 when no check fails; a warn does not fail', async () => {
  const { repo, call } = setup(['a-ok', 'b-warn', 'h-ok']);
  try {
    const r = await call([]);
    assert.strictEqual(r.code, 0);
    assert.deepStrictEqual(r.lines, ['warn b-warn: look at this', '  fix: do that', 'ok   2 checks: a-ok, h-ok',
    'allow rule to add: Bash(forgectl *)', 'doctor: 0 fail, 1 warn, 2 ok']);
  } finally {
    repo.cleanup();
  }
});

test('--quick runs only the checks with quick: true', async () => {
  const { repo, call } = setup(['a-ok', 'b-warn', 'c-fail', 'd-throws', 'h-ok']);
  try {
    const r = await call(['--quick']);
    assert.deepStrictEqual(r.lines, ['FAIL c-fail: it is broken', '  fix: repair it', 'ok   1 check: a-ok', 'allow rule to add: Bash(forgectl *)', 'doctor: 1 fail, 0 warn, 1 ok']);
  } finally {
    repo.cleanup();
  }
});

test('the results are saved in cache/doctor.json of the personal folder', async () => {
  const { repo, call, ctx } = setup(['a-ok', 'b-warn']);
  try {
    await call(['--quick']);
    const saved = JSON.parse(fs.readFileSync(path.join(ctx.personal, 'cache', 'doctor.json'), 'utf8'));
    assert.strictEqual(saved.quick, true);
    assert.deepStrictEqual(saved.results, [{ name: 'a-ok', status: 'ok', line: 'fine', fix: '' }]);
    assert.ok(!Number.isNaN(Date.parse(saved.t)));
    assert.deepStrictEqual(doctor.lastRun(ctx).results, saved.results);
  } finally {
    repo.cleanup();
  }
});

test('--json prints the result array; no line is longer than 240 characters', async () => {
  const long = "module.exports = { name: 'long', run() { return { status: 'warn', line: 'l'.repeat(400), fix: 'f'.repeat(400) }; } };";
  const { repo, call } = setup(['a-ok', 'c-fail', 'long'], { source: { long } });
  try {
    const r = await call(['--json']);
    assert.strictEqual(r.code, 1);
    const parsed = JSON.parse(r.out);
    assert.deepStrictEqual(parsed.map((item) => item.name), ['c-fail', 'long', 'a-ok']);
    assert.deepStrictEqual(parsed[0], { name: 'c-fail', status: 'fail', line: 'it is broken', fix: 'repair it' });
    assert.ok(r.lines.every((line) => line.length <= 240));
  } finally {
    repo.cleanup();
  }
});

test('--report: no home path, repo path, repo name, branch or feature name in the output', async () => {
  const leak = [
    "const os = require('node:os');",
    "module.exports = { name: 'leak', run(ctx) { return { status: 'warn',",
    "  line: 'branch ' + ctx.branch + ' home ' + os.homedir() + '/x top ' + ctx.repo.top,",
    "  fix: 'feature ' + ctx.feature.name + ' user ' + os.userInfo().username + ' at ' + ctx.feature.dir + ' personal ' + ctx.personal }; } };",
  ].join('\n');
  const { repo, call, ctx } = setup(['a-ok', 'leak'], { source: { leak }, arm: true });
  try {
    for (const argv of [['--report'], ['--report', '--json']]) {
      const r = await call(argv);
      for (const secret of [repo.root, repo.top, os.homedir(), ctx.personal, 'inv-export', os.userInfo().username]) {
        assert.ok(!r.out.includes(secret), `${argv.join(' ')} leaks ${secret}`);
      }
      assert.ok(!/\bmain\b/.test(r.out));
      assert.ok(r.out.includes('<repo>'));
      assert.ok(r.out.includes('<home>'));
      assert.ok(r.out.includes('<feature>'));
      assert.ok(r.out.includes('<branch>'));
    }
    const plain = await call([]);
    assert.ok(plain.out.includes(repo.top));
  } finally {
    repo.cleanup();
  }
});

test('--report prints one line per ok check', async () => {
  const { repo, call } = setup(['a-ok', 'h-ok']);
  try {
    assert.deepStrictEqual((await call(['--report'])).lines, ['ok   a-ok: fine', 'ok   h-ok: also fine', 'doctor: 0 fail, 0 warn, 2 ok']);
  } finally {
    repo.cleanup();
  }
});

test('an unknown flag is a usage error', async () => {
  const { repo, call } = setup(['a-ok']);
  try {
    const r = await call(['--fast']);
    assert.strictEqual(r.code, 2);
    assert.strictEqual(r.err, 'forgectl doctor: usage: forgectl doctor [--quick] [--report] [--json] [--repair] | forgectl doctor --sandbox-block\n');
    assert.strictEqual(r.out, '');
  } finally {
    repo.cleanup();
  }
});

test('the real quick checks run in an armed repo and through the entry module; --report hides the paths', async () => {
  const repo = makeRepo({ files: { 'src/app.js': 'x\n' } });
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = path.join(repo.root, 'claude-config');
  try {
    let out = '';
    const ctx = armFixture(repo, { ctx: { stream: { write(t) { out += t; return true; } } } });
    await entry.run(ctx, ['--quick', '--report', 'words', 'of', 'the', 'user']);
    ctx.out.finish();
    const lines = out.split('\n').filter(Boolean);
    for (const name of ['node', 'hooks-alive', 'control-folder', 'personal-folder', 'platform', 'config']) {
      assert.ok(lines.some((line) => line.startsWith(`ok   ${name}: `)), `${name} is not ok:\n${out}`);
    }
    assert.ok(lines.some((line) => / plugin: /.test(line)));
    assert.ok(!out.includes('the check itself failed'));
    assert.ok(!lines.some((line) => /claude-version|path-shadow|^\S+\s+git:/.test(line)));
    assert.ok(!out.includes(repo.root));
    assert.ok(!out.includes(os.homedir()));
    assert.ok(lines.length <= 40);
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
    repo.cleanup();
  }
});

test('the allow rule Bash(forgectl *) is printed by the command in every text form while selfApprove is off', () => {
  const { spawnSync } = require('node:child_process');
  const repo = makeRepo({ files: { 'src/app.js': 'x\n' } });
  try {
    const env = {};
    for (const key of Object.keys(process.env)) {
      if (!/^(GIT_|CLAUDE_|FORGE_)/i.test(key)) env[key] = process.env[key];
    }
    Object.assign(env, { HOME: repo.root, USERPROFILE: repo.root, CLAUDE_CONFIG_DIR: path.join(repo.root, 'claude'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
    const cli = path.join(__dirname, '..', 'scripts', 'cli.js');
    const run = (args) => spawnSync(process.execPath, [cli, ...args], { cwd: repo.top, env, encoding: 'utf8', timeout: 120000 }).stdout;
    const count = (text) => text.split('\n').filter((line) => line.includes('Bash(forgectl *)')).length;
    assert.strictEqual(count(run(['doctor', '--quick'])), 1);
    assert.strictEqual(count(run(['entry', 'doctor', '--session', 's1', '--quick'])), 1);
    assert.ok(count(run(['doctor', '--quick', '--report'])) >= 1);
  } finally {
    repo.cleanup();
  }
});

test('the allow rule line is not printed when selfApprove is on', async () => {
  const { repo, ctx, call } = setup(['a-ok']);
  try {
    ctx.config = Object.assign({}, ctx.config, { selfApprove: true });
    assert.deepStrictEqual((await call([])).lines, ['ok   1 check: a-ok', 'doctor: 0 fail, 0 warn, 1 ok']);
  } finally {
    repo.cleanup();
  }
});

test('--repair rebuilds a damaged registry.json from the ledgers and says so; a good registry is not changed', async () => {
  const { repo, ctx, call } = setup(['a-ok'], { arm: true });
  try {
    const file = path.join(ctx.controlRoot, 'registry.json');
    const good = fs.readFileSync(file, 'utf8');
    const same = await call(['--repair']);
    assert.strictEqual(same.lines[0], 'repair: registry.json reads without damage. Nothing was changed.');
    assert.strictEqual(fs.readFileSync(file, 'utf8'), good);
    fs.writeFileSync(file, good.slice(0, 20));
    ctx.reload();
    assert.ok(ctx.lookup.error);
    assert.strictEqual(ctx.feature, null);
    const fixed = await call(['--repair']);
    const lines = fixed.lines.slice(same.lines.length);
    assert.strictEqual(lines[0], `repair: registry.json was rebuilt from the ledgers: ${ctx.branch} -> inv-export`);
    assert.match(lines[1], /^repair: the damaged file is kept: .+registry\.damaged-\d+\.json$/);
    assert.strictEqual(ctx.lookup.error, undefined);
    assert.strictEqual(ctx.feature.name, 'inv-export');
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).branches[ctx.branch].feature, 'inv-export');
  } finally {
    repo.cleanup();
  }
});

test('sandbox FAIL: the settings block is printed in full and parses as JSON; --sandbox-block prints only it; --json points to it', { skip: process.platform === 'win32' && 'Windows has no sandbox: the check warns there' }, async () => {
  const repo = makeRepo({ files: { 'src/app.js': 'x\n' } });
  try {
    const dir = path.join(repo.root, 'checks');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'sandbox.js'), `module.exports = require(${JSON.stringify(path.join(__dirname, '..', 'scripts', 'doctor', 'sandbox.js'))});`);
    const config = path.join(repo.root, 'claude-config');
    fs.mkdirSync(config);
    const io = { out: '' };
    const ctx = ctxFor(repo, { env: { FORGE_HOME: path.join(repo.root, 'forge-home'), CLAUDE_CONFIG_DIR: config }, stream: { write(t) { io.out += t; return true; } } });
    const call = async (argv) => {
      io.out = '';
      ctx.out = require('../scripts/lib/ctx').createCtx({ cwd: repo.top, env: ctx.env, stream: { write(t) { io.out += t; return true; } }, maxLines: 120 }).out;
      const code = await doctor.run(ctx, argv, { dir, timeoutMs: 2000 });
      ctx.out.finish();
      return { code, out: io.out };
    };
    const folders = [path.join(ctx.controlRoot, 'approvals'), path.join(ctx.personal, 'approved')];
    const blockOf = (text) => JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
    const text = await call([]);
    assert.strictEqual(text.code, 1);
    assert.match(text.out, /FAIL sandbox: .*the sandbox is off/);
    assert.match(text.out, /settings\.local\.json \(this project\) or .*settings\.json \(every project\)/);
    assert.deepStrictEqual(blockOf(text.out).sandbox.filesystem.denyWrite, folders);
    const only = await call(['--sandbox-block']);
    assert.strictEqual(only.code, 0);
    const parsed = JSON.parse(only.out);
    assert.deepStrictEqual(parsed.sandbox, { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, filesystem: { allowWrite: [ctx.personal], denyWrite: folders } });
    const json = JSON.parse((await call(['--json'])).out);
    assert.match(json[0].fix, /forgectl doctor --sandbox-block/);
  } finally {
    repo.cleanup();
  }
});
