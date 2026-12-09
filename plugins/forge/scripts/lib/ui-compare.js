'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const png = require('./ui-png');
const probe = require('./ui-probe');

const LEVELS = ['contract', 'text', 'structure', 'style', 'geometry'];
const EXACT_LEVELS = ['contract', 'text', 'structure'];
const STYLE = ['color', 'background-color', 'border-top-color', 'border-top-width', 'border-top-left-radius',
  'font-size', 'font-weight', 'line-height', 'padding-left', 'padding-top', 'min-height'];
const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]', '::1'];
const MAX_GROUPS = 10;
const PIXEL_RATIO = 0.001;
const PRODUCT_THEME = 'a product theme must read the CSS variables (forgectl ui gen --product writes CSS variables only; a MudTheme, Tailwind or JS theme is not checked)';
const AX_SKIP = new Set(['generic', 'none', 'InlineTextBox', 'StaticText', 'LineBreak', 'paragraph', 'LayoutTable', 'LayoutTableRow', 'LayoutTableCell', 'rowgroup', 'RootWebArea']);
const RUN_LINE = 'forgectl ui check --built --base-url <loopback url>';

const SNAP = `(() => {
  const STYLE = ${JSON.stringify(STYLE)};
  const shown = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const clean = (text) => String(text || '').replace(/\\s+/g, ' ').trim();
  const nameOf = (el) => {
    const label = el.getAttribute('aria-label');
    if (label) return clean(label);
    const by = el.getAttribute('aria-labelledby');
    if (by) return clean(by.split(/\\s+/).map((id) => (document.getElementById(id) || {}).textContent || '').join(' '));
    if (el.id) { const lab = document.querySelector('label[for="' + CSS.escape(el.id) + '"]'); if (lab) return clean(lab.textContent); }
    const wrap = el.closest('label');
    if (wrap) return clean(wrap.textContent);
    return clean(el.getAttribute('alt') || el.getAttribute('placeholder') || el.getAttribute('title'));
  };
  const textOf = (el) => clean(/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) ? el.value : el.textContent);
  const anchors = Array.from(document.querySelectorAll('[data-ui]')).map((el) => {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const kit = el.closest('[data-kit]');
    return { id: el.getAttribute('data-ui'), component: kit ? kit.getAttribute('data-kit') : el.tagName.toLowerCase(),
      name: nameOf(el), text: textOf(el), required: el.required === true || el.getAttribute('aria-required') === 'true',
      disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
      bind: el.getAttribute('data-bind'), action: el.getAttribute('data-action'), visible: shown(el),
      style: Object.fromEntries(STYLE.map((p) => [p, cs.getPropertyValue(p)])),
      rect: { x: Math.round(r.x), y: Math.round(r.y + window.scrollY), w: Math.round(r.width), h: Math.round(r.height) } };
  });
  const unanchored = Array.from(document.querySelectorAll('a[href], button, input:not([type=hidden]), select, textarea'))
    .filter((el) => shown(el) && !el.closest('[data-ui]')).map((el) => el.tagName.toLowerCase() + ' "' + (nameOf(el) || textOf(el)).slice(0, 40) + '"');
  return JSON.stringify({ title: document.title, headings: Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6')).map((h) => h.tagName.toLowerCase() + ' ' + clean(h.textContent)), anchors: anchors, unanchored: unanchored });
})()`;

const PLANTS = [
  { name: 'remove-anchor', level: 'contract',
    script: "(() => { const all = document.querySelectorAll('[data-ui]'); const el = all[all.length - 1]; if (!el) return false; el.removeAttribute('data-ui'); return true; })()",
    apply(print) { if (print.anchors.length === 0) return false; print.anchors.pop(); return true; } },
  { name: 'swap-texts', level: 'text',
    script: "(() => { const all = Array.from(document.querySelectorAll('[data-ui]')).filter((el) => el.children.length === 0 && el.textContent.trim()); const a = all[0]; const b = all.find((el) => el.textContent.trim() !== a.textContent.trim()); if (!a || !b) return false; const t = a.textContent; a.textContent = b.textContent; b.textContent = t; return true; })()",
    apply(print) {
      const a = print.anchors.find((item) => item.text);
      const b = a && print.anchors.find((item) => item.text && item.text !== a.text);
      if (!b) return false;
      [a.text, b.text] = [b.text, a.text];
      return true;
    } },
  { name: 'drop-required', level: 'contract',
    script: "(() => { const el = document.querySelector('[data-ui][required], [data-ui][aria-required=\"true\"]'); if (!el) return false; el.removeAttribute('required'); el.removeAttribute('aria-required'); return true; })()",
    apply(print) { const hit = print.anchors.find((item) => item.required); if (!hit) return false; hit.required = false; return true; } },
  { name: 'add-button', level: 'contract',
    script: "(() => { const b = document.createElement('button'); b.type = 'button'; b.textContent = 'Planted'; (document.querySelector('main') || document.body).appendChild(b); return true; })()",
    apply(print) { print.unanchored.push('button "Planted"'); return true; } },
  { name: 'reorder-rows', level: 'structure',
    script: "(() => { const seen = new Map(); for (const el of document.querySelectorAll('[data-ui]')) { const id = el.getAttribute('data-ui'); const first = seen.get(id); if (first && first.parentNode && first.textContent.trim() !== el.textContent.trim()) { const rowA = first.closest('tr, li') || first; const rowB = el.closest('tr, li') || el; if (rowA === rowB || rowA.parentNode !== rowB.parentNode) continue; rowA.parentNode.insertBefore(rowB, rowA); return true; } if (!first) seen.set(id, el); } return false; })()",
    apply(print) {
      for (let i = 0; i < print.anchors.length; i += 1) {
        const j = print.anchors.findIndex((item, index) => index > i && item.id === print.anchors[i].id && item.text !== print.anchors[i].text);
        if (j === -1) continue;
        [print.anchors[i], print.anchors[j]] = [print.anchors[j], print.anchors[i]];
        return true;
      }
      return false;
    } },
];

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** True for http(s) on 127.0.0.1, localhost or [::1]. */
function isLoopback(url) {
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) && LOOPBACK.includes(parsed.hostname);
  } catch (err) {
    return false;
  }
}

function hostOf(url) {
  try {
    return new URL(url).host || String(url);
  } catch (err) {
    return String(url);
  }
}

function byId(anchors) {
  const map = new Map();
  for (const anchor of anchors) {
    if (!map.has(anchor.id)) map.set(anchor.id, []);
    map.get(anchor.id).push(anchor);
  }
  return map;
}

function px(value) {
  const match = /^(-?\d+(?:\.\d+)?)px$/.exec(String(value));
  return match ? Number(match[1]) : null;
}

function sign(n) {
  return (n > 0 ? '+' : '') + Math.round(n * 100) / 100 + 'px';
}

function styleDiffs(want, got, add) {
  for (const prop of Object.keys(want.style || {})) {
    const a = want.style[prop];
    const b = (got.style || {})[prop];
    if (a === b || b === undefined) continue;
    const numA = px(a);
    const numB = px(b);
    if (numA !== null && numB !== null) {
      if (Math.abs(numA - numB) > 1) add('style', want, prop, a, b, sign(numB - numA));
    } else add('style', want, prop, a, b, `${a} -> ${b}`);
  }
}

function geometryDiffs(want, got, add) {
  if (!want.rect || !got.rect || !want.visible || !got.visible) return;
  for (const side of ['x', 'y', 'w', 'h']) {
    const delta = got.rect[side] - want.rect[side];
    const limit = Math.max(4, 0.02 * Math.abs(want.rect[side]));
    if (Math.abs(delta) > limit) add('geometry', want, side, want.rect[side], got.rect[side], sign(delta));
  }
}

function orderOf(print, other) {
  const ids = [];
  for (const anchor of print.anchors) if (other.has(anchor.id) && ids[ids.length - 1] !== anchor.id) ids.push(anchor.id);
  return ids.join(' > ');
}

/**
 * Compare two page prints (from `capture`): [{ level, anchor, component, property, approved, built, delta }].
 * `options.levels` limits the levels (used by the sabotage self-test).
 */
function compare(approved, built, options) {
  const levels = (options && options.levels) || LEVELS;
  const out = [];
  const push = (level, anchor, component, property, a, b, delta) => {
    if (levels.includes(level)) out.push({ level, anchor, component: component || 'page', property, approved: a, built: b, delta: delta === undefined ? null : delta });
  };
  const add = (level, anchor, property, a, b, delta) => push(level, anchor.id, anchor.component, property, a, b, delta);
  const a = byId(approved.anchors);
  const b = byId(built.anchors);
  for (const [id, list] of a) {
    const others = b.get(id);
    if (!others) { push('contract', id, list[0].component, 'anchor', 'present', 'missing', 'missing'); continue; }
    if (others.length !== list.length) push('contract', id, list[0].component, 'repeat', list.length, others.length, `${list.length} -> ${others.length}`);
    for (let i = 0; i < Math.min(list.length, others.length); i += 1) {
      const want = list[i];
      const got = others[i];
      for (const key of ['required', 'disabled', 'bind', 'action']) {
        if ((want[key] || null) !== (got[key] || null)) add('contract', want, key, want[key], got[key], `${want[key]} -> ${got[key]}`);
      }
      if ((want.name || '') !== (got.name || '')) add('text', want, 'name', want.name, got.name, 'changed');
      if ((want.text || '') !== (got.text || '')) add('text', want, 'text', want.text, got.text, 'changed');
      styleDiffs(want, got, add);
      geometryDiffs(want, got, add);
    }
  }
  for (const [id, list] of b) if (!a.has(id)) push('contract', id, list[0].component, 'anchor', 'missing', 'present', 'extra');
  const known = (approved.unanchored || []).slice();
  for (const control of built.unanchored || []) {
    const index = known.indexOf(control);
    if (index === -1) push('contract', null, 'page', 'control without an anchor', null, control, 'extra');
    else known.splice(index, 1);
  }
  if ((approved.title || '') !== (built.title || '')) push('text', null, 'page', 'title', approved.title, built.title, 'changed');
  if (orderOf(approved, b) !== orderOf(built, a)) push('structure', null, 'page', 'order', orderOf(approved, b), orderOf(built, a), 'changed');
  const shared = (list, other) => (list || []).filter((id) => other.has(id)).join(' > ');
  if (approved.tabOrder && built.tabOrder && shared(approved.tabOrder, b) !== shared(built.tabOrder, a)) {
    push('structure', null, 'page', 'tab order', shared(approved.tabOrder, b), shared(built.tabOrder, a), 'changed');
  }
  if ((approved.headings || []).join('|') !== (built.headings || []).join('|')) push('structure', null, 'page', 'headings', (approved.headings || []).join(' | '), (built.headings || []).join(' | '), 'changed');
  if (approved.digest && built.digest && approved.digest.join('\n') !== built.digest.join('\n')) {
    const at = approved.digest.findIndex((line, index) => line !== built.digest[index]);
    const row = at === -1 ? approved.digest.length : at;
    push('structure', null, 'page', 'accessibility tree', approved.digest[row] || '(end)', built.digest[row] || '(end)', 'changed');
  }
  return out;
}

function groupKey(item) {
  return JSON.stringify([item.level, item.component, item.property, item.delta]);
}

/** Group differences by component + property + delta: [{ level, component, property, delta, count, cells, sample, accepted }]. */
function group(differences) {
  const groups = new Map();
  for (const item of differences) {
    const key = groupKey(item);
    if (!groups.has(key)) groups.set(key, { level: item.level, component: item.component, property: item.property, delta: item.delta, count: 0, cellSet: new Set(), sample: null, accepted: null });
    const entry = groups.get(key);
    entry.count += 1;
    if (item.cell) entry.cellSet.add(item.cell);
    if (!entry.sample) entry.sample = { cell: item.cell || null, anchor: item.anchor, approved: item.approved, built: item.built };
  }
  return Array.from(groups.values()).map((entry) => {
    const { cellSet, ...rest } = entry;
    return Object.assign(rest, { cells: cellSet.size });
  }).sort((x, y) => LEVELS.indexOf(x.level) - LEVELS.indexOf(y.level) || y.count - x.count);
}

function deviations(uiDir) {
  const stored = probe.readJson(path.join(uiDir, 'deviations.json'));
  const list = Array.isArray(stored) ? stored : (stored && Array.isArray(stored.deviations) ? stored.deviations : []);
  return list.filter((item) => item && typeof item.id === 'string');
}

/** Mark groups a deviation covers. Only style and geometry groups can be accepted. */
function accept(groups, list) {
  for (const entry of groups) {
    if (EXACT_LEVELS.includes(entry.level)) continue;
    const hit = list.find((item) => item.component === entry.component && item.property === entry.property && String(item.delta) === String(entry.delta));
    if (hit) entry.accepted = hit.id;
  }
  return groups;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function newOnes(base, next) {
  const seen = new Set(base.map((item) => JSON.stringify(item)));
  return next.filter((item) => !seen.has(JSON.stringify(item)));
}

/** Plant the 5 changes in copies of built prints and count what `compare` sees: { planted, found, missed, notPlanted }. */
function sabotagePrints(pairs, options) {
  const out = { planted: 0, found: 0, missed: [], notPlanted: [] };
  for (const plant of PLANTS) {
    let planted = false;
    for (const pair of pairs) {
      const copy = clone(pair.built);
      if (!plant.apply(copy)) continue;
      planted = true;
      out.planted += 1;
      if (newOnes(compare(pair.approved, pair.built, options), compare(pair.approved, copy, options)).length > 0) out.found += 1;
      else out.missed.push(plant.name);
      break;
    }
    if (!planted) out.notPlanted.push(plant.name);
  }
  return out;
}

async function digestOf(session) {
  const { nodes } = await session.call('Accessibility.getFullAXTree');
  if (!Array.isArray(nodes) || nodes.length === 0) return null;
  const map = new Map(nodes.map((node) => [node.nodeId, node]));
  const lines = [];
  const visit = (node, depth) => {
    const role = node.role ? node.role.value : '';
    let next = depth;
    if (!node.ignored && !AX_SKIP.has(role)) {
      const name = node.name && node.name.value ? ` "${String(node.name.value).replace(/\s+/g, ' ').trim()}"` : '';
      const level = (node.properties || []).find((property) => property.name === 'level');
      lines.push(`${'  '.repeat(depth)}${role}${name}${level ? ` [level=${level.value.value}]` : ''}`);
      next = depth + 1;
    }
    for (const id of node.childIds || []) if (map.has(id)) visit(map.get(id), next);
  };
  visit(nodes[0], 0);
  return lines;
}

/** The print of the page a session shows now. */
async function snapshot(session) {
  const print = JSON.parse(await session.evaluate(SNAP));
  print.digest = await digestOf(session);
  return print;
}

/** Open a URL at a width and return its print (with the Tab order). */
async function capture(session, url, width) {
  await session.open(url, width);
  const print = await snapshot(session);
  print.url = url;
  print.width = width;
  print.tabOrder = (await probe.tabWalk(session, print.anchors.length)).order;
  await session.evaluate('document.activeElement && document.activeElement.blur && document.activeElement.blur()');
  return print;
}

async function picture(session) {
  const got = await session.call('Page.captureScreenshot', { format: 'png' });
  return got && got.data ? Buffer.from(got.data, 'base64') : null;
}

function save(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
}

/** The pixel flag of one view: { flag } or { notRun: reason }. A flag is more than PIXEL_RATIO of the pixels changed. It never changes the verdict. */
function pixelFlag(approved, built) {
  if (!approved || !built) return { notRun: 'the browser gave no picture' };
  try {
    return { flag: png.diff(approved, built).ratio > PIXEL_RATIO };
  } catch (err) {
    return { notRun: String(err.message).split('\n')[0] };
  }
}

function builtUrl(baseUrl, cell) {
  const query = new URLSearchParams();
  for (const key of ['state', 'role', 'record']) if (cell[key]) query.set(key, cell[key]);
  const text = query.toString();
  return baseUrl.replace(/\/+$/, '') + '/_cells/' + encodeURIComponent(cell.screen) + (text ? '?' + text : '');
}

function allCells(uiDir, options) {
  if (Array.isArray(options.cells) && options.cells.length) return options.cells.map((cell) => probe.normCell(uiDir, cell));
  const uiMap = probe.optional('./ui-map');
  if (!uiMap) throw fail('EUICELLS', 'ui check --built: the cell list is missing (ui-map is not installed and no cells were given)');
  return uiMap.cells(uiMap.load(uiDir)).map((cell) => probe.normCell(uiDir, cell));
}

function hashesOf(uiDir, cells) {
  const uiHash = probe.optional('./ui-hash');
  if (!uiHash || typeof uiHash.cellHash !== 'function') return null;
  const out = {};
  try {
    for (const cell of cells) out[cell.id] = uiHash.cellHash(uiDir, cell);
  } catch (err) {
    return null;
  }
  return out;
}

function designHash(uiDir) {
  const uiHash = probe.optional('./ui-hash');
  if (!uiHash || typeof uiHash.gateHash !== 'function') return null;
  try {
    return uiHash.gateHash(uiDir, 'ui-flows').hash || null;
  } catch (err) {
    return null;
  }
}

function records(ctx) {
  const dir = ctx.feature.paths.evidence;
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => /^parity-.+\.json$/.test(name));
  } catch (err) {
    names = [];
  }
  return names.map((name) => Object.assign({ file: path.join(dir, name) }, probe.readJson(path.join(dir, name))))
    .filter((record) => record.v === 1 && typeof record.t === 'string').sort((x, y) => (x.t < y.t ? 1 : -1));
}

function lastRecord(ctx, milestone) {
  return records(ctx).find((record) => milestone === undefined || milestone === null || record.milestone === milestone) || null;
}

function treeOf(ctx) {
  try {
    return ctx.live.tree();
  } catch (err) {
    return null;
  }
}

/** State of the newest parity record: 'none', 'red', 'stale' (other code tree or other approved design) or 'green'. */
function parityState(ctx, options) {
  const record = lastRecord(ctx, options && options.milestone);
  if (!record) return 'none';
  const design = designHash(probe.uiDirOf(ctx));
  if (record.tree !== treeOf(ctx) || (design && record.designHash && design !== record.designHash)) return 'stale';
  return record.verdict === 'green' ? 'green' : 'red';
}

/**
 * The lint of the gates mN and finish, and the step "ui" of verify: { ok, lines }. Finish needs a record of a run with all cells.
 * @remarks A caller with no gate (verify) gives options: { milestone: <n> | null, finish: true | false }. An option wins over `ctx.gate`.
 */
function milestoneLint(ctx, options) {
  const gate = ctx.gate || {};
  const given = options || {};
  const finish = typeof given.finish === 'boolean' ? given.finish : gate.kind === 'finish' || gate.name === 'finish';
  const milestone = finish ? null : (typeof given.milestone === 'number' ? given.milestone : typeof gate.n === 'number' ? gate.n : null);
  const state = parityState(ctx, { milestone });
  const record = lastRecord(ctx, milestone);
  const run = finish ? RUN_LINE.replace('--built', '--built --all --sabotage') : RUN_LINE;
  if (state === 'none') return { ok: false, lines: ['UI compare: no record for this ' + (finish ? 'feature' : 'milestone') + '. Run: ' + run] };
  if (state === 'stale') return { ok: false, lines: ['UI compare: the record is stale (the code or the approved design changed). Run: ' + run] };
  if (state === 'red') {
    const open = (record.groups || []).filter((entry) => !entry.accepted).length;
    const missed = record.sabotage && record.sabotage.found < record.sabotage.planted ? `; the compare missed ${record.sabotage.planted - record.sabotage.found} planted change(s)` : '';
    return { ok: false, lines: [`UI compare: red, ${open} open group(s) of differences${missed}. Fix the screens or record a deviation, then run: ${run}`] };
  }
  if (finish && record.all !== true) return { ok: false, lines: ['UI compare: the last record does not cover all cells. Run: ' + run] };
  const lines = [`UI compare: ${record.cells} built cell(s) equal the approved cells (${record.browser || 'browser'})`];
  for (const entry of (record.groups || []).filter((item) => item.accepted)) {
    lines.push(`UI deviation ${entry.accepted}: ${entry.component} ${entry.property} ${entry.delta} (${entry.cells} cell(s))`);
  }
  const flagged = Array.isArray(record.mustLook) ? record.mustLook.length : 0;
  if (flagged > 0) lines.push(`UI pixels: the picture of ${flagged} built cell(s) differs from the approved picture. Look at them: forgectl ui page --built`);
  return { ok: true, lines, notVerified: (milestone === 1 ? [PRODUCT_THEME] : []).concat((record.notRun || []).map((item) => 'UI compare: ' + item)) };
}

function verdictOf(groups, sabotage) {
  if (groups.some((entry) => !entry.accepted)) return 'red';
  if (groups.length > MAX_GROUPS) return 'red';
  if (sabotage && (sabotage.planted === 0 || sabotage.found < sabotage.planted)) return 'red';
  return 'green';
}

async function sabotagePages(session, pairs, options) {
  const out = { planted: 0, found: 0, missed: [], notPlanted: [] };
  for (const plant of PLANTS) {
    let planted = false;
    for (const pair of pairs) {
      await session.open(pair.builtUrl, pair.width);
      if ((await session.evaluate(plant.script)) !== true) continue;
      planted = true;
      out.planted += 1;
      const copy = await snapshot(session);
      copy.tabOrder = pair.built.tabOrder;
      if (newOnes(compare(pair.approved, pair.built, options), compare(pair.approved, copy, options)).length > 0) out.found += 1;
      else out.missed.push(plant.name);
      break;
    }
    if (!planted) out.notPlanted.push(plant.name);
  }
  return out;
}

/**
 * Compare built cells with the approved cells in one browser and write `evidence/parity-<tree>.json`.
 * Returns the record. Cells are skipped only when the code tree and the cell hash equal the last green record.
 * `shotsDir` (for example `review/built`) gets one picture of each built cell for `ui page --built`.
 * Without a browser it returns { verdict: 'not-run', notRun } and writes nothing.
 * Throws EUILOOPBACK for a base URL that is not loopback.
 */
async function compareBuilt(ctx, opts) {
  const options = Object.assign({ all: false, sabotage: false }, opts);
  if (!isLoopback(options.baseUrl)) {
    throw fail('EUILOOPBACK', `ui: only loopback addresses are allowed (127.0.0.1, localhost, [::1]). Got: ${hostOf(options.baseUrl)}`);
  }
  const uiDir = options.uiDir || probe.uiDirOf(ctx);
  const cells = allCells(uiDir, options);
  const hashes = hashesOf(uiDir, cells);
  const milestone = options.milestone === undefined ? null : options.milestone;
  const tree = treeOf(ctx);
  const last = records(ctx).find((record) => record.verdict === 'green' && record.cellHashes && record.tree === tree);
  const scope = options.all || !hashes || !last ? cells : cells.filter((cell) => last.cellHashes[cell.id] !== hashes[cell.id]);
  const got = await probe.acquire(ctx, options);
  if (got.notRun) return { verdict: 'not-run', notRun: ['built compare: ' + got.notRun] };
  const widths = Array.isArray(options.widths) && options.widths.length ? options.widths : [1280];
  const differences = [];
  const pairs = [];
  const source = {};
  const flagged = new Set();
  const noPicture = [];
  let session = null;
  let sabotage = null;
  try {
    session = await probe.openSession(got.cdp);
    for (const cell of scope) {
      const url = typeof options.builtUrlOf === 'function' ? options.builtUrlOf(cell) : builtUrl(options.baseUrl, cell);
      if (!isLoopback(url)) throw fail('EUILOOPBACK', `ui: only loopback addresses are allowed (127.0.0.1, localhost, [::1]). Got: ${hostOf(url)}`);
      source[cell.id] = (options.sources && options.sources[cell.id]) || 'cells-route';
      for (const width of widths) {
        const approved = await capture(session, probe.cellUrl(uiDir, cell, options), width);
        const before = await picture(session);
        const built = await capture(session, url, width);
        const after = await picture(session);
        if (options.shotsDir && after) save(path.join(options.shotsDir, probe.shotName(cell.id, width)), after);
        const pixels = pixelFlag(before, after);
        if (pixels.notRun) noPicture.push(`${cell.id}@${width}: ${pixels.notRun}`);
        else if (pixels.flag) flagged.add(cell.id);
        pairs.push({ approved, built, builtUrl: url, width });
        for (const item of compare(approved, built, options)) differences.push(Object.assign({ cell: cell.id, width }, item));
      }
    }
    if (options.sabotage) sabotage = await sabotagePages(session, pairs, options);
  } catch (err) {
    if (err.code === 'EUILOOPBACK') throw err;
    return { verdict: 'not-run', notRun: ['built compare stopped: ' + (err.reason || String(err.message).split('\n')[0])] };
  } finally {
    if (session) await session.close();
    await got.release();
  }
  const groups = accept(group(differences), deviations(uiDir));
  const levels = Object.fromEntries(LEVELS.map((level) => [level, differences.filter((item) => item.level === level).length]));
  const record = {
    v: 1, t: ctx.now().toISOString(), tree, designHash: designHash(uiDir), milestone, all: options.all === true, browser: got.label,
    os: `${os.platform()} ${os.release().split('.')[0]}`, source, cells: scope.length, levels, flags: { pixels: flagged.size },
    mustLook: [...flagged], groups, sabotage, wiringNotVerified: [], cellHashes: hashes,
    notRun: noPicture.length > 0 ? [`pixels: no compare for ${noPicture.length} view(s): ${noPicture[0]}`] : [],
    verdict: verdictOf(groups, sabotage),
  };
  if (groups.length > MAX_GROUPS) record.notRun.push(`more than ${MAX_GROUPS} groups of differences: align the kit first`);
  probe.writeJson(path.join(ctx.feature.paths.evidence, `parity-${tree || 'none'}.json`), record);
  return record;
}

module.exports = {
  compareBuilt, compare, group, accept, PLANTS, parityState, milestoneLint, sabotagePrints, capture, snapshot, isLoopback, builtUrl,
  lastRecord, deviations, pixelFlag, LEVELS, STYLE, MAX_GROUPS, PIXEL_RATIO, PRODUCT_THEME,
};
