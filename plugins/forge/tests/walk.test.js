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
const baseline = require('../scripts/lib/baseline');
const plandoc = require('../scripts/lib/plandoc');
const sample = require('./fixtures/03-intake-discover-spec/mutations');
const docsM = require('./fixtures/04-design-plan-tiers/docs');
const toy = require('./fixtures/05b-task-loop/loop');
const { makeProgram } = require('./fixtures/04-program/world');
const { makeWaveWorld } = require('./fixtures/06-parallel/wave-world');
const flowWorld = require('./fixtures/10-frontend-track/flow-world');
const walk05 = require('./fixtures/05c-verify-gate-done/walk');
const { makeFinishWorld } = require('./fixtures/07-finish-review-git-cleanup/finish-world');
const findings = require('../scripts/lib/findings');
const bg = require('../scripts/lib/bg');
const paths = require('../scripts/lib/paths');
const product = require('./fixtures/walk-product/product');

const PLUGIN = path.resolve(__dirname, '..');
const SESSION = 'walk-session-0011';
const REMOTE = 'devsql01.corp.example';
const FILES = {
  'src/app.cs': 'class App {}\n',
  'docs/feat/spec.md': '# Spec\r\n\r\n## R-001 first rule\r\nThe export has a header.\r\n',
  'docs/domain.md': '# Domain\n',
};
const SHAPE_S = 'features=1,req=1,areas=1,data=none,contract=none,component=no,ui=none,routes=no,tags=money';
const TITLE_S = 'VAT rounding per line';
const FENCE = '```';
const PLAN_S = [
  '## Plan', '', '### Design notes', '', 'none', '', '### Coverage', '',
  '| Covers | Level | Note |', '|---|---|---|', '| AC-001.1..2 | unit | |', '',
  '### Verify commands', '', FENCE + 'forge-verify', 'task: ./dev check', 'milestone: ./dev check', 'final: ./dev check',
  'results: out/**/*.xml junit', FENCE, '', '### Tasks', '', '- [ ] T-001 Round per line (files: src/Reports/**, tests/**)', '',
].join('\n');
const CHANGE_ROW = '- D-002 rule decided 2026-12-07 change\n  Q: What changes? A: A negative line stops the report and names the line too.\n  picked: free; basis: none; check: unverified; carrier: AC-001.2\n';
const CODE_S = 'src/Reports/ReportBuilder.cs';
const CODE_M = 'src/Orders/OrderHandler.cs';
const SHAPE_ITEM = 'features=1,req=1,areas=1,data=none,contract=none,component=no,ui=none,routes=no,tags=none';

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
  ['rework after a failed verify', 'scripts/commands/rework.js', 'stage 1, wave F'],
  ['change of an approved document', 'scripts/commands/change.js', 'stage 1, wave D'],
  ['finish gate and the report', 'scripts/gates/finish.js', 'stage 1, wave G'],
  ['a green final verify, the finish approval and the pull request text', 'scripts/commands/pr.js', 'stage 1, wave G'],
  ['quick change with no gate', 'scripts/commands/quick.js', 'stage 2'],
  ['review, fix and attack rounds', 'scripts/commands/review-check.js', 'stage 2'],
  ['UI gates of a feature with screens', 'scripts/gates/ui-kit.js', 'stage 3'],
  ['wave of parallel builders', 'scripts/commands/wave.js', 'stage 4'],
  ['program record of tier L and its items', 'scripts/gates/product.js', 'stage 4'],
  ['milestone gate m1 of a tier M library and a finish card', 'scripts/gates/milestone.js', 'stage 1, wave G'],
];
const WALKED = new Set();

let armed;
let plain;
let outside;
let env;
let small;
let slugS;
let medium;
let quickRepo;
let programWorld;

function childEnv(repo) {
  const out = {};
  for (const key of Object.keys(process.env)) {
    if (!/^(GIT_|CLAUDE_|FORGE_|AI_AGENT$|NODE_TEST_CONTEXT$)/i.test(key)) out[key] = process.env[key];
  }
  const home = path.join(repo.root, 'home');
  return Object.assign(out, {
    HOME: home, USERPROFILE: home, FORGE_HOME: path.join(repo.root, 'forge-home'), CLAUDE_CONFIG_DIR: path.join(repo.root, 'claude'),
    CLAUDE_CODE_SESSION_ID: SESSION, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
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

function typedCommand(gate = 'spec') {
  return `node "${PLUGIN.replace(/\\/g, '/')}/scripts/typed.js" approve --session "${SESSION}" ${gate}`;
}

function typedApprove(top, gate = 'spec') {
  return node([path.join(PLUGIN, 'scripts', 'typed.js'), 'approve', '--session', SESSION, ...gate.split(' ')], top);
}

function skillInput(top, invokedBy, promptId, gate = 'spec') {
  return {
    hook_event_name: 'PreSkillShellCommand', command_name: 'forge:approve', invoked_by: invokedBy, session_id: SESSION, prompt_id: promptId,
    permission_mode: 'default', cwd: top, tool_name: 'Bash', tool_input: { command: typedCommand(gate) },
  };
}

/** The user types the line that status prints, with its id: the skill hook writes the ticket, typed.js uses it. */
function userApproves(top, gate, promptId) {
  const line = new RegExp(`^next \\(user\\): /forge:approve (${gate} [0-9a-f]{6})$`, 'm').exec(forgectl(['status'], top).stdout);
  assert.ok(line, `status names the approve line of ${gate}`);
  silent(hook('pre-skill-shell', skillInput(top, 'user', promptId, line[1])), `the approve skill typed by the user (${gate})`);
  const typed = typedApprove(top, line[1]);
  assert.strictEqual(typed.status, 0, typed.stderr);
  assert.match(typed.stdout, new RegExp(`^FORGE OK approve ${gate} `), typed.stdout);
  return typed;
}

function ok(result, label) {
  assert.strictEqual(result.status, 0, `${label}: ${result.stdout}${result.stderr}`);
  assert.doesNotMatch(result.stdout + result.stderr, /internal error/, label);
  return result;
}

function checkerRuns(repo) {
  const ctx = helper.ctxFor(repo, { env });
  for (const role of ['spec-checker', 'attacker']) store.append(ctx, 'agent.stopped', { role, task: null, status: 'done', blocked: false });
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

function types(repo = armed) {
  return store.events(helper.ctxFor(repo, { env })).map((event) => event.type);
}

function treeOf(repo) {
  return repo.git(['status', '--porcelain']);
}

/** Wait until no background job of the feature runs, so the temp repo can be removed. */
function waitJobs(repo, ms = 120000) {
  const end = Date.now() + ms;
  const running = () => bg.listJobs(helper.ctxFor(repo, { env })).filter((job) => job.state === 'running').map((job) => job.job);
  while (running().length > 0) {
    if (Date.now() > end) assert.fail('background jobs still run: ' + running().join(', '));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
}

/** Remove a temp repo and the temp root of forge for it (logs of commands that ran before the feature existed). */
function dropRepo(repo) {
  const temp = paths.tempRoot(helper.ctxFor(repo).repo);
  repo.cleanup();
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/** One review round of the real CLI with an empty answer of forge:reviewer and of forge:attacker: the output of review-check round. */
function cleanReview(repo, top, scope) {
  const pack = ok(forgectl(['review-check', 'pack', ...scope], top), 'review pack');
  const answer = /-> write the answer to (.+)$/m.exec(pack.stdout)[1].trim();
  const practices = findings.practiceIds(helper.ctxFor(repo, { env })).map((id) => ({ id, status: 'na', reason: 'not touched' }));
  fs.mkdirSync(path.dirname(answer), { recursive: true });
  fs.writeFileSync(answer, JSON.stringify({ lens: 'all', practices, findings: [] }));
  assert.strictEqual(hook('subagent-stop', {
    hook_event_name: 'SubagentStop', session_id: SESSION, prompt_id: 'p-review', cwd: top, permission_mode: 'default',
    agent_id: 'a-review', agent_type: 'forge:reviewer', last_assistant_message: 'done', stop_hook_active: false,
  }).status, 0);
  assert.match(ok(forgectl(['review-check', 'add', answer], top), 'review add').stdout, /^recorded 0 new findings, rejected 0 \(source review\)$/m);
  const attack = path.join(path.dirname(answer), 'attack.json');
  fs.writeFileSync(attack, JSON.stringify({ findings: [] }));
  assert.match(ok(forgectl(['review-check', 'add', attack, '--source', 'attack'], top), 'attack add').stdout, /^attack pass recorded: .*: green for this code$/m);
  return ok(forgectl(['review-check', 'round'], top), 'review round');
}

test.before(() => {
  helper.isolateGit();
  armed = makeRepo({ files: FILES });
  plain = makeRepo({ files: { 'src/app.cs': 'class App {}\n' } });
  outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge walk outside ')));
  env = childEnv(armed);
});

test.after(() => {
  for (const repo of [armed, plain, small, medium, quickRepo, programWorld && programWorld.repo]) if (repo) repo.cleanup();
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
  const samples = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', '02', 'shell-samples.json'), 'utf8')).rules;
  for (const rule of ['git-push', 'git-push-force', 'git-push-other']) {
    assert.ok(samples[rule].hit.length > 0, rule);
    for (const command of samples[rule].hit) denied(hook('pre-shell', shellInput(armed.top, command)), `${rule}: ${command}`);
  }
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

test('walk 10: tier S through the real CLI: intake arms the feature, the spec gate proposes, a typed approval opens code', () => {
  const code = fs.readFileSync(path.join(sample.SAMPLE, 'src', 'Reports', 'ReportBuilder.cs'), 'utf8');
  small = makeRepo({ files: { [CODE_S]: code, 'docs/domain.md': sample.base().domain, dev: toy.DEV, 'dev.cmd': require('./fixtures/05-build-verify/toy').DEV_CMD, 'src/base.txt': 'ok\n', 'tests/base.cases': 'Base keeps working | src/base.txt | ok\n' } });
  fs.chmodSync(path.join(small.top, 'dev'), 0o755);
  small.commit('launcher');
  env = childEnv(small);
  const top = small.top;

  const check = ok(forgectl(['intake', 'check', '--shape', SHAPE_S, '--title', TITLE_S], top), 'intake check');
  assert.match(check.stdout, /^intake check: OK/);
  slugS = /^next\s.*--slug (\S+) /m.exec(check.stdout)[1];
  const arm = ok(forgectl(['intake', 'arm', '--slug', slugS, '--title', TITLE_S, '--tier', 'S', '--depth', 'standard', '--shape', SHAPE_S], top), 'intake arm');
  assert.match(arm.stdout, /^gates\s+spec, finish$/m);
  assert.strictEqual(small.git(['rev-parse', '--abbrev-ref', 'HEAD']), 'feature/' + slugS);
  denied(hook('pre-write', writeInput(top, CODE_S)), 'code is locked after the arm');
  WALKED.add('intake arms the feature through the CLI');

  const spec = fs.readFileSync(path.join(__dirname, 'fixtures', '03-intake-discover-spec', 'sample-s', 'spec.md'), 'utf8');
  silent(hook('pre-write', writeInput(top, `docs/${slugS}/spec.md`)), 'the spec may be written');
  small.write(`docs/${slugS}/spec.md`, spec.slice(0, spec.indexOf('## Plan')) + PLAN_S);
  const early = forgectl(['propose', 'spec'], top);
  assert.strictEqual(early.status, 1, early.stdout + early.stderr);
  assert.match(early.stdout, /^REFUSED P06: lint failed: /m, 'no proposal before the checker agents ran');

  checkerRuns(small);
  const bare = forgectl(['propose', 'spec'], top);
  assert.strictEqual(bare.status, 1, bare.stdout + bare.stderr);
  assert.match(bare.stdout, /^REFUSED P06: lint failed: baseline/m, 'tier S: no proposal without a baseline');
  ok(forgectl(['baseline', 'run'], top), 'baseline run');
  const proposed = ok(forgectl(['propose', 'spec'], top), 'propose spec');
  assert.match(proposed.stdout, new RegExp(`^PROPOSAL spec {2}feature ${slugS} {2}tier S `, 'm'));
  assert.match(proposed.stdout, /\/forge:approve spec [0-9a-f]{6}$/m);
  assert.ok(proposed.stdout.split(/\r?\n/).length <= 41, 'a proposal has at most 40 lines');
  denied(hook('pre-write', writeInput(top, CODE_S)), 'a proposal alone opens nothing');
  denied(hook('pre-skill-shell', skillInput(top, 'claude', 'p-model-s')), 'the approve skill called by the model');

  const typed = userApproves(top, 'spec', 'p-user-s');
  assert.match(typed.stdout, /Code is open/);
  silent(hook('pre-write', writeInput(top, CODE_S)), 'code is open after the typed approval');
  const status = ok(forgectl(['status'], top), 'status');
  assert.match(status.stdout, /code: open/);
  assert.match(status.stdout, /gates: spec ok/);
  assert.deepStrictEqual(types(small).filter((type) => type === 'gate.approved').length, 1);
  WALKED.add('propose and typed approve with the real spec gate');
});

test('walk 11: the task loop of tier S: start, a red run, a green run, and the commit is made by the user side only', (t) => {
  if (!slugS) return t.skip('walk 10 did not arm the feature');
  env = childEnv(small);
  const top = small.top;
  const started = ok(forgectl(['task', 'start', 'T-001'], top), 'task start');
  assert.match(started.stdout, /^T-001 started/);

  const noTest = forgectl(['task', 'green', 'T-001'], top);
  assert.notStrictEqual(noTest.status, 0, 'green without a red record is refused: ' + noTest.stdout);

  small.write('tests/vat.cases', 'AC-001.1 rounds per line | src/Reports/vat.txt | ok\n');
  const red = ok(forgectl(['task', 'red', 'T-001'], top), 'task red');
  assert.match(red.stdout, /^T-001 red \(run r-\d+/);
  assert.match(red.stdout, /^failing: 1 new, 0 known/m);

  const still = forgectl(['task', 'green', 'T-001'], top);
  assert.strictEqual(still.status, 1, 'green while the test fails is refused: ' + still.stdout);

  small.write('src/Reports/vat.txt', 'ok\n');
  const green = ok(forgectl(['task', 'green', 'T-001'], top), 'task green');
  assert.match(green.stdout, /^T-001 green \(run r-\d+/);
  const seen = types(small);
  assert.ok(seen.indexOf('task.started') < seen.indexOf('task.red') && seen.indexOf('task.red') < seen.lastIndexOf('task.green'), seen.join(','));

  const before = small.git(['rev-list', '--count', 'HEAD']);
  assert.strictEqual(small.git(['log', '-1', '--format=%s']), 'launcher', 'forge made no commit');
  small.git(['add', 'src', 'tests']);
  small.git(['commit', '-q', '-m', 'T-001 round per line']);
  assert.strictEqual(Number(small.git(['rev-list', '--count', 'HEAD'])), Number(before) + 1);
  WALKED.add('task loop: red, code, green');
  return undefined;
});

test('walk 12: a change of the approved spec locks code again until the user approves the new text', (t) => {
  if (!slugS || !types(small).includes('gate.approved')) return t.skip('walk 10 did not approve the spec');
  env = childEnv(small);
  const top = small.top;
  const file = `docs/${slugS}/spec.md`;
  small.write(file, small.read(file).replace('\n## Plan', CHANGE_ROW + '\n## Plan'));
  const locked = hook('pre-write', writeInput(top, CODE_S));
  denied(locked, 'code after an edit of the approved spec');
  assert.match(locked.stderr, /locked again/);

  const opened = ok(forgectl(['change', 'open', 'D-002'], top), 'change open');
  assert.match(opened.stdout, /^change D-002: /m);
  small.write(file, small.read(file).replace('then the report stops and names the invoice.', 'then the report stops and names the invoice and the line.'));
  const impact = ok(forgectl(['change', 'impact'], top), 'change impact');
  assert.match(impact.stdout, /^IDs changed: AC-001\.2/m);
  assert.match(impact.stdout, /^tasks affected: T-001/m);
  assert.match(typedApprove(top).stdout, /^FORGE REFUSED /, 'the old proposal does not cover the new text');

  const again = ok(forgectl(['propose', 'spec'], top), 'propose spec after the change');
  assert.match(again.stdout, /^Changed since last approval: \+\d+ -\d+ lines in /m, 'the proposal shows the delta');
  assert.match(again.stdout, /AC-001\.2/);
  denied(hook('pre-write', writeInput(top, CODE_S)), 'code stays locked until the approval');
  userApproves(top, 'spec', 'p-user-change');
  silent(hook('pre-write', writeInput(top, CODE_S)), 'code is open again');
  const seen = types(small);
  assert.ok(seen.includes('change.requested') && seen.includes('change.assessed'), seen.join(','));
  assert.strictEqual(seen.filter((type) => type === 'gate.approved').length, 2);
  WALKED.add('change of an approved document');
  return undefined;
});

test('walk 13: tier M: the spec, design and plan gates through the real CLI; code opens only after the plan approval', () => {
  const good = docsM.good();
  const dir = `docs/${docsM.FEATURE}/`;
  medium = makeRepo({ files: {
    [CODE_M]: 'public class OrderHandler\n{\n}\n', dev: '#!/bin/sh\n', 'dev.cmd': '@echo off\r\n', 'docs/domain.md': good.domain,
    [dir + 'spec.md']: good.spec, [dir + 'decisions.md']: good.decisions, [dir + 'design.md']: good.design, [dir + 'plan.md']: good.plan,
  } });
  env = childEnv(medium);
  const top = medium.top;
  const ctx = helper.ctxFor(medium, { env });
  store.arm(ctx, {
    feature: docsM.FEATURE, branch: ctx.branch, kind: 'feature', program: null, tier: 'M', depth: 'standard', repoType: 'existing',
    docsPath: 'docs/' + docsM.FEATURE, domainPath: 'docs/domain.md', base: { ref: null, sha: live.head(ctx.repo) },
    dirtyAtIntake: [], idea: 'walk feature of tier M', ticket: null, extra: {},
  });
  ctx.reload();

  const first = forgectl(['propose', 'design'], top);
  assert.strictEqual(first.status, 1, first.stdout);
  assert.match(first.stdout, /^REFUSED P03: gate spec is not approved yet/m);

  checkerRuns(medium);
  const noPlayback = forgectl(['propose', 'spec'], top);
  assert.strictEqual(noPlayback.status, 1, noPlayback.stdout);
  assert.match(noPlayback.stdout, /^REFUSED P06: lint failed: [A-Za-z0-9, -]*\bL03\b/m, 'tier M: no proposal before the user confirmed the playback');
  assert.match(ok(forgectl(['intake', 'confirm'], top), 'intake confirm').stdout, /^playback\s+confirmed, tier M$/m);
  const spec = ok(forgectl(['propose', 'spec'], top), 'propose spec');
  assert.match(spec.stdout, /^PROPOSAL spec {2}feature inv-export {2}tier M /m);
  assert.match(spec.stdout, /^Checked by: spec-checker \(1 run\), attacker \(1 run\)$/m);
  assert.match(userApproves(top, 'spec', 'p-user-spec-m').stdout, /Still locked: design, plan/);
  denied(hook('pre-write', writeInput(top, CODE_M)), 'code after the spec approval of tier M');

  const design = ok(forgectl(['propose', 'design'], top), 'propose design');
  assert.match(design.stdout, /^PROPOSAL design {2}feature inv-export {2}tier M /m);
  const tooEarly = forgectl(['propose', 'plan'], top);
  assert.strictEqual(tooEarly.status, 1, 'plan before the design approval: ' + tooEarly.stdout);
  assert.match(userApproves(top, 'design', 'p-user-design').stdout, /Still locked: plan/);
  denied(hook('pre-write', writeInput(top, CODE_M)), 'code after the design approval');

  const noBaseline = forgectl(['propose', 'plan'], top);
  assert.strictEqual(noBaseline.status, 1, 'plan without a baseline: ' + noBaseline.stdout);
  const fresh = helper.ctxFor(medium, { env });
  baseline.write(fresh, {
    kind: 'run', status: 'ok', baseSha: fresh.feature.control.base.sha, commands: ['./dev test'],
    verifyHash: baseline.verifyHash(plandoc.verifyBlock(medium.read(dir + 'plan.md'))), runs: 2, total: 4, passed: 4,
    failed: [], skipped: [], flaky: [], mutates: [], level: 'full', cannotRun: [], durationMs: [10, 10], warnings: 0, reason: null,
  });
  const plan = ok(forgectl(['propose', 'plan'], top), 'propose plan');
  assert.match(plan.stdout, /^PROPOSAL plan {2}feature inv-export {2}tier M /m);
  assert.match(plan.stdout, /^Weakened: .*AC-002\.2: manual/m, 'a manual criterion is named under Weakened');
  assert.match(userApproves(top, 'plan', 'p-user-plan').stdout, /Code is open/);
  silent(hook('pre-write', writeInput(top, CODE_M)), 'code is open after the plan approval');

  const status = ok(forgectl(['status'], top), 'status');
  assert.match(status.stdout, /gates: spec ok \| design ok \| plan ok \| m1 - \| m2 - \| finish -/);
  medium.write(dir + 'design.md', medium.read(dir + 'design.md') + '\nOne more line.\n');
  denied(hook('pre-write', writeInput(top, CODE_M)), 'an edit of the approved design locks code again');
  WALKED.add('design and plan gates of tier M');
});

test('walk 14: a quick change: no gate and no lock, the size check counts the change, a manifest file stops it', () => {
  quickRepo = makeRepo({ files: { 'src/app.cs': 'class App {}\n', 'README.md': 'toy\n' } });
  quickRepo.git(['switch', '-q', '-c', 'quick/walk']);
  env = childEnv(quickRepo);
  const top = quickRepo.top;
  const started = ok(forgectl(['quick', 'start'], top), 'quick start');
  assert.match(started.stdout, /^quick: \d{8}-quick-\d{6} started \(round 1\), start commit [0-9a-f]{7}\. Limits: 5 files, 150 changed lines\./);
  silent(hook('pre-write', writeInput(top, 'src/app.cs')), 'a quick change locks no code');
  const status = ok(forgectl(['status'], top), 'status');
  assert.match(status.stdout, /^phase: quick \| code: free \| hooks: alive$/m);
  assert.match(status.stdout, /^gates: none$/m);
  assert.match(ok(forgectl(['next'], top), 'next').stdout, /^Exit: forgectl quick check$/m);

  quickRepo.write('src/app.cs', 'class App { int a; }\n');
  const open = ok(forgectl(['quick', 'check'], top), 'quick check, not committed');
  assert.match(open.stdout, /^quick: ok - 1 files, 2 changed lines \(limit 5 files, 150 changed lines\)\.$/m);
  assert.match(open.stdout, /^1 files are not committed\./m);
  assert.strictEqual(quickRepo.git(['log', '-1', '--format=%s']), 'initial', 'forge made no commit');
  quickRepo.git(['add', 'src/app.cs']);
  quickRepo.git(['commit', '-q', '-m', 'one field']);
  const done = ok(forgectl(['quick', 'check'], top), 'quick check, committed');
  assert.match(done.stdout, /^All is committed\. Review range: [0-9a-f]{7,}\.\.HEAD$/m);

  const round2 = ok(forgectl(['quick', 'start'], top), 'quick start, next round');
  assert.match(round2.stdout, /\(round 2\)/);
  quickRepo.write('package.json', '{}\n');
  const stop = forgectl(['quick', 'check'], top);
  assert.strictEqual(stop.status, 1, stop.stdout + stop.stderr);
  assert.match(stop.stdout, /^quick: STOP - a manifest file is changed: package\.json\.$/m);
  assert.match(stop.stdout, /\/forge:start <idea>/);
  const seen = types(quickRepo);
  assert.strictEqual(seen.filter((type) => type === 'quick.checked').length, 3, seen.join(','));
  assert.ok(!seen.some((type) => /^gate\./.test(type)), 'a quick change has no gate event: ' + seen.join(','));
  WALKED.add('quick change with no gate');
});

test('walk 15: review, fix and attack: a finding needs file:line, a major one is not closed by the main thread, no READY without a final verify', (t) => {
  if (!slugS || !types(small).includes('task.green')) return t.skip('walk 11 did not finish the task');
  env = childEnv(small);
  const top = small.top;
  const treeBefore = treeOf(small);
  const early = forgectl(['fix', 'open', 'ci'], top);
  assert.strictEqual(early.status, 1, early.stdout);
  assert.match(early.stderr, /^fix: nothing is delivered yet\./);

  const pack = ok(forgectl(['review-check', 'pack', '--scope', 'branch'], top), 'review pack');
  assert.match(pack.stdout, /^review round 1 \(max \d\), scope branch, range [0-9a-f]{7,}\.\.[0-9a-f]{7,} /);
  assert.match(pack.stdout, /^ {2}forge:reviewer {2}forgectl brief reviewer --part all /m, 'tier S has one reviewer');
  const answer = /-> write the answer to (.+)$/m.exec(pack.stdout)[1].trim();
  assert.ok(!answer.startsWith(top + path.sep), 'the answer file is outside the repository');
  const noReport = forgectl(['review-check', 'round'], top);
  assert.strictEqual(noReport.status, 1);
  assert.match(noReport.stderr, /round 1 is open, lens all has not reported/);

  const practices = findings.practiceIds(helper.ctxFor(small, { env })).map((id) => ({ id, status: 'na', reason: 'not touched' }));
  const claim = { severity: 'major', lens: 'all', refs: ['AC-001.2'], evidence: 'Line 1 holds only the word ok and no check of the sign.', failing: 'a line of -1 gives a report' };
  fs.mkdirSync(path.dirname(answer), { recursive: true });
  fs.writeFileSync(answer, JSON.stringify({ lens: 'all', practices, findings: [
    Object.assign({ title: 'A negative line is not refused', file: 'src/Reports/vat.txt', line: 1 }, claim),
    Object.assign({ title: 'A claim with no place in the code' }, claim),
  ] }));
  const added = forgectl(['review-check', 'add', answer], top);
  assert.strictEqual(added.status, 1, 'a rejected item makes the add red: ' + added.stdout);
  assert.match(added.stdout, /^finding 2: no file:line\./m);
  assert.match(added.stdout, /^recorded 1 new findings, rejected 1 \(source review\)$/m);
  assert.match(added.stdout, /^ {2}FD-001 major src\/Reports\/vat\.txt:1 AC-001\.2 /m);
  const notReported = forgectl(['review-check', 'round'], top);
  assert.strictEqual(notReported.status, 1);
  assert.match(notReported.stderr, /round 1 is open, lens all had rejected items/);
  fs.writeFileSync(answer, JSON.stringify({ lens: 'all', practices, findings: [Object.assign({ title: 'A negative line is not refused', file: 'src/Reports/vat.txt', line: 1 }, claim)] }));
  assert.match(ok(forgectl(['review-check', 'add', answer], top), 'repaired add').stdout, /^finding 1: same as FD-001 \(still open\)\. Not recorded again\.$/m);

  const closed = forgectl(['review-check', 'close', 'FD-001', '--rejected', 'not a problem'], top);
  assert.strictEqual(closed.status, 1, closed.stdout);
  assert.match(closed.stderr, /^FD-001: a major finding is closed as rejected only after a verifier refuted it/);
  const verdict = path.join(path.dirname(answer), 'verdict.json');
  fs.writeFileSync(verdict, JSON.stringify({ verdicts: [{ id: 'FD-001', verdict: 'confirmed', proof: 'test', test: 'AC-001.2 refuses a negative line', note: 'expected a stop' }] }));
  assert.match(ok(forgectl(['review-check', 'verdict', verdict], top), 'verdict').stdout, /^verdicts: 1 confirmed, 0 refuted, 0 unclear, 0 rejected$/m);

  const round = forgectl(['review-check', 'round'], top);
  assert.strictEqual(round.status, 1, round.stdout);
  assert.match(round.stdout, /^round 1 of \d: new 0 blocker, 1 major, 0 minor; open 0 blocker, 1 major$/m);
  assert.match(round.stdout, /^final verify for this tree: missing$/m);
  assert.match(round.stdout, /^decision: CONTINUE$/m);

  const attack = path.join(path.dirname(answer), 'attack.json');
  fs.writeFileSync(attack, JSON.stringify({ findings: [{
    severity: 'major', title: 'A second tenant reads the report', file: 'tests/vat.cases', line: 1, refs: ['AC-001.1'],
    evidence: 'The attack test reads the report with the token of the other tenant and gets 200.', failing: 'attack test other_tenant_reads is red',
  }] }));
  const attacked = ok(forgectl(['review-check', 'add', attack, '--source', 'attack'], top), 'attack finding');
  assert.match(attacked.stdout, /^recorded 1 new findings, rejected 0 \(source attack\)$/m);
  const brief = ok(forgectl(['brief', 'attacker', '--gate', 'finish'], top), 'brief attacker');
  assert.match(brief.stdout, /^agent: forge:attacker$/m);
  const listed = ok(forgectl(['review-check', 'list', '--open'], top), 'list');
  assert.match(listed.stdout, /^findings: 2 open$/m);
  const seen = types(small);
  for (const type of ['review.started', 'review.reported', 'finding.added', 'finding.judged', 'review.checked']) assert.ok(seen.includes(type), type + ': ' + seen.join(','));
  assert.ok(!seen.includes('fix.opened') && !seen.includes('finding.closed'), seen.join(','));
  assert.strictEqual(treeOf(small), treeBefore, 'the review wrote no file into the repository');
  WALKED.add('review, fix and attack rounds');
  return undefined;
});

test('walk 16: a feature with screens: the two UI gates stand between spec and design, in this order, and a red check never proposes', (t) => {
  const w = flowWorld.makeWorld(t);
  env = Object.assign(childEnv(w.repo), { CLAUDE_CODE_SESSION_ID: helper.SESSION });
  const top = w.repo.top;
  const status = ok(forgectl(['status'], top), 'status');
  assert.match(status.stdout, /^phase: ui \| code: locked \(ui-kit not approved\) \| hooks: alive$/m);
  assert.match(status.stdout, /^gates: spec ok \| ui-kit - \| ui-flows - \| design - \| plan - \| finish -$/m);
  const code = hook('pre-write', writeInput(top, 'src/app.cs'));
  denied(code, 'code while the UI gates are open');
  assert.match(code.stderr, /approval of: ui-kit, ui-flows, design, plan/);
  silent(hook('pre-write', writeInput(top, flowWorld.UI + 'screens/SC-012-invoice-list.html')), 'a UI document may be written');
  assert.match(ok(forgectl(['next'], top), 'next').stdout, /^Used by: phase `ui`/m);

  const flows = forgectl(['propose', 'ui-flows'], top);
  assert.strictEqual(flows.status, 1, flows.stdout);
  assert.match(flows.stdout, /^REFUSED P03: gate ui-kit is not approved yet/m);
  const kit = forgectl(['propose', 'ui-kit'], top);
  assert.strictEqual(kit.status, 1, kit.stdout);
  assert.match(kit.stdout, /^REFUSED P06: lint failed: [a-z, ]*\bkit\b/m, 'a kit that the real checks did not pass is not proposed');
  denied(hook('pre-skill-shell', skillInput(top, 'claude', 'p-model-ui', 'ui-kit')), 'the approve skill called by the model');
  assert.match(typedApprove(top, 'ui-kit').stdout, /^FORGE REFUSED /, 'no approval without a proposal');
  assert.ok(!types(w.repo).includes('gate.proposed') || types(w.repo).filter((type) => type === 'gate.proposed').length === 1, 'only the fixture proposal of the spec');

  helper.approveFixture(w.ctx, 'ui-kit', [flowWorld.KIT_KEY]);
  const half = ok(forgectl(['status'], top), 'status after ui-kit');
  assert.match(half.stdout, /code: locked \(ui-flows not approved\)/);
  assert.match(half.stdout, /^gates: spec ok \| ui-kit ok \| ui-flows - /m);
  denied(hook('pre-write', writeInput(top, 'src/app.cs')), 'code after the gate ui-kit');
  helper.approveFixture(w.ctx, 'ui-flows', [flowWorld.FLOWS_KEY]);
  const both = hook('pre-write', writeInput(top, 'src/app.cs'));
  denied(both, 'code after both UI gates');
  assert.match(both.stderr, /approval of: design, plan/);
  w.repo.write(flowWorld.UI + 'kit/components/button.css', '.kit-button { color: red; }\n');
  assert.match(ok(forgectl(['status'], top), 'status after a kit edit').stdout, /ui-kit stale/, 'an edit of the approved kit is seen');
  WALKED.add('UI gates of a feature with screens');
});

test('walk 17: a wave: plan, start, status and abort through the real CLI; nothing is merged without a ready task', (t) => {
  const w = makeWaveWorld(t);
  env = Object.assign(childEnv(w.repo), { CLAUDE_CODE_SESSION_ID: helper.SESSION });
  const top = w.repo.top;
  const head = w.head();
  const none = forgectl(['wave', 'status'], top);
  assert.strictEqual(none.status, 1, none.stdout);
  assert.match(none.stdout + none.stderr, /refused: no open wave in this feature/);
  const plan = ok(forgectl(['wave', 'plan'], top), 'wave plan');
  assert.match(plan.stdout, /^wave plan M1: wave of \d \(width \d, \d+ cores\)$/m);
  assert.match(plan.stdout, /^ {2}T-002 M {2}src\/a\/\*\*$/m);
  assert.doesNotMatch(plan.stdout, /T-001/, 'the contracts task is never in a wave');
  const started = ok(forgectl(['wave', 'start'], top), 'wave start');
  assert.match(started.stdout, /^wave w1 started: base [0-9a-f]{7}, \d tasks \(T-002 T-003/m);
  assert.match(started.stdout, /^1\. Run: forgectl brief builder --task T-002$/m);
  const second = forgectl(['wave', 'start'], top);
  assert.strictEqual(second.status, 1, second.stdout);
  assert.match(second.stdout + second.stderr, /refused: wave w1 is still open/);

  const state = ok(forgectl(['wave', 'status'], top), 'wave status');
  assert.match(state.stdout, /^ {2}T-002 dead {3}no live agent worktree, no commit$/m);
  assert.match(state.stdout, /^next: forgectl wave abort /m);
  const merge = forgectl(['wave', 'merge'], top);
  assert.strictEqual(merge.status, 1, merge.stdout);
  assert.match(merge.stdout + merge.stderr, /refused: no task of wave w1 is ready/);
  const aborted = ok(forgectl(['wave', 'abort'], top), 'wave abort');
  assert.match(aborted.stdout, /^wave w1 aborted: 0 worktrees removed$/m);
  assert.strictEqual(w.head(), head, 'the wave made no commit');
  assert.deepStrictEqual(w.branches(), ['feature/feat'], 'no branch is left');
  const seen = types(w.repo);
  for (const type of ['wave.planned', 'wave.started', 'wave.aborted']) assert.ok(seen.includes(type), type + ': ' + seen.join(','));
  assert.ok(!seen.includes('wave.merged'), seen.join(','));
  WALKED.add('wave of parallel builders');
});

test('walk 18: a program of tier L: the gate product through the real CLI, then a roadmap item starts only in the order of the roadmap', () => {
  programWorld = makeProgram();
  const repo = programWorld.repo;
  env = childEnv(repo);
  const top = repo.top;
  const arm = (item, slug) => forgectl(['intake', 'arm', '--slug', slug, '--title', slug, '--tier', 'M', '--depth', 'standard', '--shape', SHAPE_ITEM, '--item', item], top);
  assert.match(ok(forgectl(['status'], top), 'status').stdout, /^gates: product -$/m);
  const tooEarly = arm('F-00', '20261201-platform');
  assert.strictEqual(tooEarly.status, 1, tooEarly.stdout);
  assert.match(tooEarly.stderr, /^The gate product is not approved\./);

  const proposed = ok(forgectl(['propose', 'product'], top), 'propose product');
  assert.match(proposed.stdout, /^PROPOSAL product {2}feature billing {2}tier L /m);
  assert.match(proposed.stdout, /^roadmap: F-00 Platform \(M\), F-01 Invoices \(M\), /m);
  assert.match(proposed.stdout, /^branch model: integration branch main \(D-011\)$/m);
  assert.ok(proposed.stdout.split(/\r?\n/).length <= 41, 'a proposal has at most 40 lines');
  denied(hook('pre-skill-shell', skillInput(top, 'claude', 'p-model-l', 'product')), 'the approve skill called by the model');
  assert.match(typedApprove(top, 'product').stdout, /^FORGE REFUSED T01: /, 'a typed command without the user is refused');
  userApproves(top, 'product', 'p-user-product');
  const status = ok(forgectl(['status'], top), 'status after the approval');
  assert.match(status.stdout, /^gates: product ok$/m);
  assert.match(status.stdout, /^roadmap: F-00 ready, F-01 planned, F-02 planned, F-03 planned$/m);

  const blocked = arm('F-01', '20261201-invoices');
  assert.strictEqual(blocked.status, 1, blocked.stdout);
  assert.match(blocked.stderr, /^F-01 depends on F-00, which is not on main yet \(state: ready\)/);
  const unknown = arm('F-09', '20261201-nothing');
  assert.strictEqual(unknown.status, 1, unknown.stdout);
  assert.match(unknown.stderr, /^F-09 is not an item of the approved roadmap\./);
  assert.strictEqual(repo.git(['rev-parse', '--abbrev-ref', 'HEAD']), 'main', 'a refused start makes no branch');

  const item = ok(arm('F-00', '20261201-platform'), 'intake arm --item F-00');
  assert.match(item.stdout, /^program\s+billing, roadmap item F-00$/m);
  assert.match(item.stdout, /^gates\s+spec, design, plan, finish$/m);
  const branch = repo.git(['rev-parse', '--abbrev-ref', 'HEAD']);
  assert.match(branch, /^feature\//);
  denied(hook('pre-write', writeInput(top, CODE_M)), 'the code of the item is locked');
  assert.match(ok(forgectl(['status'], top), 'status of the item').stdout, new RegExp(`^program billing: F-00 active \\(${branch}\\)$`, 'm'));

  repo.git(['switch', '-q', 'main']);
  assert.match(ok(forgectl(['status'], top), 'status of the program').stdout, new RegExp(`^roadmap: F-00 active \\(${branch}\\), F-01 planned, `, 'm'));
  const twice = arm('F-00', '20261201-platform-2');
  assert.strictEqual(twice.status, 1, twice.stdout);
  assert.match(twice.stderr, new RegExp(`^F-00 is already started on the branch ${branch}\\.`));
  repo.write('docs/billing/roadmap.md', repo.read('docs/billing/roadmap.md') + '\nOne more line.\n');
  assert.match(ok(forgectl(['status'], top), 'status after a roadmap edit').stdout, /^gates: product stale$/m, 'an edit of the approved roadmap is seen');
  WALKED.add('program record of tier L and its items');
});

test('walk 19: the final verify of tier S: no run without a baseline, the done verdict names what is open, the finish gate does not propose', (t) => {
  if (!slugS || !types(small).includes('task.green')) return t.skip('walk 11 did not finish the task');
  env = childEnv(small);
  const top = small.top;
  const finals = () => store.events(helper.ctxFor(small, { env })).filter((event) => event.type === 'verify.recorded' && event.data.scope === 'final');

  const stored = baseline.file(helper.ctxFor(small, { env }));
  fs.renameSync(stored, stored + '.away');
  const early = forgectl(['verify', '--final'], top);
  fs.renameSync(stored + '.away', stored);
  assert.strictEqual(early.status, 1, early.stdout + early.stderr);
  assert.match(early.stdout + early.stderr, /the baseline is not fresh: no baseline is recorded\. Run: forgectl baseline run/);
  assert.strictEqual(finals().length, 0, 'a refused start is not a verify run');

  small.git(['add', 'docs']);
  small.git(['commit', '-q', '-m', 'docs: spec']);
  assert.match(ok(forgectl(['baseline', 'run'], top), 'baseline run').stdout, /^baseline at [0-9a-f]{7,} /);

  const run = forgectl(['verify', '--final'], top);
  assert.ok([0, 1].includes(run.status), run.stdout + run.stderr);
  assert.doesNotMatch(run.stdout + run.stderr, /internal error/);
  const lines = run.stdout.split(/\r?\n/).filter(Boolean);
  const id = /^final verify \(run (r-\d+)\)/.exec(lines[0]);
  assert.ok(id, run.stdout);
  assert.match(lines[lines.length - 1], /^log: /);
  assert.ok(lines.length <= 40, 'a verify prints at most 40 lines');
  const recorded = finals();
  assert.strictEqual(recorded.length, 1, 'one verify.recorded for the run');
  assert.strictEqual(recorded[0].data.run, id[1]);
  assert.strictEqual(recorded[0].data.ok, run.status === 0, 'the exit code and the stored verdict agree');
  assert.strictEqual(/^RESULT: green\.$/m.test(run.stdout), run.status === 0, run.stdout);
  if (run.status !== 0) assert.match(run.stdout, /^RESULT: (red|error) at step [a-z-]+\./m);
  assert.doesNotMatch(run.stdout, /not verified \(forge stage \d\)/, 'no check is skipped by a build stage');

  const state = ok(forgectl(['verify', '--status'], top), 'verify --status');
  assert.match(state.stdout, new RegExp(`^final\\s+(green|red|error)\\s+${id[1]}\\s+current code$`, 'm'));
  assert.match(state.stdout, /^not verified: \d+$/m);

  assert.match(ok(forgectl(['targets'], top), 'targets').stdout, /All targets are local/);
  const done = forgectl(['done'], top);
  assert.strictEqual(done.status, 1, done.stdout + done.stderr);
  assert.match(done.stdout, /^NOT DONE: \d+ of \d+ items open, \d+ not verified$/m);
  assert.doesNotMatch(done.stdout, /targets\.scanned/, 'a green target scan is a proof for the done list');
  assert.match(done.stdout, /^\s+\d+ review\s/m, 'the open review is named');
  assert.doesNotMatch(done.stdout, /forge stage \d/);
  assert.ok(types(small).includes('done.checked'));

  const finish = forgectl(['propose', 'finish'], top);
  assert.strictEqual(finish.status, 1, finish.stdout);
  assert.match(finish.stdout, /^REFUSED P0\d: /m);
  silent(hook('pre-skill-shell', skillInput(top, 'user', 'p-user-finish-s', 'finish')), 'the approve skill typed by the user');
  assert.match(typedApprove(top, 'finish').stdout, /^FORGE REFUSED /, 'a typed approval without a proposal');
  assert.match(ok(forgectl(['status'], top), 'status').stdout, /^gates: spec ok \| finish -$/m);
  const pr = forgectl(['pr'], top);
  assert.strictEqual(pr.status, 1, pr.stdout);
  assert.match(pr.stdout + pr.stderr, /^pr: the gate finish is not approved\./m);
  WALKED.add('verify and the done verdict');
  return undefined;
});

test('walk 20: tier M: a milestone verify, and a rework makes its evidence stale and withdraws nothing that was approved', (t) => {
  const toy = walk05.makeWalk({ files: { '.gitignore': '.dev/\nout/\n' } });
  t.after(() => toy.cleanup());
  walk05.tasksDone(toy, ['T-001', 'T-002', 'T-003'], 1);
  helper.touchAlive(toy.repo);
  env = Object.assign(childEnv(toy.repo), { CLAUDE_CODE_SESSION_ID: helper.SESSION });
  const top = toy.top;
  const events = (type) => store.events(helper.ctxFor(toy.repo, { env })).filter((event) => event.type === type);

  assert.strictEqual(forgectl(['verify'], top).status, 2, 'verify needs a scope');
  const first = forgectl(['verify', '--milestone', 'M1'], top);
  assert.ok([0, 1].includes(first.status), first.stdout + first.stderr);
  assert.match(first.stdout, /^M1 verify \(run r-0001\)/);
  assert.match(first.stdout, /^ *\d+ check +ok +5 tests, 0 failed/m, 'the check line of the plan ran');
  assert.doesNotMatch(first.stdout, /not verified \(forge stage \d\)/, 'no check is skipped by a build stage');
  assert.strictEqual(events('verify.recorded').length, 1);
  assert.strictEqual(events('verify.recorded')[0].data.ok, first.status === 0);
  if (first.status === 0) assert.match(forgectl(['verify', '--milestone'], top).stdout, /^M1 verify: reused r-0001 /);

  const done = forgectl(['done'], top);
  assert.strictEqual(done.status, 1, done.stdout + done.stderr);
  assert.match(done.stdout, /^\s+\d+ gates-approved\s+gate m1 is not approved/m);
  const gate = forgectl(['propose', 'm1'], top);
  assert.strictEqual(gate.status, 1, gate.stdout);
  assert.match(gate.stdout, /^REFUSED P0\d: /m, 'no milestone proposal without the test guide');

  const noReason = forgectl(['rework'], top);
  assert.strictEqual(noReason.status, 1, noReason.stdout + noReason.stderr);
  assert.match(noReason.stdout + noReason.stderr, /--reason is required/);
  assert.strictEqual(events('rework.started').length, 0);
  const runs = events('verify.recorded').length;
  const rework = ok(forgectl(['rework', '--reason', 'the value is wrong'], top), 'rework');
  assert.match(rework.stdout, /^M1 rework 1 recorded\. Evidence of M1 is stale\./);
  assert.deepStrictEqual(events('rework.started').map((event) => [event.data.milestone, event.data.reason, event.data.count]), [[1, 'the value is wrong', 1]]);
  assert.match(ok(forgectl(['verify', '--status'], top), 'verify --status').stdout, /^M1\s+(green|red|error)\s+r-\d+\s+stale$/m);
  const status = ok(forgectl(['status'], top), 'status');
  assert.match(status.stdout, /^evidence m1: none$/m);
  assert.match(status.stdout, /^gates: spec ok \| design ok \| plan ok \| m1 - \| m2 - \| finish -$/m, 'the approved gates stay approved');
  silent(hook('pre-write', writeInput(top, 'src/value.txt')), 'code stays open for the fix');

  const again = forgectl(['verify', '--milestone', 'M1'], top);
  assert.match(again.stdout, /^M1 verify \(run r-\d+\)/, 'a new run after the rework, never a reused one');
  assert.strictEqual(events('verify.recorded').length, runs + 1);
  assert.strictEqual(events('gate.approved').filter((event) => event.data.gate === 'm1').length, 0);
  WALKED.add('rework after a failed verify');
});

test('walk 21: the finish gate with the real done list: open items stop the proposal, and nothing is approved or printed for a pull request', (t) => {
  const w = makeFinishWorld({ tier: 'S', real: true });
  t.after(() => w.repo.cleanup());
  env = Object.assign(childEnv(w.repo), { CLAUDE_CODE_SESSION_ID: helper.SESSION });
  const top = w.repo.top;
  assert.match(ok(forgectl(['status'], top), 'status').stdout, /^phase: finish \| code: open \| hooks: alive$/m);
  assert.match(ok(forgectl(['review-check', 'round'], top), 'review round').stdout, /^decision: READY$/m);
  assert.match(ok(forgectl(['clean', '--check'], top), 'clean --check').stdout, /^check: clean /m);

  const proposed = forgectl(['propose', 'finish'], top);
  assert.strictEqual(proposed.status, 1, proposed.stdout);
  assert.match(proposed.stdout, /^REFUSED P06: lint failed: [a-z, -]*\bdone\b/m);
  const log = fs.readFileSync(/ Log: (.+)$/m.exec(proposed.stdout)[1].trim(), 'utf8');
  assert.match(log, /^done: FAILED$/m);
  assert.match(log, /^ {2}done: open: [a-z-]+ /m, 'the log names the open items');
  for (const lint of ['review', 'findings', 'clean', 'committed', 'test-guide']) assert.match(log, new RegExp(`^${lint}: ok$`, 'm'), lint);
  assert.doesNotMatch(log, /forge stage \d/);

  silent(hook('pre-skill-shell', skillInput(top, 'user', 'p-user-finish', 'finish')), 'the approve skill typed by the user');
  assert.match(typedApprove(top, 'finish').stdout, /^FORGE REFUSED /, 'a typed approval without a proposal');
  const pr = forgectl(['pr'], top);
  assert.strictEqual(pr.status, 1, pr.stdout);
  assert.match(pr.stdout + pr.stderr, /^pr: the gate finish is not approved\./m);
  const seen = types(w.repo);
  assert.strictEqual(seen.filter((type) => type === 'gate.approved').length, 1, 'only the fixture approval of the spec: ' + seen.join(','));
  assert.match(ok(forgectl(['status'], top), 'status').stdout, /^gates: spec ok \| finish -$/m);
  assert.strictEqual(w.repo.git(['status', '--porcelain']), '', 'the gate wrote no file into the repository');
  WALKED.add('finish gate and the report');
});

test('walk 22: tier S to the end with the toy product: a green final verify, READY, the finish approval, the pull request text, clean, then a fix and a green final verify again', (t) => {
  const repo = product.makeProduct();
  t.after(() => dropRepo(repo));
  env = childEnv(repo);
  const top = repo.top;
  const finals = () => store.events(helper.ctxFor(repo, { env })).filter((event) => event.type === 'verify.recorded' && event.data.scope === 'final');

  const check = ok(forgectl(['intake', 'check', '--shape', product.SHAPE, '--title', product.TITLE], top), 'intake check');
  const slug = /^next\s.*--slug (\S+) /m.exec(check.stdout)[1];
  ok(forgectl(['intake', 'arm', '--slug', slug, '--title', product.TITLE, '--tier', 'S', '--depth', 'standard', '--shape', product.SHAPE], top), 'intake arm');
  const docs = `docs/${slug}`;
  repo.write(`${docs}/spec.md`, product.SPEC);
  checkerRuns(repo);
  ok(forgectl(['baseline', 'run'], top), 'baseline run');
  ok(forgectl(['propose', 'spec'], top), 'propose spec');
  userApproves(top, 'spec', 'p-user-spec-toy');
  repo.git(['add', docs]);
  repo.git(['commit', '-q', '-m', 'docs: spec']);

  ok(forgectl(['task', 'start', 'T-001'], top), 'task start');
  repo.write('tests/vat.check.js', product.TESTS);
  assert.match(ok(forgectl(['task', 'red', 'T-001'], top), 'task red').stdout, /^failing: 2 new, 0 known/m);
  repo.write('src/vat.js', product.CODE);
  ok(forgectl(['task', 'green', 'T-001'], top), 'task green');
  repo.git(['add', 'src', 'tests']);
  repo.git(['commit', '-q', '-m', 'T-001 round per line']);

  const final = ok(forgectl(['verify', '--final'], top), 'verify --final');
  assert.match(final.stdout, /^RESULT: green\.$/m);
  assert.match(final.stdout, /^ *\d+ verify +ok +7 tests, 0 failed/m, 'the final line of the plan ran the unit and the e2e tests');
  assert.match(final.stdout, /^ *\d+ trace +ok +ACs: 5 automated green, 0 manual, 0 not verifiable here, 0 without proof/m);
  const tree = /tree ([0-9a-f]{7})/.exec(final.stdout)[1];
  assert.match(cleanReview(repo, top, ['--scope', 'branch']).stdout, /^decision: READY$/m);
  assert.match(ok(forgectl(['targets'], top), 'targets').stdout, /All targets are local/);
  const leftover = forgectl(['done'], top);
  assert.strictEqual(leftover.status, 1, leftover.stdout);
  assert.match(leftover.stdout, /^NOT DONE: 1 of \d+ items open/m);
  assert.match(leftover.stdout, /^\s+30 workspace-clean\s+1 leftover\(s\) of forge \(dir /m, 'the temp folder of the review is a leftover');
  assert.match(ok(forgectl(['clean'], top), 'clean').stdout, /^removed 1: 1 temp folder$/m);
  assert.match(ok(forgectl(['clean', '--check'], top), 'clean --check').stdout, /^check: clean /m);
  repo.write(`${docs}/test-guide.md`, product.guideS(tree));
  repo.git(['add', docs]);
  repo.git(['commit', '-q', '-m', 'docs: test guide and verify record']);
  const ready = ok(forgectl(['done'], top), 'done');
  assert.match(ready.stdout, /^READY: \d+ of \d+ items proven for the current code, \d+ not verified\. Next: forgectl propose finish/m);
  const early = forgectl(['pr', '--body'], top);
  assert.strictEqual(early.status, 1, early.stdout);
  assert.match(early.stderr, /^pr: the gate finish is not approved\./m);

  const proposed = ok(forgectl(['propose', 'finish'], top), 'propose finish');
  assert.match(proposed.stdout, new RegExp(`^PROPOSAL finish {2}feature ${slug} {2}tier S `, 'm'));
  assert.match(proposed.stdout, new RegExp(`^Final verify: green for tree ${tree}$`, 'm'));
  assert.match(proposed.stdout, /^Review: round 1 of \d, READY; open 0 blocker, 0 major, 0 minor; 0 findings$/m);
  assert.ok(proposed.stdout.split(/\r?\n/).length <= 41, 'a proposal has at most 40 lines');
  denied(hook('pre-skill-shell', skillInput(top, 'claude', 'p-model-finish', 'finish')), 'the approve skill called by the model');
  assert.match(userApproves(top, 'finish', 'p-user-finish-toy').stdout, /The feature is done/);
  assert.match(ok(forgectl(['done'], top), 'done after the approval').stdout, /^DONE: the finish gate is approved and the evidence is for the current code/m);
  assert.match(ok(forgectl(['status'], top), 'status').stdout, /^gates: spec ok \| finish ok$/m);

  const dirty = forgectl(['pr', '--body'], top);
  assert.strictEqual(dirty.status, 1, dirty.stdout);
  assert.match(dirty.stderr, new RegExp(`^pr: 1 file is not committed \\(first: ${docs}/verify\\.md\\)`, 'm'), 'the approval wrote verify.md again');
  repo.git(['add', `${docs}/verify.md`]);
  repo.git(['commit', '-q', '-m', 'docs: verify record']);
  const body = ok(forgectl(['pr', '--body'], top), 'pr --body');
  assert.match(body.stdout, /^## Requirements and tests$/m);
  for (const id of ['AC-001.1', 'AC-001.2', 'BR-015.1', 'BR-015.2', 'BR-015.3']) assert.match(body.stdout, new RegExp(`^\\| ${id.replace('.', '\\.')} \\| .*${id.replace('.', '\\.')} `, 'm'), id);
  assert.match(body.stdout, /^## Not verified$/m);
  assert.match(body.stdout, /^- The CI run: forge does not push\.$/m);
  const pr = forgectl(['pr'], top);
  assert.strictEqual(pr.status, 1, pr.stdout);
  assert.match(pr.stderr, /^pr: no remote\./m, 'forge prints a push command only with a remote and never pushes');
  assert.deepStrictEqual(repo.git(['log', '--format=%s']).split('\n'), ['docs: verify record', 'docs: test guide and verify record', 'T-001 round per line', 'docs: spec', 'launcher'], 'forge made no commit');
  assert.match(ok(forgectl(['clean'], top), 'clean after the approval').stdout, /^clean: feature .*, phase done$/m);
  assert.match(ok(forgectl(['clean', '--check'], top), 'clean --check after the approval').stdout, /^check: clean /m);

  const fix = ok(forgectl(['fix', 'open', 'ci', '--ref', 'build 12'], top), 'fix open');
  assert.match(fix.stdout, /^fix F1 opened: ci \(ref "build 12"\)$/m);
  assert.match(fix.stdout, /reopened: the fix ends with a new approval of finish/);
  assert.match(ok(forgectl(['status'], top), 'status after fix open').stdout, /^gates: spec ok \| finish -$/m);
  const blocked = forgectl(['pr', '--body'], top);
  assert.strictEqual(blocked.status, 1, blocked.stdout);
  assert.match(blocked.stderr, /^pr: fix F1 is open\./m);
  const before = finals().length;
  const again = ok(forgectl(['verify', '--final'], top), 'verify --final after fix open');
  assert.match(again.stdout, new RegExp(`tree ${tree} `), 'the fix has no code change yet');
  assert.match(again.stdout, /^RESULT: green\.$/m);
  assert.strictEqual(finals().length, before + 1, 'a new final run is recorded');
  assert.strictEqual(finals()[finals().length - 1].data.ok, true);
  assert.match(ok(forgectl(['done'], top), 'done in the fix').stdout, /^READY: /m);
  WALKED.add('a green final verify, the finish approval and the pull request text');
});

test('walk 23: a tier M library: the real task loop with held tests, a green M1 verify, the done items of a milestone, propose m1 and the typed approval, then a finish card starts', (t) => {
  const repo = product.makeProduct();
  t.after(() => dropRepo(repo));
  repo.git(['switch', '-q', '-c', 'feature/vat-lines']);
  env = childEnv(repo);
  const top = repo.top;
  const dir = 'docs/vat-lines';
  const ctx = helper.ctxFor(repo, { env });
  store.arm(ctx, {
    feature: 'vat-lines', branch: ctx.branch, kind: 'feature', program: null, tier: 'M', depth: 'standard', repoType: 'existing',
    docsPath: dir, domainPath: 'docs/domain.md', base: { ref: null, sha: live.head(ctx.repo) },
    dirtyAtIntake: [], idea: 'walk library of tier M', ticket: null, extra: { productKind: 'library' },
  });
  ctx.reload();
  for (const name of Object.keys(product.DOCS_M)) repo.write(`${dir}/${name}`, product.DOCS_M[name]);
  repo.commit('docs: vat-lines');
  for (const gate of ['spec', 'design', 'plan']) {
    const rel = `${dir}/${gate}.md`;
    const copy = path.join(ctx.feature.paths.approved, gate, ...rel.split('/'));
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.copyFileSync(path.join(top, ...rel.split('/')), copy);
    helper.approveFixture(ctx, gate, [gate === 'plan' ? rel + '#contract' : rel], gate === 'plan' ? { milestones: 1 } : undefined);
  }
  assert.match(ok(forgectl(['status'], top), 'status').stdout, /^gates: spec ok \| design ok \| plan ok \| m1 - \| finish -$/m);

  assert.match(ok(forgectl(['rules', 'export'], top), 'rules export').stdout, /^rules export: 1 file, 3 cases/m);
  repo.git(['add', 'tests/rules']);
  repo.git(['commit', '-q', '-m', 'rules: export BR-015']);
  ok(forgectl(['baseline', 'run'], top), 'baseline run');
  const noHeld = forgectl(['task', 'start', 'T-001'], top);
  assert.strictEqual(noHeld.status, 1, noHeld.stdout);
  assert.match(noHeld.stdout + noHeld.stderr, /M1 has no held acceptance tests/);
  const author = path.join(repo.root, 'author');
  repo.git(['worktree', 'add', '--detach', '-q', author, 'HEAD']);
  fs.writeFileSync(path.join(author, 'tests', 'vat.check.js'), product.TESTS);
  assert.match(ok(forgectl(['task', 'hold', 'M1', '--from', fs.realpathSync(author)], top), 'task hold').stdout, /^M1 held: 1 test files/m);
  assert.match(ok(forgectl(['task', 'start', 'T-001'], top), 'task start').stdout, /^held tests copied and frozen: tests\/vat\.check\.js$/m);
  assert.match(ok(forgectl(['task', 'red', 'T-001'], top), 'task red').stdout, /^failing: 2 new, 0 known/m);
  repo.write('src/vat.js', product.CODE);
  ok(forgectl(['task', 'green', 'T-001'], top), 'task green');
  repo.git(['add', 'src', 'tests']);
  repo.git(['commit', '-q', '-m', 'T-001 round per line']);

  const m1 = ok(forgectl(['verify', '--milestone', 'M1'], top), 'verify --milestone M1');
  assert.match(m1.stdout, /^RESULT: green\.$/m);
  assert.match(m1.stdout, /^ *\d+ observe +ok$/m, 'a library has no stack to observe');
  assert.match(m1.stdout, /^ *\d+ rules-export +ok$/m);
  const early = forgectl(['propose', 'm1'], top);
  assert.strictEqual(early.status, 1, early.stdout);
  assert.match(early.stdout, /^REFUSED P05: missing document: docs\/vat-lines\/test-guide\.md \(part guide-part:M1\)$/m);
  repo.write(`${dir}/test-guide.md`, product.GUIDE_M1);
  repo.git(['add', dir]);
  repo.git(['commit', '-q', '-m', 'docs: test guide M1']);
  const open = forgectl(['propose', 'm1'], top);
  assert.strictEqual(open.status, 1, open.stdout);
  for (const key of ['coverage-and-faults', 'cold-start', 'review']) assert.match(open.stdout, new RegExp(`^ {2}${key}: open `, 'm'), key);

  ok(forgectl(['rules', 'lint'], top), 'rules lint');
  ok(forgectl(['signals', 'lint'], top), 'signals lint');
  ok(forgectl(['targets'], top), 'targets');
  const cold = ok(forgectl(['coldstart'], top), 'coldstart');
  assert.match(cold.stdout, /^coldstart green /m);
  assert.doesNotMatch(cold.stdout, /\bup\b/, 'a library is not started as a service');
  assert.match(ok(forgectl(['sabotage', 'plan'], top), 'sabotage plan').stdout, /^sabotage plan M1: 2 logic faults/m);
  repo.write(`${dir}/.forge-in/faults.json`, JSON.stringify(product.FAULTS));
  const sabotage = ok(forgectl(['sabotage', 'run', '--from', `${dir}/.forge-in/faults.json`], top), 'sabotage run');
  assert.match(sabotage.stdout, /^sabotage M1: control green .* 2 faults: 2 killed: PASS$/m);
  assert.match(cleanReview(repo, top, ['--scope', 'milestone', '--milestone', 'M1']).stdout, /^decision: READY$/m);
  ok(forgectl(['clean'], top), 'clean');
  assert.strictEqual(treeOf(repo), '', 'the checks wrote no file into the repository');

  const proposed = ok(forgectl(['propose', 'm1'], top), 'propose m1');
  assert.match(proposed.stdout, /^PROPOSAL m1 {2}feature vat-lines {2}tier M /m);
  assert.match(proposed.stdout, /^What it is: M1: VAT is rounded per line$/m);
  assert.match(proposed.stdout, /^open findings: none$/m);
  assert.ok(proposed.stdout.split(/\r?\n/).length <= 41, 'a proposal has at most 40 lines');
  denied(hook('pre-skill-shell', skillInput(top, 'claude', 'p-model-m1', 'm1')), 'the approve skill called by the model');
  userApproves(top, 'm1', 'p-user-m1');
  assert.match(ok(forgectl(['status'], top), 'status after m1').stdout, /^gates: spec ok \| design ok \| plan ok \| m1 ok \| finish -$/m);

  repo.write(`${dir}/plan.md`, repo.read(`${dir}/plan.md`) + product.FINISH_CARD);
  const status = ok(forgectl(['status'], top), 'status after a finish card');
  assert.match(status.stdout, /^phase: finish \| code: open /m, 'a card after the tasks marker does not touch the approved contract');
  const card = ok(forgectl(['task', 'start', 'T-002'], top), 'task start of a finish card');
  assert.match(card.stdout, /^T-002 started /m);
  assert.match(card.stdout, /^milestone: finish$/m);
  waitJobs(repo);
  WALKED.add('milestone gate m1 of a tier M library and a finish card');
});

test('walk 24: steps of the full walk that wait for a later build wave', (t) => {
  const waiting = LATER.filter((item) => !has(item[1]));
  const open = LATER.filter((item) => has(item[1]) && !WALKED.has(item[0]));
  for (const item of waiting) t.diagnostic(`not built yet (${item[2]}): ${item[0]}`);
  for (const item of open) t.diagnostic(`built, not walked yet: ${item[0]}`);
  if (open.length > 0) return t.todo(`${open.length} built steps are not in the walk yet: ${open.map((item) => item[0]).join('; ')}`);
  if (waiting.length > 0) return t.skip(`${waiting.length} steps wait for modules of later waves`);
  return undefined;
});
