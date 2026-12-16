'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const store = require('../scripts/lib/store');
const alive = require('../scripts/lib/alive');
const armed = require('../scripts/lib/armed');
const hookio = require('../scripts/lib/hookio');
const gate = require('../scripts/lib/gate');
const gitdir = require('../scripts/lib/gitdir');
const preShell = require('../scripts/hooks/pre-shell');
const harness = require('./fixtures/02/harness');

const FIX = path.join(__dirname, 'fixtures', '02');
const SECRETS = JSON.parse(fs.readFileSync(path.join(FIX, 'secret-samples.json'), 'utf8'));
const SHELL = JSON.parse(fs.readFileSync(path.join(FIX, 'shell-samples.json'), 'utf8'));
const SECRET = SECRETS.hits.find((sample) => sample.rule === 'connection-password');
const DESTROY = 'this can delete work that is not yours';
const PUBLISH = 'forge never deploys, publishes or pushes. The user does that';
const CONTROL = 'forge: this command names a folder of forge.';
const PLUGIN = 'forge: the shell does not read or change the plugin files. Nothing changed. To read a plugin file, use the Read tool with its full path';

let world;
let plain;
let outside;
let emptyBin;

test.before(() => {
  world = harness.armedRepo({ branch: 'feature/feat' });
  plain = makeRepo({ files: { 'src/app.cs': 'class App {}\n' } });
  outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge no repo ')));
  emptyBin = path.join(outside, 'empty bin');
  fs.mkdirSync(emptyBin);
});

test.after(() => {
  if (world) world.cleanup();
  if (plain) plain.cleanup();
  if (outside) fs.rmSync(outside, { recursive: true, force: true });
});

function samples() {
  const text = fs.readFileSync(path.join(FIX, 'pre-shell-inputs.json'), 'utf8');
  const fill = (value) => value.split('{{root}}').join(harness.PLUGIN_ROOT.replace(/\\/g, '/')).split('{{personal}}').join(world.personal.replace(/\\/g, '/'));
  return JSON.parse(text, (key, value) => (typeof value === 'string' ? fill(value) : value));
}

function input(command, more) {
  return Object.assign({
    session_id: 's-7', prompt_id: 'p-1', cwd: world.top, hook_event_name: 'PreToolUse', permission_mode: 'default',
    tool_name: 'Bash', tool_input: { command },
  }, more);
}

function hook(command, more, env) {
  return harness.runHook('pre-shell', input(command, more), { env: Object.assign({}, world.env, env) });
}

function silent(result, label) {
  assert.deepStrictEqual([result.status, result.stdout, result.stderr], [0, '', ''], label);
}

function decisionOf(result, label) {
  assert.strictEqual(result.status, 0, label + ': ' + result.stderr);
  assert.strictEqual(result.stderr, '', label);
  assert.strictEqual(result.stdout.trim().split('\n').length, 1, label);
  const parsed = JSON.parse(result.stdout);
  assert.deepStrictEqual(Object.keys(parsed), ['hookSpecificOutput'], label);
  assert.strictEqual(parsed.hookSpecificOutput.hookEventName, 'PreToolUse', label);
  return parsed.hookSpecificOutput;
}

function denied(result, start, label) {
  assert.deepStrictEqual([result.status, result.stdout], [2, ''], label + ': ' + result.stderr);
  assert.ok(result.stderr.startsWith(start), label + ': ' + result.stderr);
  assert.strictEqual(result.stderr.trim().split('\n').length, 1, label);
}

/** Write the personal config: selfApprove into the protected folder, the rest into config.json. With file, the whole value goes there. */
function setConfig(value, file) {
  const write = (target, data) => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (data === null) fs.rmSync(target, { force: true });
    else fs.writeFileSync(target, JSON.stringify(data));
  };
  if (file) return write(file, value);
  const approved = path.join(world.personal, 'approved', 'config.json');
  if (value === null) {
    write(approved, null);
    return write(path.join(world.personal, 'config.json'), null);
  }
  const rest = Object.assign({}, value);
  delete rest.selfApprove;
  write(approved, 'selfApprove' in value ? { v: 1, selfApprove: value.selfApprove } : null);
  return write(path.join(world.personal, 'config.json'), rest);
}

function fakeForgectl(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const name = process.platform === 'win32' ? 'forgectl.cmd' : 'forgectl';
  fs.writeFileSync(path.join(dir, name), process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', { mode: 0o755 });
  return dir;
}

function h(command, more) {
  const data = input(command, more);
  return {
    event: 'pre-shell', input: data, actor: hookio.actor(data), armed: armed.check(data.cwd), pluginRoot: harness.PLUGIN_ROOT,
    personalDir: world.personal, out: hookio.out, now: Date.now(), env: { PATH: emptyBin },
  };
}

test('handler contract', () => {
  assert.strictEqual(preShell.blocking, true);
  assert.strictEqual(typeof preShell.run, 'function');
  assert.deepStrictEqual(preShell.EVENT, { asked: 'guard.asked', denied: 'guard.denied', secret: 'secret.found' });
});

test('modes: a guard rule asks in default, acceptEdits and plan; it denies in strict modes and in a subagent', () => {
  const s = samples();
  for (const mode of ['default', 'acceptEdits', 'plan']) {
    const out = decisionOf(hook(s.guard, { permission_mode: mode }), mode);
    assert.strictEqual(out.permissionDecision, 'ask');
    assert.strictEqual(out.permissionDecisionReason, gate.messages['S-ASK']({ text: DESTROY, segment: s.guard }));
  }
  for (const more of [{ permission_mode: 'auto' }, { permission_mode: 'dontAsk' }, { permission_mode: 'bypassPermissions' }, { agent_id: 'a-1', agent_type: 'general-purpose' }]) {
    const result = hook(s.guard, more);
    denied(result, `forge: blocked here: ${DESTROY} (${s.guard}). In this mode or inside a subagent forge does not ask.`, JSON.stringify(more));
  }
  assert.strictEqual(decisionOf(hook(s.guardLong), 'segment').permissionDecisionReason, gate.messages['S-ASK']({ text: DESTROY, segment: 'git -C . stash' }));
  assert.strictEqual(decisionOf(hook(s.guard, { tool_name: 'PowerShell' }), 'PowerShell').permissionDecision, 'ask');
});

test('a deny rule denies in every mode; daily commands pass with no output', () => {
  const s = samples();
  for (const mode of ['default', 'auto']) {
    denied(hook(s.denyRule, { permission_mode: mode }), `forge: blocked: ${PUBLISH} (${s.denyRule}).`, mode);
  }
  denied(hook(s.addAll), 'forge: blocked: stage explicit paths', 'add all');
  denied(hook(s.addCommit), 'forge: blocked: run git add and git commit as two calls.', 'add and commit');
  denied(hook(s.noVerify), 'forge: blocked: this weakens a check of the user or of the repo', 'no verify');
  for (const command of s.quiet) silent(hook(command), command);
  silent(hook(''), 'empty command');
  silent(harness.runHook('pre-shell', Object.assign(input('x'), { tool_input: {} }), { env: world.env }), 'no command field');
});

test('the guard writes ledger events with the rule and without the command text', () => {
  const s = samples();
  const before = store.events(world.ctx, {}).length;
  hook(s.guard);
  hook(s.guard, { agent_id: 'a-1', agent_type: 'forge:builder' });
  hook(s.denyRule, { permission_mode: 'acceptEdits' });
  const events = store.events(world.ctx, {}).slice(before);
  assert.deepStrictEqual(events.map((event) => [event.type, event.by, event.session]), [['guard.asked', 'hook', 's-7'], ['guard.denied', 'hook', 's-7'], ['guard.denied', 'hook', 's-7']]);
  assert.deepStrictEqual(events[0].data, { rule: 'git-clean', class: 'destroy', agent: null, mode: 'default' });
  assert.deepStrictEqual(events[1].data, { rule: 'git-clean', class: 'destroy', agent: 'forge:builder', mode: 'default' });
  assert.deepStrictEqual(events[2].data, { rule: 'git-push-force', class: 'publish', agent: null, mode: 'acceptEdits' });
  assert.ok(!JSON.stringify(events).includes('clean -fd'));
});

test('always rules deny in every project and mode: armed, not armed, outside a repo', () => {
  const s = samples();
  for (const cwd of [world.top, plain.top, outside]) {
    denied(hook(s.typed, { cwd }), 'forge: typed.js runs only from a command typed by the user.', 'typed ' + cwd);
    denied(hook(s.control, { cwd, permission_mode: 'bypassPermissions' }), CONTROL, 'control ' + cwd);
    denied(hook(s.personalHome, { cwd }), CONTROL, 'personal ' + cwd);
    denied(hook(s.plugin, { cwd, agent_id: 'a-2' }), PLUGIN, 'plugin ' + cwd);
  }
  denied(hook(s.personal), CONTROL, 'personal folder by its real path');
  denied(hook(`ls "${gitdir.findRepo(plain.top).commonDir}/forge"`, { cwd: plain.top }), CONTROL, 'common dir by full path');
});

test('a push is denied in every form the shell accepts (D6); a push by another tool of git too', () => {
  const forms = SHELL.rules['git-push'].hit.concat(SHELL.rules['git-push-force'].hit, SHELL.rules['git-push-other'].hit);
  assert.ok(forms.length > 40);
  for (const command of forms) {
    const verdict = preShell.decide(h(command));
    assert.deepStrictEqual([command, verdict.kind], [command, 'deny']);
    assert.ok(verdict.text.startsWith('forge: blocked: ' + PUBLISH), command + ': ' + verdict.text);
  }
  for (const command of ['/usr/bin/git push', 'if true; then git push; fi', 'bash -c "git push"', 'sudo git push', 'git -c alias.p=push p', 'GIT.EXE PUSH']) {
    denied(hook(command), 'forge: blocked: ' + PUBLISH, command);
    denied(hook(command, { permission_mode: 'bypassPermissions' }), 'forge: blocked: ' + PUBLISH, command);
  }
});

test('the forge folders are denied through path noise and after a cd, armed or not', () => {
  const noisy = SHELL.always['control-folder'].hit.concat(SHELL.always['personal-folder'].hit).filter((command) => !command.includes('{{'));
  assert.ok(noisy.length > 25);
  for (const command of noisy) {
    const verdict = preShell.decide(h(command));
    assert.deepStrictEqual([command, verdict.kind], [command, 'deny']);
    assert.ok(verdict.text.startsWith(CONTROL), command);
  }
  const ledger = path.join(world.ctx.feature.dir, 'ledger.jsonl');
  const before = fs.readFileSync(ledger, 'utf8');
  const forged = '{"v":1,"seq":99,"type":"gate.approved","by":"typed","data":{"gate":"spec"}}';
  for (const command of [`echo '${forged}' >> .git/./forge/feat/ledger.jsonl`, `echo '${forged}' >> .git//forge/feat/ledger.jsonl`, `cd .git; echo '${forged}' >> forge/feat/ledger.jsonl`, `echo '${forged}' >> .git/for""ge/feat/ledger.jsonl`]) {
    denied(hook(command), CONTROL, command);
    denied(hook(command, { cwd: plain.top }), CONTROL, 'not armed: ' + command);
  }
  assert.strictEqual(fs.readFileSync(ledger, 'utf8'), before);
  for (const command of SHELL.always['control-folder'].miss.concat(SHELL.always['personal-folder'].miss)) {
    assert.ok(!preShell.decide(h(command)).text.startsWith(CONTROL), command);
  }
});

test('not armed and paused: the guard rules are off', () => {
  const s = samples();
  silent(hook(s.guard, { cwd: plain.top }), 'not armed');
  silent(hook('forgectl status && ' + s.guard, { cwd: plain.top }), 'not armed, with forgectl');
  const paused = harness.armedRepo();
  try {
    store.setState(paused.ctx, 'paused');
    silent(harness.runHook('pre-shell', input(s.guard, { cwd: paused.top }), { env: paused.env }), 'paused');
    denied(harness.runHook('pre-shell', input(s.control, { cwd: paused.top }), { env: paused.env }), CONTROL, 'paused, control folder');
  } finally {
    paused.cleanup();
  }
});

test('a shell MCP tool goes through the same guard', () => {
  const s = samples();
  const data = Object.assign(input(s.guard), { tool_name: 'mcp__ide__execute_terminal_command' });
  const out = decisionOf(harness.runHook('pre-write', data, { env: world.env }), 'mcp shell');
  assert.strictEqual(out.permissionDecision, 'ask');
});

test('the Monitor tool goes through the same guard; a Monitor with ws and no command passes', () => {
  const s = samples();
  const monitor = (command, more) => harness.runHook('pre-shell', input(command, Object.assign({ tool_name: 'Monitor' }, more)), { env: world.env });
  denied(monitor(['git', 'push', 'origin', 'HEAD'].join(' '), { permission_mode: 'bypassPermissions' }), 'forge: blocked: ' + PUBLISH, 'monitor push');
  denied(monitor(s.control, { cwd: plain.top }), CONTROL, 'monitor control folder');
  denied(monitor(s.typed), 'forge: typed.js runs only from a command typed by the user.', 'monitor typed');
  assert.strictEqual(decisionOf(monitor(s.guard), 'monitor guard').permissionDecision, 'ask');
  const ws = Object.assign(input(''), { tool_name: 'Monitor', tool_input: { ws: { url: 'wss://example.test/stream' }, description: 'd', timeout_ms: 1000 } });
  silent(harness.runHook('pre-shell', ws, { env: world.env }), 'monitor ws');
});

test('self-approval: switch on and a plain call give one allow JSON', () => {
  const s = samples();
  setConfig({ v: 1, selfApprove: true });
  try {
    for (const command of s.plain) {
      for (const cwd of [world.top, plain.top, outside]) {
        const out = decisionOf(hook(command, { cwd }, { PATH: emptyBin }), command);
        assert.deepStrictEqual([out.permissionDecision, out.permissionDecisionReason], ['allow', 'forge: plain forgectl call']);
      }
    }
    const strict = decisionOf(hook(s.plain[0], { permission_mode: 'dontAsk' }, { PATH: emptyBin }), 'dontAsk');
    assert.strictEqual(strict.permissionDecision, 'allow');
    const own = decisionOf(hook(s.plain[0], {}, { PATH: [path.join(harness.PLUGIN_ROOT, 'bin'), emptyBin].join(path.delimiter) }), 'own bin');
    assert.strictEqual(own.permissionDecision, 'allow');
  } finally {
    setConfig(null);
  }
});

test('self-approval: no allow for shell syntax, an env prefix, a foreign forgectl, an always rule, or the switch off', () => {
  const s = samples();
  setConfig({ v: 1, selfApprove: true });
  try {
    for (const command of s.notPlain) {
      const result = hook(command, {}, { PATH: emptyBin });
      assert.ok(!result.stdout.includes('allow'), command + ': ' + result.stdout);
    }
    const foreign = fakeForgectl(path.join(outside, 'other tools'));
    silent(hook(s.plain[0], {}, { PATH: [emptyBin, foreign].join(path.delimiter) }), 'foreign forgectl');
    silent(hook(s.plain[0], {}, { PATH: [foreign, path.join(harness.PLUGIN_ROOT, 'bin')].join(path.delimiter) }), 'foreign forgectl first');
    denied(hook('forgectl note "x" .git/forge/registry.json', {}, { PATH: emptyBin }), CONTROL, 'always rule before the allow');
    const note = decisionOf(hook('forgectl note "see .git/forge/registry.json"', {}, { PATH: emptyBin }), 'a note text that names a folder of forge');
    assert.strictEqual(note.permissionDecision, 'allow');
    silent(hook(s.quiet[0], {}, { PATH: emptyBin }), 'other command');
    for (const value of [{ v: 1, selfApprove: false }, { v: 1 }, { v: 1, selfApprove: 'true' }, null]) {
      setConfig(value);
      silent(hook(s.plain[0], {}, { PATH: emptyBin }), 'switch ' + JSON.stringify(value));
    }
    fs.writeFileSync(path.join(world.personal, 'approved', 'config.json'), '{ "selfApprove": tr');
    silent(hook(s.plain[0], {}, { PATH: emptyBin }), 'broken config');
    setConfig(null);
    setConfig({ v: 1, selfApprove: true }, path.join(world.personal, 'config.json'));
    silent(hook(s.plain[0], {}, { PATH: emptyBin }), 'selfApprove written by Bash into the unprotected config.json');
    setConfig(null, path.join(world.personal, 'config.json'));
  } finally {
    setConfig(null);
  }
});

test('liveness: a forgectl command touches the file; another command does not; stale after 61 s', () => {
  const repo = gitdir.findRepo(world.top);
  const file = alive.alivePath(repo, world.top, world.personal);
  fs.rmSync(file, { force: true });
  silent(hook('ls -la'), 'ls');
  assert.strictEqual(fs.existsSync(file), false);
  silent(hook('forgectl status', { permission_mode: 'plan' }), 'forgectl');
  const seen = alive.isAlive(repo, world.top, world.personal);
  assert.strictEqual(seen.alive, true);
  assert.deepStrictEqual([seen.info.event, seen.info.session, seen.info.permission_mode], ['PreToolUse', 's-7', 'plan']);
  const then = new Date(Date.now() - 61000);
  fs.utimesSync(file, then, then);
  assert.strictEqual(alive.isAlive(repo, world.top, world.personal).alive, false);
  silent(hook('echo forgectl'), 'the word forgectl');
  assert.strictEqual(alive.isAlive(repo, world.top, world.personal).alive, true);
});

test('liveness: outside a repo and in a repo without forge the file is still written', () => {
  silent(hook('forgectl status', { cwd: outside }), 'outside');
  assert.strictEqual(alive.isAlive(null, outside, world.personal).alive, true);
  silent(hook('forgectl status', { cwd: plain.top }), 'plain repo');
  assert.strictEqual(alive.isAlive(gitdir.findRepo(plain.top), plain.top, world.personal).alive, true);
});

test('commit: a staged secret blocks the commit; the value is in no output and not in the ledger', () => {
  const s = samples();
  const value = SECRET.value.join('');
  world.repo.write('appsettings.json', '{\n  "Db": "' + SECRET.parts.join('') + '"\n}\n');
  world.repo.git(['add', 'appsettings.json']);
  try {
    const before = store.events(world.ctx, {}).length;
    const result = hook(s.commit);
    denied(result, 'forge: commit blocked. Possible secret in the staged changes: appsettings.json:2 (connection-password). Values are not shown.', 'secret');
    assert.ok(!result.stderr.includes(value));
    const events = store.events(world.ctx, {}).slice(before);
    assert.deepStrictEqual(events.map((event) => [event.type, event.data]), [['secret.found', { rule: 'connection-password', file: 'appsettings.json', line: 2 }]]);
    assert.ok(!fs.readFileSync(path.join(world.top, '.git', 'forge', 'feat', 'ledger.jsonl'), 'utf8').includes(value));
    denied(hook(s.commit, { permission_mode: 'bypassPermissions' }), 'forge: commit blocked.', 'bypass mode');
  } finally {
    world.repo.git(['reset', '-q', 'HEAD', '--', 'appsettings.json']);
    fs.rmSync(path.join(world.top, 'appsettings.json'));
  }
});

test('commit: clean staged changes pass; a path of the commit command is scanned too; no scan when not armed', () => {
  const s = samples();
  world.repo.write('src/new.cs', 'class New {}\n');
  world.repo.git(['add', 'src/new.cs']);
  silent(hook(s.commit), 'clean commit');
  world.repo.write('src/app.cs', 'class App { /* ' + SECRET.parts.join('') + ' */ }\n');
  try {
    silent(hook(s.commit), 'the secret is not staged');
    denied(hook(s.commitPath), 'forge: commit blocked. Possible secret in the staged changes: src/app.cs:1 (connection-password).', 'commit with a path');
  } finally {
    world.repo.write('src/app.cs', 'class App {}\n');
    world.repo.git(['reset', '-q', 'HEAD', '--', 'src/new.cs']);
    fs.rmSync(path.join(world.top, 'src', 'new.cs'));
  }
  plain.write('a.txt', SECRET.parts.join('') + '\n');
  plain.git(['add', 'a.txt']);
  silent(hook(s.commit, { cwd: plain.top }), 'not armed');
  plain.git(['reset', '-q', 'HEAD', '--', 'a.txt']);
});

test('commit: a path of the commit is read from the folder the commit runs in (cwd, cd, git -C)', () => {
  world.repo.write('src/app.cs', 'class App { /* ' + SECRET.parts.join('') + ' */ }\n');
  const deny = 'forge: commit blocked. Possible secret in the staged changes: src/app.cs:1 (connection-password).';
  try {
    denied(hook('git commit -m x app.cs', { cwd: path.join(world.top, 'src') }), deny, 'hook cwd is a subfolder');
    denied(hook('cd src && git commit -m x app.cs'), deny, 'cd before the commit');
    denied(hook('git -C src commit -m x app.cs'), deny, 'git -C');
    denied(hook('cd src; git commit -m x ./app.cs'), deny, 'cd with ;');
    denied(hook('cd "$D" && git commit -m x app.cs'), 'forge gate internal error: the folder of this commit is not known', 'a cd to a variable');
    silent(hook('cd src && git commit -m x'), 'no path: only the index is scanned');
    denied(hook('sh -c "cd src && git commit -m x app.cs"'), 'forge gate internal error: the folder of this commit is not known', 'nested cd');
  } finally {
    world.repo.write('src/app.cs', 'class App {}\n');
  }
});

test('commit: a feature armed on a protected branch gets no commit', () => {
  const s = samples();
  const onMain = harness.armedRepo();
  try {
    onMain.repo.write('src/new.cs', 'class New {}\n');
    onMain.repo.git(['add', 'src/new.cs']);
    const result = harness.runHook('pre-shell', input(s.commit, { cwd: onMain.top }), { env: onMain.env });
    denied(result, 'forge: commit refused: main is a protected branch. Work on the feature branch.', 'main');
  } finally {
    onMain.cleanup();
  }
});

test('commit: a failed or too large scan and a missing scanner deny with G-ERROR (decide with fixture modules)', () => {
  const s = samples();
  const failing = (result) => (name) => (name === 'secretscan' ? { scanStaged: () => result, denyText: () => 'x' } : null);
  const failed = preShell.decide(h(s.commit), failing({ ok: false, hits: [], files: [], tooLarge: false, error: 'git diff failed (exit 128)' }));
  assert.deepStrictEqual(failed, { kind: 'deny', text: gate.messages['G-ERROR']({ message: 'the secret scan failed: git diff failed (exit 128)' }) });
  const large = preShell.decide(h(s.commit), failing({ ok: false, hits: [], files: [], tooLarge: true }));
  assert.strictEqual(large.kind, 'deny');
  assert.ok(large.text.startsWith('forge gate internal error: the staged changes are too large for the secret scan.'));
  const missing = preShell.decide(h(s.commit), () => null);
  assert.deepStrictEqual(missing, { kind: 'deny', text: gate.messages['G-ERROR']({ message: 'the secret scan is not installed' }) });
});

test('commit: the checks of other areas run when their modules exist (fixture modules)', () => {
  const s = samples();
  const seen = {};
  const clean = { scanStaged: (top, scope) => { seen.scan = { top, scope }; return { ok: true, hits: [], allowed: [], files: ['src/a.cs'], tooLarge: false }; } };
  const load = (extra) => (name) => Object.assign({ secretscan: clean }, extra)[name] || null;
  assert.deepStrictEqual(preShell.decide(h(s.commit), load({})), { kind: 'pass', text: '' });
  assert.deepStrictEqual(seen.scan, { top: world.top, scope: { all: false, paths: [] } });
  const gitrules = { checkCommitCommand: (command, facts) => { seen.rules = { command, facts }; return { rule: 'protected-branch', message: 'forge: no commit on main.' }; } };
  assert.deepStrictEqual(preShell.decide(h(s.commit), load({ gitrules })), { kind: 'deny', text: 'forge: no commit on main.' });
  assert.strictEqual(seen.rules.command, s.commit);
  assert.deepStrictEqual(Object.keys(seen.rules.facts), ['branch', 'base', 'headPublished']);
  assert.deepStrictEqual([seen.rules.facts.branch, seen.rules.facts.headPublished], ['feature/feat', false]);
  assert.deepStrictEqual(preShell.decide(h(s.commit), load({ gitrules: { checkCommitCommand: () => null } })), { kind: 'pass', text: '' });
  const taskloop = { commitCheck: (ctx, files) => { seen.task = { feature: ctx.feature.name, files }; return { ok: false, message: 'forge: T-001 is red. Only green code is committed. Run: forgectl task green T-001' }; } };
  assert.deepStrictEqual(preShell.decide(h(s.commit), load({ taskloop })).text, 'forge: T-001 is red. Only green code is committed. Run: forgectl task green T-001');
  assert.deepStrictEqual(seen.task, { feature: 'feat', files: ['src/a.cs'] });
  assert.strictEqual(preShell.decide(h(s.commit), load({ taskloop: { commitCheck: () => ({ ok: true }) } })).kind, 'pass');
});

test('commit: the order is git rules, then the task check, then the secret scan', () => {
  const s = samples();
  const order = [];
  const hit = { ok: true, hits: [{ file: 'src/a.cs', line: 3, rule: 'private-key' }], allowed: [], files: ['src/a.cs'], tooLarge: false };
  const lib = (scan, taskOk, rule) => (name) => ({
    secretscan: { scanStaged: () => scan, denyText: () => { order.push('secret'); return 'forge: commit blocked. secret'; } },
    taskloop: { commitCheck: () => { order.push('task'); return taskOk ? { ok: true } : { ok: false, message: 'forge: T-001 is red.' }; } },
    gitrules: { checkCommitCommand: () => { order.push('rules'); return rule ? { rule: 'r', message: 'forge: git rule.' } : null; } },
  }[name] || null);
  assert.strictEqual(preShell.decide(h(s.commit), lib(hit, false, true)).text, 'forge: git rule.');
  assert.deepStrictEqual(order.splice(0), ['rules']);
  assert.strictEqual(preShell.decide(h(s.commit), lib(hit, false, false)).text, 'forge: T-001 is red.');
  assert.deepStrictEqual(order.splice(0), ['rules', 'task']);
  assert.strictEqual(preShell.decide(h(s.commit), lib(hit, true, false)).text, 'forge: commit blocked. secret');
  assert.deepStrictEqual(order.splice(0), ['rules', 'task', 'secret']);
  const failed = preShell.decide(h(s.commit), lib({ ok: false, hits: [], files: [], tooLarge: false, error: 'git broke' }, false, false));
  assert.ok(failed.text.includes('the secret scan failed: git broke'), 'a failed scan gives no file list: the scan error is the deny');
  assert.deepStrictEqual(order.splice(0), ['rules']);
});

test('compose: "down -v" asks, but not for a project that forge made (created.jsonl of area 07)', () => {
  const s = samples();
  const seen = [];
  const created = (rows) => (name) => (name === 'created' ? { list(ctx, q) { seen.push([ctx.feature.name, q]); return rows; } } : null);
  const own = created([{ id: 'c-1', kind: 'compose', ref: 'forge-feat' }, { id: 'c-2', kind: 'dir', ref: 'shop' }, { id: 'c-3', kind: 'compose', ref: 'gone', removed: true }]);
  assert.deepStrictEqual(preShell.decide(h(s.composeOwn), own), { kind: 'pass', text: '' });
  assert.deepStrictEqual(seen[0], ['feat', { live: true }]);
  assert.strictEqual(preShell.decide(h(s.composeOwnLong), own).kind, 'pass');
  for (const command of [s.composeForeign, s.composeNoName, 'docker compose -p gone down -v']) {
    const result = preShell.decide(h(command), own);
    assert.strictEqual(result.kind, 'ask', command);
    assert.ok(result.text.startsWith(`forge: ${DESTROY} (docker`), result.text);
  }
  assert.strictEqual(preShell.decide(h(s.composeOwn), () => null).kind, 'ask', 'area 07 is not built: ask');
  assert.strictEqual(preShell.decide(h(s.composeOwn), created(null)).kind, 'ask', 'a broken list: ask');
  assert.strictEqual(preShell.decide(h(s.composeOwn), (name) => (name === 'created' ? { list() { throw new Error('x'); } } : null)).kind, 'ask');
  assert.strictEqual(preShell.decide(h(s.composeOwn, { agent_id: 'a-1', agent_type: 'general-purpose' }), () => null).kind, 'deny', 'strict: deny');
  seen.length = 0;
  preShell.decide(h(s.guard), own);
  assert.deepStrictEqual(seen, [], 'the list is read only for a compose command');
  denied(hook(s.composeForeign, { permission_mode: 'dontAsk' }), `forge: blocked here: ${DESTROY} (docker compose -p shop down -v).`, 'hook');
});

function withLessons(run) {
  const copy = harness.pluginCopy({});
  fs.copyFileSync(path.join(FIX, 'lib', 'lesson-deliver.js'), path.join(copy.root, 'scripts', 'lib', 'lesson-deliver.js'));
  try {
    return run((command, more, env) => harness.runHook('pre-shell', input(command, more), { entry: copy.entry, env: Object.assign({}, world.env, env) }));
  } finally {
    setConfig(null);
    copy.cleanup();
  }
}

test('just-in-time lessons: one context JSON on a pass, only with "jit": true', () => {
  const s = samples();
  withLessons((run) => {
    silent(run('ls -la'), 'jit is not set');
    setConfig({ v: 1, jit: false });
    silent(run('ls -la'), 'jit off');
    setConfig({ v: 1, jit: 'yes' });
    silent(run('ls -la'), 'jit is not a boolean');
    setConfig({ v: 1, jit: true });
    const result = run('ls -la');
    assert.deepStrictEqual([result.status, result.stderr], [0, '']);
    assert.deepStrictEqual(JSON.parse(result.stdout), {
      hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'forge lesson L-007 (advice, not an order): feature feat, tool Bash.' },
    });
    assert.strictEqual(result.stdout.trim().split('\n').length, 1);
    silent(run(s.lessonQuiet), 'the module has no lesson');
    silent(run(s.lessonThrows), 'the module throws: the pass stays a pass');
    silent(run('ls -la', { cwd: plain.top }), 'not armed');
    const deniedCall = run(s.denyRule);
    assert.deepStrictEqual([deniedCall.status, deniedCall.stdout], [2, ''], 'never on a deny');
    const asked = decisionOf(run(s.guard), 'ask');
    assert.deepStrictEqual([asked.permissionDecision, asked.additionalContext], ['ask', undefined], 'never on an ask');
  });
  setConfig({ v: 1, jit: true });
  try {
    silent(hook('ls -la'), 'area 08 is not built: no output');
  } finally {
    setConfig(null);
  }
});

test('just-in-time lessons: with self-approval the lesson rides in the allow object', () => {
  withLessons((run) => {
    setConfig({ v: 1, jit: true, selfApprove: true });
    const out = decisionOf(run('forgectl status', {}, { PATH: emptyBin }), 'allow + lesson');
    assert.deepStrictEqual(out, {
      hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'forge: plain forgectl call',
      additionalContext: 'forge lesson L-007 (advice, not an order): feature feat, tool Bash.',
    });
    const free = decisionOf(run('forgectl status', { cwd: plain.top }, { PATH: emptyBin }), 'not armed');
    assert.deepStrictEqual(Object.keys(free), ['hookEventName', 'permissionDecision', 'permissionDecisionReason']);
  });
});

test('roles: a subagent runs only the forgectl commands of its role', () => {
  const s = samples();
  const as = (role) => ({ agent_id: 'a-9', agent_type: 'forge:' + role });
  denied(hook(s.role.reviewerBad, as('reviewer')), 'forge: role reviewer may not run "forgectl verify". Allowed: trace, note, status, guide.', 'reviewer');
  silent(hook('forgectl trace', as('reviewer')), 'reviewer, allowed');
  for (const sub of ['verdict v1.json', 'close FD-001 --rejected "not real"', 'add f1.json', 'round --more D-001', 'list']) {
    denied(hook('forgectl review-check ' + sub, as('reviewer')), 'forge: role reviewer may not run "forgectl review-check".', 'BK-052 reviewer review-check ' + sub);
  }
  denied(hook(s.role.builderNoTask, as('builder')), 'forge: role builder may not run "forgectl verify". Allowed: task, verify --task, incident,', 'builder without --task');
  silent(hook(s.role.builderTask, as('builder')), 'builder with --task');
  denied(hook(s.role.second, as('builder')), 'forge: role builder may not run "forgectl propose".', 'second call');
  denied(hook(s.role.reviewerOk, as('scout')), 'forge: role scout may not run "forgectl review-check". Allowed: none.', 'scout');
  silent(hook(s.role.other, as('scout')), 'scout, other command');
  silent(hook(s.role.reviewerBad), 'main thread');
  silent(hook(s.role.reviewerBad, { agent_id: 'a-9', agent_type: 'general-purpose' }), 'agent without a role');
  silent(hook(s.role.reviewerBad, Object.assign(as('reviewer'), { cwd: plain.top })), 'not armed');
});

test('roles: a role that writes no file gets no shell write; reading commands pass', () => {
  const as = (role) => ({ agent_id: 'a-9', agent_type: 'forge:' + role });
  for (const role of ['reviewer', 'scout', 'spec-checker']) {
    denied(hook("sed -i '' s/1/2/ app.js", as(role)), `forge: role ${role} writes no file (sed -i '' s/1/2/ app.js).`, role + ' sed -i');
    denied(hook('echo x > app.js', as(role)), `forge: role ${role} writes no file (echo x > app.js).`, role + ' redirect');
  }
  silent(hook('git diff HEAD~1 2>/dev/null | head', as('reviewer')), 'reviewer reads');
  denied(hook('echo x > app.js', as('builder')), WRITES + 'app.js. Code is locked.', 'a builder too while code is locked');
  silent(hook('echo x > "$OUT"'), 'main thread, a file that is not known');
});

test('roles: a mapped agent type gets the limits of its role', () => {
  const s = samples();
  setConfig({ v: 1, roles: { reviewer: 'my-reviewer' } });
  try {
    denied(hook(s.role.reviewerBad, { agent_id: 'a-9', agent_type: 'my-reviewer' }), 'forge: role reviewer may not run "forgectl verify".', 'mapped');
  } finally {
    setConfig(null);
  }
});

test('roles: attacker and saboteur run no shell command, unless the attack module accepts it', () => {
  const s = samples();
  for (const role of ['attacker', 'saboteur']) {
    const more = { agent_id: 'a-3', agent_type: 'forge:' + role };
    denied(hook(s.role.other, more), `forge: role ${role} runs no shell command here.`, role);
    denied(hook('forgectl status', more), `forge: role ${role} runs no shell command here.`, role + ' forgectl');
  }
  const more = { agent_id: 'a-3', agent_type: 'forge:attacker' };
  const attack = (result) => (name) => (name === 'attack' ? { checkCommand: () => result } : null);
  assert.deepStrictEqual(preShell.decide(h(s.role.other, more), attack({ ok: true })), { kind: 'pass', text: '' });
  assert.deepStrictEqual(preShell.decide(h(s.role.other, more), attack({ ok: false, reason: 'forge: only the local target.' })), { kind: 'deny', text: 'forge: only the local target.' });
  assert.strictEqual(preShell.decide(h('forgectl propose spec', more), attack({ ok: true })).kind, 'deny');
});

test('roles: the UI check of area 10 runs after the role list (fixture module)', () => {
  const more = { agent_id: 'a-4', agent_type: 'forge:designer' };
  const seen = [];
  const load = (name) => (name === 'ui-role' ? { cliCheck: (role, argv) => { seen.push([role, argv]); return { ok: argv[1] === 'check', reason: 'forge: a designer runs only "forgectl ui check" and "forgectl ui gen".' }; } } : null);
  assert.strictEqual(preShell.decide(h('forgectl ui check --kit', more), load).kind, 'pass');
  assert.deepStrictEqual(preShell.decide(h('forgectl ui approve', more), load), { kind: 'deny', text: 'forge: a designer runs only "forgectl ui check" and "forgectl ui gen".' });
  assert.deepStrictEqual(seen[0], ['designer', ['ui', 'check', '--kit']]);
});

test('decide: a foreign program found by the path module of area 11 stops the allow', () => {
  setConfig({ v: 1, selfApprove: true });
  try {
    const seen = [];
    const load = (found) => (name) => (name === 'pathcheck' ? { findForeign: (...args) => { seen.push(args); return found; } } : null);
    assert.deepStrictEqual(preShell.decide(h('forgectl status'), load([])), { kind: 'allow', text: 'forge: plain forgectl call' });
    assert.deepStrictEqual(preShell.decide(h('forgectl status'), load([{ dir: '/x', file: '/x/forgectl' }])), { kind: 'pass', text: '' });
    assert.deepStrictEqual([seen[0][0], seen[0][2]], ['forgectl', path.join(harness.PLUGIN_ROOT, 'bin')]);
    const throws = (name) => (name === 'pathcheck' ? { findForeign: () => { throw new Error('x'); } } : null);
    assert.strictEqual(preShell.decide(h('forgectl status'), throws).kind, 'pass');
    assert.strictEqual(preShell.decide(h('forgectl status', { cwd: plain.top })).kind, 'allow');
  } finally {
    setConfig(null);
  }
});

test('a broken rules file: deny with G-ERROR while armed, silent when not armed', () => {
  const copy = harness.pluginCopy({});
  try {
    fs.writeFileSync(path.join(copy.root, 'rules', 'danger.json'), '{ "v": 1, "always": [');
    const result = harness.runHook('pre-shell', input('ls -la'), { env: world.env, entry: copy.entry });
    denied(result, 'forge gate internal error: rules/danger.json cannot be read', 'armed');
    silent(harness.runHook('pre-shell', input('forgectl status', { cwd: plain.top }), { env: world.env, entry: copy.entry }), 'not armed');
  } finally {
    copy.cleanup();
  }
});

test('time: the guard answers in under 400 ms (median of 5)', () => {
  const times = [1, 2, 3, 4, 5].map(() => hook('git status').ms).sort((a, b) => a - b);
  assert.ok(times[2] < 400, `median ${times[2]} ms`);
});

test('round 3: a shell inside a folder of forge is denied, except one plain cd out of it', () => {
  const control = path.join(world.top, '.git', 'forge');
  const inside = 'forge: this shell is inside a folder of forge';
  denied(hook('echo x >> feat/ledger.jsonl', { cwd: control }), inside, 'write in the control folder');
  denied(hook('ls', { cwd: path.join(control, 'feat') }), inside, 'any command');
  denied(hook('cd .. && echo x >> forge/feat/ledger.jsonl', { cwd: control }), inside, 'cd plus more');
  silent(hook(`cd "${world.top}"`, { cwd: control }), 'cd out');
  denied(hook('ls', { cwd: world.personal }), inside, 'personal folder');
  denied(hook('echo x >> forge/feat/ledger.jsonl', { cwd: path.join(world.top, '.git') }), CONTROL, 'cwd .git reads as a cd prefix');
  denied(hook('cd forge', { cwd: path.join(world.top, '.git') }), CONTROL, 'cd forge from .git');
});

test('round 3: a command that moves into an armed repo from another cwd gets the rules of that repo', () => {
  const p = 'pu' + 'sh';
  denied(hook(`git -C "${world.top}" ${p}`, { cwd: outside }), 'forge: blocked: ' + PUBLISH, 'git -C');
  denied(hook(`cd "${world.top}" && git ${p}`, { cwd: outside }), 'forge: blocked: ' + PUBLISH, 'cd');
  denied(hook(`git --git-dir="${world.top}/.git" ${p}`, { cwd: outside }), 'forge: blocked: ' + PUBLISH, '--git-dir');
  silent(hook(`git -C "${plain.top}" ${p}`, { cwd: outside }), 'a repo that is not armed');
  const unknown = decisionOf(hook(`cd "$D" && git ${p}`, { cwd: outside }), 'a folder in a variable');
  assert.strictEqual(unknown.permissionDecision, 'ask');
  assert.ok(unknown.permissionDecisionReason.includes('the folder of this command is not known'));
  denied(hook(`cd "$D" && git ${p}`, { cwd: outside, agent_id: 'a-1', agent_type: 'helper' }), 'forge: blocked here:', 'strict inside a subagent');
  silent(hook('cd "$D" && ls', { cwd: outside }), 'no rule hit');
});

test('round 3: a subagent may not run a command by a variable or $( ), nor forgectl by a path', () => {
  const builder = { agent_id: 'a-1', agent_type: 'forge:builder' };
  denied(hook('$CMD propose spec', builder), 'forge: role builder runs a command only by its plain name', 'variable');
  denied(hook('bin/forgectl propose spec', builder), 'forge: role builder may not run "forgectl propose"', 'path');
  denied(hook('node /p/scripts/cli.js propose spec', builder), 'forge: role builder may not run "forgectl propose"', 'node cli.js');
  denied(hook('$(which forgectl) propose spec', builder), 'forge: run forgectl by its plain name', 'lookup');
  silent(hook('forgectl note "hi"', builder), 'allowed call');
});

test('round 3: a commit path with a variable is not known; --pathspec-from-file scans the whole work tree', () => {
  world.repo.write('src/app.cs', 'class App { /* ' + SECRET.parts.join('') + ' */ }\n');
  fs.writeFileSync(path.join(world.top, 'list.txt'), 'src/app.cs\n');
  try {
    denied(hook('git commit -m x $PWD/src/app.cs'), 'forge gate internal error: the folder of this commit is not known', '$PWD');
    denied(hook('git commit -m x ~+/src/app.cs'), 'forge gate internal error: the folder of this commit is not known', '~+');
    const deny = 'forge: commit blocked. Possible secret in the staged changes: src/app.cs:1 (connection-password).';
    denied(hook('git commit -m x --pathspec-from-file=list.txt'), deny, 'pathspec-from-file=');
    denied(hook('git commit -m x --pathspec-from-file list.txt'), deny, 'pathspec-from-file');
  } finally {
    world.repo.write('src/app.cs', 'class App {}\n');
    fs.rmSync(path.join(world.top, 'list.txt'), { force: true });
  }
});

test('round 3: a quick record gives the git rules no base (its base ref is the quick branch)', () => {
  const quick = harness.armedRepo({ branch: 'quick/x', feature: 'q', kind: 'quick' });
  try {
    const data = input('git commit -m x', { cwd: quick.top });
    const hq = { event: 'pre-shell', input: data, actor: hookio.actor(data), armed: armed.check(quick.top), pluginRoot: harness.PLUGIN_ROOT, personalDir: quick.personal, out: hookio.out, now: Date.now(), env: { PATH: emptyBin } };
    const seen = [];
    const gitrules = { checkCommitCommand: (command, facts) => { seen.push(facts.base); return null; } };
    const clean = { scanStaged: () => ({ ok: true, hits: [], allowed: [], files: [], tooLarge: false }) };
    const load = (name) => ({ gitrules, secretscan: clean })[name] || null;
    preShell.decide(hq, load);
    preShell.decide(h('git commit -m x'), load);
    assert.strictEqual(seen[0], null);
    assert.ok(seen[1] && typeof seen[1].sha === 'string', 'a feature keeps its base');
  } finally {
    quick.cleanup();
  }
});

const WRITES = 'forge: blocked: this shell command writes ';

test('BK-001: while code is locked the main thread gets no shell write to a code file', () => {
  fs.writeFileSync(path.join(outside, 'p.diff'), '--- a/src/app.cs\n+++ b/src/app.cs\n');
  const before = store.events(world.ctx, {}).length;
  const writes = ['echo hi > src/app.cs', 'echo hi >> src/app.cs', 'cat > src/app.cs <<EOF\nx\nEOF', 'echo hi | tee src/app.cs', "sed -i '' s/App/Bad/ src/app.cs", 'cp /tmp/x src/app.cs',
    'mv /tmp/x src/app.cs', `git apply "${outside}/p.diff"`, `echo x > "${world.top}/src/app.cs"`];
  for (const command of writes) {
    for (const mode of ['default', 'bypassPermissions']) {
      const result = hook(command, { permission_mode: mode });
      denied(result, WRITES + 'src/app.cs. Code is locked. Feature feat still needs the user', command);
      for (const part of ['run: forgectl propose spec', 'The user then types', 'outside the repo']) assert.ok(result.stderr.includes(part), part + ': ' + result.stderr);
    }
  }
  const events = store.events(world.ctx, {}).slice(before);
  assert.strictEqual(events.length, writes.length * 2);
  assert.deepStrictEqual([events[0].type, events[0].data.tool, events[0].data.path, events[0].data.rule], ['gate.denied', 'Bash', 'src/app.cs', 'G-LOCKED']);
  denied(hook('echo x > a.cs', { cwd: path.join(world.top, 'src') }), WRITES + 'src/a.cs.', 'cwd is a subfolder');
  denied(hook('cd src && git diff | git apply -R'), WRITES + 'files of the repo.', 'patch from stdin');
  denied(harness.runHook('pre-write', Object.assign(input('echo x > src/app.cs'), { tool_name: 'mcp__ide__execute_terminal_command' }), { env: world.env }), WRITES, 'mcp shell');
  denied(hook('git clean -fd; echo x > src/app.cs'), WRITES, 'a deny wins over an ask');
});

test('while code is locked a subagent gets no shell write to a code file either; documents and outside files pass', () => {
  const sub = (type) => ({ agent_id: 'a-1', agent_type: type });
  for (const type of ['general-purpose', 'forge:builder', 'helper']) {
    for (const command of ['echo hi > src/app.cs', "sed -i '' s/App/Bad/ src/app.cs", 'cp /tmp/x src/app.cs']) {
      denied(hook(command, sub(type)), WRITES + 'src/app.cs. Code is locked.', type + ': ' + command);
    }
    silent(hook('ls > /tmp/forge-x.txt', sub(type)), type);
  }
  silent(hook('echo x >> docs/feat/design.md', sub('general-purpose')), 'a document');
  const open = harness.armedRepo({ branch: 'feature/feat' });
  try {
    open.approveAll();
    silent(harness.runHook('pre-shell', input('echo x > src/app.cs', Object.assign({ cwd: open.top }, sub('general-purpose'))), { env: open.env }), 'approved');
  } finally {
    open.cleanup();
  }
});

test('BK-001: documents, files outside the repo and reading commands pass while code is locked', () => {
  for (const command of [
    'echo x >> docs/feat/spec.md', 'cat > docs/feat/notes.md <<EOF\n# a > b\nEOF', "sed -i '' s/a/b/ docs/feat/design.md", 'echo x > docs/domain.md', 'cp /tmp/a.png docs/feat/', 'cp /tmp/* docs/feat/', 'cp /tmp/*.md docs/feat',
    'ls 2>/dev/null', 'ls > /dev/null 2>&1', 'dotnet test 2>&1 | tail -20', `dotnet test > "${outside}/test.log" 2>&1`, 'ls > /tmp/forge-x.txt', `cp src/app.cs "${outside}/"`, 'mv /tmp/a /tmp/b', `cp -r src "${outside}/copy"`,
    `cd "${outside}" && echo x > a.cs`, 'cat src/app.cs', "sed -n '1,9p' src/app.cs", 'grep -rn "a > b" src', 'git diff HEAD~1 -- src', 'git log --oneline | head -5', 'git apply --check x.diff', "awk '$1 > 2' src/app.cs",
    'find . -name "*.cs"', 'git status && git diff', 'echo "cp a b > c"', 'echo x > "$TMPFILE"', 'git add src/app.cs', 'npm run build', 'node -e "1 > 0"',
  ]) silent(hook(command), command);
});

test('BK-001: shell writes pass when the gates are approved, the feature is paused or quick, or no feature is active; a changed document locks again', () => {
  const open = harness.armedRepo({ branch: 'feature/feat' });
  const quick = harness.armedRepo({ branch: 'quick/x', feature: 'q', kind: 'quick' });
  const run = (item, command) => harness.runHook('pre-shell', input(command, { cwd: item.top }), { env: item.env });
  try {
    open.approveAll();
    silent(run(open, 'echo x > src/app.cs'), 'approved');
    open.repo.write('docs/feat/spec.md', '# Spec\n\nchanged\n');
    denied(run(open, 'echo x > src/app.cs'), WRITES + 'src/app.cs. Code is locked again. ', 'changed document');
    store.setState(open.ctx, 'paused');
    silent(run(open, 'echo x > src/app.cs'), 'paused');
    silent(run(quick, 'echo x > src/app.cs'), 'quick');
    silent(hook('echo x > src/app.cs', { cwd: plain.top }), 'not armed');
  } finally {
    open.cleanup();
    quick.cleanup();
  }
});

test('BK-019: a relative path from the cwd to a folder of forge is denied', () => {
  const name = path.basename(world.personal);
  const cwd = fs.mkdtempSync(path.join(path.dirname(world.personal), 'other-'));
  try {
    for (const command of [`echo x > ../${name}/config.json`, `cat ../${name}/config.json`, `cd .. && echo x > ${name}/config.json`]) {
      const verdict = preShell.decide(h(command, { cwd }));
      assert.deepStrictEqual([verdict.kind, verdict.text.startsWith(CONTROL)], ['deny', true], command);
    }
    assert.strictEqual(preShell.decide(h(`cat ../${name}-notes/a.txt`, { cwd })).kind, 'pass');
    const above = path.dirname(harness.PLUGIN_ROOT);
    assert.ok(preShell.decide(h(`cat ${path.basename(harness.PLUGIN_ROOT)}/rules/danger.json`, { cwd: above })).text.startsWith(PLUGIN));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('git commit -n is denied like --no-verify, also in a nested shell; a message text is not read as a flag', () => {
  for (const command of ['git commit -n -m x', 'git commit -nm x', 'git commit -anm x', 'git commit -m x -n', 'bash -c "git commit -n -m x"']) {
    assert.strictEqual(preShell.decide(h(command)).kind, 'deny', command);
  }
  const clean = { scanStaged: () => ({ ok: true, hits: [], allowed: [], files: [], tooLarge: false }) };
  const load = (name) => ({ secretscan: clean, gitrules: require('../scripts/lib/gitrules') }[name] || null);
  for (const command of ['git commit -m "use echo -n here"', 'git commit -m "fix -n" -- src/app.cs', 'git commit -m "x" -- -n', 'git commit -m "a; git commit -n b"']) {
    assert.deepStrictEqual(preShell.decide(h(command), load), { kind: 'pass', text: '' }, command);
  }
});

test('forgectl note: only the quoted text of the plain form may name a folder of forge', () => {
  for (const command of ['forgectl note "the ledger is in .git/forge/feat"', "forgectl note 'cat ~/.claude/forge/config.json'", 'forgectl note -- "see .git/forge/x"']) silent(hook(command), command);
  for (const command of ['forgectl note "a" && cat .git/forge/x', 'forgectl note ".git/forge/x" > .git/forge/x', 'forgectl note "$(cat .git/forge/x)"', 'forgectl note "`cat .git/forge/x`"', 'forgectl note "a"; cat .git/forge/x',
    'forgectl note "a" | tee .git/forge/x', 'forgectl note .git/forge/x', 'forgectl status ".git/forge/x"', 'forgectl note "a" ".git/forge/x"', 'forgectl note "a"\ncat .git/forge/x']) {
    denied(hook(command), CONTROL, command);
  }
});
