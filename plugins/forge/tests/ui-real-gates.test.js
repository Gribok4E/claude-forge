'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const real = require('./fixtures/10-frontend-track/real-world');
const helper = require('./helpers/store');
const store = require('../scripts/lib/store');
const kitGate = require('../scripts/gates/ui-kit');
const flowsGate = require('../scripts/gates/ui-flows');

helper.isolateGit();

const PLUGIN = path.resolve(__dirname, '..');
const names = (red) => red.map((item) => `${item.name}: ${(item.result.lines || []).join(' | ')}`);

function childEnv(repo) {
  const out = {};
  for (const key of Object.keys(process.env)) {
    if (!/^(GIT_|CLAUDE_|FORGE_|AI_AGENT$|NODE_TEST_CONTEXT$)/i.test(key)) out[key] = process.env[key];
  }
  const home = path.join(repo.root, 'home');
  return Object.assign(out, {
    HOME: home, USERPROFILE: home, FORGE_HOME: path.join(repo.root, 'forge-home'), CLAUDE_CONFIG_DIR: path.join(repo.root, 'claude'),
    CLAUDE_CODE_SESSION_ID: helper.SESSION, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  });
}

function node(w, args, cwd, input) {
  const result = spawnSync(process.execPath, args, { cwd, env: childEnv(w.repo), input: input === undefined ? '' : input, encoding: 'utf8', timeout: 120000, windowsHide: true });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function forgectl(w, args) {
  return node(w, [path.join(PLUGIN, 'bin', 'forgectl'), ...args], w.repo.top);
}

/** The user types /forge:approve <gate>: the skill hook writes the ticket, typed.js uses it. */
function userApproves(w, gate) {
  const line = new RegExp(`^next \\(user\\): /forge:approve (${gate} [0-9a-f]{6})$`, 'm').exec(forgectl(w, ['status']).stdout);
  assert.ok(line, `status names the approve line of ${gate}`);
  const command = `node "${PLUGIN.replace(/\\/g, '/')}/scripts/typed.js" approve --session "${helper.SESSION}" ${line[1]}`;
  const input = {
    hook_event_name: 'PreSkillShellCommand', command_name: 'forge:approve', invoked_by: 'user', session_id: helper.SESSION, prompt_id: 'p-user-' + gate,
    permission_mode: 'default', cwd: w.repo.top, tool_name: 'Bash', tool_input: { command },
  };
  const hook = node(w, [path.join(PLUGIN, 'scripts', 'hook-entry.js'), 'pre-skill-shell'], os.tmpdir(), JSON.stringify(input));
  assert.strictEqual(hook.status, 0, hook.stderr);
  return node(w, [path.join(PLUGIN, 'scripts', 'typed.js'), 'approve', '--session', helper.SESSION, ...line[1].split(' ')], w.repo.top);
}

test('ui-real-gates: no stub is in the world', (t) => {
  const w = real.makeWorld(t);
  assert.strictEqual(w.ctx.uiDeps, undefined);
});

test('ui-real-gates: the clean UI folder is green in every real lint of ui-kit and ui-flows', (t) => {
  const w = real.makeWorld(t);
  assert.ok(names(w.red(kitGate)).some((line) => /^kit: kit: no recorded run of the checks/.test(line)), names(w.red(kitGate)).join('\n'));
  real.kitGreen(w);
  assert.deepStrictEqual(names(w.red(kitGate)), []);
  const kit = kitGate.canApprove(w.ctx);
  assert.strictEqual(kit.ok, true, kit.reason);
  assert.deepStrictEqual(kit.extras.inventory, { screens: 3, flows: 2, top: 1, cells: 20 });
  assert.strictEqual(flowsGate.canApprove(w.ctx).ok, false);

  helper.approveFixture(w.ctx, 'ui-kit', [real.KIT_KEY]);
  w.ctx.reload();
  kitGate.onApproved(w.ctx, {});
  real.flowsReady(w);
  assert.deepStrictEqual(names(w.red(flowsGate)), []);
  const flows = flowsGate.canApprove(w.ctx);
  assert.strictEqual(flows.ok, true, flows.reason);
  assert.strictEqual(flows.extras.designHash, w.hash('ui-flows'));
  assert.strictEqual(flows.extras.cells, 20);
});

test('ui-real-gates: a real lint is red on a real defect of the same folder', (t) => {
  const w = real.kitGreen(real.makeWorld(t));
  w.repo.write(real.UI + 'kit/components/button.css', '.kit-button { color: #ff0000; }\n');
  w.commit();
  w.checked('kit');
  const red = names(w.red(kitGate));
  assert.ok(red.some((line) => /^kit: /.test(line)), red.join('\n'));
});

test('ui-real-gates: propose and the typed approval of both UI gates through the real CLI', (t) => {
  const w = real.kitGreen(real.makeWorld(t));
  const early = forgectl(w, ['propose', 'ui-flows']);
  assert.strictEqual(early.status, 1, early.stdout);
  assert.match(early.stdout, /^REFUSED P03: gate ui-kit is not approved yet/m);

  const kit = forgectl(w, ['propose', 'ui-kit']);
  assert.strictEqual(kit.status, 0, kit.stdout + kit.stderr);
  assert.match(kit.stdout, /^What it is: Browser checks: run on Chrome 158$/m);
  assert.match(kit.stdout, /^  Map: 3 screens, 2 flows \(1 top\), 20 cells\. Your approval also confirms this list\.$/m);
  assert.match(kit.stdout, /^Look: b\.$/m);
  assert.match(kit.stdout, /^You opened 0 of 20 cells; 20 accepted on script evidence \(page record, not proof\)\.$/m);
  const typedKit = userApproves(w, 'ui-kit');
  assert.match(typedKit.stdout, /^FORGE OK approve ui-kit /, typedKit.stdout + typedKit.stderr);
  assert.strictEqual(store.lastEvent(helper.ctxFor(w.repo), 'ui.map-pinned').data.cells, 20, 'onApproved ran after the typed approval');

  real.flowsReady(w);
  const flows = forgectl(w, ['propose', 'ui-flows']);
  assert.strictEqual(flows.status, 0, flows.stdout + flows.stderr);
  assert.match(flows.stdout, /^  Screens: 3 screens, 2 flows \(1 top\), 20 cells\.$/m);
  assert.match(flows.stdout, /^Kit additions: none\.$/m);
  assert.match(flows.stdout, /^You opened 0 of 20 cells; /m);
  const typedFlows = userApproves(w, 'ui-flows');
  assert.match(typedFlows.stdout, /^FORGE OK approve ui-flows /, typedFlows.stdout + typedFlows.stderr);
  const status = forgectl(w, ['status']);
  assert.match(status.stdout, /^gates: spec ok \| ui-kit ok \| ui-flows ok \| design - /m);
});
