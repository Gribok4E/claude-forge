'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('../../helpers/repo');
const { armFixture, approveFixture, ctxFor, envFor, isolateGit, touchAlive } = require('../../helpers/store');
const store = require('../../../scripts/lib/store');

const AGENT = 'agent-aa4a1923e14fea4fd';
const PLAN = [
  '# Plan',
  '',
  '## Milestones',
  '',
  '### M1 Rules',
  '',
  '## Tasks',
  '',
  '### T-001 Refund rules',
  '- milestone: M1',
  '- covers: AC-001.1',
  '- files: src/rules/**, tests/rules/**',
  '- tests: refund is rejected twice',
  '- size: M',
  '- risk: low',
  '- parallel-safe: yes',
  '',
  '### T-002 Refund client',
  '- milestone: M1',
  '- covers: AC-001.2',
  '- files: src/client/**',
  '- tests: client shows the refund',
  '- size: M',
  '- risk: low',
  '- parallel-safe: yes',
  '',
].join('\n');

function makeStream() {
  const lines = [];
  return { lines, stream: { write(text) { lines.push(...String(text).split(/\r?\n/).filter(Boolean)); return true; } } };
}

/**
 * A temp repo with an armed feature and one agent worktree that Claude Code would have made.
 * The worktree starts at the first commit; the feature branch is one commit ahead (the base).
 */
function makeWorld(t, options) {
  isolateGit();
  const opts = Object.assign({ feature: 'feat', tier: 'M', brief: true, agent: AGENT }, options);
  const repo = makeRepo({ files: { 'README.md': 'toy\n', '.gitignore': '.env\n.claude/\n', 'src/rules/a.txt': 'a\n' }, branch: 'feature/' + opts.feature });
  const old = repo.git(['rev-parse', 'HEAD']);
  repo.write('src/client/b.txt', 'b\n');
  const base = repo.commit('local work');
  const home = path.join(repo.root, 'home');
  const env = envFor(repo, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(repo.root, 'claude') });
  const main = armFixture(repo, { feature: opts.feature, tier: opts.tier, kind: opts.kind || 'feature', ctx: { env, origin: 'test', command: 'test' } });
  if (opts.brief) store.append(main, 'brief.written', { id: 'b1', role: 'builder', agent: 'forge:builder', lines: 10, hash: 'sha256:00', base });
  const world = { repo, env, main, old, base, feature: opts.feature, agent: opts.agent };
  world.addWorktree = (name) => {
    const dir = path.join(repo.top, '.claude', 'worktrees', name);
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    repo.git(['worktree', 'add', '-q', '-b', 'worktree-' + name, dir, old]);
    return dir;
  };
  world.dir = opts.agent ? world.addWorktree(opts.agent) : null;
  world.ctxAt = (cwd, more) => {
    const sink = makeStream();
    const ctx = ctxFor(repo, Object.assign({ cwd, env, origin: 'cli', command: 'wt', stream: sink.stream }, more));
    ctx.printed = sink.lines;
    return ctx;
  };
  world.git = (cwd, args) => require('../../../scripts/lib/git').gitOk(cwd, args).trim();
  world.touch = () => touchAlive(repo);
  world.approvePlan = (text) => {
    const rel = `docs/${opts.feature}/plan.md`;
    const file = path.join(main.feature.paths.approved, 'plan', ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const body = text === undefined ? PLAN : text;
    fs.writeFileSync(file, body);
    approveFixture(main, 'plan', { [rel]: require('../../../scripts/lib/hash').docHash(body) });
  };
  t.after(() => {
    fs.rmSync(main.tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    repo.cleanup();
  });
  return world;
}

/** Stub of wavestore with one open wave. */
function waveStub(wave) {
  return { openWave() { return wave; } };
}

/** Stub of plandoc with a fixed contract; parseTasks is the real one when the module exists. */
function plandocStub(contract) {
  const real = require('../../../scripts/lib/plandoc');
  return { loadContract() { return Object.assign({ source: 'plan.md', protected: [], verify: {} }, contract); }, parseTasks: real.parseTasks };
}

module.exports = { makeWorld, waveStub, plandocStub, makeStream, AGENT, PLAN };
