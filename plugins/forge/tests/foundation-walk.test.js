'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const helper = require('./helpers/store');
const store = require('../scripts/lib/store');
const live = require('../scripts/lib/live');

const PLUGIN = path.resolve(__dirname, '..');
const SESSION = 'walk-session-0001';
const FILES = {
  'src/app.cs': 'class App {}\n',
  'docs/feat/spec.md': '# Spec\r\n\r\n## R-001 first rule\r\nThe export has a header.\r\n',
  'docs/domain.md': '# Domain\n',
};
const GUIDE = [
  '# Discover (walk fixture)',
  'Ask the user one question at a time.',
  '<!-- forge:if tier=S -->',
  'walk line for tier S',
  '<!-- forge:end -->',
  '<!-- forge:if tier=L -->',
  'walk line for tier L',
  '<!-- forge:end -->',
  '',
].join('\n');

let plugin;
let armed;
let plain;
let outside;
let env;

/** A copy of the plugin with the fixture gate module for "spec" in scripts/gates/. */
function pluginCopy() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge walk plugin ')));
  for (const dir of ['bin', 'scripts', 'rules', 'guides', 'hooks']) fs.cpSync(path.join(PLUGIN, dir), path.join(root, dir), { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts', 'gates'), { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'fixtures', '02', 'typed', 'gates', 'spec.js'), path.join(root, 'scripts', 'gates', 'spec.js'));
  fs.writeFileSync(path.join(root, 'guides', 'discover.md'), GUIDE);
  return root;
}

function childEnv(repo) {
  const out = {};
  for (const key of Object.keys(process.env)) {
    if (!/^(GIT_|CLAUDE_|FORGE_)/i.test(key)) out[key] = process.env[key];
  }
  const home = path.join(repo.root, 'home');
  return Object.assign(out, {
    HOME: home, USERPROFILE: home, FORGE_HOME: path.join(repo.root, 'forge-home'), CLAUDE_CONFIG_DIR: path.join(repo.root, 'claude'),
    CLAUDE_CODE_SESSION_ID: SESSION, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  });
}

function node(args, cwd, input) {
  const result = spawnSync(process.execPath, args, { cwd, env, input: input === undefined ? '' : input, encoding: 'utf8', timeout: 60000, windowsHide: true });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function hook(event, input) {
  return node([path.join(plugin, 'scripts', 'hook-entry.js'), event], os.tmpdir(), JSON.stringify(input));
}

/** Run forgectl as Claude does: the Bash call passes the shell hook first, then bin/forgectl runs. */
function forgectl(args, cwd) {
  const guard = hook('pre-shell', shellInput(cwd, ['forgectl', ...args].join(' ')));
  assert.strictEqual(guard.status, 0, `shell hook for forgectl ${args.join(' ')}: ${guard.stderr}`);
  return node([path.join(plugin, 'bin', 'forgectl'), ...args], cwd);
}

function writeInput(top, rel) {
  return {
    hook_event_name: 'PreToolUse', session_id: SESSION, prompt_id: 'p-write', permission_mode: 'default', cwd: top,
    tool_name: 'Write', tool_input: { file_path: path.join(top, ...rel.split('/')), content: 'x\n' },
  };
}

function shellInput(top, command) {
  return {
    hook_event_name: 'PreToolUse', session_id: SESSION, prompt_id: 'p-shell', permission_mode: 'default', cwd: top,
    tool_name: 'Bash', tool_input: { command },
  };
}

let approveId = null;

function typedCommand() {
  return `node "${plugin.replace(/\\/g, '/')}/scripts/typed.js" approve --session "${SESSION}" spec${approveId ? ' ' + approveId : ''}`;
}

function skillInput(top, invokedBy, promptId) {
  return {
    hook_event_name: 'PreSkillShellCommand', command_name: 'forge:approve', invoked_by: invokedBy, session_id: SESSION, prompt_id: promptId,
    permission_mode: 'default', cwd: top, tool_name: 'Bash', tool_input: { command: typedCommand() },
  };
}

function typedApprove(top) {
  return node([path.join(plugin, 'scripts', 'typed.js'), 'approve', '--session', SESSION, 'spec', ...(approveId ? [approveId] : [])], top);
}

function silent(result, label) {
  assert.deepStrictEqual([result.status, result.stdout, result.stderr], [0, '', ''], label);
}

function denied(result, label) {
  assert.strictEqual(result.status, 2, `${label}: ${result.stderr}`);
  assert.strictEqual(result.stdout, '', label);
  assert.match(result.stderr, /^forge: /, label);
}

function ctxOf() {
  return helper.ctxFor(armed, { env });
}

function approvals() {
  return store.events(ctxOf(), { type: 'gate.approved' });
}

test.before(() => {
  helper.isolateGit();
  plugin = pluginCopy();
  armed = makeRepo({ files: FILES });
  plain = makeRepo({ files: { 'src/app.cs': 'class App {}\n' } });
  outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge walk outside ')));
  env = childEnv(armed);
});

test.after(() => {
  for (const repo of [armed, plain]) if (repo) repo.cleanup();
  for (const dir of [plugin, outside]) if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

test('walk 1: a repository that is not armed and a folder outside git stay silent with exit 0', () => {
  silent(hook('pre-write', writeInput(plain.top, 'src/app.cs')), 'code edit, plain repo');
  silent(hook('pre-shell', shellInput(plain.top, 'ls -la')), 'shell, plain repo');
  silent(hook('pre-write', writeInput(outside, 'app.cs')), 'code edit, no repo');
  assert.ok(!fs.existsSync(path.join(plain.top, '.git', 'forge')), 'no control folder was made');
});

test('walk 2: a feature armed through the store locks code and leaves its documents open', () => {
  const ctx = ctxOf();
  store.arm(ctx, {
    feature: 'feat', branch: ctx.branch, kind: 'feature', program: null, tier: 'S', depth: 'standard', repoType: 'existing',
    docsPath: 'docs/feat', domainPath: 'docs/domain.md', base: { ref: null, sha: live.head(ctx.repo) },
    dirtyAtIntake: [], idea: 'walk feature', ticket: null, extra: {},
  });
  const code = hook('pre-write', writeInput(armed.top, 'src/app.cs'));
  denied(code, 'code edit while locked');
  assert.match(code.stderr, /code is locked/);
  assert.match(code.stderr, /spec/);
  silent(hook('pre-write', writeInput(armed.top, 'docs/feat/spec.md')), 'document edit');
  silent(hook('pre-write', writeInput(plain.top, 'src/app.cs')), 'the other repository is still free');
});

test('walk 3: forgectl needs live hooks; status and next answer through bin/forgectl', () => {
  silent(hook('pre-shell', shellInput(armed.top, 'ls -la')), 'plain shell command');
  const dead = node([path.join(plugin, 'bin', 'forgectl'), 'status'], armed.top);
  assert.deepStrictEqual([dead.status, dead.stdout], [3, '']);
  assert.match(dead.stderr, /^forgectl: forge hooks are not running: run \/forge:doctor/);
  const status = forgectl(['status'], armed.top);
  assert.strictEqual(status.status, 0, status.stderr + status.stdout);
  assert.match(status.stdout, /feat/);
  assert.match(status.stdout, /spec/);
  assert.ok(!/hooks: not alive|hooks are not alive/i.test(status.stdout), status.stdout);
  const next = forgectl(['next'], armed.top);
  assert.strictEqual(next.status, 0, next.stderr + next.stdout);
  assert.match(next.stdout, /feat/);
  assert.ok(next.stdout.includes('walk line for tier S'), next.stdout);
  assert.ok(!next.stdout.includes('walk line for tier L'), next.stdout);
  assert.ok(!next.stdout.includes('forge:if'), next.stdout);
  const none = forgectl(['status'], plain.top);
  assert.strictEqual(none.status, 3, none.stderr + none.stdout);
  assert.match(none.stdout, /no feature on branch "main"/);
});

test('walk 4: propose spec, then an approval without a ticket and one called by the model change nothing', () => {
  const proposed = forgectl(['propose', 'spec'], armed.top);
  assert.strictEqual(proposed.status, 0, proposed.stderr + proposed.stdout);
  assert.match(proposed.stdout, /^PROPOSAL spec {2}feature feat/);
  approveId = /\/forge:approve spec ([0-9a-f]{6})$/m.exec(proposed.stdout)[1];

  const noTicket = typedApprove(armed.top);
  assert.strictEqual(noTicket.status, 0, noTicket.stderr);
  assert.match(noTicket.stdout, /^FORGE REFUSED T01: /);

  const byModel = hook('pre-skill-shell', skillInput(armed.top, 'claude', 'p-model'));
  denied(byModel, 'injection not typed by the user');
  assert.match(typedApprove(armed.top).stdout, /^FORGE REFUSED T01: /);

  denied(hook('pre-shell', shellInput(armed.top, typedCommand())), 'typed.js named in a shell command');
  assert.deepStrictEqual(approvals(), []);
  denied(hook('pre-write', writeInput(armed.top, 'src/app.cs')), 'code edit is still locked');
});

test('walk 5: a ticket of the user and typed.js approve open the code; the ticket works once', () => {
  silent(hook('pre-skill-shell', skillInput(armed.top, 'user', 'p-user')), 'injection typed by the user');
  const ok = typedApprove(armed.top);
  assert.strictEqual(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^FORGE OK approve spec/, ok.stdout + ok.stderr);

  const list = approvals();
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].by, 'typed');
  assert.strictEqual(list[0].data.gate, 'spec');
  assert.deepStrictEqual(list[0].data.hashes, { 'docs/feat/spec.md': live.hashKey(armed.top, 'docs/feat/spec.md') });

  silent(hook('pre-write', writeInput(armed.top, 'src/app.cs')), 'code edit after the approval');
  assert.match(typedApprove(armed.top).stdout, /^FORGE REFUSED /, 'the ticket is used up');
  assert.strictEqual(approvals().length, 1);
});

test('walk 6: an edit of the approved document closes the code again', () => {
  fs.appendFileSync(path.join(armed.top, 'docs', 'feat', 'spec.md'), '\n## R-002 second rule\n');
  denied(hook('pre-write', writeInput(armed.top, 'src/app.cs')), 'code edit after the document changed');
  const status = forgectl(['status'], armed.top);
  assert.strictEqual(status.status, 0, status.stderr + status.stdout);
  assert.match(status.stdout, /stale|changed/);
});
