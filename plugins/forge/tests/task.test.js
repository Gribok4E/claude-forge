'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loop = require('./fixtures/05b-task-loop/loop');
const { ctxFor, envFor, touchAlive, SESSION } = require('./helpers/store');
const command = require('../scripts/commands/task');
const card = require('../scripts/lib/card');
const store = require('../scripts/lib/store');

const PLUGIN = path.join(__dirname, '..');
const home = loop.isolateHome();
const toys = [];
test.after(() => {
  for (const toy of toys) toy.cleanup();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

const CASES_2 = 'AC-001.1 stores the value | src/value.txt | new\nAC_001_2 refuses an empty text | src/refuse.txt | yes\n';

function make(options) {
  const toy = loop.makeLoop(options);
  toys.push(toy);
  return toy;
}

/** Run the command module in this process: { code, lines, error }. */
async function run(toy, argv) {
  const out = loop.sink();
  const ctx = ctxFor(toy.repo, { stream: out, command: 'task' });
  try {
    const code = await command.run(ctx, argv);
    ctx.out.finish();
    return { code, lines: out.lines(), error: null };
  } catch (err) {
    if (!Number.isInteger(err.exit)) throw err;
    return { code: err.exit, lines: out.lines(), error: err.message };
  }
}

function childEnv(toy) {
  const env = {};
  for (const key of Object.keys(process.env)) {
    if (!/^(GIT_|CLAUDE_|FORGE_|TOY_)/i.test(key)) env[key] = process.env[key];
  }
  const tmp = path.join(toy.repo.root, 'tmp');
  fs.mkdirSync(tmp, { recursive: true });
  return Object.assign(env, {
    HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp, FORGE_HOME: envFor(toy.repo).FORGE_HOME,
    CLAUDE_CONFIG_DIR: path.join(home, 'claude'), CLAUDE_CODE_SESSION_ID: SESSION,
    GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  });
}

/** Run the real CLI in a child process. */
function forgectl(toy, args) {
  const result = spawnSync(process.execPath, [path.join(PLUGIN, 'scripts', 'cli.js'), ...args], {
    cwd: toy.top, env: childEnv(toy), encoding: 'utf8', windowsHide: true, timeout: 120000,
  });
  return { code: result.status, out: result.stdout, err: result.stderr, lines: result.stdout.split('\n').slice(0, -1) };
}

test('task: parseArgs reads every sub-command', () => {
  const none = { from: null, reason: null, decision: null, unchanged: null };
  assert.deepStrictEqual(command.parseArgs(['start', 'T-012']), Object.assign({ sub: 'start', target: 'T-012' }, none));
  assert.deepStrictEqual(command.parseArgs(['hold', 'M2', '--from', '/tmp/a b']), Object.assign({ sub: 'hold', target: 'M2' }, none, { from: '/tmp/a b' }));
  assert.deepStrictEqual(
    command.parseArgs(['reopen-test', 'tests/a.cs', '--reason', 'the spec says 422', '--decision', 'D-031']),
    { sub: 'reopen-test', target: 'tests/a.cs', from: null, reason: 'the spec says 422', decision: 'D-031', unchanged: null },
  );
  assert.deepStrictEqual(command.parseArgs(['red', 'T-012', '--unchanged', 'AC-003.4,AC-009.1', '--decision', 'D-043']),
    Object.assign({ sub: 'red', target: 'T-012' }, none, { decision: 'D-043', unchanged: ['AC-003.4', 'AC-009.1'] }));
  assert.deepStrictEqual(command.parseArgs(['hold', 'M2', '--from', 'wt', '--unchanged', 'AB-005 AC-004.3', '--decision', 'D-038']),
    Object.assign({ sub: 'hold', target: 'M2' }, none, { from: 'wt', decision: 'D-038', unchanged: ['AB-005', 'AC-004.3'] }));
  assert.deepStrictEqual(command.parseArgs(['retry', 'T-012', '--decision', 'D-031']), Object.assign({ sub: 'retry', target: 'T-012' }, none, { decision: 'D-031' }));
});

test('task: a usage error is exit 2 and names the fault', () => {
  const fault = (argv) => {
    try {
      command.parseArgs(argv);
    } catch (err) {
      assert.strictEqual(err.exit, 2);
      assert.ok(err.message.includes('usage: forgectl task start <T>'), err.message);
      return err.message.replace(/\. usage: .*$/, '');
    }
    return null;
  };
  assert.strictEqual(fault([]), 'forgectl task: a sub-command is needed');
  assert.strictEqual(fault(['show', 'T-001']), 'forgectl task: unknown sub-command "show"');
  assert.strictEqual(fault(['start']), 'forgectl task: a task id is needed');
  assert.strictEqual(fault(['start', '12']), 'forgectl task: "12" is not a task id (T-nnn)');
  assert.strictEqual(fault(['start', 'T-001', 'T-002']), 'forgectl task: "T-002" is one argument too many');
  assert.strictEqual(fault(['green', 'T-001', '--force']), 'forgectl task: unknown option "--force"');
  assert.strictEqual(fault(['start', 'T-001', '--decision', 'D-001']), 'forgectl task: unknown option "--decision"');
  assert.strictEqual(fault(['hold', 'M1']), 'forgectl task: --from <dir> is needed');
  assert.strictEqual(fault(['hold', 'first', '--from', 'x']), 'forgectl task: "first" is not a milestone (M<n>)');
  assert.strictEqual(fault(['hold', 'M1', '--from']), 'forgectl task: --from needs a value');
  assert.strictEqual(fault(['hold', 'M1', '--from', 'x', '--unchanged', 'AB-005']), 'forgectl task: --unchanged and --decision D-nnn go together');
  assert.strictEqual(fault(['retry', 'T-001']), 'forgectl task: --decision D-nnn is needed');
  assert.strictEqual(fault(['red', 'T-001', '--unchanged', 'AC-001.1']), 'forgectl task: --unchanged and --decision D-nnn go together');
  assert.strictEqual(fault(['red', 'T-001', '--decision', 'D-001']), 'forgectl task: --unchanged and --decision D-nnn go together');
  assert.strictEqual(fault(['retry', 'T-001', '--decision', 'yes']), 'forgectl task: "yes" is not a decision id (D-nnn)');
  assert.strictEqual(fault(['reopen-test', '--reason', 'long enough reason']), 'forgectl task: a file is needed');
});

test('task: start, red, green print their lines; a refusal is exit 1 with the exact text', async () => {
  const toy = make();
  const started = await run(toy, ['start', 'T-001']);
  assert.strictEqual(started.code, 0);
  assert.match(started.lines[0], /^T-001 started/);
  assert.deepStrictEqual(await run(toy, ['red', 'T-001']), {
    code: 1, lines: [], error: 'T-001 is an enabling task: it needs no red record. Run: forgectl task green T-001',
  });
  assert.deepStrictEqual(await run(toy, ['start', 'T-003']), { code: 1, lines: [], error: 'task T-001 is open (started). Finish it first: forgectl task green T-001' });
  assert.deepStrictEqual(await run(toy, ['start', 'T-099']), { code: 1, lines: [], error: 'unknown task T-099' });
  toy.write('src/contracts/store.txt', 'contract\n');
  const green = await run(toy, ['green', 'T-001']);
  assert.strictEqual(green.code, 0);
  assert.match(green.lines[0], /^T-001 green \(run r-0001/);
  assert.match(green.lines[green.lines.length - 1], /^log: \.git\/forge\/toy\/evidence\/r-0001\.log$/);
  toy.commit('T-001 contracts');

  loop.heldFixture(toy.fresh(), 1);
  assert.strictEqual((await run(toy, ['start', 'T-002'])).code, 0);
  toy.write('tests/value.cases', CASES_2);
  const red = await run(toy, ['red', 'T-002']);
  assert.strictEqual(red.code, 0);
  assert.strictEqual(red.lines[1], 'failing: 2 new, 0 known   total 3');
  const refused = await run(toy, ['green', 'T-002']);
  assert.strictEqual(refused.code, 1);
  assert.match(refused.error, /^T-002 green failed: 2 failed\. /);
  assert.deepStrictEqual(await run(toy, ['retry', 'T-002', '--decision', 'D-001']), { code: 1, lines: [], error: 'T-002 is not stopped' });
  assert.deepStrictEqual(await run(toy, ['reopen-test', 'src/base.txt', '--reason', 'too short']), { code: 1, lines: [], error: '--reason is required (10 characters or more)' });
  const reopened = await run(toy, ['reopen-test', 'tests/value.cases', '--reason', 'the spec says the text is trimmed']);
  assert.strictEqual(reopened.code, 0);
  assert.match(reopened.lines[1], /^T-002 is back at "started"/);
  assert.match((await run(toy, ['hold', 'M1', '--from', toy.top])).error, /is not a linked worktree of this repo$/);
});

test('output limit: 500 failing tests print at most 40 lines', async () => {
  const toy = make();
  await run(toy, ['start', 'T-001']);
  toy.write('src/contracts/store.txt', 'contract\n');
  await run(toy, ['green', 'T-001']);
  toy.commit('T-001 contracts');
  loop.heldFixture(toy.fresh(), 1);
  await run(toy, ['start', 'T-002']);
  const many = Array.from({ length: 500 }, (unused, i) => `AC-001.${(i % 2) + 1} case ${String(i).padStart(3, '0')} | src/none-${i}.txt | x`).join('\n') + '\n';
  toy.write('tests/many.cases', many);
  const red = await run(toy, ['red', 'T-002']);
  assert.strictEqual(red.code, 0);
  assert.ok(red.lines.length <= 40, `${red.lines.length} lines`);
  assert.strictEqual(red.lines[1], 'failing: 500 new, 0 known   total 501');
  const event = store.lastEvent(toy.fresh(), 'task.red');
  assert.strictEqual(event.data.failed.length, 20);
  assert.ok(JSON.stringify(event).length < 4000, 'the event stays under the size limit');
  const green = await run(toy, ['green', 'T-002']);
  assert.strictEqual(green.code, 1);
  assert.ok(green.error.length < 1200, `${green.error.length} characters`);
  assert.match(green.error, /^T-002 green failed: 500 failed\. /);
});

test('task: the real CLI gives exit 0, 1, 2 and 3', () => {
  const toy = make();
  touchAlive(toy.repo);
  const usage = forgectl(toy, ['task', 'show', 'T-001']);
  assert.strictEqual(usage.code, 2, usage.err);
  assert.match(usage.err, /unknown sub-command "show"/);
  const started = forgectl(toy, ['task', 'start', 'T-001']);
  assert.strictEqual(started.code, 0, started.err);
  assert.match(started.lines[0], /^T-001 started/);
  const refused = forgectl(toy, ['task', 'start', 'T-002']);
  assert.strictEqual(refused.code, 1);
  assert.strictEqual(refused.err.trim(), 'task T-001 is open (started). Finish it first: forgectl task green T-001');
  toy.write('src/contracts/store.txt', 'contract\n');
  touchAlive(toy.repo);
  const green = forgectl(toy, ['task', 'green', 'T-001']);
  assert.strictEqual(green.code, 0, green.err + green.out);
  assert.match(green.out, /T-001 green \(run r-0001/);
  const help = forgectl(toy, ['help', 'task']);
  assert.match(help.out, /^usage: forgectl task start <T> \| red <T> \[--unchanged <IDs> --decision D-nnn\] \| green <T> \| hold <M> --from <dir>/);

  fs.rmSync(path.join(toy.top, '.git', 'forge', 'alive'), { force: true });
  const dead = forgectl(toy, ['task', 'green', 'T-001']);
  assert.strictEqual(dead.code, 3);
  assert.match(dead.err, /forge hooks are not running/);
  const outside = make();
  outside.repo.git(['switch', '-q', '-c', 'other']);
  const unarmed = forgectl(outside, ['task', 'start', 'T-001']);
  assert.strictEqual(unarmed.code, 3);
  assert.match(unarmed.err, /no forge feature on branch "other"/);
});

test('cards/task: the next step in the build phase and the resume line', async () => {
  const mod = require('../scripts/cards/task');
  assert.deepStrictEqual([mod.name, typeof mod.order], ['task', 'number']);
  const toy = make();
  const before = toy.fresh();
  assert.notStrictEqual(before.state().phase, 'build', 'the toy has no approved spec and design');
  assert.deepStrictEqual(mod.next(before), []);
  assert.deepStrictEqual(mod.resume(before), []);
  await run(toy, ['start', 'T-001']);
  const open = toy.fresh();
  assert.deepStrictEqual(mod.resume(open), ['Task T-001 is started (0 failed runs). Next: forgectl task green T-001']);
  assert.ok(card.extraLines(open, 'resume').includes('Task T-001 is started (0 failed runs). Next: forgectl task green T-001'));

  const small = make({ tier: 'S', plan: false, docs: false });
  const rel = 'docs/toy/spec.md';
  const spec = `${loop.SPEC}\n## Plan\n\n\`\`\`forge-verify\ntask: ./dev check\nmilestone: ./dev check\nfinal: ./dev check\nresults: out/**/*.xml junit\n\`\`\`\n\n- [ ] T-001 Store the value (files: src/**, tests/**)\n`;
  small.write(rel, spec);
  const copy = path.join(small.ctx.feature.paths.approved, 'spec', ...rel.split('/'));
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.writeFileSync(copy, spec);
  require('./helpers/store').approveFixture(small.ctx, 'spec', [rel]);
  const build = small.fresh();
  assert.strictEqual(build.state().phase, 'build');
  assert.deepStrictEqual(mod.next(build), ['Next task: forgectl task start T-001 (0 of 1 done)']);
  const lines = card.nextLines(build);
  assert.ok(lines.includes('Next task: forgectl task start T-001 (0 of 1 done)'), lines.slice(0, 8).join('\n'));
  assert.ok(lines.some((line) => line.startsWith('Used by: phase build')), 'the guide "build" follows');
  assert.ok(lines.some((line) => line.includes('All tasks are done: `forgectl verify --final`')), 'the tier S block of the guide');
  assert.ok(!lines.some((line) => line.includes('forgectl brief test-author')), 'no test author in tier S');
});

test('guides: tier S build names no plan.md card edit and no decisions.md; the milestone guide names real commands', () => {
  const guides = require('../scripts/lib/guides');
  const ctxOf = (tier, repoType) => ({ pluginRoot: path.join(__dirname, '..'), feature: { control: { tier, depth: 'standard', repoType, ui: false } } });
  const small = guides.read(ctxOf('S', 'existing'), 'build').lines.join('\n');
  assert.match(small, /^Exit: forgectl guide milestone \(tier S: forgectl guide finish\)$/m);
  assert.match(small, /^6\. A needed file is outside the card: remove the change\. If the file is really needed, the user types `\/forge:change`\./m);
  assert.match(small, /^7\. .*the part "Decisions" of `spec\.md`/m);
  assert.ok(!/add the path to the card in `plan\.md`|into `decisions\.md`|held test would overwrite/.test(small), small);
  const full = guides.read(ctxOf('M', 'existing'), 'build').lines.join('\n');
  assert.match(full, /^6\. A needed file is outside the card: add the path to the card in `plan\.md`/m);
  assert.match(full, /^7\. .*into `decisions\.md`/m);
  assert.strictEqual((full.match(/^6\. /gm) || []).length, 1);

  const close = guides.read(ctxOf('M', 'existing'), 'milestone').lines.join('\n');
  assert.match(close, /`forgectl review-check pack --scope milestone --milestone <M>`/);
  assert.ok(!/`forgectl review-check`|brief reviewer --range/.test(close), 'no command that only prints its usage');
  assert.match(close, /`forgectl coldstart --if-needed`/);
  assert.match(close, /`forgectl rules lint` and `forgectl signals lint`/);
  assert.ok(!/coldstart --if-needed/.test(guides.read(ctxOf('M', 'new'), 'milestone').lines.join('\n')), 'a new product always has a launcher');
});
