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
const SESSION = 'walk-session-0011';
const REMOTE = 'devsql01.corp.example';
const FILES = {
  'src/app.cs': 'class App {}\n',
  'docs/feat/spec.md': '# Spec\r\n\r\n## R-001 first rule\r\nThe export has a header.\r\n',
  'docs/domain.md': '# Domain\n',
};

/**
 * Steps of the full walk (C20) that wait for a module of a later build wave: [step, file that must exist, wave].
 * When the file exists and the step is not in WALKED, the last test reports it as "todo".
 */
const LATER = [
  ['intake arms the feature through the CLI', 'scripts/commands/intake.js', 'stage 1, wave C'],
  ['propose and typed approve with the real spec gate', 'scripts/gates/spec.js', 'stage 1, wave D'],
  ['design and plan gates of tier M', 'scripts/gates/plan.js', 'stage 1, wave D'],
  ['task loop: red, code, green', 'scripts/commands/task.js', 'stage 1, wave E'],
  ['verify and the done verdict', 'scripts/commands/verify.js', 'stage 1, wave F'],
  ['rework after a failed verify', 'scripts/commands/done.js', 'stage 1, wave F'],
  ['change of an approved document', 'scripts/commands/change.js', 'stage 1, wave D'],
  ['finish gate and the report', 'scripts/gates/finish.js', 'stage 1, wave G'],
];
const WALKED = new Set();

let armed;
let plain;
let outside;
let env;

function childEnv(repo) {
  const out = {};
  for (const key of Object.keys(process.env)) {
    if (!/^(GIT_|CLAUDE_|FORGE_|AI_AGENT$|NODE_TEST_CONTEXT$)/i.test(key)) out[key] = process.env[key];
  }
  const home = path.join(repo.root, 'home');
  return Object.assign(out, {
    HOME: home, USERPROFILE: home, FORGE_HOME: path.join(repo.root, 'forge-home'), CLAUDE_CONFIG_DIR: path.join(repo.root, 'claude'),
    CLAUDE_CODE_SESSION_ID: SESSION, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  });
}

function node(args, cwd, input) {
  const result = spawnSync(process.execPath, args, { cwd, env, input: input === undefined ? '' : input, encoding: 'utf8', timeout: 120000, windowsHide: true });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function hook(event, input) {
  return node([path.join(PLUGIN, 'scripts', 'hook-entry.js'), event], os.tmpdir(), JSON.stringify(input));
}

function shellInput(top, command) {
  return {
    hook_event_name: 'PreToolUse', session_id: SESSION, prompt_id: 'p-shell', permission_mode: 'default', cwd: top,
    tool_name: 'Bash', tool_input: { command },
  };
}

function writeInput(top, file) {
  return {
    hook_event_name: 'PreToolUse', session_id: SESSION, prompt_id: 'p-write', permission_mode: 'default', cwd: top,
    tool_name: 'Write', tool_input: { file_path: path.isAbsolute(file) ? file : path.join(top, ...file.split('/')), content: 'x\n' },
  };
}

/** Run forgectl as Claude does: the Bash call passes the shell hook first, then bin/forgectl runs. */
function forgectl(args, cwd) {
  const guard = hook('pre-shell', shellInput(cwd, ['forgectl', ...args].join(' ')));
  assert.strictEqual(guard.status, 0, `shell hook for forgectl ${args.join(' ')}: ${guard.stderr}`);
  return node([path.join(PLUGIN, 'bin', 'forgectl'), ...args], cwd);
}

function typedCommand() {
  return `node "${PLUGIN.replace(/\\/g, '/')}/scripts/typed.js" approve --session "${SESSION}" spec`;
}

function typedApprove(top) {
  return node([path.join(PLUGIN, 'scripts', 'typed.js'), 'approve', '--session', SESSION, 'spec'], top);
}

function skillInput(top, invokedBy, promptId) {
  return {
    hook_event_name: 'PreSkillShellCommand', command_name: 'forge:approve', invoked_by: invokedBy, session_id: SESSION, prompt_id: promptId,
    permission_mode: 'default', cwd: top, tool_name: 'Bash', tool_input: { command: typedCommand() },
  };
}

function silent(result, label) {
  assert.deepStrictEqual([result.status, result.stdout, result.stderr], [0, '', ''], label);
}

function denied(result, label) {
  assert.strictEqual(result.status, 2, `${label}: ${result.stderr}`);
  assert.strictEqual(result.stdout, '', label);
  assert.match(result.stderr, /^forge: /, label);
}

function has(rel) {
  return fs.existsSync(path.join(PLUGIN, ...rel.split('/')));
}

function types() {
  return store.events(helper.ctxFor(armed, { env })).map((event) => event.type);
}

function treeOf(repo) {
  return repo.git(['status', '--porcelain']);
}

test.before(() => {
  helper.isolateGit();
  armed = makeRepo({ files: FILES });
  plain = makeRepo({ files: { 'src/app.cs': 'class App {}\n' } });
  outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge walk outside ')));
  env = childEnv(armed);
});

test.after(() => {
  for (const repo of [armed, plain]) if (repo) repo.cleanup();
  if (outside) fs.rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('walk 1: the real plugin is silent where no feature is armed, and its open commands still answer', () => {
  silent(hook('pre-write', writeInput(plain.top, 'src/app.cs')), 'code edit, plain repo');
  silent(hook('pre-shell', shellInput(plain.top, 'ls -la')), 'shell, plain repo');
  silent(hook('pre-write', writeInput(outside, 'app.cs')), 'code edit, no repo');
  assert.ok(!fs.existsSync(path.join(plain.top, '.git', 'forge')), 'no control folder was made');

  const status = forgectl(['status'], plain.top);
  assert.strictEqual(status.status, 3, status.stdout + status.stderr);
  assert.match(status.stdout + status.stderr, /no (forge )?feature on branch "main"/);

  const targets = forgectl(['targets'], plain.top);
  assert.strictEqual(targets.status, 0, targets.stdout + targets.stderr);
  assert.match(targets.stdout, /All targets are local/);

  const doctor = forgectl(['doctor'], plain.top);
  assert.ok([0, 1].includes(doctor.status), doctor.stderr);
  assert.match(doctor.stdout, /^doctor: \d+ fail, \d+ warn, \d+ ok$/m);
  assert.doesNotMatch(doctor.stdout + doctor.stderr, /internal error/);
  assert.strictEqual(treeOf(plain), '', 'the plain repository has no new file');
});

test('walk 2: an armed feature locks code, leaves documents open and does not touch another repository', () => {
  const ctx = helper.ctxFor(armed, { env });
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

test('walk 3: status and next answer through bin/forgectl; without live hooks forgectl refuses', () => {
  const status = forgectl(['status'], armed.top);
  assert.strictEqual(status.status, 0, status.stderr + status.stdout);
  assert.match(status.stdout, /feat/);
  assert.match(status.stdout, /code: locked \(spec not approved\)/);
  assert.match(status.stdout, /hooks: alive/);

  const next = forgectl(['next'], armed.top);
  if (has('guides/discover.md')) {
    assert.strictEqual(next.status, 0, next.stderr + next.stdout);
    assert.match(next.stdout, /feat/);
    assert.doesNotMatch(next.stdout, /forge:if/);
  } else {
    assert.strictEqual(next.status, 1, next.stderr + next.stdout);
    assert.match(next.stderr, /guide "discover" is missing/);
  }
});

test('walk 4: the data-target check names a target that is not local, by name only, and passes again when it is gone', () => {
  const file = path.join(armed.top, 'appsettings.Development.json');
  fs.writeFileSync(file, JSON.stringify({ ConnectionStrings: { Default: `Server=${REMOTE},1433;Database=shop_dev;User Id=walker;Password=Walk-pw-771;` } }, null, 2) + '\n');
  const open = forgectl(['targets'], armed.top);
  assert.strictEqual(open.status, 1, open.stdout + open.stderr);
  assert.ok(open.stdout.includes(REMOTE), open.stdout);
  assert.doesNotMatch(open.stdout + open.stderr, /Walk-pw-771|walker/);

  const check = forgectl(['targets', 'check', '--kind', 'unit'], armed.top);
  assert.notStrictEqual(check.status, 0, 'no run of any kind before the user answered');
  assert.ok((check.stdout + check.stderr).includes(REMOTE), check.stdout + check.stderr);

  fs.rmSync(file);
  const local = forgectl(['targets'], armed.top);
  assert.strictEqual(local.status, 0, local.stdout + local.stderr);
  assert.match(local.stdout, /All targets are local/);
  assert.ok(types().includes('targets.scanned'));
  assert.doesNotMatch(JSON.stringify(store.events(helper.ctxFor(armed, { env }))), /Walk-pw-771/);
});

test('walk 5: a spike lives outside the repository, may be written while code is locked, and is deleted at its end', () => {
  const started = forgectl(['spike', 'start', 'probe', '--question', 'works'], armed.top);
  assert.strictEqual(started.status, 0, started.stdout + started.stderr);
  const folder = /^spike probe: (.+)$/m.exec(started.stdout)[1].trim();
  assert.ok(fs.statSync(folder).isDirectory());
  const rel = path.relative(fs.realpathSync.native(armed.top), fs.realpathSync.native(folder));
  assert.ok(rel.startsWith('..'), 'the spike folder is not inside the repository');

  silent(hook('pre-write', writeInput(armed.top, path.join(folder, 'probe.js'))), 'a write in the spike folder');
  denied(hook('pre-write', writeInput(armed.top, 'src/app.cs')), 'code in the repository stays locked');
  fs.writeFileSync(path.join(folder, 'probe.js'), '1;\n');

  const ended = forgectl(['spike', 'end', 'probe', '--result', 'yes'], armed.top);
  assert.strictEqual(ended.status, 0, ended.stdout + ended.stderr);
  assert.ok(!fs.existsSync(folder), 'the spike folder is gone');
  const seen = types();
  assert.ok(seen.indexOf('spike.started') >= 0 && seen.indexOf('spike.ended') > seen.indexOf('spike.started'), seen.join(','));
});

test('walk 6: a proposal that does not pass its gate checks, and every approval that the user did not type, open nothing', () => {
  const proposed = forgectl(['propose', 'spec'], armed.top);
  assert.notStrictEqual(proposed.status, 0, proposed.stdout);
  assert.match(proposed.stdout + proposed.stderr, /REFUSED/);
  if (!has('scripts/gates/spec.js')) assert.match(proposed.stdout + proposed.stderr, /gate module "spec" is missing/);

  assert.match(typedApprove(armed.top).stdout, /^FORGE REFUSED /, 'no ticket');
  denied(hook('pre-skill-shell', skillInput(armed.top, 'claude', 'p-model')), 'the approve skill called by the model');
  denied(hook('pre-shell', shellInput(armed.top, typedCommand())), 'typed.js named in a shell command');

  silent(hook('pre-skill-shell', skillInput(armed.top, 'user', 'p-user')), 'the approve skill typed by the user');
  const typed = typedApprove(armed.top);
  assert.strictEqual(typed.status, 0, typed.stderr);
  assert.match(typed.stdout, /^FORGE REFUSED /, 'a typed approval without a valid proposal');

  assert.deepStrictEqual(types().filter((type) => type === 'gate.approved'), []);
  denied(hook('pre-write', writeInput(armed.top, 'src/app.cs')), 'code is still locked');
});

test('walk 7: forge never pushes: a push typed by Claude is refused while the feature is active', () => {
  denied(hook('pre-shell', shellInput(armed.top, 'git push origin main')), 'git push');
  denied(hook('pre-shell', shellInput(armed.top, 'git push --force origin main')), 'forced push');
  denied(hook('pre-shell', shellInput(armed.top, 'git commit --no-verify -m x')), 'a commit that skips the hooks');
});

test('walk 8: selftest is green and clean leaves the files of the repository alone', () => {
  const selftest = forgectl(['selftest'], armed.top);
  assert.strictEqual(selftest.status, 0, selftest.stdout + selftest.stderr);
  assert.match(selftest.stdout, /^selftest: \d+ ok, \d+ warn, 0 fail$/m);

  const before = treeOf(armed);
  const clean = forgectl(['clean'], armed.top);
  assert.strictEqual(clean.status, 0, clean.stdout + clean.stderr);
  assert.match(clean.stdout, /^clean: feature feat/m);
  assert.doesNotMatch(clean.stdout + clean.stderr, /internal error/);
  assert.strictEqual(treeOf(armed), before);
  assert.strictEqual(fs.readFileSync(path.join(armed.top, 'src', 'app.cs'), 'utf8'), FILES['src/app.cs']);
  assert.strictEqual(armed.git(['rev-list', '--count', 'HEAD']), '1', 'forge made no commit');
});

test('walk 9: every command of the help list prints its usage and none needs a module that is missing', () => {
  const help = forgectl(['help'], armed.top);
  assert.strictEqual(help.status, 0, help.stderr);
  const names = help.stdout.split(/\r?\n/).map((line) => /^ {2}([a-z][a-z0-9-]*) {2}/.exec(line)).filter(Boolean).map((found) => found[1]);
  assert.ok(names.length >= 10, help.stdout);
  for (const name of names.filter((item) => item !== 'help')) {
    const one = forgectl(['help', name], armed.top);
    assert.strictEqual(one.status, 0, name + ': ' + one.stderr);
    assert.match(one.stdout, /^usage: /, name);
    assert.doesNotMatch(help.stdout, new RegExp(`^  ${name} +\\(this command cannot be loaded\\)`, 'm'), name);
  }
});

test('walk 10: steps of the full walk that wait for a later build wave', (t) => {
  const waiting = LATER.filter((item) => !has(item[1]));
  const open = LATER.filter((item) => has(item[1]) && !WALKED.has(item[0]));
  for (const item of waiting) t.diagnostic(`not built yet (${item[2]}): ${item[0]}`);
  for (const item of open) t.diagnostic(`built, not walked yet: ${item[0]}`);
  if (open.length > 0) return t.todo(`${open.length} built steps are not in the walk yet: ${open.map((item) => item[0]).join('; ')}`);
  if (waiting.length > 0) return t.skip(`${waiting.length} steps wait for modules of later waves`);
  return undefined;
});
