'use strict';
const fs = require('node:fs');
const path = require('node:path');
const hash = require('./hash');
const git = require('./git');
const specdoc = require('./specdoc');

const FILES = ['product.md', 'architecture.md', 'roadmap.md'];
const ITEM_ID = /^F-\d{2}$/;
const REQ_ID = /R-\d{3}/g;
const KINDS = ['platform', 'feature'];
const TIERS = ['S', 'M'];
const MODELS = ['integration', 'host'];
const PROSE = { 'product.md': 150, 'roadmap.md': 100 };
const MODEL_LINE = /^branch model:\s*([a-z-]+)\s*(?:\((D-\d{3})\))?\s*$/i;
const LATER_LINE = /^later:\s*(.*)$/i;
const COLUMNS = { id: ['f-nn', 'item', 'id'], title: ['title'], kind: ['kind'], covers: ['covers'], dependsOn: ['depends on', 'depends-on'], tier: ['tier'], size: ['size'], risk: ['risk'], hot: ['hot areas', 'hot'] };

function linesOf(text) {
  return hash.normalize(typeof text === 'string' ? text : '').split('\n');
}

function listOf(cell) {
  const text = String(cell || '').trim();
  if (text === '' || /^(-|none|n\/a)$/i.test(text)) return [];
  return text.split(/[,;]/).map((part) => part.trim().replace(/^`|`$/g, '')).filter(Boolean);
}

function slugOf(title) {
  return String(title || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
}

function isSeparator(row) {
  return row.length > 0 && row.every((cell) => /^:?-+:?$/.test(cell));
}

function readOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  } catch (err) {
    return null;
  }
}

function textAt(top, ref, rel) {
  const shown = git.git(top, ['show', `${ref}:${rel}`]);
  return shown.code === 0 ? shown.stdout : null;
}

// #region Parse

function columnMap(header) {
  const map = {};
  header.forEach((cell, index) => {
    const name = cell.toLowerCase();
    for (const key of Object.keys(COLUMNS)) if (map[key] === undefined && COLUMNS[key].includes(name)) map[key] = index;
  });
  return map;
}

function itemOf(row, map) {
  const cell = (key) => (map[key] === undefined ? '' : String(row[map[key]] || '').trim());
  const title = cell('title');
  return {
    id: cell('id'), title, kind: cell('kind').toLowerCase(), covers: listOf(cell('covers')), dependsOn: listOf(cell('dependsOn')),
    tier: cell('tier').toUpperCase(), size: cell('size'), risk: cell('risk'), hot: listOf(cell('hot')).map((name) => name.toLowerCase()), slug: slugOf(title),
  };
}

function itemRows(lines, errors) {
  const items = [];
  let map = null;
  let fence = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) fence = !fence;
    if (fence || !trimmed.startsWith('|')) continue;
    const row = specdoc.cells(trimmed);
    if (isSeparator(row)) continue;
    if (!map) {
      map = columnMap(row);
      const missing = Object.keys(COLUMNS).filter((key) => map[key] === undefined);
      if (missing.length > 0) errors.push(`the table "Items" has no column ${missing.map((key) => `"${COLUMNS[key][0]}"`).join(', ')}`);
      continue;
    }
    const item = itemOf(row, map);
    if (item.id !== '' && !/^<.*>$/.test(item.id)) items.push(item);
  }
  if (!map) errors.push('the section "Items" has no table');
  return items;
}

/** Parse roadmap.md: { name, items: [{ id, title, kind, covers, dependsOn, tier, size, risk, hot, slug }], later, model, errors }. */
function parseRoadmap(text) {
  const out = { name: '', items: [], later: [], model: null, errors: [] };
  const lines = linesOf(text);
  const head = lines.map((line) => /^# Roadmap:\s*(.+)$/.exec(line)).find(Boolean);
  out.name = head ? head[1].trim() : '';
  const all = specdoc.sections(text);
  if (!all.has('Items')) out.errors.push('the section "## Items" is missing');
  else out.items = itemRows(all.get('Items'), out.errors);
  let fence = false;
  for (const line of lines) {
    const trimmed = line.trim().replace(/^[-*]\s+/, '');
    if (/^```/.test(trimmed)) fence = !fence;
    if (fence) continue;
    const later = LATER_LINE.exec(trimmed);
    if (later) out.later.push(...(later[1].match(REQ_ID) || []));
    const model = MODEL_LINE.exec(trimmed);
    if (model && !out.model) out.model = { value: model[1].toLowerCase(), d: model[2] || null };
  }
  return out;
}

/** The requirement IDs that product.md defines, in order. */
function productRequirements(text) {
  const lines = specdoc.sections(text).get('Requirements') || [];
  const ids = [];
  for (const line of lines) {
    const found = /^\s*(?:[-*]\s+)?(?:\*\*)?(R-\d{3})\b/.exec(line);
    if (found && !ids.includes(found[1])) ids.push(found[1]);
  }
  return ids;
}

// #endregion

// #region Program record

function byName(ctx, name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || !ctx.controlRoot) return null;
  const dir = path.join(ctx.controlRoot, name);
  let record = null;
  try {
    record = require('./control').loadInfo(dir).control;
  } catch (err) {
    record = null;
  }
  return record && record.kind === 'program' ? { name, control: record, dir, own: false } : null;
}

/**
 * The program of this branch: { name, control, dir, docsRel, docsRoot, own }, or null. A feature of a program finds the record of its program.
 * @remarks options.program names the program. Use it on a branch that has no record of the program: a slot checkout, or the default branch with the model host.
 */
function programOf(ctx, options) {
  if (!ctx || !ctx.repo) return null;
  const wanted = options && options.program;
  const own = ctx.feature ? ctx.feature.control : null;
  let found = null;
  if (own && own.kind === 'program' && (!wanted || wanted === ctx.feature.name)) found = { name: ctx.feature.name, control: own, dir: ctx.feature.dir, own: true };
  else if (wanted) found = byName(ctx, wanted);
  else if (own && typeof own.program === 'string' && own.program !== '') found = byName(ctx, own.program);
  if (!found || typeof found.control.docsPath !== 'string' || found.control.docsPath === '') return null;
  found.docsRel = found.control.docsPath;
  found.docsRoot = path.posix.dirname(found.docsRel);
  return found;
}

/** The names of the program records of this repository, sorted. */
function programNames(ctx) {
  if (!ctx || !ctx.repo) return [];
  let rows = [];
  try {
    rows = require('./store').listFeatures(ctx.repo) || [];
  } catch (err) {
    rows = [];
  }
  const names = rows.filter((row) => row && row.kind === 'program' && typeof row.feature === 'string').map((row) => row.feature);
  return [...new Set(names)].filter((name) => programOf(ctx, { program: name }) !== null).sort();
}

function relOf(program, file) {
  return `${program.docsRel}/${file}`;
}

function workText(ctx, program, file) {
  return readOrNull(path.join(ctx.repo.top, ...relOf(program, file).split('/')));
}

function approvedText(program, file) {
  return readOrNull(path.join(program.dir, 'approved', 'product', ...relOf(program, file).split('/')));
}

function approval(program) {
  const gate = program.control.gates && program.control.gates.product;
  return gate && gate.approved ? gate.approved : null;
}

/** The roadmap that counts: the approved text, else the file of the checkout. Null when there is none. */
function roadmapOf(ctx, program) {
  const text = approvedText(program, 'roadmap.md');
  const used = text !== null ? text : workText(ctx, program, 'roadmap.md');
  return used === null ? null : parseRoadmap(used);
}

/** The branch model of a program: { model, baseBranch }. roadmap is optional. */
function baseOf(program, roadmap) {
  const extra = program.control.extra || {};
  const model = MODELS.includes(extra.branchModel) ? extra.branchModel : (roadmap && roadmap.model && MODELS.includes(roadmap.model.value) ? roadmap.model.value : 'integration');
  if (typeof extra.baseBranch === 'string' && extra.baseBranch !== '' && extra.branchModel === model) return { model, baseBranch: extra.baseBranch };
  const base = program.control.base || {};
  return { model, baseBranch: model === 'host' && typeof base.ref === 'string' && base.ref !== '' ? base.ref : program.control.branch };
}

/** Hashes of product.md and architecture.md of the program at a commit (default HEAD): { product, architecture }, or null. */
function programHashes(ctx, ref, options) {
  const program = programOf(ctx, options);
  if (!program) return null;
  const out = {};
  for (const name of ['product', 'architecture']) {
    const text = textAt(ctx.repo.top, ref || 'HEAD', relOf(program, name + '.md'));
    out[name] = text === null ? null : hash.docHash(text);
  }
  return out;
}

// #endregion

// #region Lint

function reaches(byId, from, target, seen) {
  if (seen.has(from)) return false;
  seen.add(from);
  const item = byId.get(from);
  if (!item) return false;
  return item.dependsOn.some((dep) => dep === target || reaches(byId, dep, target, seen));
}

function lintItems(roadmap, repoType, add) {
  const byId = new Map();
  const slugs = new Map();
  for (const item of roadmap.items) {
    if (!ITEM_ID.test(item.id)) add('L3', `${item.id}: an item ID has the form F-nn (two digits)`);
    if (byId.has(item.id)) add('L3', `${item.id} is used by two items`);
    byId.set(item.id, item);
    if (!KINDS.includes(item.kind)) add('L6', `${item.id}: the kind is "${item.kind}". Use platform or feature.`);
    if (!TIERS.includes(item.tier)) add('L6', `${item.id}: the tier is "${item.tier}". An item has tier S or M.`);
    if (item.slug.length < 3) add('L9', `${item.id}: the title "${item.title}" gives no name of 3 letters or more`);
    else if (slugs.has(item.slug)) add('L9', `${item.id} and ${slugs.get(item.slug)} have the same title`);
    else slugs.set(item.slug, item.id);
  }
  for (const item of roadmap.items) {
    for (const dep of item.dependsOn) {
      if (dep === item.id) add('L4', `${item.id} depends on itself`);
      else if (!byId.has(dep)) add('L4', `${item.id} depends on ${dep}, which is not an item`);
    }
  }
  const cyclic = roadmap.items.filter((item) => reaches(byId, item.id, item.id, new Set())).map((item) => item.id);
  if (cyclic.length > 0) add('L4', `the items ${cyclic.join(', ')} depend on each other in a circle`);
  const platforms = roadmap.items.filter((item) => item.kind === 'platform');
  if (platforms.length > 1) add('L5', `${platforms.map((item) => item.id).join(', ')}: only one item has the kind platform`);
  if (platforms.some((item) => item.id !== 'F-00')) add('L5', `the platform item has the ID F-00, not ${platforms[0].id}`);
  if (repoType !== 'new') return;
  if (platforms.length === 0) add('L5', 'a new product needs the platform item F-00');
  if (platforms.length !== 1 || platforms[0].id !== 'F-00' || cyclic.length > 0) return;
  for (const item of roadmap.items) {
    if (item.id !== 'F-00' && !reaches(byId, item.id, 'F-00', new Set())) add('L5', `${item.id} does not depend on F-00. Every item of a new product builds on the platform.`);
  }
}

function lintCover(roadmap, productText, add) {
  const wanted = productRequirements(productText);
  if (wanted.length === 0) add('L2', 'product.md has no requirement (R-nnn) in the section "Requirements"');
  const covered = new Set();
  for (const item of roadmap.items) {
    for (const id of item.covers) {
      covered.add(id);
      if (!wanted.includes(id)) add('L2', `${item.id} covers ${id}, which product.md does not define`);
    }
  }
  for (const id of roadmap.later) if (!wanted.includes(id)) add('L2', `the line "later" names ${id}, which product.md does not define`);
  const open = wanted.filter((id) => !covered.has(id) && !roadmap.later.includes(id));
  if (open.length > 0) add('L2', `${open.join(', ')}: no item covers it. Add it to the column "Covers" of an item or to the line "later: R-..."`);
  const both = roadmap.later.filter((id) => covered.has(id));
  if (both.length > 0) add('L2', `${both.join(', ')}: covered by an item and marked later. Keep one.`);
}

function lintModel(ctx, roadmap, add) {
  if (!roadmap.model) return add('L8', 'roadmap.md has no line "branch model: integration (D-nnn)" or "branch model: host (D-nnn)". Ask the user once.');
  if (!MODELS.includes(roadmap.model.value)) return add('L8', `the branch model is "${roadmap.model.value}". Use integration or host.`);
  if (!roadmap.model.d) return add('L8', 'the branch model names no decision. Write it as "branch model: <model> (D-nnn)".');
  let items = [];
  try {
    items = specdoc.loadDocs(ctx).decisions.items;
  } catch (err) {
    items = [];
  }
  const row = items.find((item) => item.id === roadmap.model.d);
  if (!row) add('L8', `${roadmap.model.d} is not in decisions.md. The user decides the branch model.`);
  else if (row.state !== 'decided') add('L8', `${roadmap.model.d} has the state "${row.state}". The user decides the branch model.`);
  else if (row.f && row.f.picked === 'default') add('L8', `${roadmap.model.d} was picked by forge. The user decides the branch model.`);
  return undefined;
}

/** Lint the program documents of the checkout: [{ id: 'L1'..'L9', level, msg }]. */
function lintProgram(ctx) {
  const problems = [];
  const seen = new Set();
  const add = (id, msg, level) => {
    if (seen.has(id + msg)) return;
    seen.add(id + msg);
    problems.push({ id, level: level || 'error', msg });
  };
  const program = programOf(ctx);
  if (!program || !program.own) {
    add('L1', 'this branch has no program record. Program documents are linted on the program branch.');
    return problems;
  }
  const texts = {};
  for (const file of FILES) {
    texts[file] = workText(ctx, program, file);
    if (texts[file] === null) add('L1', `${file} does not exist. Create it from templates/${file}.`);
  }
  for (const file of Object.keys(PROSE)) {
    const prose = texts[file] === null ? 0 : specdoc.proseLines(texts[file]);
    if (prose > PROSE[file]) add('L7', `${file} has ${prose} prose lines, budget ${PROSE[file]}. Move detail to the features. Do not shorten to fit.`);
  }
  if (texts['roadmap.md'] === null) return problems;
  const roadmap = parseRoadmap(texts['roadmap.md']);
  for (const error of roadmap.errors) add('L1', `roadmap.md: ${error}`);
  if (roadmap.errors.length === 0 && roadmap.items.length === 0) add('L1', 'roadmap.md has no item');
  lintItems(roadmap, program.control.repoType, add);
  if (texts['product.md'] !== null) lintCover(roadmap, texts['product.md'], add);
  lintModel(ctx, roadmap, add);
  return problems;
}

// #endregion

// #region States

function hasFinishRow(text) {
  return linesOf(text).some((line) => line.trim().startsWith('|') && /^finish$/i.test(specdoc.cells(line)[0].replace(/[`*]/g, '')));
}

function foldersAt(top, ref, docsRoot) {
  const listed = git.git(top, ['ls-tree', '-d', '--name-only', ref, docsRoot + '/']);
  if (listed.code !== 0) return [];
  return listed.stdout.split(/\r?\n/).map((line) => line.trim().replace(/^"|"$/g, '')).filter(Boolean).map((name) => path.posix.basename(name));
}

/** True when the finished documents of an item are in the commit: <docs root>/<folder>/verify.md with a "finish" row. */
function doneAt(top, ref, docsRoot, item, folders, known) {
  const names = folders.filter((name) => name === item.slug || name.endsWith('-' + item.slug) || known.includes(name));
  return names.some((name) => {
    const text = textAt(top, ref, `${docsRoot}/${name}/verify.md`);
    return text !== null && hasFinishRow(text);
  });
}

/** The feature records of a program: [{ item, feature, branch, folder, finished, stackedOn }]. */
function records(ctx, program) {
  const store = require('./store');
  const control = require('./control');
  let rows = [];
  try {
    rows = store.listFeatures(ctx.repo) || [];
  } catch (err) {
    rows = [];
  }
  const out = [];
  for (const row of rows) {
    if (!row || row.feature === program.name) continue;
    let record = null;
    try {
      record = control.loadInfo(path.join(ctx.controlRoot, row.feature)).control;
    } catch (err) {
      record = null;
    }
    const extra = (record && record.extra) || {};
    if (!record || record.program !== program.name || typeof extra.roadmapItem !== 'string') continue;
    if (out.some((item) => item.feature === record.feature)) continue;
    out.push({
      item: extra.roadmapItem, feature: record.feature, branch: record.branch || row.branch,
      folder: typeof record.docsPath === 'string' ? path.posix.basename(record.docsPath) : null,
      finished: Boolean(record.gates && record.gates.finish && record.gates.finish.approved), stackedOn: extra.stackedOn || null,
    });
  }
  return out;
}

function statesAt(ctx, program, roadmap, ref) {
  const top = ctx.repo.top;
  const found = records(ctx, program);
  const folders = foldersAt(top, ref, program.docsRoot);
  const done = new Set();
  for (const item of roadmap.items) {
    const known = found.filter((record) => record.item === item.id && record.folder).map((record) => record.folder);
    if (doneAt(top, ref, program.docsRoot, item, folders, known)) done.add(item.id);
  }
  return roadmap.items.map((item) => {
    const record = found.find((row) => row.item === item.id) || null;
    let state = 'planned';
    if (done.has(item.id)) state = 'done';
    else if (record) state = record.finished ? 'waiting-for-merge' : 'active';
    else if (item.dependsOn.every((dep) => done.has(dep))) state = 'ready';
    return { id: item.id, state, branch: record ? record.branch : null, title: item.title, tier: item.tier, slug: item.slug, stackedOn: record ? record.stackedOn : null };
  });
}

/** The computed state of every roadmap item: [{ id, state, branch, title, tier, slug, stackedOn }]. Nothing is stored. */
function itemStates(ctx, options) {
  const program = programOf(ctx, options);
  if (!program) return [];
  const roadmap = roadmapOf(ctx, program);
  if (!roadmap) return [];
  return statesAt(ctx, program, roadmap, baseOf(program, roadmap).baseBranch);
}

/** Program documents at a commit (default HEAD) against the approval of the gate product: { ok, changed: [file], approved }. */
function drift(ctx, ref, options) {
  const program = programOf(ctx, options);
  const approved = program ? approval(program) : null;
  if (!approved) return { ok: false, changed: [], approved: false };
  const changed = [];
  for (const file of FILES) {
    const stored = approved.hashes[relOf(program, file)];
    if (stored === undefined) continue;
    const text = textAt(ctx.repo.top, ref || 'HEAD', relOf(program, file));
    if (text === null || hash.docHash(text) !== stored) changed.push(file);
  }
  return { ok: changed.length === 0, changed, approved: true };
}

function refuse(msg, missing) {
  return { ok: false, missing: missing || [], msg };
}

/**
 * May the roadmap item start from this commit: { ok, missing: [item IDs], msg }.
 * @remarks A dependency counts when its finished documents are in startSha. A stacked start passes this way: it starts from the tip of the dependency branch.
 * options.program names the program when the branch has no record of it.
 */
function checkStart(ctx, itemId, startSha, options) {
  const program = programOf(ctx, options);
  if (!program) {
    const named = options && options.program;
    return refuse(named ? `${named} is not a program (tier L) of this repository.` : 'Only a program (tier L) has roadmap items. This branch has none.');
  }
  if (!approval(program)) return refuse('The gate product is not approved. Run forgectl propose product. Then the user types the line that it prints.');
  const ref = typeof startSha === 'string' && startSha !== '' ? startSha : 'HEAD';
  const moved = drift(ctx, ref, options);
  if (!moved.ok) return refuse(`${moved.changed.join(', ')} changed after the approval of the gate product. Approve the gate product again before the next item starts.`);
  const roadmap = roadmapOf(ctx, program);
  const item = roadmap ? roadmap.items.find((row) => row.id === itemId) : null;
  if (!item) return refuse(`${itemId} is not an item of the approved roadmap.`);
  const base = baseOf(program, roadmap).baseBranch;
  const atStart = statesAt(ctx, program, roadmap, ref);
  const own = atStart.find((row) => row.id === itemId);
  if (own.state === 'done') return refuse(`${itemId} is done: its finished documents are in this commit.`);
  if (own.state === 'active' || own.state === 'waiting-for-merge') return refuse(`${itemId} is already started on the branch ${own.branch}.`);
  const missing = item.dependsOn.filter((dep) => (atStart.find((row) => row.id === dep) || {}).state !== 'done');
  if (missing.length === 0) return { ok: true, missing: [], msg: '' };
  const first = atStart.find((row) => row.id === missing[0]) || { state: 'unknown' };
  const more = missing.length > 1 ? ` (also: ${missing.slice(1).join(', ')})` : '';
  return refuse(`${itemId} depends on ${missing[0]}, which is not on ${base} yet (state: ${first.state})${more}. Merge it first, or ask the user about a stacked start.`, missing);
}

// #endregion

// #region Parallel

function linked(byId, a, b) {
  if (reaches(byId, a.id, b.id, new Set()) || reaches(byId, b.id, a.id, new Set())) return true;
  return a.hot.some((name) => b.hot.includes(name));
}

function cliques(ids, free, picked, rest, out) {
  if (rest.length === 0) {
    if (picked.length > 1 && !out.some((set) => picked.every((id) => set.includes(id)))) out.push(picked);
    return;
  }
  const [head, ...tail] = rest;
  if (picked.every((id) => free(id, head))) cliques(ids, free, picked.concat(head), tail, out);
  cliques(ids, free, picked, tail, out);
}

/** Groups of item IDs that may run at the same time: no dependency path and no shared hot area between any two of a group. */
function parallelSets(items) {
  const list = (Array.isArray(items) ? items : []).filter((item) => item && typeof item.id === 'string')
    .map((item) => ({ id: item.id, dependsOn: item.dependsOn || [], hot: (item.hot || []).map((name) => String(name).toLowerCase()) }))
    .slice(0, 20);
  const byId = new Map(list.map((item) => [item.id, item]));
  const out = [];
  cliques(list.map((item) => item.id), (a, b) => !linked(byId, byId.get(a), byId.get(b)), [], list.map((item) => item.id), out);
  return out.filter((set) => !out.some((other) => other !== set && other.length > set.length && set.every((id) => other.includes(id))));
}

// #endregion

module.exports = {
  FILES, parseRoadmap, productRequirements, lintProgram, itemStates, checkStart, drift, parallelSets, programOf, programNames, programHashes, baseOf, roadmapOf,
};
