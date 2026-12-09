'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sandbox = require('../scripts/lib/protected-sandbox');
const check = require('../scripts/doctor/sandbox');
const gitdir = require('../scripts/lib/gitdir');
const helper = require('./helpers/store');
const { makeRepo } = require('./helpers/repo');

const made = [];
test.after(() => {
  for (const item of made) item.cleanup();
});

function world() {
  helper.isolateGit();
  const repo = makeRepo({ files: { 'a.txt': 'a\n' } });
  made.push(repo);
  const configDir = path.join(repo.root, 'config');
  const personal = path.join(configDir, 'forge');
  fs.mkdirSync(personal, { recursive: true });
  const found = gitdir.findRepo(repo.top);
  const folders = [path.join(found.commonDir, 'forge', 'approvals'), path.join(personal, 'approved')];
  const env = { CLAUDE_CONFIG_DIR: configDir, FORGE_HOME: personal };
  const write = (file, data) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
  };
  return {
    repo, found, configDir, personal, folders, env,
    user: (data) => write(path.join(configDir, 'settings.json'), data),
    project: (data) => write(path.join(repo.top, '.claude', 'settings.json'), data),
    local: (data) => write(path.join(repo.top, '.claude', 'settings.local.json'), data),
    facts: (platform) => sandbox.state({ env, repo: found, personal, platform: platform || 'darwin' }),
    ctx: () => ({ env, repo: found, personal, controlRoot: gitdir.controlRoot(found) }),
  };
}

const FULL = (folders) => ({ sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, filesystem: { denyWrite: folders } } });

test('no settings: fail with every problem, and the fix prints the exact block with the absolute paths and the two places', () => {
  const w = world();
  const facts = w.facts();
  assert.deepStrictEqual(facts.problems, [
    'the sandbox is off', '"failIfUnavailable" is not true', '"allowUnsandboxedCommands" is not false',
    `denyWrite does not cover ${w.folders[0]}`, `denyWrite does not cover ${w.folders[1]}`,
  ]);
  const r = check.judge(facts);
  assert.strictEqual(r.status, 'fail');
  assert.strictEqual(r.line, 'sandbox: the sandbox is off (and 4 more). A Bash call of the model can forge an approval');
  assert.ok(r.fix.includes(path.join(w.repo.top, '.claude', 'settings.local.json') + ' (this project) or ' + path.join(w.configDir, 'settings.json') + ' (every project)'));
  const printed = FULL(w.folders);
  printed.sandbox.filesystem = { allowWrite: [w.personal], denyWrite: w.folders };
  assert.ok(r.fix.endsWith(JSON.stringify(printed, null, 2)));
  assert.ok(r.fix.includes('Forge never writes a settings file'));
  assert.strictEqual(sandbox.weakenedLine(w.ctx()), 'Weakened: sandbox off, approvals are not protected against a model');
});

test('the full block in the local settings: ok, and no weakened line', () => {
  const w = world();
  w.local(FULL(w.folders));
  assert.deepStrictEqual(w.facts().problems, []);
  assert.deepStrictEqual(check.judge(w.facts()), { status: 'ok', line: 'sandbox on: Bash cannot write the approvals of forge (2 folders denied)', fix: '' });
  assert.strictEqual(sandbox.weakenedLine(w.ctx()), null);
  const full = FULL(w.folders);
  full.sandbox.filesystem.allowWrite = [path.join(w.found.commonDir, 'worktrees')];
  w.local(full);
  assert.strictEqual(check.run(w.ctx()).status, 'ok');
});

test('merge as Claude Code does: a later file wins for a value, the denyWrite lists of all files are joined; a parent folder covers', () => {
  const w = world();
  w.user({ sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, filesystem: { denyWrite: [w.personal] } } });
  w.project({ sandbox: { filesystem: { denyWrite: [path.join(w.found.commonDir, 'forge')] } } });
  assert.deepStrictEqual(w.facts().problems, []);
  w.local({ sandbox: { allowUnsandboxedCommands: true } });
  assert.deepStrictEqual(w.facts().problems, ['"allowUnsandboxedCommands" is not false']);
  w.local({ sandbox: { enabled: false } });
  assert.deepStrictEqual(w.facts().problems, ['the sandbox is off']);
});

test('denyWrite entries with "~/" and "//" are read as Claude Code reads them; another folder does not cover', () => {
  const w = world();
  const home = os.homedir();
  w.local({ sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, filesystem: { denyWrite: ['/' + w.folders[0], '~/nowhere', w.folders[1] + '-other'] } } });
  assert.deepStrictEqual(w.facts().problems, [`denyWrite does not cover ${w.folders[1]}`]);
  assert.ok(home.length > 0);
});

test('Windows: warn, not fail, and the weakened line is printed', () => {
  const w = world();
  w.local(FULL(w.folders));
  assert.deepStrictEqual(check.judge(w.facts('win32')), {
    status: 'warn', line: 'sandbox: not available on Windows. Approvals are not protected against a model',
    fix: 'nothing to set. Status and every gate proposal print the line "Weakened: sandbox off"',
  });
  assert.strictEqual(sandbox.isProtected(w.facts('win32')), false);
});

test('a broken settings file warns when nothing else is wrong; outside a repo only the personal folder is needed', () => {
  const w = world();
  w.user(FULL(w.folders));
  w.project('{ not json');
  const r = check.judge(w.facts());
  assert.deepStrictEqual([r.status, r.line], ['warn', 'sandbox: cannot read .claude/settings.json']);
  const outside = sandbox.state({ env: w.env, repo: null, personal: w.personal, platform: 'linux' });
  assert.deepStrictEqual(outside.folders, [w.folders[1]]);
  assert.deepStrictEqual(outside.problems, []);
});

test('doctor reports a typed-only ledger line without a seal as a forgery sign', () => {
  const w = world();
  w.local(FULL(w.folders));
  const ctx = helper.armFixture(w.repo, { feature: 'feat', tier: 'S' });
  assert.deepStrictEqual(check.forgeries(ctx.controlRoot), []);
  const file = path.join(ctx.controlRoot, 'feat', 'ledger.jsonl');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  const seq = JSON.parse(lines[lines.length - 1]).seq + 1;
  fs.appendFileSync(file, JSON.stringify({ v: 1, seq, t: 'x', type: 'gate.approved', by: 'typed', data: { gate: 'spec' } }) + '\n');
  const r = check.run(w.ctx());
  assert.strictEqual(r.status, 'warn');
  assert.strictEqual(r.line, `feature "feat": ledger event ${seq} (gate.approved) has no seal in the protected store: a forged line or a line of an older forge`);
  assert.match(r.fix, /^forge ignores it\. The user approves the gate again/);
});

test('the personal folder must stay writable for Bash: a denyWrite over it fails, the printed allowWrite entry makes it ok', () => {
  const w = world();
  const outside = path.join(os.homedir(), '.claude', 'forge');
  const facts = (settings) => {
    w.local(settings);
    return sandbox.state({ env: w.env, repo: w.found, personal: outside, platform: 'darwin' });
  };
  const folders = [w.folders[0], path.join(outside, 'approved')];
  const without = facts(FULL(folders));
  assert.deepStrictEqual(without.problems, []);
  assert.strictEqual(without.personalWritable, false);
  const r = check.judge(without);
  assert.strictEqual(r.status, 'fail');
  assert.strictEqual(r.line, `sandbox: Bash cannot write the personal folder ${outside}. Forge cannot save the typed text or the doctor result in a session`);
  assert.ok(r.fix.includes(`"allowWrite": [\n        ${JSON.stringify(outside)}\n      ]`));
  const printed = JSON.parse(r.fix.slice(r.fix.indexOf('{')));
  assert.strictEqual(facts(printed).personalWritable, true);
  assert.strictEqual(check.judge(facts(printed)).status, 'ok');
  const denied = JSON.parse(JSON.stringify(printed));
  denied.sandbox.filesystem.denyWrite.push(outside);
  assert.strictEqual(facts(denied).personalWritable, false, 'denyWrite wins over allowWrite');
  assert.strictEqual(w.facts().personalWritable, true, 'a personal folder in the temp folder is writable without an entry');
});

test('doctor reports a ledger whose identity or branch differs from the protected record of the feature', () => {
  const w = world();
  w.local(FULL(w.folders));
  const ctx = helper.armFixture(w.repo, { feature: 'feat', tier: 'S' });
  require('../scripts/lib/store').gateView(w.repo.top);
  assert.deepStrictEqual(check.forgeries(ctx.controlRoot), []);
  const file = path.join(ctx.controlRoot, 'feat', 'ledger.jsonl');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"kind":"feature"', '"kind":"quick"'));
  assert.ok(check.forgeries(ctx.controlRoot).includes('feature "feat": the ledger kind differs from the protected record'), JSON.stringify(check.forgeries(ctx.controlRoot)));
});

test('git worktrees: the printed block allows the worktrees folder of the repo, and approvals stay denied', () => {
  const w = world();
  const worktrees = path.join(w.found.commonDir, 'worktrees');
  const r = check.run(w.ctx());
  assert.strictEqual(r.status, 'fail');
  const printed = JSON.parse(r.fix.slice(r.fix.indexOf('{')));
  assert.deepStrictEqual(printed.sandbox.filesystem.allowWrite, [w.personal, worktrees]);
  assert.deepStrictEqual(printed.sandbox.filesystem.denyWrite, w.folders);
  assert.ok(!w.folders[0].startsWith(worktrees + path.sep), 'the approvals folder is not inside .git/worktrees');
  w.local(printed);
  const facts = w.facts();
  assert.deepStrictEqual(facts.problems, [], 'every protected folder is still denied');
  assert.strictEqual(check.run(w.ctx()).status, 'ok');
});

test('git worktrees: the sandbox on without the worktrees entry warns with the block; a denyWrite over it warns too', () => {
  const w = world();
  const worktrees = path.join(w.found.commonDir, 'worktrees');
  w.local(FULL(w.folders));
  const r = check.run(w.ctx());
  assert.strictEqual(r.status, 'warn');
  assert.strictEqual(r.line, `sandbox: Bash cannot write ${worktrees}. forgectl clean cannot remove git worktrees or their branches`);
  const printed = JSON.parse(r.fix.slice(r.fix.indexOf('{')));
  assert.ok(printed.sandbox.filesystem.allowWrite.includes(worktrees));
  const denied = JSON.parse(JSON.stringify(printed));
  denied.sandbox.filesystem.denyWrite.push(w.found.commonDir);
  w.local(denied);
  assert.strictEqual(check.run(w.ctx()).status, 'warn', 'denyWrite wins over allowWrite');
  w.local({ sandbox: { enabled: false } });
  assert.strictEqual(check.judge(Object.assign(w.facts(), { worktrees, forged: [] })).status, 'fail', 'sandbox off still fails first');
});

test('git worktrees: the folder is never added when a protected folder lies inside it; no repo adds nothing', () => {
  const w = world();
  const facts = w.facts();
  const plain = JSON.parse(check.fixBlock(facts));
  assert.deepStrictEqual(plain.sandbox.filesystem.allowWrite, [w.personal]);
  const parent = JSON.parse(check.fixBlock(Object.assign({}, facts, { worktrees: w.found.commonDir })));
  assert.deepStrictEqual(parent.sandbox.filesystem.allowWrite, [w.personal], 'a folder that holds the approvals is never allowed');
  const outside = sandbox.state({ env: w.env, repo: null, personal: w.personal, platform: 'darwin' });
  assert.deepStrictEqual(JSON.parse(check.fixBlock(outside)).sandbox.filesystem.allowWrite, [w.personal]);
});
