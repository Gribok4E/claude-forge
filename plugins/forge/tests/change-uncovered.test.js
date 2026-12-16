'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const helper = require('./helpers/store');
const store = require('../scripts/lib/store');
const state = require('../scripts/lib/state');
const control = require('../scripts/lib/control');
const baseline = require('../scripts/lib/baseline');
const bg = require('../scripts/lib/bg');
const plandoc = require('../scripts/lib/plandoc');
const changeimpact = require('../scripts/lib/changeimpact');
const { makeWorld } = require('./fixtures/04-design-plan-tiers/world');

helper.isolateGit();

const PLUGIN = path.resolve(__dirname, '..');
const CODE = 'src/Orders/OrderHandler.cs';
const AC = '- AC-002.1: Given a customer filter, when the accountant exports, then the file holds only that customer.';
const AC_NEW = '- AC-002.3: Given two filters, when the accountant exports, then both count.';
const ROW = '| AC-002.1 | e2e | |';
const ROW_NEW = '| AC-002.3 | integration | |';
const COVERS = '- covers: AC-002.1, AC-002.2\n';
const cleanups = [];
test.after(() => cleanups.forEach((fn) => fn()));

// #region The real CLI, the typed command and the write hook

function childEnv(repo) {
  const out = {};
  for (const key of Object.keys(process.env)) {
    if (!/^(GIT_|CLAUDE|FORGE_|AI_AGENT$|NODE_TEST_CONTEXT$)/i.test(key)) out[key] = process.env[key];
  }
  const pathKey = Object.keys(out).find((key) => key.toUpperCase() === 'PATH');
  out[pathKey] = out[pathKey].split(path.delimiter).filter((dir) => !dir.replace(/\\/g, '/').includes('plugins/cache/forge')).join(path.delimiter);
  const home = path.join(repo.root, 'home');
  return Object.assign(out, {
    HOME: home, USERPROFILE: home, FORGE_HOME: path.join(repo.root, 'forge-home'), CLAUDE_CONFIG_DIR: path.join(repo.root, 'claude'),
    CLAUDE_CODE_SESSION_ID: helper.SESSION, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  });
}

/** A feature in a temp repo and the commands a session has: Claude runs forgectl, the user types the approvals. */
function session(options) {
  const w = makeWorld(options);
  const env = childEnv(w.repo);
  cleanups.push(() => {
    waitJobs(helper.ctxFor(w.repo, { env }));
    w.repo.cleanup();
  });
  const top = w.repo.top;
  const small = w.ctx.feature.control.tier === 'S';
  const node = (args, input) => {
    const r = spawnSync(process.execPath, args, { cwd: top, env, input: input || '', encoding: 'utf8', timeout: 120000, windowsHide: true });
    assert.doesNotMatch(r.stdout + r.stderr, /internal error/, args.join(' '));
    return { code: r.status, text: r.stdout + r.stderr };
  };
  const hook = (event, input) => node([path.join(PLUGIN, 'scripts', 'hook-entry.js'), event], JSON.stringify(Object.assign({ session_id: helper.SESSION, permission_mode: 'default', cwd: top }, input)));
  const s = {
    w,
    env,
    run: (...args) => node([path.join(PLUGIN, 'scripts', 'cli.js'), ...args]),
    ok(...args) {
      const r = s.run(...args);
      assert.strictEqual(r.code, 0, `forgectl ${args.join(' ')}: ${r.text}`);
      return r.text;
    },
    refused(...args) {
      const r = s.run(...args);
      assert.strictEqual(r.code, 1, `forgectl ${args.join(' ')} must be refused: ${r.text}`);
      const log = /Log: (.+\.log)/.exec(r.text);
      return log ? r.text + fs.readFileSync(log[1], 'utf8') : r.text;
    },
    /** The text of the write hook for a code file: '' when code is open. */
    code() {
      const r = hook('pre-write', { hook_event_name: 'PreToolUse', prompt_id: 'p-write', tool_name: 'Write', tool_input: { file_path: path.join(top, ...CODE.split('/')), content: 'x\n' } });
      assert.strictEqual(r.code, r.text === '' ? 0 : 2, r.text);
      return r.text;
    },
    /** The user types the line that the proposal printed. */
    approve(gate) {
      const line = new RegExp(`/forge:approve ${gate} ([0-9a-f]{6})`).exec(s.ok('propose', gate));
      assert.ok(line, `the proposal of ${gate} prints the line to type`);
      const command = `node "${PLUGIN.replace(/\\/g, '/')}/scripts/typed.js" approve --session "${helper.SESSION}" ${gate} ${line[1]}`;
      const ticket = hook('pre-skill-shell', { hook_event_name: 'PreSkillShellCommand', command_name: 'forge:approve', invoked_by: 'user', prompt_id: 'p-' + line[1], tool_name: 'Bash', tool_input: { command } });
      assert.strictEqual(ticket.code, 0, ticket.text);
      const typed = node([path.join(PLUGIN, 'scripts', 'typed.js'), 'approve', '--session', helper.SESSION, gate, line[1]]);
      assert.match(typed.text, new RegExp(`^FORGE OK approve ${gate} `), typed.text);
      return typed.text;
    },
    commit: () => w.repo.commit('docs: change'),
    change(id, what) {
      const row = `- ${id} scope decided 2026-12-07 change\n  Q: What changes? A: ${what}\n  picked: free; basis: none; check: n/a; carrier: ${small ? 'R-001' : 'R-002'}\n`;
      if (small) w.edit('spec', '\n## Plan', row + '\n## Plan');
      else w.write('decisions', w.read('decisions') + row);
      return s.ok('change', 'open', id);
    },
  };
  return s;
}

function checkers(s) {
  const ctx = helper.ctxFor(s.w.repo, { env: s.env });
  for (const role of ['spec-checker', 'attacker']) store.append(ctx, 'agent.stopped', { role, task: null, status: 'done', blocked: false });
}

/** The gates start background jobs. One of them writes a baseline record. */
function waitJobs(ctx) {
  const end = Date.now() + 120000;
  while (bg.listJobs(ctx).some((job) => job.state === 'running')) {
    assert.ok(Date.now() < end, 'background jobs still run');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
}

/** A good baseline record for the verify block of a document. */
function baselineOf(s, name) {
  const ctx = helper.ctxFor(s.w.repo, { env: s.env });
  waitJobs(ctx);
  baseline.write(ctx, {
    kind: 'run', status: 'ok', baseSha: ctx.feature.control.base.sha, commands: ['./dev test'],
    verifyHash: baseline.verifyHash(plandoc.verifyBlock(s.w.read(name))), runs: 2, total: 4, passed: 4,
    failed: [], skipped: [], flaky: [], mutates: [], level: 'full', cannotRun: [], durationMs: [10, 10], warnings: 0, reason: null,
  });
}

function approvedSession() {
  const s = session();
  checkers(s);
  s.ok('intake', 'confirm');
  s.approve('spec');
  s.approve('design');
  baselineOf(s, 'plan');
  s.approve('plan');
  assert.strictEqual(s.code(), '', 'code is open before the change');
  return s;
}

// #endregion

test('BK-095 at tier M: a new AC with no coverage row keeps code locked after the spec approval, and the whole way back to open code works', () => {
  const s = approvedSession();
  s.change('D-014', 'Two filters both count.');
  s.w.edit('spec', AC, `${AC}\n${AC_NEW}`);
  s.commit();
  const impact = s.ok('change', 'impact');
  assert.match(impact, /new coverage row and task needed for AC-002\.3/);
  assert.match(impact, /^approve again, in this order: forgectl propose spec, then forgectl propose plan$/m);
  assert.match(impact, /^before forgectl propose plan: write the coverage row and the task of AC-002\.3 in plan\.md, commit it, run forgectl change impact again$/m);

  assert.match(s.approve('spec'), /Still locked: plan\. Next: forgectl next/);
  assert.match(s.code(), /code is locked.*approval of: plan\..*forgectl propose plan/);
  const status = s.ok('status');
  assert.match(status, /plan uncovered/);
  assert.match(status, /code: locked \(plan has no coverage row for a new ID\)/);
  const way = 'write the coverage row and the task of AC-002.3 in plan.md, commit it, run forgectl change impact, then forgectl propose plan';
  const open = s.ok('change', 'status');
  assert.match(open, /^gates closed by a changed document: plan \(no coverage row for AC-002\.3\)$/m);
  assert.ok(open.includes(`next: ${way}`), open);
  assert.ok(s.ok('next').includes(way));

  const again = s.ok('change', 'impact');
  assert.match(again, /^documents changed: none$/m, 'a second impact run does not close the change');
  assert.match(again, /^approve again, in this order: forgectl propose plan$/m);
  assert.notStrictEqual(s.code(), '', 'and does not open code');
  assert.match(s.refused('propose', 'plan'), /P4.*AC-002\.3/);
  assert.match(s.refused('propose', 'm1'), /P03: gate plan is not approved yet/);
  assert.match(s.refused('task', 'start', 'T-001'), /code is locked.*approval of: plan/);

  s.w.edit('plan', ROW, `${ROW}\n${ROW_NEW}`);
  s.commit();
  assert.match(s.refused('propose', 'plan'), /P06: lint failed: .*change/, 'the gate asks for a fresh impact run');
  s.ok('change', 'impact');
  assert.match(s.refused('propose', 'plan'), /P11.*AC-002\.3/, 'the row needs its task');
  s.w.edit('plan', COVERS, '- covers: AC-002.1, AC-002.2, AC-002.3\n');
  s.commit();
  assert.notStrictEqual(s.code(), '');
  assert.match(s.approve('plan'), /Code is open/);
  assert.strictEqual(s.code(), '', 'code is open again');
  assert.match(s.ok('change', 'status'), /^change D-014: closed/);
  assert.doesNotMatch(s.ok('next'), /Change D-014/);
});

test('BK-095 at tier M: no extra gate for a change that adds no ID, and none for a new AC that is withdrawn or reverted', () => {
  const s = approvedSession();
  s.change('D-014', 'The answer is 204.');
  s.w.edit('spec', 'then the answer is 404.', 'then the answer is 204.');
  s.commit();
  assert.match(s.ok('change', 'impact'), /^approve again, in this order: forgectl propose spec$/m);
  assert.match(s.approve('spec'), /Code is open/);
  assert.strictEqual(s.code(), '');
  assert.match(s.ok('change', 'status'), /^change D-014: closed/);

  s.change('D-015', 'Two filters both count.');
  s.w.edit('spec', AC, `${AC}\n${AC_NEW}`);
  s.commit();
  s.ok('change', 'impact');
  assert.match(s.approve('spec'), /Still locked: plan/);
  s.w.edit('spec', AC_NEW, '- AC-002.3 (withdrawn)');
  s.commit();
  assert.match(s.ok('change', 'impact'), /^approve again, in this order: forgectl propose spec$/m, 'a withdrawn AC needs no row');
  assert.match(s.approve('spec'), /Code is open/);
  assert.strictEqual(s.code(), '');
  assert.match(s.ok('change', 'status'), /^change D-015: closed/);

  s.change('D-016', 'Three filters.');
  s.w.edit('spec', AC, `${AC}\n- AC-002.4: Given three filters, when the accountant exports, then all count.`);
  s.commit();
  assert.match(s.ok('change', 'impact'), /then forgectl propose plan$/m);
  s.ok('change', 'revert', 'spec.md');
  s.commit();
  assert.match(s.ok('change', 'impact'), /^Change D-016 is empty/);
  assert.strictEqual(s.code(), '');
});

test('BK-095 at tier M: the row and the task written in the same change need the spec and the plan approval, nothing more', () => {
  const s = approvedSession();
  s.change('D-014', 'Two filters both count.');
  s.w.edit('spec', AC, `${AC}\n${AC_NEW}`);
  s.w.edit('plan', ROW, `${ROW}\n${ROW_NEW}`);
  s.w.edit('plan', COVERS, '- covers: AC-002.1, AC-002.2, AC-002.3\n');
  s.commit();
  const impact = s.ok('change', 'impact');
  assert.match(impact, /^approve again, in this order: forgectl propose spec, then forgectl propose plan$/m);
  assert.doesNotMatch(impact, /before forgectl propose plan/);
  assert.match(s.approve('spec'), /Still locked: plan/);
  s.ok('change', 'impact');
  assert.match(s.approve('plan'), /Code is open/);
  assert.strictEqual(s.code(), '');
  assert.match(s.ok('change', 'status'), /^change D-014: closed/);
});

test('BK-095 at tier M: the approved plan put back after the spec approval does not open code', () => {
  const s = approvedSession();
  s.change('D-014', 'Two filters both count.');
  s.w.edit('spec', AC, `${AC}\n${AC_NEW}`);
  s.w.edit('plan', ROW, `${ROW}\n${ROW_NEW}`);
  s.commit();
  s.ok('change', 'impact');
  s.approve('spec');
  s.ok('change', 'revert', 'plan.md');
  s.commit();
  assert.match(s.code(), /approval of: plan/);
  s.ok('change', 'impact');
  assert.match(s.code(), /approval of: plan/);
  assert.doesNotMatch(s.ok('change', 'status'), /: closed/);
});

test('a new AC written by hand, with no /forge:change, keeps code locked until the plan covers it', () => {
  const s = approvedSession();
  s.w.edit('spec', AC, `${AC}\n${AC_NEW}`);
  s.commit();
  assert.match(s.approve('spec'), /Still locked: plan\. Next: forgectl next/);
  assert.match(s.code(), /code is locked.*approval of: plan/);
  const way = 'write the coverage row and the task of AC-002.3 in plan.md, commit it, then forgectl propose plan';
  assert.ok(s.ok('next').includes(way), s.ok('next'));
  assert.match(s.refused('propose', 'plan'), /P4.*AC-002\.3/);

  s.w.edit('plan', ROW, `${ROW}\n${ROW_NEW}`);
  s.w.edit('plan', COVERS, '- covers: AC-002.1, AC-002.2, AC-002.3\n');
  s.commit();
  assert.match(s.ok('next'), /forgectl propose plan/, 'the edited plan has a way on without /forge:change');
  assert.doesNotMatch(s.ok('next'), /\/forge:change/);
  assert.match(s.approve('plan'), /Code is open/);
  assert.strictEqual(s.code(), '');
});

test('a new AC written by hand and taken out again opens code with the spec approval; an edit with no new ID adds no gate', () => {
  const s = approvedSession();
  s.w.edit('spec', 'then the answer is 404.', 'then the answer is 204.');
  s.commit();
  assert.match(s.approve('spec'), /Code is open/, 'no new ID');
  s.w.edit('spec', AC, `${AC}\n${AC_NEW}`);
  s.commit();
  assert.match(s.approve('spec'), /Still locked: plan/);
  s.w.edit('spec', AC_NEW, '- AC-002.3 (withdrawn)');
  s.commit();
  assert.match(s.approve('spec'), /Code is open/);
  assert.strictEqual(s.code(), '');
});

test('a new AC written by hand, then a /forge:change: the ID moves to the change, and the change closes with the plan', () => {
  const s = approvedSession();
  s.w.edit('spec', AC, `${AC}\n${AC_NEW}`);
  s.commit();
  assert.match(s.approve('spec'), /Still locked: plan/);
  s.change('D-014', 'Two filters both count.');
  assert.match(s.ok('change', 'impact'), /then forgectl propose plan$|propose plan$/m);
  s.w.edit('plan', ROW, `${ROW}\n${ROW_NEW}`);
  s.w.edit('plan', COVERS, '- covers: AC-002.1, AC-002.2, AC-002.3\n');
  s.commit();
  s.ok('change', 'impact');
  assert.match(s.approve('plan'), /Code is open/);
  assert.strictEqual(s.code(), '');
  assert.match(s.ok('change', 'status'), /^change D-014: closed/);
});

test('BK-095 at tier S: the gate spec holds the plan part and refuses a new AC with no row; with the row one approval opens code', () => {
  const s = session({ tier: 'S' });
  checkers(s);
  baselineOf(s, 'spec');
  s.approve('spec');
  assert.strictEqual(s.code(), '');
  s.change('D-014', 'Zero gives zero.');
  s.w.edit('spec', '- AC-001.2 [fail]', '- AC-001.3: Given a line of 0, when the report runs, then the VAT is 0.\n- AC-001.2 [fail]');
  const impact = s.ok('change', 'impact');
  assert.match(impact, /^approve again, in this order: forgectl propose spec$/m);
  assert.match(impact, /^before forgectl propose spec: write the coverage row and the task of AC-001\.3 in spec\.md, run forgectl change impact again$/m);
  assert.match(s.refused('propose', 'spec'), /P06: lint failed: .*P4/);
  assert.notStrictEqual(s.code(), '');
  s.w.edit('spec', '| AC-001.1..2 | unit | |', '| AC-001.1..3 | unit | |');
  assert.doesNotMatch(s.ok('change', 'impact'), /needed for/);
  assert.match(s.approve('spec'), /Code is open/);
  assert.strictEqual(s.code(), '');
  assert.match(s.ok('change', 'status'), /^change D-014: closed/);
});

test('BK-095: a new AB or S with no row adds gate plan; before the first plan approval a change adds no gate', () => {
  const world = (gates) => {
    const w = makeWorld();
    cleanups.push(() => w.repo.cleanup());
    for (const gate of gates) w.approve(gate, gate, gate === 'plan' ? w.rel('plan') + '#contract' : undefined);
    w.write('decisions', w.read('decisions') + '- D-014 scope decided 2026-12-07 change\n  Q: What changes? A: More.\n  picked: free; basis: none; check: n/a; carrier: R-001\n');
    changeimpact.open(w.ctx, 'D-014');
    return w;
  };
  const ab = world(['spec', 'design', 'plan']);
  ab.edit('spec', 'n/a: replay', '| AB-002 | replay | insider | An accountant sends it twice. | BR-001 | AC-001.2 |\nn/a: replay');
  let got = changeimpact.assess(ab.ctx).impact;
  assert.deepStrictEqual([got.uncovered, got.gates], [['AB-002'], ['spec', 'plan']]);
  const sig = world(['spec', 'design', 'plan']);
  sig.edit('design', '| S-001 | metric', '| S-002 | metric | export.size | - | R-001 | no | no |\n| S-001 | metric');
  got = changeimpact.assess(sig.ctx).impact;
  assert.deepStrictEqual([got.uncovered, got.gates], [['S-002'], ['design', 'plan']]);
  const early = world(['spec', 'design']);
  early.edit('spec', AC, `${AC}\n${AC_NEW}`);
  got = changeimpact.assess(early.ctx).impact;
  assert.deepStrictEqual([got.uncovered, got.gates], [['AC-002.3'], ['spec']]);
  early.approve('spec', 'spec');
  assert.strictEqual(changeimpact.status(early.ctx).closedNow, true, 'the first plan approval checks the row');
});

test('the lock and the fold: a new ID with no row holds gate plan until a plan proposed after it is approved', () => {
  const H = { spec: { a: 'sha256:1' }, design: { b: 'sha256:2' }, plan: { c: 'sha256:3' } };
  const ev = (seq, type, data) => ({ v: 1, seq, t: '2026-12-07T10:00:00Z', type, by: 'cli', data });
  const first = [ev(1, 'feature.armed', { feature: 'f', branch: 'b', kind: 'feature', tier: 'M' })];
  Object.keys(H).forEach((gate, i) => first.push(ev(i + 2, 'gate.approved', { gate, hashes: H[gate] })));
  first.push(ev(5, 'change.requested', { id: 'D-014', text: 'x' }));
  const fold = (...events) => control.fold(first.concat(events), 0, null, (event) => event);
  const why = (c) => {
    const lock = state.lock(c, H);
    return [lock.code, lock.why, lock.gate];
  };
  const OPEN = ['open', 'approved', null];
  const HELD = ['locked', 'uncovered', 'plan'];
  const assessed = (seq, ids) => ev(seq, 'change.assessed', Object.assign({ id: 'D-014' }, ids ? { uncovered: ids } : {}));
  assert.deepStrictEqual(why(fold()), OPEN);
  assert.deepStrictEqual(why(fold(assessed(6))), OPEN);
  const held = fold(assessed(6, ['AC-001.9']));
  assert.deepStrictEqual(why(held), HELD);
  assert.deepStrictEqual(state.uncoveredIds(held, 'plan'), ['AC-001.9']);
  assert.strictEqual(state.compute(held, { hashes: H, tree: null }).next.who, 'claude');
  assert.deepStrictEqual(why(fold(assessed(6, ['AC-001.9']), assessed(7))), OPEN, 'the ID is gone');
  assert.deepStrictEqual(why(fold(assessed(6, ['AC-001.9']), ev(7, 'change.closed', { id: 'D-014' }))), OPEN);
  const proposed = [assessed(6, ['AC-001.9']), ev(7, 'gate.proposed', { gate: 'plan', hashes: H.plan })];
  const approved = (seq) => ev(seq, 'gate.approved', { gate: 'plan', hashes: H.plan });
  assert.deepStrictEqual(why(fold(...proposed, approved(8))), OPEN);
  assert.deepStrictEqual(why(fold(...proposed, assessed(8, ['AC-001.9']), approved(9))), OPEN, 'a second impact run of the same ID does not trap it');
  assert.deepStrictEqual(why(fold(...proposed, assessed(8, ['AC-001.9', 'AC-002.9']), approved(9))), HELD, 'the proposal is older than the new ID');
});

test('BK-095: a new FL in the ui folder with no row adds gate plan; a ui edit without a new FL adds none', () => {
  const { approveFixture } = helper;
  const flows = '# Flows\n\n## FL-001 Export a month\n\nThe accountant picks a month.\n';
  const ui = 'docs/inv-export/ui/flows.md';
  const w = makeWorld({ files: { [ui]: flows } });
  cleanups.push(() => w.repo.cleanup());
  w.edit('plan', '| S-001 | e2e | |', '| S-001, FL-001 | e2e | |');
  w.ctx.fixture = { ui: true };
  w.approve('spec', 'spec');
  approveFixture(w.ctx, 'ui-kit', ['docs/domain.md']);
  approveFixture(w.ctx, 'ui-flows', ['docs/inv-export/ui/']);
  w.ctx.reload();
  w.approve('design', 'design');
  w.approve('plan', 'plan', w.rel('plan') + '#contract');
  assert.strictEqual(state.lock(w.ctx.feature.control, w.ctx.live.hashes()).code, 'open');
  w.write('decisions', w.read('decisions') + '- D-014 scope decided 2026-12-07 change\n  Q: What changes? A: More.\n  picked: free; basis: none; check: n/a; carrier: R-001\n');
  changeimpact.open(w.ctx, 'D-014');
  w.repo.write(ui, flows.replace('picks a month', 'picks one month'));
  let got = changeimpact.assess(w.ctx).impact;
  assert.deepStrictEqual([got.added, got.uncovered, got.gates], [[], [], ['ui-flows']]);
  w.repo.write(ui, flows + '\n## FL-002 Export a customer\n');
  got = changeimpact.assess(w.ctx).impact;
  assert.deepStrictEqual([got.added, got.uncovered, got.gates], [['FL-002'], ['FL-002'], ['ui-flows', 'plan']]);
  approveFixture(w.ctx, 'ui-flows', ['docs/inv-export/ui/']);
  w.ctx.reload();
  const lock = state.lock(w.ctx.feature.control, w.ctx.live.hashes());
  assert.deepStrictEqual([lock.code, lock.why, lock.gate], ['locked', 'uncovered', 'plan']);
});
