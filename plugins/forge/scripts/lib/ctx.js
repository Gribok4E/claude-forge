'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const gitdir = require('./gitdir');
const { createOutput } = require('./out');
const paths = require('./paths');
const registry = require('./registry');
const control = require('./control');
const state = require('./state');
const live = require('./live');
const alive = require('./alive');
const config = require('./config');

const MAX_LINE = 240;

function readVersion(pluginRoot) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, '.claude-plugin', 'plugin.json'), 'utf8').replace(/^\uFEFF/, ''));
    return typeof manifest.version === 'string' ? manifest.version : '0.0.0';
  } catch (err) {
    return '0.0.0';
  }
}

function realOrSame(p) {
  try {
    return fs.realpathSync(p);
  } catch (err) {
    return path.resolve(p);
  }
}

function stampOf(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

function cutLine(text) {
  return text.length > MAX_LINE ? text.slice(0, MAX_LINE - 3) + '...' : text;
}

function makeOut(ctx, options) {
  const base = ctx.feature ? ctx.feature.paths.logs : path.join(ctx.tempRoot || path.join(os.tmpdir(), 'forge-norepo'), 'logs');
  const name = String(ctx.command || 'forgectl').replace(/[^a-z0-9-]+/gi, '-');
  const inner = createOutput({
    maxLines: options.maxLines || 40,
    logFile: path.join(base, `${stampOf(ctx.now())}-${name}.log`),
    stream: options.stream,
  });
  const parts = (text) => String(text).replace(/\r?\n$/, '').split(/\r?\n/);
  const line = (text) => parts(text).forEach((part) => inner.line(cutLine(part)));
  const long = (text) => parts(text).forEach((part) => inner.line(part));
  return { line, lines: (list) => list.forEach(line), long, longLines: (list) => list.forEach(long), finish: inner.finish };
}

function safeLookup(repo, personal) {
  try {
    return registry.lookup(repo, personal);
  } catch (err) {
    return {
      armed: true, ambiguous: false, feature: null, kind: null, state: null, via: 'damaged',
      branch: registry.effectiveBranch(repo), record: null, recordBranch: null, error: err.message,
    };
  }
}

function featureOf(ctx) {
  if (!ctx.lookup.feature) return null;
  const featurePaths = paths.featurePaths(ctx.controlRoot, ctx.lookup.feature);
  const loaded = control.loadInfo(featurePaths.dir);
  if (ctx.lookup.moved) loaded.control.damaged = { line: 0, code: 'moved', empty: ctx.lookup.moved.empty, why: require('./pins').why(ctx.lookup.moved) };
  const docsRel = typeof loaded.control.docsPath === 'string' ? loaded.control.docsPath : null;
  return {
    name: ctx.lookup.feature,
    dir: featurePaths.dir,
    docsRel,
    docsAbs: docsRel === null ? null : path.join(ctx.repo.top, ...docsRel.split('/')),
    paths: featurePaths,
    control: loaded.control,
    refolded: loaded.refolded,
  };
}

/**
 * The object every command, gate and doctor check gets. options: { cwd, origin, stream, maxLines, command, env, now, pluginRoot, sessionId }.
 * <remarks>ctx.out.line cuts a line at 240 characters. ctx.out.long and ctx.out.longLines do not cut: they are for guide text.</remarks>
 */
function createCtx(options) {
  const opts = options || {};
  const env = opts.env || process.env;
  const pluginRoot = opts.pluginRoot || path.resolve(__dirname, '../..');
  let memo = {};
  const ctx = {
    origin: opts.origin || 'cli',
    command: opts.command || null,
    pluginRoot,
    version: readVersion(pluginRoot),
    cwd: realOrSame(opts.cwd || process.cwd()),
    sessionId: (typeof opts.sessionId === 'string' && opts.sessionId) || env.CLAUDE_CODE_SESSION_ID || null,
    env,
    platform: opts.platform || process.platform,
    gate: null,
    gateArgs: [],
    repo: null, branch: null, controlRoot: null, tempRoot: null, lookup: null, feature: null,
    personal: paths.personalRoot(env),
    out: null, alive: null, config: null, configError: null,
    check: [],
    now() {
      if (typeof opts.now === 'function') return opts.now();
      return opts.now instanceof Date ? opts.now : new Date();
    },
    state() {
      if (!memo.state) memo.state = ctx.feature ? require('./store').computed(ctx) : state.compute(null, {});
      return memo.state;
    },
    live: {
      hashes() {
        if (!memo.hashes) memo.hashes = ctx.feature ? live.hashesFor(ctx.repo.top, ctx.feature.control) : {};
        return memo.hashes;
      },
      tree() {
        if (memo.tree === undefined) {
          try {
            memo.tree = ctx.repo ? live.tree(ctx.repo, ctx.feature ? ctx.feature.docsRel : null) : null;
          } catch (err) {
            memo.tree = null;
          }
        }
        return memo.tree;
      },
      changedSince(treeId) {
        const now = ctx.live.tree();
        return ctx.repo && now ? live.changedFiles(ctx.repo, treeId, now, 3) : null;
      },
    },
    append(type, data) {
      return { seq: require('./store').append(ctx, type, data).seq };
    },
    reload() {
      memo = {};
      ctx.repo = gitdir.findRepo(ctx.cwd);
      ctx.controlRoot = ctx.repo ? paths.controlRootOf(ctx.repo) : null;
      ctx.tempRoot = ctx.repo ? paths.tempRoot(ctx.repo) : null;
      ctx.lookup = safeLookup(ctx.repo, ctx.personal);
      ctx.branch = ctx.lookup.branch;
      ctx.feature = featureOf(ctx);
      const liveness = alive.isAlive(ctx.repo, ctx.cwd, ctx.personal);
      ctx.alive = { fresh: liveness.fresh, ageMs: liveness.ageMs, info: liveness.info };
      const loaded = config.loadInfo(ctx.personal);
      ctx.config = loaded.config;
      ctx.configError = loaded.error;
      return ctx;
    },
    forget() {
      memo = {};
    },
  };
  ctx.personalDir = ctx.personal;
  ctx.reload();
  ctx.out = makeOut(ctx, opts);
  return ctx;
}

module.exports = { createCtx };
