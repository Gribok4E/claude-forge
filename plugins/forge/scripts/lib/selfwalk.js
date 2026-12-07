'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { git } = require('./git');
const live = require('./live');
const store = require('./store');
const { createCtx } = require('./ctx');

const FEATURE = 'selftest';
const BRANCH = 'forge-selftest';
const DOC = 'docs/' + FEATURE + '/spec.md';
const SESSION = 'forge-selftest-session';
const sink = { write() { return true; } };

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function gitEnv() {
  return { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
}

/** Make an empty git repository on the branch forge-selftest inside workDir: returns its real path. */
function makeRepo(workDir, name) {
  const top = path.join(workDir, name || 'repo');
  fs.mkdirSync(top, { recursive: true });
  for (const args of [['init', '-q'], ['symbolic-ref', 'HEAD', 'refs/heads/' + BRANCH]]) {
    const r = git(top, args, { env: gitEnv(), timeoutMs: 20000 });
    if (r.code !== 0) throw fail('EGIT', `git ${args[0]} failed in the temp folder: ${r.stderr.trim()}`);
  }
  return fs.realpathSync(top);
}

/** A ctx for a walk repo. The personal folder is a folder inside workDir, never the real one. */
function ctxOf(workDir, top, origin) {
  return createCtx({
    cwd: top, origin: origin || 'test', command: 'selftest', stream: sink,
    env: { FORGE_HOME: path.join(workDir, 'forge-home'), CLAUDE_CODE_SESSION_ID: SESSION },
  });
}

/** Arm the tier S feature "selftest" in a walk repo: returns the ctx. The code lock is closed after it. */
function armRepo(workDir, top) {
  const ctx = ctxOf(workDir, top);
  fs.mkdirSync(path.join(top, 'docs', FEATURE), { recursive: true });
  store.arm(ctx, {
    feature: FEATURE, branch: BRANCH, kind: 'feature', program: null, tier: 'S', depth: 'standard', repoType: 'existing',
    docsPath: 'docs/' + FEATURE, domainPath: 'docs/domain.md', base: { ref: null, sha: null }, dirtyAtIntake: [],
    idea: 'forge selftest', ticket: null, extra: {},
  });
  ctx.reload();
  return ctx;
}

function lockOf(ctx) {
  ctx.reload();
  return store.lockState(ctx);
}

function expectLock(ctx, code, why) {
  const lock = lockOf(ctx);
  if (lock.code !== code || (why && lock.why !== why)) {
    throw fail('EWALK', `the code lock is "${lock.code}" (${lock.why}), expected "${code}"${why ? ` (${why})` : ''}`);
  }
  return `lock ${lock.code} (${lock.why})`;
}

function writeDoc(top, text) {
  fs.writeFileSync(path.join(top, ...DOC.split('/')), text);
}

function stepList(workDir, box) {
  return [
    ['temp repo', () => {
      box.top = makeRepo(workDir, 'walk');
      return 'git repository made';
    }],
    ['arm', () => {
      box.ctx = armRepo(workDir, box.top);
      if (!box.ctx.feature || box.ctx.lookup.armed !== true) throw fail('EWALK', 'the checkout is not armed after store.arm');
      return expectLock(box.ctx, 'locked');
    }],
    ['proposal', () => {
      writeDoc(box.top, '# Spec\n\nThe first text.\n');
      box.hashes = { [DOC]: live.hashKey(box.top, DOC) };
      store.append(box.ctx, 'gate.proposed', { gate: 'spec', hashes: box.hashes, tree: null });
      box.ctx.reload();
      const awaited = store.computed(box.ctx).awaited;
      if (awaited !== 'spec') throw fail('EWALK', `the awaited gate is "${awaited}", expected "spec"`);
      return expectLock(box.ctx, 'locked', 'proposed');
    }],
    ['approval needs a typed command', () => {
      const cli = ctxOf(workDir, box.top, 'cli');
      try {
        store.append(cli, 'gate.approved', { gate: 'spec', hashes: box.hashes, tree: null, lintSet: '1', ui: false });
      } catch (err) {
        if (err.code === 'ETYPED') return expectLock(box.ctx, 'locked');
        throw err;
      }
      throw fail('EWALK', 'an approval with origin "cli" was accepted');
    }],
    ['typed approval', () => {
      store.append(box.ctx, 'gate.approved', { gate: 'spec', hashes: box.hashes, tree: null, lintSet: '1', ui: false });
      return expectLock(box.ctx, 'open', 'approved');
    }],
    ['edit of the approved document', () => {
      writeDoc(box.top, '# Spec\n\nThe text was changed after the approval.\n');
      const text = expectLock(box.ctx, 'locked', 'stale');
      const lock = lockOf(box.ctx);
      if (lock.gate !== 'spec') throw fail('EWALK', `the stale gate is "${lock.gate}", expected "spec"`);
      return text + ', gate spec stale';
    }],
    ['pause', () => {
      store.setState(box.ctx, 'paused');
      return expectLock(box.ctx, 'free', 'paused');
    }],
  ];
}

/** The model-free walk of the store in workDir: { ok, steps: [{ name, ok, detail }], top }. Never throws. */
function walk(workDir) {
  const box = { top: null, ctx: null, hashes: null };
  const steps = [];
  for (const [name, fn] of stepList(workDir, box)) {
    try {
      steps.push({ name, ok: true, detail: fn() });
    } catch (err) {
      steps.push({ name, ok: false, detail: err && err.message ? err.message : String(err) });
      break;
    }
  }
  return { ok: steps.every((step) => step.ok), steps, top: box.top };
}

module.exports = { walk, makeRepo, armRepo, ctxOf, FEATURE, BRANCH, DOC };
