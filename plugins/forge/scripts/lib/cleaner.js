'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cache = require('./cache');
const created = require('./created');
const gitlib = require('./git');
const paths = require('./paths');
const proc = require('./proc');
const registry = require('./registry');

const ORDER = ['process', 'compose', 'worktree', 'branch', 'dir', 'cache', 'file', 'tracked', 'image'];
const CONTROL_NAMES = new Set(['control.json', 'ledger.jsonl', 'registry.json', 'registry.lock', 'created.jsonl', 'lock', 'alive', 'pr.md']);
const CONTROL_MARKS = ['control.json', 'ledger.jsonl', 'registry.json'];
const LABEL = 'com.docker.compose.project';
const NEVER = 'never deleted by forge';
const DOCKER_OFF = 'not checked (Docker is not running)';
const DEV_DOWN_MS = 120000;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function needRepo(ctx) {
  if (!ctx || !ctx.repo || !ctx.controlRoot) throw fail('EREPO', 'clean: not inside a git repository');
}

function slash(p) {
  return String(p).replace(/\\/g, '/');
}

function plainForm(p) {
  const full = path.resolve(String(p));
  const parent = path.dirname(full);
  if (parent === full) return paths.canon(full).replace(/\/+$/, '');
  return paths.canon(parent).replace(/\/+$/, '') + '/' + path.basename(full).normalize('NFC').toLowerCase();
}

function under(real, root) {
  return root !== null && plainForm(real).startsWith(paths.canon(root).replace(/\/+$/, '') + '/');
}

function sameOrAbove(real, target) {
  const a = plainForm(real);
  const b = paths.canon(target).replace(/\/+$/, '');
  return a === b || b.startsWith(a + '/');
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function pathEnv(ctx) {
  const env = {};
  for (const key of Object.keys(ctx.env || {})) {
    if (key.toUpperCase() === 'PATH') env[key] = ctx.env[key];
  }
  return env;
}

function docker(ctx, args, timeoutMs) {
  return proc.run('docker', args, { env: pathEnv(ctx), timeoutMs: timeoutMs || 20000 });
}

function linesOf(text) {
  return String(text).split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
}

function parseWorktrees(text) {
  const list = [];
  let current = null;
  for (const line of String(text).split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      current = { path: path.resolve(line.slice(9)), branch: null, locked: false, prunable: false, main: list.length === 0 };
      list.push(current);
    } else if (current && line.startsWith('branch refs/heads/')) {
      current.branch = line.slice('branch refs/heads/'.length);
    } else if (current && (line === 'locked' || line.startsWith('locked '))) {
      current.locked = true;
    } else if (current && (line === 'prunable' || line.startsWith('prunable '))) {
      current.prunable = true;
    }
  }
  return list;
}

function listWorktrees(top) {
  const listed = gitlib.git(top, ['worktree', 'list', '--porcelain']);
  return listed.code === 0 ? parseWorktrees(listed.stdout) : [];
}

/**
 * The worktree records of git whose folder is gone: [{ path, branch, locked }].
 * <remarks>git never marks a locked record as prunable. Such a record counts only when an entry names its folder or its branch.</remarks>
 */
function deadRecords(worktrees, entries) {
  const ours = (wt) => entries.some((entry) => (entry.kind === 'worktree' && paths.same(entry.ref, wt.path)) || (entry.kind === 'branch' && entry.ref === wt.branch));
  return worktrees
    .filter((wt) => !wt.main && (wt.prunable || (!fs.existsSync(wt.path) && ours(wt))))
    .map((wt) => ({ path: wt.path, branch: wt.branch, locked: wt.locked }));
}

function writable(target) {
  try {
    fs.accessSync(target, fs.constants.W_OK);
    return true;
  } catch (err) {
    return false;
  }
}

/** The worktrees whose git record cannot be changed from here: [path]. A sandbox keeps .git/worktrees read-only. */
function blockedRecords(ctx, worktrees) {
  const root = path.join(ctx.repo.commonDir, 'worktrees');
  let names = [];
  try {
    names = fs.readdirSync(root);
  } catch (err) {
    return [];
  }
  const closed = !writable(root);
  const out = [];
  for (const name of names) {
    let target = null;
    try {
      target = path.dirname(path.resolve(root, name, fs.readFileSync(path.join(root, name, 'gitdir'), 'utf8').trim()));
    } catch (err) {
      continue;
    }
    if ((closed || !writable(path.join(root, name))) && worktrees.some((wt) => paths.same(wt.path, target))) out.push(target);
  }
  return out;
}

/**
 * What a plan wants to remove and git cannot change from here: { items: [{ entry, reason, locked, path }], records }. path: the worktree folder.
 * <remarks>records: true when a dead worktree record of the plan is blocked. A branch is blocked together with its worktree.</remarks>
 */
function blockedOf(ctx, w, cleanPlan) {
  const closed = blockedRecords(ctx, w.worktrees);
  const isClosed = (target) => closed.some((item) => paths.same(item, target));
  const items = [];
  for (const entry of cleanPlan.remove) {
    const wt = entry.kind === 'worktree' ? worktreeAt(w, entry.ref) : entry.kind === 'branch' ? w.worktrees.find((item) => item.branch === entry.ref) : null;
    if (wt && isClosed(wt.path)) items.push({ entry, reason: 'operation not permitted', locked: entry.kind === 'worktree' && wt.locked, path: wt.path });
  }
  return { items, records: cleanPlan.records.some((record) => isClosed(record.path)) };
}

function recordMark(wtPath) {
  return unknownId('record', paths.canon(wtPath));
}

/** The records that the user keeps for later: [{ id, path, branch, locked, reason }]. Without an entry, the id is a mark. */
function keptRecordsOf(ctx, w, entries, drop) {
  if (drop.has('prune')) return [];
  const marks = created.marks(ctx);
  const out = [];
  for (const record of deadRecords(w.worktrees, entries)) {
    const entry = entries.find((item) => item.kind === 'worktree' && paths.same(item.ref, record.path));
    const id = entry ? entry.id : recordMark(record.path);
    const mark = entry || marks[id];
    if (mark && mark.kept && !drop.has(id)) out.push(Object.assign({ id, reason: mark.reason }, record));
  }
  return out;
}

function readRegistry(ctx) {
  try {
    return registry.read(ctx.controlRoot);
  } catch (err) {
    return { v: 1, branches: {} };
  }
}

function phaseOf(ctx) {
  if (!ctx.feature) return 'none';
  try {
    return ctx.state().phase;
  } catch (err) {
    return 'damaged';
  }
}

function world(ctx, options) {
  const opts = options || {};
  let dockerState = opts.docker === false ? 'skipped' : null;
  return {
    top: ctx.repo.top,
    worktrees: listWorktrees(ctx.repo.top),
    reg: readRegistry(ctx),
    phase: phaseOf(ctx),
    removing: new Set(),
    docker() {
      if (dockerState === null) dockerState = docker(ctx, ['version', '--format', '{{.Server.Version}}'], 5000).code === 0 ? 'ok' : 'off';
      return dockerState;
    },
  };
}

function worktreeAt(w, target) {
  return w.worktrees.find((item) => paths.same(item.path, target)) || null;
}

function refExists(top, branch) {
  return gitlib.git(top, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + branch]).code === 0;
}

function mainBranches(w) {
  return Object.keys(w.reg.branches).filter((branch) => (w.reg.branches[branch].kind || 'feature') !== 'child');
}

function featureBranchOf(ctx, w, entry) {
  const main = entry.feature ? registry.mainBranchOf(w.reg, entry.feature) : null;
  return main || (ctx.lookup && ctx.lookup.recordBranch) || ctx.branch || 'HEAD';
}

function baseNames(ctx) {
  const base = ctx.feature && ctx.feature.control.base ? ctx.feature.control.base.ref : null;
  if (typeof base !== 'string' || base === '') return [];
  return [base, base.replace(/^[^/]+\//, '')];
}

function forgeBranchName(name) {
  return /^forge\/[^/]+\/.+/.test(name) || name.startsWith('worktree-agent-');
}

function controlPathOk(real, st) {
  if (CONTROL_NAMES.has(path.basename(real).toLowerCase())) return false;
  if (!st.isDirectory()) return true;
  return !CONTROL_MARKS.some((name) => fs.existsSync(path.join(real, name)));
}

function ignoredInRepo(ctx, entry, real) {
  if (!entry.meta || entry.meta.ignored !== true || !under(real, ctx.repo.top)) return false;
  if (under(real, path.join(ctx.repo.top, '.git')) || paths.same(real, path.join(ctx.repo.top, '.git'))) return false;
  const rel = slash(path.relative(fs.realpathSync(ctx.repo.top), real));
  return gitlib.git(ctx.repo.top, ['check-ignore', '-q', '--', rel]).code === 0;
}

/** The path check for dir, file and cache entries: { missing } or { ok, real, link, reason }. */
function pathCheck(ctx, entry) {
  let st;
  let parent;
  try {
    st = fs.lstatSync(entry.ref);
    parent = fs.realpathSync(path.dirname(entry.ref));
  } catch (err) {
    return { missing: true };
  }
  const real = path.join(parent, path.basename(entry.ref));
  const no = (reason) => ({ ok: false, real, link: st.isSymbolicLink(), reason });
  if (slash(real).split('/').filter((part) => part !== '').length < 3) return no('the path is too short');
  const home = (ctx.env && (ctx.env.HOME || ctx.env.USERPROFILE)) || os.homedir();
  for (const guarded of [ctx.repo.top, home, ctx.controlRoot, ctx.tempRoot, ctx.personal]) {
    if (guarded && sameOrAbove(real, guarded)) return no('outside the folders forge may clean');
  }
  const cacheRoots = created.knownCacheRoots(ctx.env).map((root) => root.path);
  const allowed = under(real, ctx.tempRoot)
    || (under(real, ctx.controlRoot) && controlPathOk(real, st))
    || cacheRoots.some((root) => paths.same(path.dirname(real), root))
    || ignoredInRepo(ctx, entry, real);
  return allowed ? { ok: true, real, link: st.isSymbolicLink() } : no('outside the folders forge may clean');
}

function composeObjects(ctx, name) {
  const filter = ['--filter', `label=${LABEL}=${name}`];
  return {
    containers: linesOf(docker(ctx, ['ps', '-aq', ...filter]).stdout),
    networks: linesOf(docker(ctx, ['network', 'ls', '-q', ...filter]).stdout),
    volumes: linesOf(docker(ctx, ['volume', 'ls', '-q', ...filter]).stdout),
  };
}

function keepVolumes(entry) {
  return !(String(entry.ref).startsWith('forge-') || (entry.meta && entry.meta.preexisting === false));
}

function judgeWorktree(ctx, w, entry, force) {
  const wt = worktreeAt(w, entry.ref);
  if (!fs.existsSync(entry.ref)) return { action: 'gone' };
  if (!wt) return judgePath(ctx, entry);
  if (wt.main || paths.same(entry.ref, ctx.repo.top) || paths.same(entry.ref, ctx.cwd)) return { action: 'keep', never: true, reason: NEVER, ask: true };
  if (wt.locked && pidAlive(entry.pid)) return { action: 'wait', reason: `in use by pid ${entry.pid}` };
  let dirty = true;
  try {
    dirty = gitlib.statusPorcelain(entry.ref).length > 0;
  } catch (err) {
    dirty = true;
  }
  if (dirty && !force) return { action: 'keep', reason: 'has modified or untracked files', ask: true };
  return { action: 'remove' };
}

function judgeBranch(ctx, w, entry, force) {
  const name = String(entry.ref);
  if (!forgeBranchName(name) || mainBranches(w).includes(name) || baseNames(ctx).includes(name) || name === ctx.branch) {
    return { action: 'keep', never: true, reason: NEVER, ask: true };
  }
  if (!refExists(w.top, name)) return { action: 'gone' };
  const holder = w.worktrees.find((item) => item.branch === name && !item.prunable && fs.existsSync(item.path));
  if (holder && !w.removing.has(paths.canon(holder.path))) {
    const owner = created.list(ctx).find((item) => item.kind === 'worktree' && paths.same(item.ref, holder.path));
    const open = owner && !gate(ctx, w, owner) && judgeWorktree(ctx, w, owner, true).action === 'remove';
    return { action: 'keep', reason: 'its worktree is still there', ask: true, holder: open ? owner.id : null };
  }
  const target = featureBranchOf(ctx, w, entry);
  let ahead = null;
  try {
    if (gitlib.isAncestor(w.top, name, target)) return { action: 'remove' };
    const cherry = gitlib.git(w.top, ['cherry', target, name]);
    if (cherry.code === 0) ahead = linesOf(cherry.stdout).filter((line) => !line.startsWith('-')).length;
  } catch (err) {
    ahead = null;
  }
  if (ahead === 0 || force) return { action: 'remove' };
  const count = ahead === null ? 'not checked' : `${ahead} commit${ahead === 1 ? '' : 's'}`;
  return { action: 'keep', reason: `not merged (${count})`, ask: true };
}

function judgePath(ctx, entry) {
  const found = pathCheck(ctx, entry);
  if (found.missing) return { action: 'gone' };
  if (!found.ok) return { action: 'keep', never: true, reason: found.reason, ask: true };
  return { action: 'remove' };
}

function judgeCache(ctx, w, entry) {
  const first = judgePath(ctx, entry);
  if (first.action !== 'remove') return first;
  const cwd = entry.meta && typeof entry.meta.cwd === 'string' ? entry.meta.cwd : null;
  if (cwd === null) return { action: 'keep', reason: 'the folder that used this cache is not known', ask: true };
  if (!fs.existsSync(cwd) || paths.isInside(cwd, ctx.tempRoot)) return { action: 'remove' };
  if (w.removing.has(paths.canon(cwd))) return { action: 'remove' };
  return { action: 'stay', reason: 'cache of your working copy' };
}

function judgeFile(ctx, entry) {
  const first = judgePath(ctx, entry);
  if (first.action !== 'remove' || !paths.isInside(entry.ref, ctx.repo.top)) return first;
  const rel = paths.toRel(ctx.repo.top, entry.ref);
  if (rel && gitlib.git(ctx.repo.top, ['ls-files', '--error-unmatch', '--', rel]).code === 0) {
    return { action: 'keep', never: true, reason: 'it is tracked', ask: true };
  }
  return first;
}

function docsOf(ctx, feature) {
  if (!feature) return null;
  if (ctx.feature && ctx.feature.name === feature) return ctx.feature.docsAbs;
  try {
    const record = JSON.parse(fs.readFileSync(path.join(ctx.controlRoot, feature, 'control.json'), 'utf8'));
    return typeof record.docsPath === 'string' ? path.join(ctx.repo.top, ...record.docsPath.split('/')) : null;
  } catch (err) {
    return null;
  }
}

function judgeTracked(ctx, entry) {
  if (!fs.existsSync(entry.ref)) return { action: 'gone' };
  const docs = docsOf(ctx, entry.feature);
  let real;
  try {
    real = path.join(fs.realpathSync(path.dirname(entry.ref)), path.basename(entry.ref));
  } catch (err) {
    return { action: 'gone' };
  }
  if (!docs || !fs.existsSync(docs) || !under(real, docs)) return { action: 'keep', never: true, reason: 'outside the docs folder of the feature', ask: true };
  return { action: 'remove' };
}

function judgeCompose(ctx, w, entry) {
  if (w.docker() !== 'ok') return { action: 'keep', reason: DOCKER_OFF, ask: true };
  const found = composeObjects(ctx, entry.ref);
  if (found.containers.length + found.networks.length + found.volumes.length === 0) return { action: 'gone' };
  if (found.containers.length + found.networks.length === 0 && keepVolumes(entry)) {
    return { action: 'keep', reason: `${found.volumes.length} volume(s) that existed before`, ask: true };
  }
  return { action: 'remove' };
}

function judgeImage(ctx, w, entry, force) {
  if (w.docker() !== 'ok') return { action: 'image', reason: DOCKER_OFF, bytes: 0, usable: false };
  const size = docker(ctx, ['image', 'inspect', '--format', '{{.Size}}', entry.ref]);
  if (size.code !== 0) return { action: 'gone' };
  const bytes = Number(size.stdout.trim()) || 0;
  const users = linesOf(docker(ctx, ['ps', '-aq', '--filter', 'ancestor=' + entry.ref]).stdout);
  if (users.length > 0) return { action: 'image', reason: 'a container uses it', bytes, usable: false };
  return force ? { action: 'remove', bytes } : { action: 'image', reason: 'ask the user', bytes, usable: true };
}

function judgeProcess(entry) {
  const pid = Number(entry.ref);
  if (!pidAlive(pid)) return { action: 'gone' };
  if (process.platform === 'win32') return { action: 'keep', reason: 'a running process is not checked on Windows', ask: true };
  const wanted = entry.meta && typeof entry.meta.startedAt === 'string' ? entry.meta.startedAt : null;
  if (wanted === null) return { action: 'keep', reason: 'the start time of the process was not recorded', ask: true };
  return created.startedAt(pid) === wanted ? { action: 'remove' } : { action: 'gone', how: 'pid reused' };
}

/** What the rules say about one entry: { action: 'remove'|'gone'|'keep'|'wait'|'stay'|'image', reason, ask, never }. */
function judge(ctx, w, entry, options) {
  const force = Boolean(options && options.force);
  switch (entry.kind) {
    case 'worktree': return judgeWorktree(ctx, w, entry, force);
    case 'branch': return judgeBranch(ctx, w, entry, force);
    case 'dir': return judgePath(ctx, entry);
    case 'cache': return judgeCache(ctx, w, entry);
    case 'file': return judgeFile(ctx, entry);
    case 'tracked': return judgeTracked(ctx, entry);
    case 'compose': return judgeCompose(ctx, w, entry);
    case 'image': return judgeImage(ctx, w, entry, force);
    case 'process': return judgeProcess(entry);
    default: return { action: 'keep', never: true, reason: 'unknown kind', ask: true };
  }
}

function featureFinished(ctx, w, name) {
  if (ctx.feature && ctx.feature.name === name) return w.phase === 'finish' || w.phase === 'done';
  const main = registry.mainBranchOf(w.reg, name);
  return !main || w.reg.branches[main].state === 'done';
}

function gate(ctx, w, entry) {
  if (entry.scope === 'feature' && entry.feature) {
    return featureFinished(ctx, w, entry.feature) ? null : { action: 'wait', reason: 'in use until phase finish' };
  }
  return pidAlive(entry.pid) ? { action: 'wait', reason: `in use by pid ${entry.pid}` } : null;
}

function firstLine(text) {
  return linesOf(text)[0] || 'git gave no reason';
}

function removePath(ctx, entry) {
  const found = pathCheck(ctx, entry);
  if (found.missing) return { ok: true, how: 'missing' };
  if (!found.ok) return { ok: false, reason: found.reason };
  if (found.link) fs.unlinkSync(found.real);
  else fs.rmSync(found.real, { recursive: true, force: true, maxRetries: 3 });
  return { ok: true, how: found.link ? 'unlink' : 'delete' };
}

function removeWorktree(ctx, w, entry, force) {
  const wt = worktreeAt(w, entry.ref);
  if (!wt) return removePath(ctx, entry);
  if (wt.locked) {
    const unlocked = gitlib.git(w.top, ['worktree', 'unlock', entry.ref]);
    if (unlocked.code !== 0) return { ok: false, reason: firstLine(unlocked.stderr) };
  }
  let lost = null;
  try {
    lost = gitlib.statusPorcelain(entry.ref).length;
  } catch (err) {
    lost = null;
  }
  const args = ['worktree', 'remove'].concat(force ? ['--force'] : [], [entry.ref]);
  const r = gitlib.git(w.top, args);
  if (r.code === 0) return { ok: true, how: 'git ' + args.slice(0, -1).join(' ') };
  const deleted = !fs.existsSync(entry.ref);
  return { ok: false, reason: firstLine(r.stderr), deleted, lost: deleted ? lost : 0 };
}

function removeCompose(ctx, entry) {
  const found = composeObjects(ctx, entry.ref);
  const steps = [['rm', '-f', found.containers], ['network', 'rm', found.networks]];
  if (!keepVolumes(entry)) steps.push(['volume', 'rm', found.volumes]);
  for (const step of steps) {
    const ids = step.pop();
    if (ids.length === 0) continue;
    const r = docker(ctx, step.concat(ids), 60000);
    if (r.code !== 0) return { ok: false, reason: 'docker ' + step.join(' ') + ' failed: ' + firstLine(r.stderr) };
  }
  const volumes = keepVolumes(entry) ? 0 : found.volumes.length;
  return { ok: true, how: 'docker rm by project label', volumes, keptVolumes: found.volumes.length - volumes };
}

function execute(ctx, w, entry, force) {
  try {
    switch (entry.kind) {
      case 'worktree': return removeWorktree(ctx, w, entry, force);
      case 'branch': {
        const r = gitlib.git(w.top, ['branch', '-D', entry.ref]);
        return r.code === 0 ? { ok: true, how: 'git branch -D' } : { ok: false, reason: firstLine(r.stderr) };
      }
      case 'dir': case 'cache': case 'file': return removePath(ctx, entry);
      case 'tracked':
        fs.rmSync(entry.ref, { recursive: true, force: true, maxRetries: 3 });
        return { ok: true, how: 'deleted in the working tree', commit: true };
      case 'compose': return removeCompose(ctx, entry);
      case 'image': {
        const r = docker(ctx, ['rmi', entry.ref], 60000);
        return r.code === 0 ? { ok: true, how: 'docker rmi' } : { ok: false, reason: firstLine(r.stderr) };
      }
      case 'process': return { ok: true, how: 'kill', pid: Number(entry.ref) };
      default: return { ok: false, reason: 'unknown kind' };
    }
  } catch (err) {
    return { ok: false, reason: String(err.message).split('\n')[0] };
  }
}

function unknownId(kind, ref) {
  return 'u-' + crypto.createHash('sha256').update(kind + ref, 'utf8').digest('hex').slice(0, 6);
}

function unknownEntry(kind, ref, marks) {
  const id = unknownId(kind, ref);
  const mark = marks[id] || {};
  return { id, kind, ref, scope: null, feature: null, pid: null, by: null, meta: {}, unknown: true, removed: false, kept: Boolean(mark.kept), reason: mark.reason || null };
}

function scanTemp(ctx, w, live, dir, depth, out) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    return;
  }
  for (const name of names) {
    const item = path.join(dir, name);
    if (depth === 0 && name === 'logs') continue;
    const mine = live.some((ref) => paths.same(ref, item) || under(item, ref));
    if (mine) continue;
    const parentOfMine = depth < 3 && live.some((ref) => under(ref, item));
    if (parentOfMine) scanTemp(ctx, w, live, item, depth + 1, out);
    else out.push({ kind: worktreeAt(w, item) ? 'worktree' : 'dir', ref: item });
  }
}

function unknownBranches(ctx, w, entries) {
  const listed = gitlib.git(w.top, ['branch', '--list', 'forge/*', '--format=%(refname:short)']);
  const known = new Set(entries.filter((entry) => entry.kind === 'branch').map((entry) => entry.ref));
  return (listed.code === 0 ? linesOf(listed.stdout) : [])
    .filter((name) => /^forge\/[^/]+\/.+/.test(name) && !known.has(name) && !w.reg.branches[name] && name !== ctx.branch);
}

function unknownProjects(ctx, w, entries) {
  if (w.docker() !== 'ok') return [];
  const format = `{{.Label "${LABEL}"}}`;
  const names = linesOf(docker(ctx, ['ps', '-a', '--format', format]).stdout)
    .concat(linesOf(docker(ctx, ['volume', 'ls', '--format', format]).stdout));
  const known = new Set(entries.filter((entry) => entry.kind === 'compose').map((entry) => entry.ref));
  return Array.from(new Set(names)).filter((name) => name.startsWith('forge-') && !known.has(name));
}

function scan(ctx, w, entries) {
  const marks = created.marks(ctx);
  const livePaths = entries.filter((entry) => path.isAbsolute(String(entry.ref))).map((entry) => entry.ref);
  const found = [];
  scanTemp(ctx, w, livePaths, ctx.tempRoot, 0, found);
  for (const name of unknownBranches(ctx, w, entries)) found.push({ kind: 'branch', ref: name });
  for (const name of unknownProjects(ctx, w, entries)) found.push({ kind: 'compose', ref: name });
  return found.map((item) => unknownEntry(item.kind, item.ref, marks));
}

/** Things that look like forge leftovers and are not in the list: entries with u- ids. Never removed without --drop. */
function scanUnknown(ctx) {
  needRepo(ctx);
  return scan(ctx, world(ctx), created.list(ctx));
}

function foreignCount(ctx, w, entries) {
  const root = path.join(ctx.repo.top, '.claude', 'worktrees');
  return w.worktrees.filter((wt) => !wt.main && under(wt.path, root) && !entries.some((entry) => entry.kind === 'worktree' && paths.same(entry.ref, wt.path))).length;
}

function doneFeatures(w) {
  return mainBranches(w)
    .filter((branch) => w.reg.branches[branch].state === 'done' && !refExists(w.top, branch))
    .map((branch) => ({ feature: w.reg.branches[branch].feature, branch }));
}

function launcherUp(ctx) {
  const top = ctx.repo.top;
  const script = path.join(top, process.platform === 'win32' ? 'dev.cmd' : 'dev');
  return fs.existsSync(path.join(top, '.dev', 'run.json')) && fs.existsSync(script) ? script : null;
}

function sized(entry, wanted) {
  if (wanted && entry.bytes === undefined && path.isAbsolute(String(entry.ref))) entry.bytes = created.sizeOf(entry.ref);
  return entry;
}

/** Kinds that stay when the user wants them, although forge could remove them without a loss. */
const KEEPABLE = ['worktree', 'branch'];

function isKeptRecord(cleanPlan, record) {
  return (cleanPlan.keptRecords || []).some((item) => paths.same(item.path, record.path));
}

/** Plan a cleanup without changing anything. options: { drop: [ids], images, docker: false to skip Docker, sizes: false to skip sizes }. */
function plan(ctx, options) {
  needRepo(ctx);
  const opts = options || {};
  const drop = new Set(opts.drop || []);
  const sizes = opts.sizes !== false;
  const w = world(ctx, opts);
  const entries = created.list(ctx).sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
  const out = {
    phase: w.phase, remove: [], gone: [], keep: [], wait: [], stay: [], unknown: [], images: [], refused: [], notKept: [], named: Array.from(drop),
    doneFeatures: doneFeatures(w), records: [], keptRecords: keptRecordsOf(ctx, w, entries, drop), prunable: 0, foreignWorktrees: 0,
    launcher: Boolean(launcherUp(ctx)), docker: null, bytes: 0,
  };
  const dropIt = (entry) => {
    drop.delete(entry.id);
    const forced = judge(ctx, w, entry, { force: true });
    if (forced.action === 'remove') {
      if (entry.kind === 'worktree') w.removing.add(paths.canon(entry.ref));
      out.remove.push(Object.assign(sized(entry, sizes), { force: true }));
    } else if (forced.action === 'gone') out.gone.push(entry);
    else out.refused.push({ id: entry.id, ref: entry.ref, reason: forced.reason, never: Boolean(forced.never), holder: forced.holder || null });
  };
  for (const entry of entries) {
    let found = gate(ctx, w, entry) || judge(ctx, w, entry, { force: entry.kind === 'image' && opts.images === true });
    if (found.action === 'remove' && entry.kept && KEEPABLE.includes(entry.kind) && !drop.has(entry.id)) found = { action: 'keep', reason: 'the user keeps it' };
    if (found.action === 'gone' && out.keptRecords.some((item) => item.id === entry.id)) found = { action: 'keep', reason: 'the folder is gone, its git record stays' };
    if (found.action === 'remove' || found.action === 'gone') drop.delete(entry.id);
    if (found.action === 'remove') {
      if (entry.kind === 'worktree') w.removing.add(paths.canon(entry.ref));
      if (typeof found.bytes === 'number') entry.bytes = found.bytes;
      out.remove.push(sized(entry, sizes));
    } else if (found.action === 'gone') out.gone.push(Object.assign(entry, { how: found.how || 'missing' }));
    else if (found.action === 'wait') out.wait.push({ entry, reason: found.reason });
    else if (found.action === 'stay') out.stay.push({ entry, reason: found.reason });
    else if (found.action === 'image') out.images.push({ id: entry.id, ref: entry.ref, bytes: found.bytes, reason: found.reason, kept: entry.kept });
    else if (drop.has(entry.id)) dropIt(entry);
    else out.keep.push({ entry, reason: found.reason, ask: Boolean(found.ask), never: Boolean(found.never), decided: entry.kept });
  }
  for (const entry of scan(ctx, w, entries)) {
    if (drop.has(entry.id)) dropIt(entry);
    else out.unknown.push(entry);
  }
  out.records = deadRecords(w.worktrees, out.gone.concat(out.remove)).filter((item) => !isKeptRecord(out, item));
  if (out.records.length > 0) drop.delete('prune');
  out.blocked = blockedOf(ctx, w, out);
  out.notKept = Array.from(drop);
  out.prunable = out.records.length;
  out.foreignWorktrees = foreignCount(ctx, w, entries);
  out.docker = w.docker();
  out.bytes = out.remove.reduce((sum, entry) => sum + (entry.bytes || 0), 0);
  return out;
}

function devDown(ctx) {
  const script = launcherUp(ctx);
  if (!script) return null;
  const r = proc.run(script, ['down'], { cwd: ctx.repo.top, timeoutMs: DEV_DOWN_MS });
  return r.code === 0 ? './dev down: done' : `./dev down failed (exit ${r.code}): stop the stack by hand`;
}

function dropDoneFeature(ctx, item) {
  const dir = path.join(ctx.controlRoot, item.feature);
  const bytes = created.sizeOf(dir);
  const shim = { feature: { name: item.feature, dir }, controlRoot: ctx.controlRoot, reload() {} };
  require('./store').removeFeature(shim, { keepLedger: false });
  return bytes;
}

function removeEmptyTemp(ctx) {
  try {
    fs.rmdirSync(ctx.tempRoot);
    return true;
  } catch (err) {
    return false;
  }
}

function record(ctx, data) {
  if (!ctx.feature) return;
  try {
    ctx.append('clean.ran', data);
  } catch (err) {
    return;
  }
}

/** Drop the dead worktree records of a plan: { left: [paths still recorded], reason }. */
function clearRecords(w, records) {
  if (records.length === 0) return { left: [], reason: null };
  for (const item of records) if (item.locked) gitlib.git(w.top, ['worktree', 'unlock', item.path]);
  const r = gitlib.git(w.top, ['worktree', 'prune']);
  const now = listWorktrees(w.top);
  const left = records.filter((item) => now.some((wt) => paths.same(wt.path, item.path))).map((item) => item.path);
  return { left, reason: 'the folder is gone, its git record stays: ' + firstLine(r.stderr) };
}

/**
 * Run a plan: removes, appends the removal lines and the event clean.ran.
 * <remarks>result.records: the worktree records that git could not drop, see deadRecords. A worktree entry stays open while its record stays.
 * result.deleted: worktrees whose folder git deleted before it failed on the record, with lost: the uncommitted files of the folder (null: not known).</remarks>
 */
async function apply(ctx, cleanPlan) {
  needRepo(ctx);
  const w = world(ctx, { docker: cleanPlan.docker === 'skipped' ? false : undefined });
  const notes = [];
  const removed = [];
  const deleted = [];
  const kept = cleanPlan.keep.slice();
  const down = cleanPlan.launcher ? devDown(ctx) : null;
  if (down) notes.push(down);
  const cleared = clearRecords(w, cleanPlan.records || []);
  for (const entry of cleanPlan.gone) {
    if (entry.kind === 'worktree' && cleared.left.some((item) => paths.same(item, entry.ref))) {
      kept.push({ entry, reason: cleared.reason, ask: true, never: false, decided: false });
      continue;
    }
    created.markRemoved(ctx, entry.id, { how: entry.how || 'missing', bytes: 0 });
    removed.push({ id: entry.id, kind: entry.kind, bytes: 0, gone: true });
  }
  let pruned = false;
  const ordered = cleanPlan.remove.slice().sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
  for (const entry of ordered) {
    if (entry.kind === 'branch' && !pruned) {
      gitlib.git(w.top, ['worktree', 'prune']);
      pruned = true;
    }
    const bytes = typeof entry.bytes === 'number' ? entry.bytes : path.isAbsolute(String(entry.ref)) ? created.sizeOf(entry.ref) : 0;
    const done = execute(ctx, w, entry, Boolean(entry.force));
    if (!done.ok && done.deleted) {
      deleted.push({ id: entry.id, kind: entry.kind, ref: entry.ref, bytes, lost: done.lost, reason: done.reason });
      continue;
    }
    if (!done.ok) {
      kept.push({ entry, reason: done.reason, ask: true, never: false, decided: false });
      continue;
    }
    if (done.pid) await proc.killTree(done.pid).catch(() => {});
    if (done.commit) notes.push(`tracked files deleted: ${paths.toRel(w.top, entry.ref) || entry.ref}. Commit the removal.`);
    created.markRemoved(ctx, entry.id, { how: done.how, bytes });
    removed.push({ id: entry.id, kind: entry.kind, bytes, volumes: done.volumes || 0, keptVolumes: done.keptVolumes || 0 });
  }
  let bytes = removed.concat(deleted).reduce((sum, item) => sum + item.bytes, 0);
  for (const item of cleanPlan.doneFeatures) {
    try {
      bytes += dropDoneFeature(ctx, item);
      notes.push(`control folder of the finished feature ${item.feature} removed (its branch is gone)`);
    } catch (err) {
      notes.push(`control folder of ${item.feature} stays: ${String(err.message).split('\n')[0]}`);
    }
  }
  gitlib.git(w.top, ['worktree', 'prune']);
  if (removeEmptyTemp(ctx)) notes.push('temp root removed (it was empty)');
  const now = listWorktrees(w.top);
  for (const item of kept.slice(cleanPlan.keep.length)) {
    item.locked = item.entry.kind === 'worktree' && now.some((wt) => wt.locked && paths.same(wt.path, item.entry.ref));
  }
  const records = deadRecords(now, cleanPlan.gone.concat(cleanPlan.remove)).filter((item) => !isKeptRecord(cleanPlan, item));
  const result = { removed, deleted, kept, unknown: cleanPlan.unknown, images: cleanPlan.images, wait: cleanPlan.wait, bytes, notes, records };
  record(ctx, { removed: removed.length, kept: kept.length, unknown: cleanPlan.unknown.length, bytes, check: false });
  return result;
}

const BLOCKED = 'the sandbox blocks git here: the user removes it, forgectl clean --check prints how';

/** What still needs a removal or a decision: [{ id, kind, ref, reason, blocked }]. blocked: true only when forgectl clean cannot remove it from here. */
function leftoversOf(cleanPlan) {
  const out = [];
  const push = (entry, reason) => out.push({ id: entry.id, kind: entry.kind, ref: entry.ref, reason });
  const blocked = cleanPlan.blocked || { items: [], records: false };
  for (const entry of cleanPlan.remove) {
    if (blocked.items.some((item) => item.entry.id === entry.id)) out.push({ id: entry.id, kind: entry.kind, ref: entry.ref, reason: BLOCKED, blocked: true });
    else push(entry, 'can be removed: run forgectl clean');
  }
  for (const item of cleanPlan.keep) if (!item.decided) push(item.entry, item.reason);
  for (const entry of cleanPlan.unknown) if (!entry.kept) push(entry, 'not in the list');
  for (const image of cleanPlan.images) if (!image.kept) out.push({ id: image.id, kind: 'image', ref: image.ref, reason: 'image: ' + image.reason });
  for (const item of cleanPlan.doneFeatures) out.push({ id: item.feature, kind: 'control', ref: item.feature, reason: 'finished feature whose branch is gone: run forgectl clean' });
  if (cleanPlan.records.length > 0) {
    const record = { id: 'prune', kind: 'worktree', ref: `${cleanPlan.records.length} worktree record(s)` };
    out.push(Object.assign(record, blocked.records ? { reason: 'the folder is gone; ' + BLOCKED, blocked: true } : { reason: 'the folder is gone: run forgectl clean' }));
  }
  return out;
}

/** Can forgectl clean remove something of this plan from here? */
function removable(cleanPlan) {
  return leftoversOf(cleanPlan).some((item) => !item.blocked && /: run forgectl clean$/.test(item.reason));
}

/** Is anything left that needs a removal or a decision: { ok, leftovers: [{ id, kind, ref, reason }] }. No side effect. */
function check(ctx, options) {
  const leftovers = leftoversOf(plan(ctx, Object.assign({ sizes: false }, options)));
  return { ok: leftovers.length === 0, leftovers };
}

/**
 * The ids that --keep writes for one id of a plan: a list, or null when the id is not open for a decision.
 * <remarks>"prune" stands for every dead worktree record of the plan.</remarks>
 */
function keepIds(ctx, cleanPlan, id) {
  if (id === 'prune') {
    const entries = created.list(ctx).filter((entry) => entry.kind === 'worktree');
    const ids = cleanPlan.records.map((record) => (entries.find((entry) => paths.same(entry.ref, record.path)) || { id: recordMark(record.path) }).id);
    return ids.length > 0 ? ids : null;
  }
  const held = cleanPlan.gone.some((entry) => entry.id === id && cleanPlan.records.some((record) => entry.kind === 'worktree' && paths.same(record.path, entry.ref)));
  const open = held || cleanPlan.keep.some((item) => item.entry.id === id) || cleanPlan.unknown.some((entry) => entry.id === id)
    || cleanPlan.images.some((image) => image.id === id) || cleanPlan.remove.some((entry) => entry.id === id && KEEPABLE.includes(entry.kind));
  return open ? [id] : null;
}

function quote(text) {
  return "'" + String(text).replace(/'/g, "'\\''") + "'";
}

/** A short form of a path without the folders of this machine. git finds a worktree by the last parts of its path. */
function shortRef(ctx, ref) {
  if (!path.isAbsolute(String(ref))) return String(ref);
  return (paths.isInside(ref, ctx.repo.top) && paths.toRel(ctx.repo.top, ref)) || slash(ref).split('/').slice(-2).join('/');
}

/**
 * What the user keeps for later: { items: [{ id, kind, ref, reason }], steps: [{ command, reason, losing }], other }.
 * <remarks>One step removes one thing, so the user can run one and leave the others. The commands run in the repository folder.
 * losing: the command deletes work that is not merged or not committed. Such steps come last.
 * other: the number of items that are no worktree and no branch; "forgectl clean --drop" takes them. No side effect.</remarks>
 */
function kept(ctx) {
  const view = plan(ctx, { docker: false, sizes: false });
  const w = world(ctx, { docker: false });
  const items = view.keptRecords.map((item) => ({ id: item.id, kind: 'worktree', ref: shortRef(ctx, item.path), reason: item.reason }));
  const add = (entry) => {
    if (!items.some((item) => item.id === entry.id)) items.push({ id: entry.id, kind: entry.kind, ref: shortRef(ctx, entry.ref), reason: entry.reason });
  };
  const entries = view.keep.filter((item) => item.decided).map((item) => item.entry).concat(view.unknown.filter((entry) => entry.kept));
  entries.forEach(add);
  for (const image of view.images) if (image.kept) items.push({ id: image.id, kind: 'image', ref: image.ref, reason: 'kept by the user' });
  const unlock = view.keptRecords.filter((item) => item.locked).map((item) => item.path);
  const safe = { remove: [], branch: [] };
  const lost = { unlock: [], remove: [], branch: [] };
  for (const entry of entries.filter((item) => item.kind === 'worktree' && fs.existsSync(item.ref))) {
    const clean = judge(ctx, w, entry).action === 'remove';
    const wt = worktreeAt(w, entry.ref);
    if (!wt) continue;
    if (wt.locked) (clean ? unlock : lost.unlock).push(entry.ref);
    (clean ? safe : lost).remove.push(entry.ref);
    if (clean) w.removing.add(paths.canon(entry.ref));
  }
  for (const entry of entries.filter((item) => item.kind === 'branch')) {
    const found = judge(ctx, w, entry);
    if (!found.never) (found.action === 'remove' ? safe : lost).branch.push(entry.ref);
  }
  const reasonOf = (kind, ref) => String((items.find((item) => item.kind === kind && item.ref === ref) || {}).reason || 'kept by the user').replace(/^user: /, '');
  const trees = (command, refs, losing) => refs.map((ref) => ({ command: `git worktree ${command} ${quote(shortRef(ctx, ref))}`, reason: reasonOf('worktree', shortRef(ctx, ref)), losing }));
  const branches = (refs, losing) => refs.map((ref) => ({ command: `git branch -D ${quote(ref)}`, reason: reasonOf('branch', ref), losing }));
  const prune = view.keptRecords.length > 0 ? [{ command: 'git worktree prune', reason: 'records of worktree folders that are already gone', losing: false }] : [];
  return {
    items,
    steps: [].concat(
      trees('unlock', unlock, false), trees('remove --force', safe.remove, false), prune, branches(safe.branch, false),
      trees('unlock', lost.unlock, true), trees('remove --force', lost.remove, true), branches(lost.branch, true),
    ),
    other: items.filter((item) => !KEEPABLE.includes(item.kind)).length,
  };
}

const KEEP_HEAD = 'You keep these. Delete one only when you no longer need it, in a terminal outside Claude Code, in the repository folder:';
const LOSE_HEAD = 'These delete work that is not merged or not committed:';

/** The steps of kept() as text: one line for each command with the reason of the user, at most max commands. */
function keptLines(keptState, max) {
  const shown = keptState.steps.slice(0, max || keptState.steps.length);
  const line = (step) => `  (${step.reason.replace(/\s+/g, ' ').trim().slice(0, 60)})  ${step.command}`;
  const losing = shown.filter((step) => step.losing);
  const safe = shown.filter((step) => !step.losing);
  const more = keptState.steps.length - shown.length;
  return [].concat(
    safe.length > 0 ? [KEEP_HEAD, ...safe.map(line)] : [],
    losing.length > 0 ? (safe.length > 0 ? [] : [KEEP_HEAD]).concat(LOSE_HEAD, losing.map(line)) : [],
    more > 0 ? [`  ${more} more command${more === 1 ? '' : 's'}: the line "Cleanup" of verify.md lists them all`] : [],
  );
}

/** Remove one entry now, without the owner and phase rules: { removed, bytes, reason }. Used by created.remove. */
function removeEntry(ctx, entry, options) {
  needRepo(ctx);
  const force = Boolean(options && options.force);
  const w = world(ctx);
  const found = judge(ctx, w, entry, { force });
  if (found.action === 'gone') {
    created.markRemoved(ctx, entry.id, { how: found.how || 'missing', bytes: 0 });
    return { removed: true, bytes: 0, reason: 'it was already gone' };
  }
  if (found.action !== 'remove') return { removed: false, bytes: 0, reason: found.reason || 'kept' };
  const bytes = typeof found.bytes === 'number' ? found.bytes : path.isAbsolute(String(entry.ref)) ? created.sizeOf(entry.ref) : 0;
  const done = execute(ctx, w, entry, force);
  if (!done.ok) return { removed: false, bytes: 0, reason: done.reason };
  if (done.pid) proc.killTree(done.pid).catch(() => {});
  if (entry.kind === 'worktree') gitlib.git(w.top, ['worktree', 'prune']);
  created.markRemoved(ctx, entry.id, { how: done.how, bytes });
  return { removed: true, bytes, reason: null };
}

function carryOver(ctx, entries) {
  for (const entry of entries) {
    const made = created.add(ctx, { kind: entry.kind, ref: entry.ref, scope: entry.scope, feature: null, pid: entry.pid || 0, by: entry.by, meta: Object.assign({}, entry.meta, { feature: entry.feature }) });
    if (entry.kept) created.keep(ctx, made.id, entry.reason || 'kept');
  }
}

/**
 * After the approval of finish: remove what the feature created and shrink its control folder to the kept files: { bytes }.
 * <remarks>A worktree or a branch that the user keeps stays. The approved copies and baseline.json stay: /forge:fix reopens the feature, and verify and task start read them. acrows.json stays for the PR text.</remarks>
 */
function shrink(ctx) {
  needRepo(ctx);
  if (!ctx.feature) throw fail('ENOFEATURE', 'no forge feature on this branch');
  const store = require('./store');
  const state = store.control(ctx).state;
  if (state !== 'done') throw fail('ESTATE', `the feature is "${state}", not "done"`);
  const name = ctx.feature.name;
  let bytes = 0;
  const trees = listWorktrees(ctx.repo.top);
  const stays = (entry) => entry.kept && (entry.kind === 'branch' || (entry.kind === 'worktree' && trees.some((wt) => paths.same(wt.path, entry.ref))));
  for (const entry of created.list(ctx, { feature: name }).sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind))) {
    if (entry.kind !== 'image' && !stays(entry)) bytes += removeEntry(ctx, entry).bytes;
  }
  const before = created.sizeOf(ctx.feature.dir);
  carryOver(ctx, created.list(ctx, { feature: name }).filter((entry) => entry.file !== path.join(ctx.controlRoot, 'created.jsonl')));
  const kept = [ctx.feature.paths.approved, ctx.feature.paths.baseline, path.join(ctx.feature.dir, 'acrows.json')]
    .filter((file) => fs.existsSync(file))
    .map((file) => ({ file, aside: path.join(ctx.controlRoot, `.kept-${name}-${process.pid}-${path.basename(file)}`) }));
  kept.forEach((item) => fs.renameSync(item.file, item.aside));
  try {
    store.removeFeature(ctx, { keepLedger: true });
  } finally {
    kept.forEach((item) => fs.renameSync(item.aside, item.file));
  }
  return { bytes: bytes + Math.max(0, before - created.sizeOf(ctx.feature.dir)) };
}

function readRepos(personal) {
  try {
    const stored = JSON.parse(fs.readFileSync(path.join(personal, 'cache', 'repos.json'), 'utf8'));
    return stored && Array.isArray(stored.repos) ? stored.repos : [];
  } catch (err) {
    return [];
  }
}

function featuresOf(commonDir) {
  const root = path.join(commonDir, 'forge');
  let reg;
  try {
    reg = registry.read(root);
  } catch (err) {
    return [];
  }
  const seen = new Map();
  for (const branch of Object.keys(reg.branches)) {
    const item = reg.branches[branch];
    if ((item.kind || 'feature') === 'child' || seen.has(item.feature)) continue;
    seen.set(item.feature, { name: item.feature, state: item.state || null, bytes: created.sizeOf(path.join(root, item.feature)) });
  }
  return Array.from(seen.values());
}

function isTempRootOf(row) {
  return typeof row.hash === 'string' && /^[0-9a-f]{12}$/.test(row.hash) && typeof row.tempRoot === 'string'
    && paths.same(row.tempRoot, path.join(os.tmpdir(), 'forge-' + row.hash));
}

/** Leftovers of every repo this machine knows (cache/repos.json): [{ hash, commonDir, exists, tempRoot, tempBytes, features }]. */
function machine(personal) {
  return readRepos(personal).filter((row) => row && typeof row.commonDir === 'string').map((row) => {
    const exists = fs.existsSync(row.commonDir);
    const tempOk = isTempRootOf(row);
    return {
      hash: row.hash, commonDir: row.commonDir, exists, tempRoot: tempOk ? row.tempRoot : null,
      tempBytes: tempOk ? created.sizeOf(row.tempRoot) : 0, features: exists ? featuresOf(row.commonDir) : [],
    };
  });
}

/** Remove the temp roots of repos that no longer exist and forget those repos: { removed: [{ hash, bytes }], bytes }. */
function machineClean(personal) {
  const removed = [];
  for (const row of machine(personal)) {
    if (row.exists) continue;
    let bytes = 0;
    if (row.tempRoot) {
      let st = null;
      try {
        st = fs.lstatSync(row.tempRoot);
      } catch (err) {
        st = null;
      }
      if (st && st.isSymbolicLink()) continue;
      if (st) {
        bytes = row.tempBytes;
        fs.rmSync(row.tempRoot, { recursive: true, force: true, maxRetries: 3 });
      }
    }
    removed.push({ hash: row.hash, bytes });
  }
  if (removed.length > 0) {
    const gone = new Set(removed.map((item) => item.hash));
    cache.update({ personal }, 'repos', (stored) => ({ repos: (stored && Array.isArray(stored.repos) ? stored.repos : []).filter((row) => !gone.has(row.hash)) }));
  }
  return { removed, bytes: removed.reduce((sum, item) => sum + item.bytes, 0) };
}

module.exports = { plan, apply, check, kept, keptLines, keepIds, quote, scanUnknown, shrink, machine, machineClean, removeEntry, pathCheck, leftoversOf, removable };
