'use strict';
const fs = require('node:fs');
const path = require('node:path');
const wtmark = require('./wtmark');

const SHA = /^[0-9a-f]{7,64}$/;
const STOP = ' Stop and report BLOCKED.';
const MAX_LIST = 20;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function short(sha) {
  return String(sha || '').slice(0, 7);
}

function optional(name) {
  const file = path.join(__dirname, name + '.js');
  try {
    require.resolve(file);
  } catch (err) {
    return null;
  }
  return require(file);
}

function dep(deps, name) {
  if (deps && Object.prototype.hasOwnProperty.call(deps, name)) return deps[name];
  return optional(name);
}

// #region Globs

function globToRe(glob) {
  let re = '';
  const text = String(glob).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '/**');
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '*' && text[i + 1] === '*') {
      i += 1;
      if (text[i + 1] === '/') {
        i += 1;
        re += '(?:.*/)?';
      } else {
        re += '.*';
      }
    } else if (ch === '*') {
      re += '[^/]*';
    } else if (ch === '?') {
      re += '[^/]';
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp('^' + re + '$', 'i');
}

/** True when a repo-relative path matches a glob. A glob without "/" matches the file name in any folder. Case is ignored. */
function matchGlob(glob, relPath) {
  if (typeof glob !== 'string' || glob.trim() === '') return false;
  const rel = String(relPath).replace(/\\/g, '/');
  const pattern = glob.trim();
  const target = pattern.replace(/\/$/, '').includes('/') ? rel : rel.split('/').pop();
  return globToRe(pattern).test(target) || globToRe(pattern.replace(/\/$/, '') + '/**').test(rel);
}

function firstMatch(globs, relPath) {
  return (globs || []).find((glob) => matchGlob(glob, relPath)) || null;
}

// #endregion

// #region Feature

function withFeature(ctx, name) {
  const store = require('./store');
  const reg = store.registry.read(ctx.controlRoot);
  const main = store.registry.mainBranchOf(reg, name);
  if (!main) return null;
  const featurePaths = store.paths.featurePaths(ctx.controlRoot, name);
  const record = store.controlLib.loadInfo(featurePaths.dir).control;
  const docsRel = typeof record.docsPath === 'string' ? record.docsPath : null;
  return {
    feature: {
      name, dir: featurePaths.dir, docsRel, docsAbs: docsRel === null ? null : path.join(ctx.repo.top, ...docsRel.split('/')),
      paths: featurePaths, control: record, refolded: false,
    },
    lookup: {
      armed: true, ambiguous: false, feature: name, kind: reg.branches[main].kind || 'feature', state: reg.branches[main].state || null,
      via: 'agent-worktree', branch: ctx.branch, record: reg.branches[main], recordBranch: main,
    },
  };
}

function openWaveBases(events) {
  const closed = new Set(events.filter((e) => e.type === 'wave.merged' || e.type === 'wave.aborted').map((e) => e.data.wave));
  return events.filter((e) => e.type === 'wave.started' && !closed.has(e.data.wave)).map((e) => e.data.base);
}

/** Commits that forge gave out as a base for this feature: the open wave and every brief. */
function givenBases(view) {
  const store = require('./store');
  const events = store.events(view, { type: ['brief.written', 'wave.started', 'wave.merged', 'wave.aborted'] });
  const briefs = events.filter((e) => e.type === 'brief.written').map((e) => e.data.base);
  return briefs.concat(openWaveBases(events)).filter((base) => typeof base === 'string' && SHA.test(base));
}

function fits(ctx, view, sha) {
  const { git } = require('./git');
  const head = git(ctx.repo.top, ['rev-parse', '--verify', '--quiet', `refs/heads/${view.lookup.recordBranch}^{commit}`]);
  if (head.code !== 0) return false;
  if (git(ctx.repo.top, ['merge-base', '--is-ancestor', sha, head.stdout.trim()]).code !== 0) return false;
  return givenBases(view).some((base) => sha.startsWith(base));
}

function pickFeature(ctx, sha) {
  if (ctx.lookup && ctx.lookup.ambiguous) {
    const views = (ctx.lookup.candidates || []).map((name) => withFeature(ctx, name)).filter(Boolean);
    const good = views.filter((view) => fits(ctx, view, sha));
    if (good.length !== 1) {
      throw fail('EWT_AMBIGUOUS', `refused: two forge features are open in this repository and ${short(sha)} fits none or both.${STOP}`);
    }
    ctx.feature = good[0].feature;
    ctx.lookup = good[0].lookup;
    ctx.forget();
    return;
  }
  if (!ctx.feature) throw fail('ENOFEATURE', `refused: no forge feature is open in this repository.${STOP}`);
  const view = { feature: ctx.feature, lookup: ctx.lookup, controlRoot: ctx.controlRoot };
  if (!fits(ctx, view, sha)) {
    throw fail('EWT_BAD_SHA', `refused: commit ${short(sha)} is not a base that forge gave out (no open wave and no brief has it).${STOP}`);
  }
}

// #endregion

// #region Sync

function resolveSha(top, sha) {
  const { git } = require('./git');
  const text = typeof sha === 'string' ? sha.trim().toLowerCase() : '';
  const r = SHA.test(text) ? git(top, ['rev-parse', '--verify', '--quiet', `${text}^{commit}`]) : { code: 1 };
  if (r.code !== 0) throw fail('EWT_NO_SHA', `refused: commit ${short(text) || '(none)'} is not in this repository.${STOP}`);
  return r.stdout.trim();
}

function idOf(top) {
  const name = path.basename(top);
  const agent = /^agent-(.+)$/.exec(name);
  const raw = agent ? agent[1].slice(0, 8) : name;
  return raw.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'wt';
}

function approvedVerify(ctx, deps) {
  const plandoc = dep(deps, 'plandoc');
  if (!plandoc || typeof plandoc.loadContract !== 'function') return {};
  try {
    const contract = plandoc.loadContract(ctx, { approved: true });
    return (contract && contract.verify) || {};
  } catch (err) {
    return {};
  }
}

function localSetupOf(ctx, deps) {
  const list = approvedVerify(ctx, deps)['local-setup'];
  return Array.isArray(list) ? list : [];
}

/** Make the start folders of the "results" globs, so a test run in the worktree can write its report. */
function makeResultFolders(ctx, top, deps) {
  const verify = approvedVerify(ctx, deps);
  try {
    require('./runner').makeResultFolders(verify, path.join(top, ...String(verify.cwd || '.').split(/[\\/]/)));
  } catch (err) {
    return;
  }
}

function safeRel(rel) {
  if (typeof rel !== 'string' || rel.trim() === '') return null;
  const clean = rel.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (path.isAbsolute(clean) || /^[A-Za-z]:/.test(clean)) return null;
  const parts = clean.split('/').filter((part) => part !== '');
  if (parts.length === 0 || parts.some((part) => part === '..' || part === '.' || part.toLowerCase() === '.git')) return null;
  return parts.join('/');
}

function lstatOf(file) {
  try {
    return fs.lstatSync(file);
  } catch (err) {
    return null;
  }
}

/** Copy each local-setup path from the main checkout when it exists there and is missing in the target: { copied: [rel] }. */
function prepareCheckout(mainTop, targetTop, localSetup) {
  const copied = [];
  for (const item of Array.isArray(localSetup) ? localSetup : []) {
    const rel = safeRel(item);
    if (rel === null || copied.includes(rel)) continue;
    const from = path.join(mainTop, ...rel.split('/'));
    const to = path.join(targetTop, ...rel.split('/'));
    const st = lstatOf(from);
    if (!st || st.isSymbolicLink() || lstatOf(to)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (st.isDirectory()) fs.cpSync(from, to, { recursive: true, errorOnExist: false, force: false });
    else if (st.isFile()) fs.copyFileSync(from, to);
    else continue;
    copied.push(rel);
  }
  return { copied };
}

function relOf(mainTop, top) {
  return path.relative(mainTop, top).split(path.sep).join('/');
}

function resultOf(mark, mainTop, top, already) {
  return {
    branch: mark.branch, agentBranch: mark.agentBranch || null, agentHead: mark.agentHead || null, base: mark.base,
    worktreeRel: relOf(mainTop, top), copied: Array.isArray(mark.copied) ? mark.copied : [], already,
  };
}

/** Move an agent worktree to a base commit that forge gave out, and mark it: { branch, agentBranch, agentHead, base, worktreeRel, copied, already }. */
function sync(ctx, sha, options) {
  const deps = options && options.deps;
  const { git, gitOk, statusPorcelain, headSha, currentBranch } = require('./git');
  const store = require('./store');
  const created = require('./created');
  const repo = ctx.repo;
  if (!repo || !wtmark.isAgentWorktree(repo)) {
    throw fail('EWT_NOT_AGENT', `refused: not an agent worktree: wt sync runs only inside <repo>/.claude/worktrees/*.${STOP}`);
  }
  const top = repo.top;
  const mainTop = wtmark.mainTop(repo);
  const full = resolveSha(top, sha);
  const old = wtmark.readMark(repo);
  if (old) {
    if (old.base === full) return resultOf(old, mainTop, top, true);
    throw fail('EWT_OTHER_SHA', `refused: this worktree is already synced to ${short(old.base)}, not to ${short(full)}.${STOP}`);
  }
  if (statusPorcelain(top).length > 0) {
    throw fail('EWT_DIRTY', `refused: this worktree has changes: wt sync must be your first command.${STOP}`);
  }
  pickFeature(ctx, full);
  const feature = ctx.feature.name;
  const branch = `forge/${feature}/wt-${idOf(top)}`;
  const agentBranch = currentBranch(top);
  const agentHead = headSha(top);
  if (git(top, ['check-ref-format', '--branch', branch]).code !== 0) throw fail('EWT_BRANCH', `refused: "${branch}" is not a legal branch name.${STOP}`);
  created.add(ctx, { kind: 'worktree', path: top, scope: 'feature', meta: { purpose: 'agent-worktree' } });
  created.add(ctx, { kind: 'branch', name: branch, scope: 'feature', meta: { purpose: 'agent-worktree' } });
  if (agentBranch) created.add(ctx, { kind: 'branch', name: agentBranch, scope: 'feature', meta: { purpose: 'agent-worktree' } });
  gitOk(top, ['switch', '--quiet', '-C', branch, full]);
  store.addChild(ctx, branch);
  const copied = prepareCheckout(mainTop, top, localSetupOf(ctx, deps)).copied;
  makeResultFolders(ctx, top, deps);
  const mark = wtmark.writeMark(repo, {
    feature, base: full, branch, agentBranch, agentHead, main: mainTop, task: null, copied, syncedAt: ctx.now().toISOString(),
  });
  ctx.reload();
  ctx.append('wt.synced', { branch, agentBranch, base: full, worktreeRel: relOf(mainTop, top) });
  return resultOf(mark, mainTop, top, false);
}

// #endregion

// #region Check

function sameCheckout(ctx, mark, checkout) {
  if (typeof checkout !== 'string' || checkout === '') return false;
  const store = require('./store');
  const rel = relOf(mark.main || wtmark.mainTop(ctx.repo), ctx.repo.top);
  if (checkout.replace(/\\/g, '/') === rel || checkout === mark.branch) return true;
  return path.isAbsolute(checkout) && store.paths.same(checkout, ctx.repo.top);
}

function openTask(ctx, mark) {
  const store = require('./store');
  if (typeof mark.task === 'string' && mark.task !== '') return mark.task;
  const event = store.lastEvent(ctx, 'task.started', (e) => sameCheckout(ctx, mark, e.data.checkout));
  if (!event || typeof event.data.task !== 'string') return null;
  wtmark.setTask(ctx.repo, event.data.task);
  return event.data.task;
}

function heldOf(ctx, task) {
  const store = require('./store');
  const held = {};
  for (const event of store.events(ctx, { type: 'task.started', where: (e) => e.data.task === task })) {
    Object.assign(held, event.data.tests || {});
  }
  return Object.keys(held);
}

function parallelRules(ctx) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(ctx.pluginRoot, 'rules', 'parallel.json'), 'utf8').replace(/^﻿/, ''));
    return { hot: Array.isArray(data.hot) ? data.hot : [], protected: Array.isArray(data.protected) ? data.protected : [] };
  } catch (err) {
    return { hot: [], protected: [] };
  }
}

function waveOf(ctx, task, deps) {
  const wavestore = dep(deps, 'wavestore');
  if (!wavestore || typeof wavestore.openWave !== 'function') return null;
  const wave = wavestore.openWave(ctx);
  const tasks = wave && Array.isArray(wave.tasks) ? wave.tasks : [];
  return tasks.some((item) => item.task === task) ? wave : null;
}

function planScope(ctx, task, deps) {
  const plandoc = dep(deps, 'plandoc');
  const noPlan = fail('EWT_NO_PLAN', `refused: the approved plan has no files for task ${task}: wt check cannot judge the scope.${STOP}`);
  if (!plandoc || typeof plandoc.loadContract !== 'function' || typeof plandoc.parseTasks !== 'function') throw noPlan;
  const approved = require('./approved');
  const contract = plandoc.loadContract(ctx, { approved: true }) || {};
  const found = approved.textOf(ctx, `${ctx.feature.docsRel}/${contract.source || 'plan.md'}`);
  const card = found ? plandoc.parseTasks(found.text).find((item) => item.id === task) : null;
  if (!card || !Array.isArray(card.files) || card.files.length === 0) throw noPlan;
  return { files: card.files, protected: Array.isArray(contract.protected) ? contract.protected : [] };
}

/** Scope of a task: { files, held, others: [{ task, files }], hot, protected }. The open wave wins over the plan. */
function scopeOf(ctx, task, deps) {
  const rules = parallelRules(ctx);
  const wave = waveOf(ctx, task, deps);
  const held = heldOf(ctx, task);
  if (wave) {
    const own = wave.tasks.find((item) => item.task === task);
    return {
      files: own.files || [], held: held.concat(own.held || []),
      others: wave.tasks.filter((item) => item.task !== task).map((item) => ({ task: item.task, files: item.files || [] })),
      hot: rules.hot.concat(wave.hot || []), protected: rules.protected.concat(wave.protected || []),
    };
  }
  const plan = planScope(ctx, task, deps);
  return { files: plan.files, held, others: [], hot: rules.hot, protected: rules.protected.concat(plan.protected) };
}

function underDocs(ctx, rel) {
  const docs = ctx.feature.docsRel;
  if (!docs) return false;
  const low = rel.toLowerCase();
  const base = docs.toLowerCase().replace(/\/+$/, '');
  return low === base || low.startsWith(base + '/');
}

/** Why a changed path is out of scope, 'extra' for an accepted extra file, or null for a file of the task. */
function judgePath(ctx, scope, rel) {
  if (underDocs(ctx, rel)) return 'docs';
  if (firstMatch(scope.files, rel) || scope.held.some((held) => held.toLowerCase() === rel.toLowerCase())) return null;
  if (firstMatch(scope.hot, rel)) return 'hot';
  if (firstMatch(scope.protected, rel)) return 'protected';
  const other = scope.others.find((item) => firstMatch(item.files, rel));
  return other ? `file of ${other.task}` : 'extra';
}

function changedPaths(top, base) {
  const { gitOk, statusPorcelain } = require('./git');
  const names = new Set(gitOk(top, ['diff', '--name-only', '-z', base]).split('\0').filter((name) => name !== ''));
  const status = statusPorcelain(top);
  for (const entry of status) names.add(entry.path);
  return { paths: Array.from(names).sort(), clean: status.length === 0 };
}

function isGreen(ctx, task) {
  const store = require('./store');
  const event = store.lastEvent(ctx, 'task.green', (e) => e.data.task === task);
  const passed = event !== null && event.data.ok !== false && (event.data.ok === true || event.data.verdict === 'pass');
  if (!passed || !event.data.tree) return false;
  return event.data.tree === ctx.live.tree();
}

/** Scope check of a synced worktree: { ok, task, files, extra, outOfScope: [{ path, why }], clean, commits, green, branch, head }. */
function check(ctx, options) {
  const opts = options || {};
  const { gitOk, headSha } = require('./git');
  const mark = ctx.repo ? wtmark.readMark(ctx.repo) : null;
  if (!mark || !ctx.feature || mark.feature !== ctx.feature.name) {
    throw fail('EWT_NO_MARK', 'refused: this worktree is not synced: run forgectl wt sync <sha> first');
  }
  const task = openTask(ctx, mark);
  if (!task) throw fail('EWT_NO_TASK', 'refused: no task was started in this worktree: run forgectl task start <T> first');
  const scope = scopeOf(ctx, task, opts.deps);
  const top = ctx.repo.top;
  const changed = changedPaths(top, mark.base);
  const extra = [];
  const outOfScope = [];
  let files = 0;
  for (const rel of changed.paths) {
    const why = judgePath(ctx, scope, rel);
    if (why === null) files += 1;
    else if (why === 'extra') extra.push(rel);
    else outOfScope.push({ path: rel, why });
  }
  const result = {
    ok: outOfScope.length === 0, task, files, extra, outOfScope, clean: changed.clean,
    commits: Number(gitOk(top, ['rev-list', '--count', `${mark.base}..HEAD`])) || 0,
    green: null, branch: mark.branch, head: headSha(top), final: Boolean(opts.final),
  };
  if (!opts.final) return result;
  result.green = isGreen(ctx, task);
  result.ok = result.ok && result.clean && result.commits > 0 && result.green;
  ctx.append(result.ok ? 'wt.ready' : 'wt.rejected', {
    task, branch: mark.branch, head: result.head, files, extra: extra.slice(0, MAX_LIST),
    outOfScope: outOfScope.slice(0, MAX_LIST).map((item) => item.path),
  });
  return result;
}

// #endregion

// #region Worktrees

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function parseWorktrees(text) {
  const rows = [];
  let row = null;
  for (const line of String(text).split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      row = { path: line.slice('worktree '.length), branch: null, locked: false, pid: null, alive: false };
      rows.push(row);
    } else if (row && line.startsWith('branch refs/heads/')) {
      row.branch = line.slice('branch refs/heads/'.length);
    } else if (row && (line === 'locked' || line.startsWith('locked '))) {
      row.locked = true;
      const pid = /\bpid[ :=]+(\d+)/i.exec(line);
      row.pid = pid ? Number(pid[1]) : null;
    }
  }
  return rows;
}

/** Worktrees of a repository with their lock: [{ path, branch, locked, pid, alive }]. */
function lockInfo(top) {
  const { gitOk } = require('./git');
  const rows = parseWorktrees(gitOk(top, ['worktree', 'list', '--porcelain']));
  for (const row of rows) row.alive = row.locked && pidAlive(row.pid);
  return rows;
}

/** Remove a linked worktree; a locked one is unlocked first: { removed, wasLocked }. */
function removeWorktree(top, target) {
  const { git } = require('./git');
  const store = require('./store');
  const row = lockInfo(top).find((item) => store.paths.same(item.path, target));
  if (!row) return { removed: false, wasLocked: false };
  if (row.locked) git(top, ['worktree', 'unlock', row.path]);
  const r = git(top, ['worktree', 'remove', '--force', row.path]);
  return { removed: r.code === 0, wasLocked: row.locked };
}

// #endregion

module.exports = { sync, check, prepareCheckout, removeWorktree, lockInfo, matchGlob, parseWorktrees, scopeOf, givenBases };
