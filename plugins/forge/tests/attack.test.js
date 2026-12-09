'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const helper = require('./helpers/store');
const attack = require('../scripts/lib/attack');
const approved = require('../scripts/lib/approved');
const store = require('../scripts/lib/store');

const FIX = path.join(__dirname, 'fixtures', '09b');
const PLAN = fs.readFileSync(path.join(FIX, 'rules-plan.md'), 'utf8');

helper.isolateGit();

function put(base, rel, text) {
  const file = path.join(base, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function armed(t, options) {
  const repo = makeRepo({ files: { 'README.md': 'x\n' } });
  t.after(() => repo.cleanup());
  return { repo, ctx: helper.armFixture(repo, options) };
}

function approvePlan(ctx, text) {
  const rel = ctx.feature.docsRel + '/plan.md';
  put(approved.dir(ctx, 'plan'), rel, text);
  helper.approveFixture(ctx, 'plan', { [rel]: require('../scripts/lib/hash').docHash(text) });
  ctx.reload();
}

test('writeLimit: another agent type has no limit from this area', () => {
  assert.strictEqual(attack.writeLimit('forge:builder', null), null);
  assert.strictEqual(attack.writeLimit('general-purpose', null), null);
  assert.strictEqual(attack.writeLimit(undefined, null), null);
});

test('writeLimit: without a feature both roles write nothing', () => {
  assert.deepStrictEqual(attack.writeLimit('forge:attacker', null), { allow: [] });
  assert.deepStrictEqual(attack.writeLimit('forge:saboteur', {}), { allow: [] });
});

test('writeLimit: the attacker writes nothing before the plan gate, then only the attack folder', (t) => {
  const { ctx } = armed(t);
  assert.deepStrictEqual(attack.writeLimit('forge:attacker', ctx), { allow: [] });
  assert.strictEqual(attack.denyText('forge:attacker', ctx), 'forge: the attacker writes no file before the plan is approved. Return the rows and findings as text.');
  put(ctx.feature.docsAbs, 'plan.md', PLAN);
  assert.deepStrictEqual(attack.writeLimit('forge:attacker', ctx), { allow: [] }, 'a working plan that is not approved gives nothing');
  approvePlan(ctx, PLAN);
  assert.deepStrictEqual(attack.writeLimit('forge:attacker', ctx), { allow: [path.join(ctx.repo.top, 'tests', 'attack')] });
  assert.strictEqual(attack.attackFolder(ctx), 'tests/attack');
  assert.strictEqual(attack.denyText('forge:attacker', ctx), 'forge: the attacker writes only in tests/attack/. Report the finding as text instead.');
});

test('writeLimit: an attack folder outside the repo, or no line, gives nothing', (t) => {
  const { ctx } = armed(t);
  approvePlan(ctx, PLAN.replace('attack-tests: tests/attack', 'attack-tests: ../other'));
  assert.deepStrictEqual(attack.writeLimit('forge:attacker', ctx), { allow: [] });
  approvePlan(ctx, PLAN.replace('attack-tests: tests/attack\n', ''));
  assert.deepStrictEqual(attack.writeLimit('forge:attacker', ctx), { allow: [] });
});

test('writeLimit: the saboteur writes only the fault file', (t) => {
  const { ctx } = armed(t);
  assert.deepStrictEqual(attack.writeLimit('forge:saboteur', ctx), { allow: [path.join(ctx.feature.docsAbs, '.forge-in', 'faults.json')] });
  assert.strictEqual(attack.denyText('forge:saboteur', ctx), 'forge: the saboteur writes only docs/feat/.forge-in/faults.json. It never edits code.');
  assert.strictEqual(attack.denyText('forge:builder', ctx), null);
});

test('the limit works inside the role module of the gate hook', (t) => {
  const { ctx } = armed(t);
  approvePlan(ctx, PLAN);
  const roles = require('../scripts/lib/roles');
  const view = { top: ctx.repo.top, docsRel: ctx.feature.docsRel, control: ctx.feature.control };
  const info = { ctx, target: path.join(ctx.repo.top, 'src', 'a.js'), agentType: 'forge:attacker' };
  const limit = roles.writeLimit('attacker', view, info);
  assert.strictEqual(limit.allow.length, 1);
  assert.ok(limit.allow[0].replace(/\\/g, '/').endsWith('/tests/attack'));
});

test('the module has no shell check: the shell hook denies every command of the two roles by itself', () => {
  assert.strictEqual(attack.checkCommand, undefined);
});

test('isLocalHost: loopback and single-label names only', () => {
  for (const host of ['localhost', 'LOCALHOST', '127.0.0.1', '127.8.9.10', '::1', '[::1]', 'api', 'db-1', 'sql_server']) {
    assert.strictEqual(attack.isLocalHost(host), true, host);
  }
  for (const host of ['example.com', 'localhost.example.com', '10.0.0.5', '192.168.1.4', '8.8.8.8', '0.0.0.0', '128.0.0.1', '2130706433', '0x7f000001',
    '::2', 'fe80::1', '', ' ', 'a b', 'user@localhost', 'api/x', '-api', null, undefined, 7]) {
    assert.strictEqual(attack.isLocalHost(host), false, String(host));
  }
});

test('isLocalUrl reads the host of a base URL', () => {
  assert.strictEqual(attack.isLocalUrl('http://localhost:5000/api'), true);
  assert.strictEqual(attack.isLocalUrl('https://127.0.0.1:8443'), true);
  assert.strictEqual(attack.isLocalUrl('http://[::1]:3000'), true);
  assert.strictEqual(attack.isLocalUrl('http://api:8080'), true);
  assert.strictEqual(attack.isLocalUrl('https://staging.example.com'), false);
  assert.strictEqual(attack.isLocalUrl('http://localhost@evil.example.com/'), false);
  assert.strictEqual(attack.isLocalUrl('not a url'), false);
});

test('checkInternalNetwork: ok only for the answer "true"', () => {
  const calls = [];
  const run = (out) => (cmd, args) => {
    calls.push([cmd, ...args]);
    return out;
  };
  assert.deepStrictEqual(attack.checkInternalNetwork('attack', { run: run({ code: 0, stdout: 'true\n', stderr: '' }) }), { ok: true, internal: true });
  assert.deepStrictEqual(calls[0], ['docker', 'network', 'inspect', 'attack', '--format', '{{.Internal}}']);
  assert.deepStrictEqual(attack.checkInternalNetwork('attack', { run: run({ code: 0, stdout: 'false\n', stderr: '' }) }), { ok: false, internal: false });
  const missing = attack.checkInternalNetwork('attack', { run: run({ code: 1, stdout: '', stderr: 'Error: No such network: attack\nmore' }) });
  assert.deepStrictEqual(missing, { ok: false, internal: false, error: 'Error: No such network: attack' });
  const thrown = attack.checkInternalNetwork('attack', { run: () => { throw new Error('spawn docker ENOENT'); } });
  assert.strictEqual(thrown.ok, false);
  const before = calls.length;
  assert.strictEqual(attack.checkInternalNetwork('a; rm -rf x', { run: run({ code: 0, stdout: 'true' }) }).ok, false);
  assert.strictEqual(attack.checkInternalNetwork('--help', { run: run({ code: 0, stdout: 'true' }) }).ok, false);
  assert.strictEqual(calls.length, before, 'a bad name starts no process');
});

test('subagentRules: a text for the two roles, null for the others', () => {
  assert.match(attack.subagentRules('forge:attacker'), /break business rules, not style/);
  assert.match(attack.subagentRules('forge:saboteur'), /saboteur|fault/i);
  assert.strictEqual(attack.subagentRules('forge:builder'), null);
  assert.match(attack.subagentRules('forge:attacker', path.join(__dirname, 'no-such-root')), /^You are the attacker\./);
  assert.ok(attack.TEXTS.attacker.split(/\s+/).length <= 80);
  assert.ok(attack.TEXTS.saboteur.split(/\s+/).length <= 80);
});

test('recordPass appends attack.passed and checks the numbers', (t) => {
  const { ctx } = armed(t);
  attack.recordPass(ctx, { phase: 'finish', round: 1, proposed: 6, confirmed: 1, rejected: 5 });
  const first = store.lastEvent(ctx, 'attack.passed');
  assert.deepStrictEqual([first.data.phase, first.data.round, first.data.proposed, first.data.confirmed, first.data.rejected, first.data.ok], ['finish', 1, 6, 1, 5, false]);
  assert.strictEqual(typeof first.data.tree, 'string');
  assert.strictEqual(attack.secondRoundDue(first), true);
  attack.recordPass(ctx, { phase: 'finish', round: 2, proposed: 2, confirmed: 0 });
  const second = store.lastEvent(ctx, 'attack.passed');
  assert.deepStrictEqual([second.data.rejected, second.data.ok], [2, true]);
  assert.strictEqual(attack.secondRoundDue(second), false);
  assert.throws(() => attack.recordPass(ctx, { phase: 'finish', round: 3, proposed: 0, confirmed: 0 }), { code: 'EVALUE' });
  assert.throws(() => attack.recordPass(ctx, { phase: 'party', proposed: 0, confirmed: 0 }), { code: 'EVALUE' });
  assert.throws(() => attack.recordPass(ctx, { phase: 'spec', proposed: 1, confirmed: 2 }), { code: 'EVALUE' });
  assert.throws(() => attack.recordPass(ctx, { phase: 'spec', proposed: 1.5, confirmed: 0 }), { code: 'EVALUE' });
});

test('runEnv: the attack variables come from the run file of the launcher, and only for a local stack of this checkout', (t) => {
  const launcher = require('../scripts/lib/launcher');
  const { ctx, repo } = armed(t);
  const write = (run) => put(repo.top, '.dev/run.json', typeof run === 'string' ? run : JSON.stringify(run));
  const good = { schema: 1, instance: launcher.instanceName('shop', repo.top), baseUrl: 'http://127.0.0.1:5080', database: 'shop_dev_1a2b3c4d' };
  assert.deepStrictEqual(attack.runEnv(ctx), { ok: false, env: {}, problems: ['the stack is not up: .dev/run.json is missing'] });
  write(good);
  assert.deepStrictEqual(attack.runEnv(ctx), {
    ok: true, problems: [],
    env: { ATTACK_BASE_URL: 'http://127.0.0.1:5080', ATTACK_DISPOSABLE_DB: 'shop_dev_1a2b3c4d', ATTACK_LOCAL_MODE: 'local-production', ATTACK_ROUTE_DUMP: path.join(repo.top, '.dev', 'routes.txt') },
  });
  assert.ok(!('ATTACK_DB_NAME' in attack.runEnv(ctx).env), 'the product test configuration gives the database name');
  assert.ok(PLAN.includes('route-dump: .dev/routes.txt'), 'fixture holds the route-dump line');
  approvePlan(ctx, PLAN.replace('route-dump: .dev/routes.txt', 'route-dump: out/routes.txt'));
  assert.strictEqual(attack.runEnv(ctx).env.ATTACK_ROUTE_DUMP, path.join(repo.top, 'out', 'routes.txt'));
  for (const [change, pattern] of [
    [{ baseUrl: 'https://shop.example.com' }, /host shop\.example\.com is not local/],
    [{ baseUrl: undefined }, /baseUrl is missing or not local/],
    [{ database: '' }, /names no disposable database/],
    [{ instance: 'shop-00000000' }, /instance is not made from the path of this checkout/],
  ]) {
    write(Object.assign({}, good, change));
    const out = attack.runEnv(ctx);
    assert.deepStrictEqual([out.ok, out.env], [false, {}]);
    assert.ok(out.problems.some((line) => pattern.test(line)), out.problems.join(' | '));
  }
  write('{ not json');
  assert.deepStrictEqual([attack.runEnv(ctx).ok, attack.runEnv(ctx).env], [false, {}]);
  assert.deepStrictEqual(attack.runEnv(null), { ok: false, env: {}, problems: ['no repository'] });
});
