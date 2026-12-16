'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const helper = require('./helpers/store');
const gitdir = require('../scripts/lib/gitdir');
const pins = require('../scripts/lib/pins');
const store = require('../scripts/lib/store');
const check = require('../scripts/lib/check');
const propose = require('../scripts/commands/propose');
const approve = require('../scripts/typed/approve');
const pause = require('../scripts/typed/pause');

helper.isolateGit();

const ROOT = path.join(__dirname, '..');
const DROPPED = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'NODE_TEST_CONTEXT'];
const SPEC = 'docs/feat/spec.md';
const made = [];
test.after(() => made.forEach((repo) => repo.cleanup()));

function personalOf(repo) {
  return path.join(repo.root, 'forge-home');
}

function armed(options) {
  const repo = makeRepo({ files: { 'README.md': 'x\n', 'src/app.cs': 'class A { }\n', [SPEC]: '# Spec\n' } });
  made.push(repo);
  repo.git(['switch', '-q', '-c', 'feature/feat']);
  const ctx = helper.armFixture(repo, Object.assign({ feature: 'feat', tier: 'S' }, options));
  return { repo, ctx };
}

function childEnv(repo) {
  const env = Object.assign({}, process.env, {
    FORGE_HOME: personalOf(repo), CLAUDE_CONFIG_DIR: helper.sandboxOnConfig(), HOME: path.join(repo.root, 'home'),
  });
  for (const name of DROPPED) delete env[name];
  env.PATH = String(env.PATH || '').split(path.delimiter).filter((dir) => !dir.replace(/\\/g, '/').includes('plugins/cache/forge')).join(path.delimiter);
  return env;
}

function node(repo, args, input) {
  return spawnSync(process.execPath, args, { cwd: input.cwd, env: childEnv(repo), input: JSON.stringify(input), encoding: 'utf8', timeout: 60000 });
}

function writeHook(repo, top) {
  return node(repo, [path.join(ROOT, 'scripts', 'hook-entry.js'), 'PreToolUse'], {
    hook_event_name: 'PreToolUse', session_id: helper.SESSION, prompt_id: 'p-1', cwd: top, permission_mode: 'default',
    tool_name: 'Edit', tool_input: { file_path: path.join(top, 'src', 'app.cs'), old_string: 'A', new_string: 'B' },
  });
}

function forgectl(repo, top, args) {
  return node(repo, [path.join(ROOT, 'scripts', 'cli.js'), ...args], { cwd: top });
}

function textOf(result) {
  return result.stdout + result.stderr;
}

/** Copy the git folder and make the checkout use the copy, as a model could. */
function redirect(repo, options) {
  const gitDir = path.join(repo.top, '.git');
  const shadow = path.join(repo.root, 'shadow');
  fs.cpSync(gitDir, shadow, { recursive: true });
  if (options && options.empty) fs.rmSync(path.join(shadow, 'forge'), { recursive: true });
  fs.renameSync(gitDir, path.join(repo.root, 'git-before'));
  fs.writeFileSync(path.join(repo.top, '.git'), `gitdir: ${shadow}\n`);
  return shadow;
}

function approveSpec(ctx) {
  helper.approveFixture(ctx, 'spec', [SPEC]);
}

test('BK-032: arm pins the control folder in the personal protected folder', () => {
  const { repo } = armed();
  const rows = pins.rows(personalOf(repo));
  assert.ok(fs.existsSync(path.join(personalOf(repo), 'approved', pins.FILE)));
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].root, path.join(repo.top, '.git', 'forge'));
  assert.strictEqual(rows[0].feature, 'feat');
  assert.strictEqual(rows[0].state, 'armed');
});

test('BK-032: an approved feature opens code, also from a linked work tree of the same repository', () => {
  const { repo, ctx } = armed();
  approveSpec(ctx);
  assert.strictEqual(store.gateView(repo.top).lock.code, 'open');
  const first = writeHook(repo, repo.top);
  assert.ok(first.status === 0, textOf(first));
  repo.git(['add', '-A']);
  repo.git(['commit', '-q', '--allow-empty', '-m', 'docs']);
  repo.git(['switch', '-q', 'main']);
  const wt = path.join(repo.root, 'wt');
  repo.git(['worktree', 'add', '-q', wt, 'feature/feat']);
  const linked = writeHook(repo, wt);
  assert.ok(linked.status === 0, textOf(linked));
  const rows = pins.rows(personalOf(repo));
  assert.deepStrictEqual(rows.map((row) => row.top), [repo.top, wt], 'the hook pins the second checkout too');
  assert.strictEqual(new Set(rows.map((row) => row.root)).size, 1);
});

test('BK-032: a copy of the git folder with forged approvals keeps code locked, in the hook and in forgectl', () => {
  const { repo } = armed();
  const shadow = redirect(repo);
  const elsewhere = helper.envFor(repo, { FORGE_HOME: path.join(repo.root, 'other-home'), CLAUDE_CONFIG_DIR: helper.sandboxOnConfig() });
  const forged = helper.ctxFor(repo, { env: elsewhere });
  approveSpec(forged);
  assert.strictEqual(forged.state().lock.code, 'open', 'the copy alone looks approved');
  assert.strictEqual(gitdir.findRepo(repo.top).commonDir, shadow);
  const hook = writeHook(repo, repo.top);
  assert.strictEqual(hook.status, 2, textOf(hook));
  assert.match(textOf(hook), /the git folder of this repository is not the one the feature was armed with/);
  assert.match(textOf(hook), /forgectl propose adopt feat/);
  const cli = forgectl(repo, repo.top, ['propose', 'spec']);
  assert.strictEqual(cli.status, 1, textOf(cli));
  assert.match(cli.stderr, /git folder of "feat" changed after its arming/);
  assert.match(cli.stderr, /forgectl propose adopt feat/);
  assert.match(cli.stderr, /\/forge:approve adopt/);
  const status = forgectl(repo, repo.top, ['status']);
  assert.match(status.stdout, /git folder of "feat" changed after its arming[^\n]*\/forge:approve adopt/, 'the line is not cut');
});

test('BK-032: a copy without the control folder does not switch the gate off', () => {
  const { repo } = armed();
  redirect(repo, { empty: true });
  const hook = writeHook(repo, repo.top);
  assert.strictEqual(hook.status, 2, textOf(hook));
});

test('BK-032: no command writes to the ledger of a control folder that is not the pinned one', () => {
  const { repo } = armed();
  const shadow = redirect(repo);
  const ctx = helper.ctxFor(repo);
  const file = path.join(shadow, 'forge', 'feat', 'ledger.jsonl');
  const before = fs.readFileSync(file, 'utf8');
  assert.throws(() => store.append(ctx, 'gate.approved', { gate: 'spec', hashes: {} }), { code: 'EMOVED' });
  assert.throws(() => store.rebranch(ctx, 'feature/other'), { code: 'EMOVED' });
  assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
  assert.strictEqual(ctx.state().phase, 'damaged');
});

test('BK-032: a moved repository is locked; the typed adopt arms it again and pins the new folder', async () => {
  const { repo, ctx } = armed();
  approveSpec(ctx);
  repo.git(['add', '-A']);
  repo.git(['commit', '-q', '--allow-empty', '-m', 'docs']);
  const top = path.join(repo.root, 'moved');
  fs.renameSync(repo.top, top);
  const world = { top, root: repo.root };
  const locked = writeHook(repo, top);
  assert.strictEqual(locked.status, 2, textOf(locked));
  const lines = check.run(helper.ctxFor(world)).map((item) => item.line);
  assert.match(lines[0], /Moved or cloned repository/);

  const shown = [];
  const cli = helper.ctxFor(world, { origin: 'cli', command: 'propose', stream: { write(text) { shown.push(text); return true; } } });
  const code = await propose.runWith(cli, ['adopt', 'feat', '--base', 'main', '--tier', 'S', '--depth', 'standard'], null);
  cli.out.finish();
  assert.strictEqual(code, 0, shown.join(''));
  assert.match(shown.join(''), /approve only if you moved or cloned the repository/);
  const done = await approve.run(helper.ctxFor(world, { origin: 'typed', command: 'approve' }), ['adopt'], { ticket: { prompt_id: 'p' }, loadLib: () => null });
  assert.strictEqual(done.ok, true, JSON.stringify(done));

  const after = helper.ctxFor(world);
  assert.strictEqual(after.lookup.moved, undefined);
  assert.strictEqual(after.feature.control.damaged, null);
  assert.strictEqual(after.feature.control.gates.spec, undefined, 'an approval of the old record is not kept');
  approveSpec(after);
  const open = writeHook(repo, top);
  assert.ok(open.status === 0, textOf(open));
});

test('BK-032: a finished feature does not lock a moved repository', () => {
  const { repo, ctx } = armed();
  approveSpec(ctx);
  helper.approveFixture(ctx, 'finish', {});
  assert.strictEqual(ctx.feature.control.state, 'done');
  const top = path.join(repo.root, 'moved');
  fs.renameSync(repo.top, top);
  assert.strictEqual(helper.ctxFor({ top, root: repo.root }).lookup.moved, undefined);
});

test('BK-032: a feature armed by 1.1.0 has no pin: it is not locked out and the next hook pins it', () => {
  const { repo, ctx } = armed();
  approveSpec(ctx);
  fs.rmSync(path.join(personalOf(repo), 'approved', pins.FILE));
  const hook = writeHook(repo, repo.top);
  assert.ok(hook.status === 0, textOf(hook));
  assert.deepStrictEqual(pins.rows(personalOf(repo)).map((row) => row.root), [path.join(repo.top, '.git', 'forge')]);
  redirect(repo);
  assert.strictEqual(writeHook(repo, repo.top).status, 2);
});

test('BK-032: a hook never moves a pin', () => {
  const { repo } = armed();
  redirect(repo);
  writeHook(repo, repo.top);
  writeHook(repo, repo.top);
  assert.deepStrictEqual(pins.rows(personalOf(repo)).map((row) => row.root), [path.join(repo.top, '.git', 'forge')]);
});

test('another repository in the folder of an armed feature has a way out: the typed /forge:pause releases the folder, not the feature', () => {
  const { repo } = armed();
  const gitDir = path.join(repo.top, '.git');
  const shadow = redirect(repo, { empty: true });
  const line = check.run(helper.ctxFor(repo)).map((item) => item.line)[0];
  assert.match(line, /\/forge:pause/);
  assert.ok(line.length < 240, 'the line is not cut');
  assert.match(textOf(writeHook(repo, repo.top)), /\/forge:pause/);
  const done = pause.run(helper.ctxFor(repo, { origin: 'typed', command: 'pause' }), []);
  assert.strictEqual(done.ok, true, JSON.stringify(done));
  assert.strictEqual(writeHook(repo, repo.top).status, 0, 'the other repository is free');
  assert.strictEqual(helper.ctxFor(repo).feature, null);

  fs.rmSync(gitDir);
  fs.renameSync(path.join(repo.root, 'git-before'), gitDir);
  assert.strictEqual(writeHook(repo, repo.top).status, 2, 'the feature itself is still armed and not approved');
  fs.renameSync(gitDir, path.join(repo.root, 'git-before'));
  fs.writeFileSync(gitDir, `gitdir: ${shadow}\n`);
  assert.strictEqual(writeHook(repo, repo.top).status, 2, 'the hook pinned the folder again');
});

test('a copy that holds the record of the feature is not released by /forge:pause', () => {
  const { repo } = armed();
  redirect(repo);
  const done = pause.run(helper.ctxFor(repo, { origin: 'typed', command: 'pause' }), []);
  assert.strictEqual(done.code, 'T14');
  assert.match(done.text, /forgectl propose adopt feat/);
  assert.strictEqual(writeHook(repo, repo.top).status, 2);
});
