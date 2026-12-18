'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const gitdir = require('../../scripts/lib/gitdir');
const alive = require('../../scripts/lib/alive');
const live = require('../../scripts/lib/live');
const store = require('../../scripts/lib/store');
const { createCtx } = require('../../scripts/lib/ctx');

const SESSION = 'test-session-0001';
const sink = { write() { return true; } };

/** Make git child processes of this test process ignore the git config of the user and of the system. */
function isolateGit() {
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_TERMINAL_PROMPT = '0';
}

function topOf(repo) {
  return typeof repo === 'string' ? repo : repo.top;
}

function rootOf(repo) {
  return repo && typeof repo.root === 'string' ? repo.root : path.dirname(topOf(repo));
}

/** Environment for a test ctx: the personal folder lives next to the temp repo. */
function envFor(repo, extra) {
  return Object.assign({ FORGE_HOME: path.join(rootOf(repo), 'forge-home'), CLAUDE_CODE_SESSION_ID: SESSION }, extra);
}

let sandboxConfig = null;

/** A Claude config folder whose settings.json has the sandbox block that protects every folder; one per test process. */
function sandboxOnConfig() {
  if (sandboxConfig) return sandboxConfig;
  sandboxConfig = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-sandbox-on-'));
  const settings = { sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, filesystem: { denyWrite: [path.parse(sandboxConfig).root] } } };
  fs.writeFileSync(path.join(sandboxConfig, 'settings.json'), JSON.stringify(settings));
  process.on('exit', () => fs.rmSync(sandboxConfig, { recursive: true, force: true }));
  return sandboxConfig;
}

/**
 * A ctx with origin 'test' for a temp repo of makeRepo (or a path). options go to createCtx. Without options.env the sandbox counts as on.
 * <remarks>Windows has no sandbox. There a ctx whose config folder is sandboxOnConfig() gets the platform "linux", so that the sandbox can count as on.</remarks>
 */
function ctxFor(repo, options) {
  const opts = Object.assign({ cwd: topOf(repo), origin: 'test', command: 'test', stream: sink }, options);
  opts.env = opts.env || envFor(repo, { CLAUDE_CONFIG_DIR: sandboxOnConfig() });
  if (process.platform === 'win32' && !opts.platform && sandboxConfig && opts.env.CLAUDE_CONFIG_DIR === sandboxConfig) opts.platform = 'linux';
  return createCtx(opts);
}

/** Write a fresh liveness file for the repo, as a hook does. */
function touchAlive(repo, info) {
  const found = gitdir.findRepo(topOf(repo));
  if (!found) throw new Error('touchAlive: not a git repository');
  alive.touch(gitdir.controlRoot(found), Object.assign({ event: 'PreToolUse', session: SESSION, permission_mode: 'default', forge: '0.0.0' }, info));
  return path.join(gitdir.controlRoot(found), 'alive');
}

/** Arm a feature on the current branch of a temp repo and return its ctx. options: { feature, tier, depth, ui, kind, branch, docsPath }. */
function armFixture(repo, options) {
  const opts = Object.assign({ feature: 'feat', tier: 'M', depth: 'standard', kind: 'feature' }, options);
  const ctx = ctxFor(repo, opts.ctx);
  const docsPath = opts.docsPath || 'docs/' + opts.feature;
  fs.mkdirSync(path.join(ctx.repo.top, ...docsPath.split('/')), { recursive: true });
  store.arm(ctx, {
    feature: opts.feature, branch: opts.branch || ctx.branch, kind: opts.kind, program: null, tier: opts.tier, depth: opts.depth,
    repoType: 'existing', docsPath, domainPath: 'docs/domain.md', base: { ref: null, sha: live.head(ctx.repo) },
    dirtyAtIntake: [], idea: 'fixture feature', ticket: null, extra: {},
  });
  ctx.fixture = { ui: opts.ui };
  touchAlive(repo);
  ctx.reload();
  return ctx;
}

function liveHashes(ctx, hashes) {
  if (!Array.isArray(hashes)) return hashes || {};
  const out = {};
  for (const key of hashes) out[key] = live.hashKey(ctx.repo.top, key);
  return out;
}

/** Propose and approve a gate as a typed command does. hashes: { key: hash } or a list of keys hashed from the files now. */
function approveFixture(ctx, gate, hashes, extra) {
  const data = Object.assign({ gate, hashes: liveHashes(ctx, hashes), tree: null }, extra);
  if (gate === 'spec' && data.ui === undefined && ctx.fixture && ctx.fixture.ui !== undefined) data.ui = ctx.fixture.ui;
  store.append(ctx, 'gate.proposed', { gate, hashes: data.hashes, tree: data.tree });
  return { seq: store.append(ctx, 'gate.approved', Object.assign({ lintSet: '1' }, data)).seq };
}

/** Record a decision as /forge:approve D-nnn <id> does, with the text the row has now. */
function recordDecision(ctx, id) {
  const decisions = require('../../scripts/lib/decisions');
  const row = decisions.find(ctx, id);
  if (!row) throw new Error(`recordDecision: ${id} is in no decisions log`);
  return store.append(ctx, decisions.EVENT, { id, hash: decisions.hashOf(row) }).seq;
}

module.exports = { armFixture, approveFixture, recordDecision, touchAlive, ctxFor, envFor, isolateGit, sandboxOnConfig, SESSION };
