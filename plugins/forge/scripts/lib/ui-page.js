'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const probe = require('./ui-probe');

const NON_SCREEN = ['email', 'print', 'export', 'system'];
const TEXT_MAX = 40;
const LEGEND = [
  ['screen', 'one page or dialog of the product'], ['state', 'what a screen shows: default, empty, error, loading'],
  ['cell', 'one screen in one state for one role and one record status'], ['view', 'a cell at one width and theme'],
  ['anchor', 'a named element of a cell'], ['flow', 'the steps of one task'], ['kit', 'the shared components and tokens'],
  ['token', 'a named value: a colour, a size'], ['look', 'one of the proposed styles'], ['finding', 'a defect a reviewer or a script found'],
];

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function dirsOf(ctx) {
  const ui = probe.uiDirOf(ctx);
  return { ui, review: path.join(ui, 'review'), control: probe.controlUiDir(ctx) };
}

function uiState(ctx) {
  const extra = (ctx.feature.control && ctx.feature.control.extra) || {};
  return extra.ui && typeof extra.ui === 'object' ? extra.ui : {};
}

function loadMap(ctx, options) {
  if (options.map) return options.map;
  const uiMap = probe.optional('./ui-map');
  if (!uiMap) throw fail('EUIDEP', 'ui page: ui-map is not installed');
  return uiMap.load(dirsOf(ctx).ui);
}

function cellsOf(ctx, map, options) {
  if (Array.isArray(options.cells)) return options.cells;
  const uiMap = probe.optional('./ui-map');
  if (!uiMap) throw fail('EUIDEP', 'ui page: ui-map is not installed');
  return uiMap.cells(map);
}

function roundsDir(ctx) {
  return path.join(dirsOf(ctx).control, 'rounds');
}

function lastRound(ctx) {
  let names = [];
  try {
    names = fs.readdirSync(roundsDir(ctx)).filter((name) => /^\d+$/.test(name)).map(Number).sort((a, b) => b - a);
  } catch (err) {
    names = [];
  }
  for (const n of names) {
    const manifest = probe.readJson(path.join(roundsDir(ctx), String(n), 'manifest.json'));
    if (manifest && manifest.files) return manifest;
  }
  return null;
}

function setOf(uiDir, gate) {
  const uiHash = probe.optional('./ui-hash');
  if (!uiHash) throw fail('EUIDEP', 'ui page: ui-hash is not installed');
  const gates = gate === 'ui-kit' ? ['ui-kit'] : ['ui-kit', 'ui-flows'];
  const files = {};
  for (const name of gates) for (const entry of uiHash.manifest(uiDir, name)) files[entry.path] = entry.hash;
  const lines = Object.keys(files).sort().map((rel) => rel + '\0' + files[rel]);
  return { files, setHash: 'sha256:' + crypto.createHash('sha256').update(lines.join('\n')).digest('hex') };
}

/**
 * Open a review round when the presented set changed since the last round: { round, opened, setHash, changedFiles }.
 * A new round copies the presented sources to `<control>/ui/rounds/<n>/files/` and writes `manifest.json`.
 */
function openRound(ctx, options) {
  const opts = options || {};
  const d = dirsOf(ctx);
  const gate = opts.gate || uiState(ctx).gate || 'ui-kit';
  const now = opts.set || setOf(d.ui, gate);
  const last = lastRound(ctx);
  const changedFiles = Object.keys(now.files).filter((rel) => !last || last.files[rel] !== now.files[rel])
    .concat(last ? Object.keys(last.files).filter((rel) => !(rel in now.files)) : []).sort();
  if (last && last.setHash === now.setHash && last.gate === gate) return { round: last.round, opened: false, setHash: now.setHash, changedFiles: [] };
  const round = last ? last.round + 1 : 1;
  const base = path.join(roundsDir(ctx), String(round));
  for (const rel of Object.keys(now.files)) {
    const to = path.join(base, 'files', ...rel.split('/'));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(d.ui, ...rel.split('/')), to);
  }
  probe.writeJson(path.join(base, 'manifest.json'), { round, gate, setHash: now.setHash, files: now.files, t: ctx.now().toISOString() });
  return { round, opened: true, setHash: now.setHash, changedFiles };
}

function previousFiles(ctx, round) {
  const manifest = probe.readJson(path.join(roundsDir(ctx), String(round - 1), 'manifest.json'));
  const current = probe.readJson(path.join(roundsDir(ctx), String(round), 'manifest.json'));
  return manifest && current ? { before: manifest.files || {}, now: current.files || {} } : null;
}

function isShared(rel) {
  return rel.startsWith('kit/') || rel.startsWith('mock/') || rel === 'formats.json' || rel === 'map.json';
}

/** Cells whose source changed since the round before: a changed own file, or a changed kit, mock, format or map file (then all). */
function changedCells(ctx, cells, round) {
  const sets = previousFiles(ctx, round);
  if (!sets) return [];
  const moved = Object.keys(sets.now).filter((rel) => sets.before[rel] !== sets.now[rel]);
  if (moved.some(isShared)) return cells.map((cell) => cell.id);
  const set = new Set(moved);
  return cells.filter((cell) => set.has(cell.file)).map((cell) => cell.id);
}

function findingsOf(ctx, round) {
  const data = probe.readJson(path.join(dirsOf(ctx).review, `round-${round}`, 'findings.json'));
  return data && Array.isArray(data.findings) ? data.findings : [];
}

function screenIndex(map) {
  const index = new Map();
  for (const screen of (map && map.screens) || []) index.set(screen.id, screen);
  return index;
}

function brScreens(map) {
  const objects = new Set();
  for (const rule of (map && map.rules) || []) if (rule.br) objects.add(rule.object);
  for (const object of (map && map.objects) || []) {
    if ((object.attributes || []).some((attribute) => Array.isArray(attribute.br) && attribute.br.length)) objects.add(object.id);
  }
  return new Set(((map && map.screens) || []).filter((screen) => objects.has(screen.object) || (Array.isArray(screen.br) && screen.br.length)).map((screen) => screen.id));
}

/**
 * The cells the user must look at, in the order of the map, each with its reasons: [{ id, why: [string] }].
 * Reasons: top flow, not a screen (email, print, export, system), carries a business rule, a designed state of a top-flow screen,
 * changed since the last round, an open blocker or major finding, a pixel flag of the built compare (`options.pixels`).
 */
function mustLookList(ctx, map, cells, options) {
  const opts = options || {};
  const screens = screenIndex(map);
  const withBr = brScreens(map);
  const topScreens = new Set(cells.filter((cell) => cell.top).map((cell) => cell.screen));
  const changed = new Set(opts.changed || []);
  const pixels = new Set(opts.pixels || []);
  const open = new Set((opts.findings || []).filter((item) => ['blocker', 'major'].includes(item.severity) && item.state !== 'fixed' && item.state !== 'refuted').map((item) => item.cell));
  const seenState = new Set();
  const out = [];
  for (const cell of cells) {
    const why = [];
    const kind = cell.kind || (screens.get(cell.screen) || {}).kind || 'screen';
    if (cell.top && (cell.state || 'default') === 'default') why.push('top flow');
    if (NON_SCREEN.includes(kind)) why.push(kind);
    if (withBr.has(cell.screen) && (cell.state || 'default') === 'default') why.push('business rule');
    const stateKey = cell.screen + '\0' + cell.state;
    if (topScreens.has(cell.screen) && !seenState.has(stateKey)) why.push('state of a top-flow screen');
    seenState.add(stateKey);
    if (changed.has(cell.id)) why.push('changed since the last round');
    if (pixels.has(cell.id)) why.push('the built picture differs');
    if (open.has(cell.id)) why.push('open finding');
    if (why.length) out.push({ id: cell.id, why });
  }
  return out;
}

/** Cells with a pixel flag in the newest record of `forgectl ui check --built`. */
function pixelCells(ctx) {
  try {
    const record = require('./ui-compare').lastRecord(ctx);
    return record && Array.isArray(record.mustLook) ? record.mustLook : [];
  } catch (err) {
    return [];
  }
}

function gather(ctx, options) {
  const opts = options || {};
  const map = loadMap(ctx, opts);
  const cells = cellsOf(ctx, map, opts);
  const round = Number.isInteger(opts.round) && opts.round > 0 ? opts.round : uiState(ctx).round || (lastRound(ctx) || {}).round || 1;
  const changed = changedCells(ctx, cells, round);
  const findings = findingsOf(ctx, round);
  const must = mustLookList(ctx, map, cells, { changed, findings, pixels: opts.built ? pixelCells(ctx) : [] });
  return { map, cells, round, changed, findings, must };
}

/** The ids of the cells the user must look at. */
function mustLook(ctx, options) {
  return gather(ctx, options).must.map((item) => item.id);
}

function extraViews(map) {
  const phone = ((map && map.roles) || []).filter((role) => role.phone).map((role) => role.id);
  const dark = ((map && map.themes) || []).includes('dark');
  return { phone, dark };
}

function countLine(must, cells, seen) {
  const opened = seen && Array.isArray(seen.opened) ? seen.opened.filter((id) => cells.some((cell) => cell.id === id)).length : 0;
  if (seen && seen.acceptedRest) return `You opened ${opened} of ${cells.length} cells; ${cells.length - opened} accepted on script evidence (page record, not proof).`;
  return `You opened ${opened} of ${cells.length} cells; ${must.length} are on the must-look list.`;
}

/** The review as text lines, for a machine with no browser: inventory, must-look list, findings. */
function text(ctx, options) {
  const data = gather(ctx, options);
  const d = dirsOf(ctx);
  const screens = new Set(data.cells.map((cell) => cell.screen));
  const flows = (data.map && data.map.flows) || [];
  const lines = [`ui page (text): round ${data.round}, ${screens.size} screens, ${flows.length} flows (${flows.filter((flow) => flow.top).length} top), ${data.cells.length} cells`];
  lines.push(`Must look: ${data.must.length} cells`);
  for (const item of data.must.slice(0, TEXT_MAX)) {
    const cell = data.cells.find((entry) => entry.id === item.id);
    lines.push(`  ${item.id} (${item.why.join(', ')})${cell && cell.file ? '  ' + path.join(d.ui, ...cell.file.split('/')) : ''}`);
  }
  if (data.must.length > TEXT_MAX) lines.push(`  ... ${data.must.length - TEXT_MAX} more`);
  const views = extraViews(data.map);
  if (views.dark) lines.push('Also look at one dark cell per screen kind (add theme=dark to the link).');
  if (views.phone.length) lines.push(`Also look at 375 px for the role(s): ${views.phone.join(', ')}.`);
  lines.push(`Findings: ${data.findings.length}`);
  for (const item of data.findings.slice(0, 12)) lines.push(`  ${item.severity} | ${item.cell}${item.anchor ? '#' + item.anchor : ''} | ${String(item.text || item.problem || '').slice(0, 140)}`);
  lines.push(countLine(data.must, data.cells, probe.readJson(path.join(d.control, 'seen.json'))));
  lines.push('Comments without the page: write them in chat, or save a feedback block as review/inbox.txt and run: forgectl ui feedback import');
  return lines;
}

function cellLink(cell) {
  const query = new URLSearchParams();
  for (const key of ['state', 'role', 'record']) if (cell[key]) query.set(key, cell[key]);
  const tail = query.toString();
  return '../' + String(cell.file || '').split('/').map(encodeURIComponent).join('/') + (tail ? '?' + tail : '');
}

function embed(data) {
  return JSON.stringify(data).replace(/</g, '\\u003c').replace(/[\u2028\u2029]/g, (ch) => '\\u' + ch.charCodeAt(0).toString(16));
}

const STYLE = `*{box-sizing:border-box}body{margin:0;font:14px/1.4 system-ui,sans-serif;color:#1a1a1a;background:#f4f4f2;display:grid;grid-template:auto 1fr/300px 1fr;height:100vh}
header{grid-column:1/3;display:flex;gap:12px;align-items:center;padding:8px 12px;background:#1f2937;color:#fff;flex-wrap:wrap}header b{margin-right:8px}
header button,header select{font:inherit;padding:4px 10px;min-height:28px}nav{overflow:auto;border-right:1px solid #ccc;background:#fff;padding:8px}
nav h2{font-size:12px;text-transform:uppercase;margin:12px 4px 4px;color:#555}nav button{display:block;width:100%;text-align:left;font:inherit;padding:6px 8px;min-height:28px;border:0;background:none;cursor:pointer}
nav button[aria-current=true]{background:#dbeafe}nav button.seen{color:#666}nav small{color:#92400e}main{display:flex;flex-direction:column;min-width:0}
#stage{flex:1;overflow:auto;padding:12px;display:flex;gap:12px}#stage iframe{background:#fff;border:1px solid #999;height:100%;min-height:400px}#stage img{max-width:50%;border:1px solid #999;align-self:flex-start}
form{display:flex;gap:8px;padding:8px 12px;background:#fff;border-top:1px solid #ccc;flex-wrap:wrap;align-items:center}form input[type=text]{flex:1;min-width:200px;font:inherit;padding:6px}
form select,form button{font:inherit;padding:6px;min-height:32px}#list{max-height:140px;overflow:auto;margin:0;padding:4px 12px 8px 28px;background:#fff}#note{padding:4px 12px;background:#fef3c7}
#legend{font-size:12px;color:#444;padding:8px}#block{width:100%;height:120px;font:12px monospace}[hidden]{display:none!important}`;

const SCRIPT = `(function () {
  'use strict';
  var data = JSON.parse(document.getElementById('forge-data').textContent);
  var served = location.protocol === 'http:';
  var key = 'forge-ui-' + data.feature + '-' + data.round;
  var state = { cell: null, width: data.widths[data.widths.length - 1] || 1280, theme: 'light', comments: [], pin: null, opened: [], locked: false, started: Date.now() };
  var $ = function (id) { return document.getElementById(id); };
  function el(tag, text, attrs) { var node = document.createElement(tag); if (text !== undefined) node.textContent = text; for (var k in attrs || {}) node.setAttribute(k, attrs[k]); return node; }
  function post(name, body) { if (!served) return Promise.resolve(null); return fetch('/__forge/' + name, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(function (r) { return r.json(); }).catch(function () { return null; }); }
  function block() { return JSON.stringify({ round: data.round, comments: state.comments }, null, 1); }
  function save() { try { localStorage.setItem(key, JSON.stringify(state.comments)); } catch (e) {} post('draft', { comments: state.comments }); drawComments(); }
  function seen(rest) { post('seen', { opened: state.opened, acceptedRest: rest === true, minutes: (Date.now() - state.started) / 60000 }); }
  function src(cell) { return cell.url + (cell.url.indexOf('?') === -1 ? '?' : '&') + 'theme=' + state.theme; }
  function show(id) {
    var cell = data.cells.filter(function (c) { return c.id === id; })[0]; if (!cell) return;
    state.cell = cell; state.pin = null;
    if (state.opened.indexOf(id) === -1) { state.opened.push(id); seen(false); }
    $('title').textContent = cell.id + (cell.why.length ? '  (' + cell.why.join(', ') + ')' : '');
    var stage = $('stage'); stage.textContent = '';
    stage.appendChild(el('iframe', undefined, { src: src(cell), title: 'cell ' + cell.id, style: 'width:' + state.width + 'px;flex:none' }));
    if (data.built && cell.shot) { stage.appendChild(el('img', undefined, { src: cell.shot, alt: 'built ' + cell.id })); }
    if (data.built && cell.live) { stage.appendChild(el('a', 'open live', { href: cell.live, target: '_blank', rel: 'noopener' })); }
    drawNav();
  }
  function flip(step) { var ids = data.order; var at = ids.indexOf(state.cell ? state.cell.id : ''); var next = ids[(at + step + ids.length) % ids.length]; if (next) show(next); }
  function drawNav() {
    var nav = $('nav'); nav.textContent = '';
    [['Must look ' + data.mustLook.length, true], ['Other cells ' + (data.cells.length - data.mustLook.length), false]].forEach(function (part) {
      nav.appendChild(el('h2', part[0]));
      data.cells.filter(function (c) { return (c.why.length > 0) === part[1]; }).forEach(function (c) {
        var b = el('button', c.id, { type: 'button', 'aria-current': String(state.cell === c) });
        if (state.opened.indexOf(c.id) !== -1) b.className = 'seen';
        if (c.changed) b.appendChild(el('small', ' changed'));
        b.onclick = function () { show(c.id); }; nav.appendChild(b);
      });
    });
    var rest = el('button', 'Accept ' + (data.cells.length - state.opened.length) + ' other cells on script evidence', { type: 'button' });
    rest.onclick = function () { seen(true); rest.textContent = 'Accepted on script evidence'; }; nav.appendChild(rest);
    var legend = el('div', undefined, { id: 'legend' }); data.legend.forEach(function (row) { legend.appendChild(el('div', row[0] + ': ' + row[1])); }); nav.appendChild(legend);
  }
  function drawComments() {
    var list = $('list'); list.textContent = '';
    state.comments.forEach(function (c, index) {
      var li = el('li', '[' + c.weight + ', ' + c.kind + '] ' + c.cell + (c.anchor ? '#' + c.anchor : '') + ': ' + c.text + ' ');
      if (!state.locked) { var del = el('button', 'remove', { type: 'button' }); del.onclick = function () { state.comments.splice(index, 1); save(); }; li.appendChild(del); }
      list.appendChild(li);
    });
    $('send').textContent = served ? 'Send ' + state.comments.length + ' comments' : 'Copy feedback (' + state.comments.length + ')';
    $('send').disabled = state.locked; $('add').disabled = state.locked;
    $('note').hidden = !state.locked;
  }
  $('form').onsubmit = function (event) {
    event.preventDefault();
    var text = $('text').value.trim(); if (!text || !state.cell || state.locked) return;
    var pin = state.pin || { target: 'screen' };
    state.comments.push({ n: state.comments.length + 1, cell: state.cell.id, target: pin.target, anchor: pin.anchor || null, region: pin.region || null, box: pin.box || null,
      kind: $('kind').value, scope: $('scope').value, weight: $('weight').value, text: text, width: state.width, theme: state.theme });
    $('text').value = ''; state.pin = null; $('pin').textContent = ''; save();
  };
  $('send').onclick = function () {
    if (!served) { $('block').hidden = false; $('block').value = block(); $('block').select(); if (navigator.clipboard) navigator.clipboard.writeText(block()).catch(function () {}); return; }
    post('send', { comments: state.comments }).then(function (answer) { if (answer && answer.saved) { state.locked = true; drawComments(); } });
  };
  $('width').onchange = function () { state.width = Number($('width').value); if (state.cell) show(state.cell.id); };
  $('theme').onchange = function () { state.theme = $('theme').value; if (state.cell) show(state.cell.id); };
  window.addEventListener('message', function (event) {
    var m = event.data; if (!m || m.forge !== 'pin') return;
    if (m.kind === 'pin') { state.pin = m; $('pin').textContent = 'on ' + (m.anchor || m.region || 'screen'); $('text').focus(); }
    if (m.kind === 'key') onKey(m.key);
  });
  function onKey(k) { if (k === 'ArrowRight') flip(1); if (k === 'ArrowLeft') flip(-1); if (k === 'c') $('text').focus(); }
  document.addEventListener('keydown', function (event) { var tag = event.target.tagName; if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return; onKey(event.key); });
  data.widths.forEach(function (w) { $('width').appendChild(el('option', String(w), { value: w })); }); $('width').value = String(state.width);
  data.themes.forEach(function (t) { $('theme').appendChild(el('option', t, { value: t })); });
  function start(comments, locked) { state.comments = comments || []; state.locked = locked === true; drawComments(); if (data.order.length) show(data.order[0]); else drawNav(); }
  var local = []; try { local = JSON.parse(localStorage.getItem(key) || '[]'); } catch (e) {}
  if (!served) return start(local, false);
  fetch('/__forge/state').then(function (r) { return r.json(); }).then(function (s) {
    var mine = (s.feedback.comments || []).filter(function (c) { return !c.fd && c.round === data.round; });
    if (s.seen && s.seen.round === data.round) state.opened = s.seen.opened || [];
    start(mine, s.locked);
  }).catch(function () { start(local, false); });
})();`;

function html(data) {
  const esc = (value) => String(value).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>forge review: ${esc(data.feature)}, gate ${esc(data.gate)}, round ${data.round}</title>
<style>${STYLE}</style>
</head>
<body>
<header><b>[forge] ${esc(data.feature)}</b><span>gate ${esc(data.gate)}${data.built ? ' (built)' : ''}</span><span>round ${data.round}</span>
<label>Theme <select id="theme"></select></label><label>Width <select id="width"></select></label>
<button type="button" id="send">Send</button><span>keys: left, right flip; c comment; Alt+click an element to pin it</span></header>
<nav id="nav" aria-label="Cells"></nav>
<main>
<div id="note" hidden>Sent. The page is locked until the next round.</div>
<h1 id="title" style="font-size:14px;margin:8px 12px 0"></h1>
<div id="stage"></div>
<form id="form"><label for="text">Comment</label><input type="text" id="text" maxlength="500" autocomplete="off"><span id="pin"></span>
<select id="kind" aria-label="Kind"><option>content</option><option>layout</option><option>look</option><option>behaviour</option><option>question</option><option value="business">our business works differently</option></select>
<select id="scope" aria-label="Scope"><option value="cell">this cell</option><option value="screen">this screen</option><option value="all">everywhere</option></select>
<select id="weight" aria-label="Weight"><option>must</option><option selected>should</option><option>idea</option></select>
<button id="add">Add</button></form>
<ol id="list"></ol>
<textarea id="block" hidden readonly aria-label="Feedback block to paste in the chat"></textarea>
</main>
<script type="application/json" id="forge-data">${embed(data)}</script>
<script>${SCRIPT}</script>
</body>
</html>
`;
}

/**
 * Write `review/index.html` (and `review/.gitignore`): { file, fileUrl, cells, mustLook, changed, round }.
 * `built: true` adds the built picture of each cell (from `review/built/`) and a live link when `baseUrl` is given.
 */
function build(ctx, options) {
  const opts = options || {};
  const d = dirsOf(ctx);
  const data = gather(ctx, opts);
  const gate = opts.gate || uiState(ctx).gate || 'ui-kit';
  const whyOf = new Map(data.must.map((item) => [item.id, item.why]));
  const changed = new Set(data.changed);
  const width = (data.map && Array.isArray(data.map.widths) && data.map.widths.length ? data.map.widths : [375, 768, 1280]);
  const cells = data.cells.filter((cell) => cell.file).map((cell) => {
    const entry = { id: cell.id, screen: cell.screen, state: cell.state || null, role: cell.role || null, url: cellLink(cell), why: whyOf.get(cell.id) || [], changed: changed.has(cell.id) };
    if (opts.built) {
      const shot = path.join(d.review, 'built', probe.shotName(cell.id, 1280));
      entry.shot = fs.existsSync(shot) ? 'built/' + encodeURIComponent(probe.shotName(cell.id, 1280)) : null;
      entry.live = opts.baseUrl ? require('./ui-compare').builtUrl(opts.baseUrl, probe.normCell(d.ui, cell)) : null;
    }
    return entry;
  });
  const order = cells.filter((cell) => cell.why.length).concat(cells.filter((cell) => !cell.why.length)).map((cell) => cell.id);
  const page = { feature: ctx.feature.name, gate, round: data.round, built: opts.built === true, cells, order, mustLook: data.must.map((item) => item.id),
    widths: width, themes: (data.map && data.map.themes && data.map.themes.length ? data.map.themes : ['light']), findings: data.findings.slice(0, 50), legend: LEGEND };
  fs.mkdirSync(d.review, { recursive: true });
  const ignore = path.join(d.review, '.gitignore');
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n');
  const file = path.join(d.review, 'index.html');
  fs.writeFileSync(file, html(page));
  return { file, fileUrl: pathToFileURL(file).href, cells: cells.map((cell) => cell.id), mustLook: page.mustLook, changed: data.changed, round: data.round };
}

module.exports = { build, mustLook, text, openRound, changedCells, mustLookList, countLine, LEGEND };
