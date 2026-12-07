'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cache = require('./cache');
const jsonfile = require('./jsonfile');
const paths = require('./paths');
const proc = require('./proc');

const KINDS = ['worktree', 'branch', 'dir', 'file', 'tracked', 'compose', 'image', 'process', 'cache'];
const PATH_KINDS = new Set(['worktree', 'dir', 'file', 'tracked', 'cache']);
const ALIASES = {
  'temp-clone': 'dir', 'temp-home': 'dir', spike: 'dir', 'dev-folder': 'dir', 'compose-project': 'compose', 'build-cache': 'cache',
};
const SCOPES = ['run', 'feature'];
const REPO_FILE = 'created.jsonl';

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function needRepo(ctx) {
  if (!ctx || !ctx.repo || !ctx.controlRoot) throw fail('EREPO', 'created: not inside a git repository');
}

function repoFile(ctx) {
  return path.join(ctx.controlRoot, REPO_FILE);
}

function fileFor(ctx, feature) {
  if (!feature) return repoFile(ctx);
  if (ctx.feature && ctx.feature.name === feature) return ctx.feature.paths.created;
  const dir = path.join(ctx.controlRoot, feature);
  return paths.validFeatureName(feature) && fs.existsSync(dir) ? path.join(dir, REPO_FILE) : repoFile(ctx);
}

function allFiles(ctx) {
  const files = [repoFile(ctx)];
  let names = [];
  try {
    names = fs.readdirSync(ctx.controlRoot, { withFileTypes: true });
  } catch (err) {
    names = [];
  }
  for (const item of names) {
    if (item.isDirectory()) files.push(path.join(ctx.controlRoot, item.name, REPO_FILE));
  }
  if (ctx.feature && !files.includes(ctx.feature.paths.created)) files.push(ctx.feature.paths.created);
  return files;
}

function readLines(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return [];
  }
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object' && typeof value.id === 'string') out.push(value);
    } catch (err) {
      continue;
    }
  }
  return out;
}

function endsClean(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    if (size === 0) return true;
    const last = Buffer.alloc(1);
    fs.readSync(fd, last, 0, 1, size - 1);
    return last[0] === 0x0a;
  } catch (err) {
    return true;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

function appendEntry(file, line) {
  const text = JSON.stringify(line);
  jsonfile.appendLine(file, endsClean(file) ? text : '\n' + text);
}

function newId(ctx) {
  return `c-${ctx.now().getTime().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
}

function touchRepos(ctx) {
  try {
    const hash = paths.repoHash(ctx.repo);
    const today = ctx.now().toISOString().slice(0, 10);
    const known = cache.get(ctx, 'repos');
    const row = known && Array.isArray(known.repos) ? known.repos.find((item) => item.hash === hash) : null;
    if (row && row.lastUsed === today) return;
    cache.update(ctx, 'repos', (stored) => {
      const repos = stored && Array.isArray(stored.repos) ? stored.repos.filter((item) => item.hash !== hash) : [];
      repos.push({ hash, commonDir: ctx.repo.commonDir, tempRoot: ctx.tempRoot, lastUsed: today });
      return { repos };
    });
  } catch (err) {
    return;
  }
}

/** Record one thing forge is about to create: { id }. Write the entry first, then create the thing. */
function add(ctx, entry) {
  needRepo(ctx);
  const e = entry || {};
  const meta = Object.assign({}, e.meta);
  let kind = e.kind;
  if (Object.prototype.hasOwnProperty.call(ALIASES, kind)) {
    meta.purpose = kind;
    kind = ALIASES[kind];
  }
  if (!KINDS.includes(kind)) throw fail('EBADKIND', `created: unknown kind "${e.kind}"`);
  const scope = e.scope === undefined ? 'run' : e.scope;
  if (!SCOPES.includes(scope)) throw fail('EBADKIND', `created: unknown scope "${e.scope}"`);
  const raw = e.ref !== undefined ? e.ref : e.path !== undefined ? e.path : e.name;
  const ref = typeof raw === 'number' ? String(raw) : raw;
  if (typeof ref !== 'string' || ref.trim() === '') throw fail('EBADREF', 'created: the entry has no ref');
  if (PATH_KINDS.has(kind) && !path.isAbsolute(ref)) throw fail('EBADREF', `created: "${ref}" is not an absolute path`);
  const feature = e.feature !== undefined ? e.feature : ctx.feature ? ctx.feature.name : null;
  const line = {
    id: newId(ctx), ts: ctx.now().toISOString(), feature: feature || null, kind, ref, scope,
    pid: Number.isInteger(e.pid) ? e.pid : process.pid, by: e.by || ctx.command || null, meta,
  };
  appendEntry(fileFor(ctx, line.feature), line);
  touchRepos(ctx);
  return { id: line.id };
}

/** The temp root of the repo. It is not created. */
function tempRoot(ctx) {
  needRepo(ctx);
  return ctx.tempRoot;
}

/** Record, then create, a temp folder <temp root>/<purpose>-<6 hex>: { id, path }. */
function makeTemp(ctx, options) {
  const opts = options || {};
  const purpose = String(opts.purpose || 'tmp').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'tmp';
  const dir = path.join(tempRoot(ctx), `${purpose}-${crypto.randomBytes(3).toString('hex')}`);
  const meta = Object.assign({ purpose }, opts.meta);
  const { id } = add(ctx, { kind: 'dir', ref: dir, scope: opts.scope || 'run', feature: opts.feature, by: opts.by, pid: opts.pid, meta });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { id, path: dir };
}

function fold(ctx) {
  const byId = new Map();
  const order = [];
  for (const file of allFiles(ctx)) {
    for (const line of readLines(file)) {
      let item = byId.get(line.id);
      if (!item) {
        item = { id: line.id, kind: null, ref: null, scope: null, feature: null, pid: null, by: null, meta: {}, removed: false, kept: false, reason: null, file };
        byId.set(line.id, item);
        order.push(item);
      }
      if (typeof line.kind === 'string') {
        Object.assign(item, {
          kind: line.kind, ref: line.ref, scope: line.scope || 'run', feature: line.feature || null,
          pid: typeof line.pid === 'number' ? line.pid : null, by: line.by || null, meta: line.meta || {}, ts: line.ts, file,
        });
      }
      if (line.removed === true) {
        item.removed = true;
        item.how = line.how || null;
        item.bytes = typeof line.bytes === 'number' ? line.bytes : 0;
      }
      if (line.kept === true) {
        item.kept = true;
        item.reason = line.reason || null;
      }
    }
  }
  return order;
}

/** Folded entries of both files. options: { feature, scope, live = true }. live: false also returns removed entries. */
function list(ctx, options) {
  needRepo(ctx);
  const opts = options || {};
  return fold(ctx).filter((item) => {
    if (item.kind === null) return false;
    if (opts.live !== false && item.removed) return false;
    if (opts.feature !== undefined && item.feature !== opts.feature) return false;
    return opts.scope === undefined || item.scope === opts.scope;
  });
}

/** Keep and removal lines of ids that have no entry (unknown leftovers): { id: { kept, reason, removed } }. */
function marks(ctx) {
  needRepo(ctx);
  const out = {};
  for (const item of fold(ctx)) {
    if (item.kind === null) out[item.id] = { kept: item.kept, reason: item.reason, removed: item.removed };
  }
  return out;
}

function find(ctx, idOrRef) {
  const live = list(ctx);
  return live.find((item) => item.id === idOrRef) || live.filter((item) => item.ref === String(idOrRef)).pop() || null;
}

function looksLikeId(value) {
  return /^[cu]-[a-z0-9-]+$/.test(String(value));
}

/** Record that the thing is gone, for a caller that removed it itself. Alias: close. */
function markRemoved(ctx, idOrRef, info) {
  needRepo(ctx);
  const entry = find(ctx, idOrRef);
  if (!entry && !looksLikeId(idOrRef)) return;
  const line = { id: entry ? entry.id : String(idOrRef), ts: ctx.now().toISOString(), removed: true };
  if (info && info.how) line.how = String(info.how);
  if (info && typeof info.bytes === 'number') line.bytes = info.bytes;
  appendEntry(entry ? entry.file : repoFile(ctx), line);
}

/** Record that the user wants to keep an item. */
function keep(ctx, id, reason) {
  needRepo(ctx);
  const text = typeof reason === 'string' ? reason.replace(/\s+/g, ' ').trim() : '';
  if (text === '') throw fail('ENOREASON', 'created: a kept item needs a reason');
  const entry = find(ctx, id);
  const line = { id: entry ? entry.id : String(id), ts: ctx.now().toISOString(), kept: true, reason: text.slice(0, 300) };
  appendEntry(entry ? entry.file : repoFile(ctx), line);
}

/** Remove one recorded thing by the cleanup rules: { removed, bytes, reason }. Never throws for a kept item. */
function remove(ctx, idOrRef, options) {
  needRepo(ctx);
  const entry = find(ctx, idOrRef);
  if (!entry) return { removed: false, bytes: 0, reason: 'not in the list' };
  return require('./cleaner').removeEntry(ctx, entry, { force: Boolean(options && options.force) });
}

function childrenOf(root) {
  try {
    return fs.readdirSync(root);
  } catch (err) {
    return [];
  }
}

/** Run fn and record every new direct child of root as a cache entry. Returns the result of fn (it may be a promise). */
function watchDir(ctx, options, fn) {
  const opts = options || {};
  const before = new Set(childrenOf(opts.root));
  const after = () => {
    for (const name of childrenOf(opts.root)) {
      if (before.has(name)) continue;
      add(ctx, { kind: 'cache', ref: path.join(opts.root, name), scope: opts.scope || 'run', meta: opts.meta });
    }
  };
  let result;
  try {
    result = fn();
  } catch (err) {
    after();
    throw err;
  }
  if (result && typeof result.then === 'function') {
    return result.then((value) => {
      after();
      return value;
    }, (err) => {
      after();
      throw err;
    });
  }
  after();
  return result;
}

function homeOf(env) {
  const vars = env || process.env;
  return vars.HOME || vars.USERPROFILE || os.homedir();
}

/** Cache folders outside the repo that a build can fill: [{ name, path }]. Only roots that exist on this OS. */
function knownCacheRoots(env, platform) {
  const roots = [];
  if ((platform || process.platform) === 'darwin') {
    roots.push({ name: 'dotnet-runfile', path: path.join(homeOf(env), 'Library', 'Application Support', 'dotnet', 'runfile') });
  }
  return roots.filter((root) => fs.existsSync(root.path));
}

/** Size in bytes of a file or folder. It never follows a symlink; 0 when the path is missing. */
function sizeOf(target) {
  let st;
  try {
    st = fs.lstatSync(target);
  } catch (err) {
    return 0;
  }
  if (!st.isDirectory()) return st.size;
  let total = 0;
  for (const name of childrenOf(target)) total += sizeOf(path.join(target, name));
  return total;
}

/** Start time text of a process for meta.startedAt, or null when it cannot be read (always null on Windows). */
function startedAt(pid) {
  if (process.platform === 'win32' || !Number.isInteger(pid) || pid <= 1) return null;
  const r = proc.run('ps', ['-o', 'lstart=', '-p', String(pid)], { timeoutMs: 4000 });
  const text = r.code === 0 ? r.stdout.replace(/\s+/g, ' ').trim() : '';
  return text === '' ? null : text;
}

module.exports = {
  add, tempRoot, makeTemp, markRemoved, close: markRemoved, remove, keep, list, marks, watchDir, knownCacheRoots, sizeOf, startedAt,
  KINDS, ALIASES,
};
