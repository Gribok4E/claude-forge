'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCtx } = require('../scripts/lib/ctx');
const paths = require('../scripts/lib/paths');
const hash = require('../scripts/lib/hash');
const { makeRepo } = require('./helpers/repo');
const helper = require('./helpers/store');

helper.isolateGit();
const repos = [];
const newRepo = (options) => {
  const repo = makeRepo(Object.assign({ files: { 'src/a.cs': 'a\n' }, branch: 'feature/inv-export' }, options));
  repos.push(repo);
  return repo;
};
test.after(() => { for (const repo of repos) repo.cleanup(); });

function collector() {
  const lines = [];
  return { lines, stream: { write(text) { lines.push(text); return true; } } };
}

test('outside a repository: no repo, no feature, state "none", the personal folder from FORGE_HOME', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge ctx ')));
  try {
    const ctx = createCtx({ cwd: dir, env: { FORGE_HOME: path.join(dir, 'home') }, stream: collector().stream });
    assert.strictEqual(ctx.origin, 'cli');
    assert.strictEqual(ctx.cwd, dir);
    assert.strictEqual(ctx.repo, null);
    assert.strictEqual(ctx.branch, null);
    assert.strictEqual(ctx.controlRoot, null);
    assert.strictEqual(ctx.tempRoot, null);
    assert.strictEqual(ctx.feature, null);
    assert.strictEqual(ctx.sessionId, null);
    assert.strictEqual(ctx.personal, path.join(dir, 'home'));
    assert.strictEqual(ctx.personalDir, ctx.personal);
    assert.deepStrictEqual(ctx.lookup.armed, false);
    assert.deepStrictEqual(ctx.alive, { fresh: false, ageMs: null, info: null });
    assert.deepStrictEqual(ctx.config, { v: 1, selfApprove: false, roles: {}, answers: {}, jit: false, maxParallel: 4, models: {}, personalChecks: [] });
    assert.deepStrictEqual(ctx.check, []);
    assert.strictEqual(ctx.state().phase, 'none');
    assert.deepStrictEqual(ctx.live.hashes(), {});
    assert.strictEqual(ctx.live.tree(), null);
    assert.throws(() => ctx.append('note.added', { text: 'x' }), { code: 'ENOFEATURE' });
    assert.ok(ctx.now() instanceof Date);
    assert.strictEqual(fs.existsSync(path.join(dir, 'home')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('in a repository without a feature: repo, branch, control root, temp root; nothing is written', () => {
  const repo = newRepo();
  const ctx = helper.ctxFor(repo, { cwd: path.join(repo.top, 'src'), origin: 'cli' });
  assert.strictEqual(ctx.repo.top, repo.top);
  assert.strictEqual(ctx.cwd, path.join(repo.top, 'src'));
  assert.strictEqual(ctx.branch, 'feature/inv-export');
  assert.strictEqual(ctx.controlRoot, path.join(repo.top, '.git', 'forge'));
  assert.strictEqual(ctx.tempRoot, path.join(os.tmpdir(), 'forge-' + paths.repoHash(ctx.repo)));
  assert.strictEqual(ctx.sessionId, helper.SESSION);
  assert.strictEqual(ctx.feature, null);
  assert.strictEqual(ctx.alive.fresh, false);
  assert.strictEqual(fs.existsSync(ctx.controlRoot), false);
  helper.touchAlive(repo, { permission_mode: 'plan' });
  ctx.reload();
  assert.strictEqual(ctx.alive.fresh, true);
  assert.strictEqual(ctx.alive.info.permission_mode, 'plan');
});

test('pluginRoot and version: the folder above scripts; 0.0.0 without plugin.json; read from plugin.json', () => {
  const repo = newRepo();
  const ctx = helper.ctxFor(repo);
  assert.strictEqual(ctx.pluginRoot, path.resolve(__dirname, '..'));
  assert.match(ctx.version, /^\d+\.\d+\.\d+/);
  const fake = path.join(repo.root, 'plugin with space');
  fs.mkdirSync(path.join(fake, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(fake, '.claude-plugin', 'plugin.json'), '\uFEFF{ "name": "forge", "version": "1.2.3" }');
  assert.strictEqual(helper.ctxFor(repo, { pluginRoot: fake }).version, '1.2.3');
  assert.strictEqual(helper.ctxFor(repo, { pluginRoot: path.join(repo.root, 'none') }).version, '0.0.0');
});

test('with a feature: the feature object, its paths and the control record', () => {
  const repo = newRepo();
  const ctx = helper.armFixture(repo, { feature: 'inv-export' });
  assert.strictEqual(ctx.feature.name, 'inv-export');
  assert.strictEqual(ctx.feature.dir, path.join(ctx.controlRoot, 'inv-export'));
  assert.strictEqual(ctx.feature.docsRel, 'docs/inv-export');
  assert.strictEqual(ctx.feature.docsAbs, path.join(repo.top, 'docs', 'inv-export'));
  assert.deepStrictEqual(ctx.feature.paths, paths.featurePaths(ctx.controlRoot, 'inv-export'));
  assert.strictEqual(ctx.feature.control.state, 'armed');
  assert.strictEqual(ctx.lookup.armed, true);
  assert.strictEqual(ctx.alive.fresh, true);
  const second = helper.ctxFor(repo, { cwd: path.join(repo.top, 'src') });
  assert.strictEqual(second.feature.name, 'inv-export');
  assert.deepStrictEqual(second.feature.control, ctx.feature.control);
});

test('state() and live.hashes() are computed once per ctx and again after an append', () => {
  const repo = newRepo();
  const ctx = helper.armFixture(repo, { feature: 'inv-export' });
  repo.write('docs/inv-export/spec.md', '# Spec\n');
  const first = ctx.state();
  assert.strictEqual(first.phase, 'discover');
  assert.strictEqual(ctx.state(), first);
  const result = ctx.append('gate.proposed', { gate: 'spec', hashes: { 'docs/inv-export/spec.md': hash.docHash('# Spec\n') }, tree: null });
  assert.deepStrictEqual(Object.keys(result), ['seq']);
  assert.strictEqual(result.seq, ctx.feature.control.ledger.seq);
  assert.notStrictEqual(ctx.state(), first);
  assert.strictEqual(ctx.state().awaited, 'spec');
  assert.deepStrictEqual(ctx.live.hashes(), { spec: { 'docs/inv-export/spec.md': hash.docHash('# Spec\n') } });
  const memo = ctx.live.hashes();
  repo.write('docs/inv-export/spec.md', '# Spec changed\n');
  assert.strictEqual(ctx.live.hashes(), memo);
  ctx.reload();
  assert.strictEqual(ctx.state().awaited, null);
  assert.strictEqual(ctx.state().lock.why, 'redo');
});

test('live.tree() is lazy, excludes the docs folder, and changedSince names the files', () => {
  const repo = newRepo();
  const ctx = helper.armFixture(repo, { feature: 'inv-export' });
  const first = ctx.live.tree();
  assert.match(first, /^[0-9a-f]{40}$/);
  repo.write('docs/inv-export/spec.md', '# Spec\n');
  repo.write('src/a.cs', 'changed\n');
  assert.strictEqual(ctx.live.tree(), first);
  ctx.reload();
  assert.notStrictEqual(ctx.live.tree(), first);
  assert.deepStrictEqual(ctx.live.changedSince(first), { count: 1, names: ['src/a.cs'] });
});

test('out: at most maxLines lines, lines over 240 characters are cut, the rest goes to the log file of the feature', () => {
  const repo = newRepo();
  helper.armFixture(repo, { feature: 'inv-export' });
  const seen = collector();
  const ctx = helper.ctxFor(repo, { stream: seen.stream, maxLines: 5, command: 'task green', now: () => new Date('2026-12-07T10:02:11.431Z') });
  ctx.out.line('x'.repeat(300));
  ctx.out.lines(['two', 'three\nfour']);
  for (let i = 0; i < 10; i += 1) ctx.out.line('more ' + i);
  const result = ctx.out.finish();
  assert.strictEqual(result.printed, 5);
  assert.strictEqual(seen.lines.length, 5);
  assert.strictEqual(seen.lines[0], 'x'.repeat(237) + '...\n');
  assert.deepStrictEqual(seen.lines.slice(1, 4), ['two\n', 'three\n', 'four\n']);
  const log = path.join(ctx.feature.paths.logs, '20261207T100211Z-task-green.log');
  assert.ok(seen.lines[4].includes(log));
  assert.strictEqual(fs.readFileSync(log, 'utf8').split('\n').length, 15);
});

test('out: without a feature the log goes to the temp folder, and no file is made when nothing is printed', () => {
  const repo = newRepo();
  const ctx = helper.ctxFor(repo, { command: 'status', maxLines: 2 });
  ctx.out.finish();
  assert.strictEqual(fs.existsSync(path.join(ctx.tempRoot, 'logs')), false);
  assert.strictEqual(fs.existsSync(ctx.controlRoot), false);
});

test('a damaged registry does not throw: the checkout counts as armed with no feature', () => {
  const repo = newRepo();
  fs.mkdirSync(path.join(repo.top, '.git', 'forge'), { recursive: true });
  fs.writeFileSync(path.join(repo.top, '.git', 'forge', 'registry.json'), '{ "v": 1, "branches": ');
  const ctx = helper.ctxFor(repo);
  assert.strictEqual(ctx.lookup.armed, true);
  assert.strictEqual(ctx.lookup.feature, null);
  assert.match(ctx.lookup.error, /registry\.json/);
  assert.strictEqual(ctx.feature, null);
  assert.strictEqual(ctx.branch, 'feature/inv-export');
});

test('a broken config.json gives the defaults and configError', () => {
  const repo = newRepo();
  const env = helper.envFor(repo);
  fs.mkdirSync(env.FORGE_HOME, { recursive: true });
  fs.writeFileSync(path.join(env.FORGE_HOME, 'config.json'), '{ "selfApprove": tr');
  const ctx = helper.ctxFor(repo, { env });
  assert.strictEqual(ctx.config.selfApprove, false);
  assert.match(ctx.configError, /config\.json/);
});

test('only the named environment variables are read', () => {
  const repo = newRepo();
  const read = [];
  const env = new Proxy({ FORGE_HOME: path.join(repo.root, 'fh') }, { get(target, key) { read.push(String(key)); return target[key]; } });
  createCtx({ cwd: repo.top, env, stream: collector().stream });
  const allowed = ['FORGE_HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_SESSION_ID'];
  assert.deepStrictEqual(read.filter((key) => !allowed.includes(key)), []);
});

test('ctx.env is the env object; gate and gateArgs start empty; the sessionId option wins over the environment', () => {
  const repo = newRepo();
  const env = { FORGE_HOME: path.join(repo.root, 'fh'), CLAUDE_CODE_SESSION_ID: 'env-session', FORGE_BG_JOB: 'job-1' };
  const plain = createCtx({ cwd: repo.top, env, stream: collector().stream });
  assert.strictEqual(plain.env, env);
  assert.strictEqual(plain.gate, null);
  assert.deepStrictEqual(plain.gateArgs, []);
  assert.strictEqual(plain.sessionId, 'env-session');
  assert.strictEqual(createCtx({ cwd: repo.top, env, sessionId: 'flag-session', stream: collector().stream }).sessionId, 'flag-session');
  assert.strictEqual(createCtx({ cwd: repo.top, env, sessionId: '', stream: collector().stream }).sessionId, 'env-session');
  assert.strictEqual(createCtx({ cwd: repo.top, env: { FORGE_HOME: env.FORGE_HOME }, stream: collector().stream }).sessionId, null);
  const other = createCtx({ cwd: repo.top, env, stream: collector().stream });
  other.gateArgs.push('x');
  assert.deepStrictEqual(plain.gateArgs, [], 'each ctx has its own list');
  assert.strictEqual(createCtx({ cwd: repo.top, stream: collector().stream }).env, process.env);
});

test('out.long and out.longLines print a line over 240 characters whole and count for the line limit', () => {
  const repo = newRepo();
  const seen = collector();
  const ctx = helper.ctxFor(repo, { stream: seen.stream, maxLines: 4 });
  ctx.out.long('y'.repeat(300));
  ctx.out.longLines(['z'.repeat(250) + '\nsecond', 'third', 'fourth', 'fifth']);
  ctx.out.line('x'.repeat(300));
  const result = ctx.out.finish();
  assert.deepStrictEqual(seen.lines.slice(0, 3), ['y'.repeat(300) + '\n', 'z'.repeat(250) + '\n', 'second\n']);
  assert.strictEqual(result.printed, 4);
  assert.strictEqual(result.total, 7);
});
