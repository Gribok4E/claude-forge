'use strict';
const fs = require('node:fs');
const path = require('node:path');
const waveplan = require('./waveplan');

const FINAL_TASK_STATES = ['merged', 'conflict', 'guilty'];
const BLIND_LOCK_MS = 60 * 60 * 1000;
const MAX_CARD_GLOBS = 4;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function needFeature(ctx) {
  if (!ctx || !ctx.feature) throw fail('ENOFEATURE', 'no forge feature here');
  return ctx.feature;
}

function short(sha) {
  return String(sha || '').slice(0, 7);
}

// #region Files

function wavesDir(ctx) {
  return path.join(needFeature(ctx).dir, 'waves');
}

function fileOf(ctx, id) {
  return path.join(wavesDir(ctx), id + '.json');
}

function readRecord(file) {
  try {
    const record = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
    return record && typeof record === 'object' && typeof record.id === 'string' && Array.isArray(record.tasks) ? record : null;
  } catch (err) {
    return null;
  }
}

function numberOf(id) {
  const m = /^w(\d+)$/.exec(String(id));
  return m ? Number(m[1]) : 0;
}

/** Every wave record of the feature, oldest first. A broken file is left out. */
function allWaves(ctx) {
  if (!ctx || !ctx.feature) return [];
  let names = [];
  try {
    names = fs.readdirSync(wavesDir(ctx)).filter((name) => /^w\d+\.json$/.test(name));
  } catch (err) {
    return [];
  }
  return names.map((name) => readRecord(path.join(wavesDir(ctx), name))).filter(Boolean).sort((a, b) => numberOf(a.id) - numberOf(b.id));
}

/** The open wave of the feature, or null. */
function openWave(ctx) {
  return allWaves(ctx).find((record) => record.state === 'open') || null;
}

/** Write a wave record. */
function saveWave(ctx, record) {
  require('./jsonfile').writeJsonAtomic(fileOf(ctx, record.id), record);
  return record;
}

// #endregion

// #region Rules and tree

/** rules/parallel.json with the defaults of waveplan filled in. A missing or broken file gives the defaults. */
function loadRules(ctx) {
  let data = null;
  try {
    data = JSON.parse(fs.readFileSync(path.join(ctx.pluginRoot, 'rules', 'parallel.json'), 'utf8').replace(/^﻿/, ''));
  } catch (err) {
    data = null;
  }
  return waveplan.withDefaults(data);
}

/** The code tree id of the checkout of ctx, without the docs folder of the feature. */
function codeTree(ctx) {
  const docsRel = ctx.feature && ctx.feature.docsRel ? ctx.feature.docsRel : null;
  return require('./treeid').codeTreeId(ctx.repo.top, { exclude: docsRel ? [docsRel] : [] });
}

// #endregion

// #region Create

function heldByTask(ctx) {
  const store = require('./store');
  const held = {};
  for (const event of store.events(ctx, { type: 'acceptance.held' })) {
    for (const file of Array.isArray(event.data.files) ? event.data.files : []) {
      if (!file || typeof file.path !== 'string' || typeof file.task !== 'string') continue;
      held[file.task] = (held[file.task] || []).filter((p) => p !== file.path).concat(file.path);
    }
  }
  return held;
}

/** Create the record of a new wave from a plan of waveplan.planWave: createWave(ctx, plan, base, mainTree) -> record. Throws EWAVE_OPEN, EWAVE_EMPTY. */
function createWave(ctx, plan, base, mainTree) {
  const feature = needFeature(ctx);
  const cards = plan && Array.isArray(plan.cards) ? plan.cards : [];
  if (cards.length < 2) throw fail('EWAVE_EMPTY', 'a wave needs at least 2 tasks');
  const all = allWaves(ctx);
  const open = all.find((record) => record.state === 'open');
  if (open) throw fail('EWAVE_OPEN', `wave ${open.id} is still open`);
  const held = heldByTask(ctx);
  const record = {
    v: 1,
    id: 'w' + (all.reduce((max, item) => Math.max(max, numberOf(item.id)), 0) + 1),
    feature: feature.name,
    milestone: waveplan.milestoneNumber(plan.milestone),
    state: 'open',
    base,
    mainTree,
    width: plan.width,
    startedAt: ctx.now().toISOString(),
    main: ctx.repo.top,
    hot: plan.hot || [],
    protected: plan.protected || [],
    tasks: cards.map((card) => ({
      task: card.task, title: card.title || '', files: card.files || [], held: held[card.task] || [], state: 'started',
      branch: null, worktreeRel: null, commit: null, extra: [],
    })),
  };
  return saveWave(ctx, record);
}

// #endregion

// #region States

function relOf(mainTop, top) {
  return path.relative(mainTop, top).split(path.sep).join('/');
}

/** The synced agent worktrees of a wave: [{ path, rel, branch, agentBranch, task, locked, pid, alive }]. */
function waveWorktrees(ctx, record) {
  const gitdir = require('./gitdir');
  const wtmark = require('./wtmark');
  const wtsync = require('./wtsync');
  const mainTop = record.main || ctx.repo.top;
  const out = [];
  for (const row of wtsync.lockInfo(mainTop)) {
    let repo = null;
    try {
      repo = gitdir.findRepo(row.path);
    } catch (err) {
      repo = null;
    }
    if (!repo || !repo.linked) continue;
    const mark = wtmark.readMark(repo);
    if (!mark || mark.feature !== record.feature || mark.base !== record.base) continue;
    out.push({
      path: repo.top, rel: relOf(mainTop, repo.top), branch: mark.branch, agentBranch: mark.agentBranch || null,
      task: typeof mark.task === 'string' && mark.task !== '' ? mark.task : null, locked: row.locked, pid: row.pid, alive: row.alive,
    });
  }
  return out;
}

function startSeq(ctx, record) {
  const event = require('./store').lastEvent(ctx, 'wave.started', (e) => e.data.wave === record.id);
  return event ? event.seq : 0;
}

function sameCheckout(tree, checkout) {
  if (typeof checkout !== 'string' || checkout === '') return false;
  const text = checkout.replace(/\\/g, '/');
  return text === tree.rel || text === tree.branch || (path.isAbsolute(checkout) && require('./paths').same(checkout, tree.path));
}

function treeOfTask(task, trees, started) {
  const byMark = trees.find((tree) => tree.task === task);
  if (byMark) return byMark;
  const checkout = started[task];
  return trees.find((tree) => tree.task === null && sameCheckout(tree, checkout)) || null;
}

function isLive(tree, record, nowMs) {
  if (!tree.locked) return false;
  if (tree.pid !== null) return tree.alive;
  return nowMs - Date.parse(record.startedAt) < BLIND_LOCK_MS;
}

function commitsOver(top, base, branch) {
  const { git } = require('./git');
  const count = git(top, ['rev-list', '--count', `${base}..refs/heads/${branch}`]);
  const head = git(top, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
  return { count: count.code === 0 ? Number(count.stdout.trim()) || 0 : 0, head: head.code === 0 ? head.stdout.trim() : null };
}

function liveState(ctx, record, item, facts) {
  const own = treeOfTask(item.task, facts.trees, facts.started);
  const ready = facts.ready[item.task];
  const branch = (ready && ready.data.branch) || (own && own.branch) || item.branch || null;
  const sync = branch ? facts.synced[branch] : null;
  const out = Object.assign({}, item, {
    branch,
    agentBranch: (own && own.agentBranch) || (sync && sync.data.agentBranch) || item.agentBranch || null,
    worktreeRel: (own && own.rel) || (sync && sync.data.worktreeRel) || item.worktreeRel || null,
    pid: own ? own.pid : null,
  });
  const over = branch ? commitsOver(ctx.repo.top, record.base, branch) : { count: 0, head: null };
  out.commit = over.count > 0 ? over.head : null;
  if (ready && over.count > 0) {
    out.state = 'ready';
    out.extra = Array.isArray(ready.data.extra) ? ready.data.extra : [];
  } else if (own ? isLive(own, record, facts.nowMs) : facts.trees.some((tree) => tree.task === null && isLive(tree, record, facts.nowMs))) {
    out.state = 'started';
  } else {
    out.state = 'dead';
  }
  return out;
}

/** The record with task states from git, the marks and the ledger. Tasks that are merged, in conflict or guilty keep their state. */
function withStates(ctx, record) {
  const store = require('./store');
  const since = startSeq(ctx, record);
  const events = store.events(ctx, { type: ['wt.ready', 'wt.synced', 'task.started'], since });
  const facts = { trees: waveWorktrees(ctx, record), ready: {}, synced: {}, started: {}, nowMs: ctx.now().getTime() };
  for (const event of events) {
    if (event.type === 'wt.ready') facts.ready[event.data.task] = event;
    else if (event.type === 'wt.synced') facts.synced[event.data.branch] = event;
    else facts.started[event.data.task] = event.data.checkout;
  }
  const tasks = record.tasks.map((item) => (FINAL_TASK_STATES.includes(item.state) ? item : liveState(ctx, record, item, facts)));
  return Object.assign({}, record, { tasks });
}

// #endregion

// #region History and card

function isFailed(event) {
  return event.data.result !== 'ok' || Object.keys(event.data.notMerged || {}).length > 0;
}

/** Past waves: history(ctx, milestone) -> { failedInMilestone, lastGains: [number] } (the gains of the last 2 merged waves of the feature). */
function history(ctx, milestone) {
  const store = require('./store');
  const wanted = waveplan.milestoneNumber(milestone);
  const events = store.events(ctx, { type: ['wave.started', 'wave.merged'] });
  const milestoneOf = {};
  for (const event of events) {
    if (event.type === 'wave.started') milestoneOf[event.data.wave] = waveplan.milestoneNumber(event.data.milestone);
  }
  const merged = events.filter((event) => event.type === 'wave.merged');
  return {
    failedInMilestone: merged.filter((event) => isFailed(event) && milestoneOf[event.data.wave] === wanted).length,
    lastGains: merged.map((event) => event.data.gain).filter((gain) => typeof gain === 'number').slice(-2),
  };
}

function someOf(list) {
  const head = list.slice(0, MAX_CARD_GLOBS).join(', ');
  return list.length > MAX_CARD_GLOBS ? `${head}, ...` : head;
}

/** The wave lines of a builder brief (at most 8), or [] when the task is in no open wave. */
function cardLines(ctx, taskId) {
  const wave = openWave(ctx);
  if (!wave || !wave.tasks.some((item) => item.task === taskId)) return [];
  const others = [].concat(...wave.tasks.filter((item) => item.task !== taskId).map((item) => item.files || []));
  const never = ['any docs file'];
  if ((wave.hot || []).length > 0) never.push(`${someOf(wave.hot)} (hot)`);
  if (others.length > 0) never.push(`files of other tasks: ${someOf(others)}`);
  return [
    `Wave ${wave.id}, base ${short(wave.base)}. Never change: ${never.join('; ')}`,
    'After "forgectl task green": run "forgectl wt check". Fix what it lists.',
    'Then: git add <each file you changed, by its path>   and   git commit -m "<message of the card>"',
    'Last command: forgectl wt check --final',
  ];
}

// #endregion

module.exports = { openWave, createWave, saveWave, withStates, history, cardLines, allWaves, loadRules, codeTree, waveWorktrees, fileOf };
