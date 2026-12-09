'use strict';
const fs = require('node:fs');
const path = require('node:path');
const wtmark = require('./wtmark');

const FILE = 'slots.json';
const MAX_SLOT = 3;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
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

function isRow(row) {
  return row !== null && typeof row === 'object' && Number.isInteger(row.slot) && row.slot >= 0 && row.slot <= MAX_SLOT
    && typeof row.path === 'string' && row.path !== '';
}

/** Rows of slots.json: [{ slot, path, branch }]. A missing or broken file gives []. */
function read(controlRoot) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(controlRoot, FILE), 'utf8').replace(/^﻿/, ''));
    return Array.isArray(data.slots) ? data.slots.filter(isRow) : [];
  } catch (err) {
    return [];
  }
}

function samePath(a, b) {
  return require('./paths').same(a, b);
}

/** Slot number of a checkout folder; 0 for the main checkout and for an unknown folder. */
function slotOf(controlRoot, checkoutTop) {
  if (typeof controlRoot !== 'string' || typeof checkoutTop !== 'string') return 0;
  const row = read(controlRoot).find((item) => samePath(item.path, checkoutTop));
  return row ? row.slot : 0;
}

/** The row of slots.json of a checkout folder: { slot, path, branch, item, program }, or null for the main checkout and an unknown folder. */
function rowOf(controlRoot, checkoutTop) {
  if (typeof controlRoot !== 'string' || typeof checkoutTop !== 'string') return null;
  const row = read(controlRoot).find((item) => item.slot > 0 && samePath(item.path, checkoutTop));
  if (!row) return null;
  return { slot: row.slot, path: row.path, branch: row.branch || null, item: typeof row.item === 'string' ? row.item : null, program: typeof row.program === 'string' ? row.program : null };
}

function branchOf(top) {
  const repo = require('./gitdir').findRepo(top);
  return repo && repo.head ? repo.head.branch : null;
}

function withMain(ctx, rows) {
  const mainTop = wtmark.mainTop(ctx.repo);
  const rest = rows.filter((row) => row.slot !== 0);
  return [{ slot: 0, path: mainTop, branch: branchOf(mainTop) }].concat(rest).sort((a, b) => a.slot - b.slot);
}

/** Every checkout of the repository: [{ slot, path, branch, feature, exists }]. Slot 0 is the main checkout. */
function listCheckouts(ctx) {
  if (!ctx || !ctx.repo || !ctx.controlRoot) return [];
  let branches = {};
  try {
    branches = require('./registry').read(ctx.controlRoot).branches;
  } catch (err) {
    branches = {};
  }
  return withMain(ctx, read(ctx.controlRoot)).map((row) => {
    const exists = fs.existsSync(row.path);
    const branch = (exists && branchOf(row.path)) || row.branch || null;
    const record = branch !== null && Object.prototype.hasOwnProperty.call(branches, branch) ? branches[branch] : null;
    return { slot: row.slot, path: row.path, branch, feature: record ? record.feature : null, exists };
  });
}

// #region Add

function programOf(ctx) {
  const refusal = fail('ESLOT_NOT_PROGRAM', 'refused: only a program (tier L) has parallel features');
  if (!ctx.feature) throw refusal;
  const own = ctx.feature.control;
  if (own.kind === 'program') return { name: ctx.feature.name, control: own, dir: ctx.feature.dir };
  if (typeof own.program !== 'string' || own.program === '') throw refusal;
  const dir = path.join(ctx.controlRoot, own.program);
  const record = require('./control').loadInfo(dir).control;
  if (record.kind !== 'program') throw refusal;
  return { name: own.program, control: record, dir };
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  } catch (err) {
    return null;
  }
}

function roadmapOf(ctx, program, lib) {
  const docsRel = program.control.docsPath;
  const parts = typeof docsRel === 'string' ? docsRel.split('/') : [];
  const approved = readText(path.join(program.dir, 'approved', 'product', ...parts, 'roadmap.md'));
  const text = approved !== null ? approved : readText(path.join(wtmark.mainTop(ctx.repo), ...parts, 'roadmap.md'));
  if (!lib || typeof lib.parseRoadmap !== 'function' || typeof lib.parallelSets !== 'function' || text === null) {
    throw fail('ESLOT_NO_ROADMAP', `refused: the roadmap of the program "${program.name}" cannot be read`);
  }
  const items = lib.parseRoadmap(text).items || [];
  return { items, sets: lib.parallelSets(items) || [] };
}

function idsOf(set) {
  return (Array.isArray(set) ? set : []).map((entry) => (typeof entry === 'string' ? entry : entry && entry.id));
}

function mayRunTogether(sets, a, b) {
  return sets.some((set) => idsOf(set).includes(a.id) && idsOf(set).includes(b.id));
}

/** The branch of a roadmap item, with the branch prefix that the intake of this repository proposes. */
function branchFor(item, mainTop) {
  const repocheck = optional('repocheck');
  if (repocheck && typeof repocheck.proposeBranch === 'function' && typeof mainTop === 'string') {
    try {
      return repocheck.proposeBranch(mainTop, item.slug).name;
    } catch (err) {
      return `feature/${item.slug}`;
    }
  }
  return `feature/${item.slug}`;
}

function openItems(items, rows, mainTop) {
  const open = rows.filter((row) => fs.existsSync(row.path));
  return items.filter((item) => open.some((row) => (typeof row.item === 'string' ? row.item === item.id : row.branch === branchFor(item, mainTop))));
}

function refExists(top, branch) {
  return require('./git').git(top, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).code === 0;
}

function freeSlot(rows) {
  for (let slot = 1; slot <= MAX_SLOT; slot += 1) {
    if (!rows.some((row) => row.slot === slot)) return slot;
  }
  return null;
}

function plan(ctx, itemOrSlug, deps) {
  const paths = require('./paths');
  const program = programOf(ctx);
  const lib = deps && Object.prototype.hasOwnProperty.call(deps, 'program') ? deps.program : optional('program');
  const roadmap = roadmapOf(ctx, program, lib);
  const item = roadmap.items.find((row) => row.id === itemOrSlug || row.slug === itemOrSlug);
  if (!item || !paths.validFeatureName(item.slug)) throw fail('ESLOT_UNKNOWN', `refused: "${itemOrSlug}" is not an item of the roadmap`);
  const mainTop = wtmark.mainTop(ctx.repo);
  const rows = withMain(ctx, read(ctx.controlRoot)).filter((row) => row.slot === 0 || fs.existsSync(row.path));
  const slot = freeSlot(rows);
  if (slot === null) throw fail('ESLOT_FULL', `refused: ${MAX_SLOT} feature checkouts are open; finish one first`);
  const branch = branchFor(item, mainTop);
  const target = path.join(path.dirname(mainTop), `${path.basename(mainTop)}-${item.slug}`);
  if (fs.existsSync(target)) throw fail('ESLOT_EXISTS', `refused: folder ${target} exists`);
  if (refExists(mainTop, branch)) throw fail('ESLOT_EXISTS', `refused: branch ${branch} exists`);
  const blocker = openItems(roadmap.items, rows, mainTop).find((open) => open.id !== item.id && !mayRunTogether(roadmap.sets, item, open));
  if (blocker) {
    throw fail('ESLOT_LINKED', `refused: ${item.id} cannot run next to ${blocker.id}: the roadmap links them (dependency or shared hot area)`);
  }
  const base = program.control.base || {};
  const start = base.ref || base.sha;
  if (typeof start !== 'string' || start === '') throw fail('ESLOT_NO_BASE', `refused: the program "${program.name}" has no base branch`);
  return { item, mainTop, rows, slot, branch, target, start, program: program.name };
}

function stored(row) {
  const out = { slot: row.slot, path: row.path, branch: row.branch };
  if (typeof row.item === 'string') out.item = row.item;
  if (typeof row.program === 'string') out.program = row.program;
  return out;
}

function save(ctx, rows) {
  const { withLockSync } = require('./lock');
  const { writeJsonAtomic } = require('./jsonfile');
  fs.mkdirSync(ctx.controlRoot, { recursive: true, mode: 0o700 });
  withLockSync(path.join(ctx.controlRoot, 'slots.lock'), () => {
    writeJsonAtomic(path.join(ctx.controlRoot, FILE), { v: 1, slots: rows.map(stored) });
  }, { timeoutMs: 5000, staleMs: 30000 });
}

/**
 * Create the checkout of a second feature of a program in the lowest free slot: { path, branch, slot, item, slug }.
 * @remarks The row of slots.json keeps the roadmap item and the program name, so the intake in that checkout can find both.
 * It is a linked git worktree that shares the branches of the main checkout, so it cannot be a clone: under the sandbox it refuses with ESLOT_SANDBOX and the command for the user's own terminal.
 */
function addCheckout(ctx, itemOrSlug, options) {
  const created = require('./created');
  const { gitOk } = require('./git');
  if (!ctx || !ctx.repo) throw fail('EREPO', 'refused: not inside a git repository');
  const p = plan(ctx, String(itemOrSlug || ''), options && options.deps);
  const tree = created.add(ctx, { kind: 'worktree', path: p.target, scope: 'feature', meta: { purpose: 'feature-checkout', slot: p.slot } });
  const ref = created.add(ctx, { kind: 'branch', name: p.branch, scope: 'feature', meta: { purpose: 'feature-checkout' } });
  try {
    gitOk(p.mainTop, ['worktree', 'add', '--quiet', '-b', p.branch, p.target, p.start]);
  } catch (err) {
    require('./git').git(p.mainTop, ['branch', '-D', p.branch]);
    created.markRemoved(ctx, tree.id, { how: 'failed' });
    created.markRemoved(ctx, ref.id, { how: 'failed' });
    if (!/operation not permitted|permission denied|read-only file system/i.test(String(err.stderr || err.message))) throw err;
    const cli = path.join(ctx.pluginRoot, 'scripts', 'cli.js');
    throw fail('ESLOT_SANDBOX', `refused: git cannot write the new checkout from here (the Claude Code sandbox blocks .git/worktrees and folders outside the project). The user runs it in a terminal: cd "${p.mainTop}" && node "${cli}" wt add ${p.item.id}`);
  }
  save(ctx, p.rows.concat([{ slot: p.slot, path: p.target, branch: p.branch, item: p.item.id, program: p.program }]).sort((a, b) => a.slot - b.slot));
  const pathRel = path.relative(p.mainTop, p.target).split(path.sep).join('/');
  ctx.append('wt.added', { item: p.item.id, slug: p.item.slug, branch: p.branch, pathRel, slot: p.slot });
  return { path: p.target, branch: p.branch, slot: p.slot, item: p.item.id, slug: p.item.slug };
}

// #endregion

module.exports = { slotOf, rowOf, listCheckouts, addCheckout, read, MAX_SLOT, FILE };
