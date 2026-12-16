'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const TOKEN_CAP = 60000;
const CHARS_PER_TOKEN = 4;
const TOKENS_PER_PICTURE = 1600;
const MAX_ROWS = 12;
const SEVERITIES = ['blocker', 'major', 'minor'];
const CELL_DIRS = ['screens', 'emails', 'print', 'system'];
const PLANT_KINDS = ['empty-name', 'second-primary', 'lost-label', 'empty-heading'];
const CANARY_PER_PACKET = 2;
const MEASURE_PX = 4;
const MEASURE_RATIO = 0.02;

function fail(code, message, extra) {
  return Object.assign(new Error(message), { code }, extra);
}

// #region Workspace

/**
 * A module of the UI track, or null when it is not built yet or does not load.
 * @remarks `ctx.uiDeps[name]` wins over the file (tests give stubs there; `null` means "missing").
 */
function dep(ctx, name) {
  if (ctx && ctx.uiDeps && Object.prototype.hasOwnProperty.call(ctx.uiDeps, name)) return ctx.uiDeps[name];
  const file = path.join(__dirname, name + '.js');
  try {
    return fs.existsSync(file) ? require(file) : null;
  } catch (err) {
    return null;
  }
}

/** Folders of the UI track of a feature: { ui, uiRel, review, control }. */
function dirs(ctx) {
  const ui = path.join(ctx.feature.docsAbs, 'ui');
  return { ui, uiRel: ctx.feature.docsRel + '/ui', review: path.join(ui, 'review'), control: path.join(ctx.feature.dir, 'ui') };
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  } catch (err) {
    return null;
  }
}

function readJson(file) {
  const text = readText(file);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    return null;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** The `ui` record of the feature (`control.extra.ui`), or an empty object. */
function uiState(ctx) {
  const extra = (ctx.feature && ctx.feature.control && ctx.feature.control.extra) || {};
  return extra.ui && typeof extra.ui === 'object' ? extra.ui : {};
}

/** Merge keys into `control.extra.ui` with one `feature.updated` event. */
function setUi(ctx, patch) {
  const next = Object.assign({}, uiState(ctx), patch);
  ctx.append('feature.updated', { extra: { ui: next } });
  if (typeof ctx.reload === 'function') ctx.reload();
  return next;
}

function screenOf(cellId) {
  return String(cellId).split('?')[0].split('#')[0];
}

function listFiles(dir) {
  try {
    return fs.readdirSync(dir).sort();
  } catch (err) {
    return [];
  }
}

/** The cells of the feature: [{ id, file, kind, flows, top, br, mustLook }]. Source: cells.json, else ui-map, else an empty list. */
function cellsOf(ctx) {
  const d = dirs(ctx);
  const stored = readJson(path.join(d.ui, 'cells.json'));
  if (stored && Array.isArray(stored.cells)) return stored.cells.filter((cell) => cell && typeof cell.id === 'string');
  const uiMap = dep(ctx, 'ui-map');
  if (!uiMap || typeof uiMap.load !== 'function' || typeof uiMap.cells !== 'function') return [];
  try {
    return uiMap.cells(uiMap.load(d.ui)).filter((cell) => cell && typeof cell.id === 'string');
  } catch (err) {
    return [];
  }
}

/** The source file of a cell, relative to the UI folder, or null. */
function cellFile(ctx, cellId, cells) {
  const d = dirs(ctx);
  const list = cells || cellsOf(ctx);
  const screen = screenOf(cellId);
  const hit = list.find((cell) => cell.id === cellId && cell.file) || list.find((cell) => screenOf(cell.id) === screen && cell.file);
  if (hit && fs.existsSync(path.join(d.ui, ...String(hit.file).split('/')))) return String(hit.file);
  for (const folder of CELL_DIRS) {
    const name = listFiles(path.join(d.ui, folder)).find((file) => file === screen + '.html' || file.startsWith(screen + '-') || file.startsWith(screen + '.'));
    if (name) return folder + '/' + name;
  }
  return null;
}

function plainHash(file) {
  let data;
  try {
    data = fs.readFileSync(file);
  } catch (err) {
    return null;
  }
  const text = data.toString('utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').replace(/\n+$/, '\n');
  return 'sha256:' + crypto.createHash('sha256').update(text).digest('hex');
}

/** Hash of one file of the UI folder (`ui-hash.fileHash` when it exists), or null. */
function fileHash(ctx, absPath) {
  const uiHash = dep(ctx, 'ui-hash');
  if (uiHash && typeof uiHash.fileHash === 'function') {
    try {
      return fs.existsSync(absPath) ? uiHash.fileHash(absPath) : null;
    } catch (err) {
      return plainHash(absPath);
    }
  }
  return plainHash(absPath);
}

/**
 * Hash of one cell, or null when the cell has no source file.
 * @remarks Without `ui-hash` only the source file of the cell is hashed (a kit or mock change is then not seen).
 */
function cellHash(ctx, cellId, cells) {
  const d = dirs(ctx);
  const uiHash = dep(ctx, 'ui-hash');
  if (uiHash && typeof uiHash.cellHash === 'function') {
    try {
      const found = uiHash.cellHash(d.ui, cellId);
      if (typeof found === 'string') return found;
    } catch (err) {
      return fileHashOfCell(ctx, cellId, cells);
    }
  }
  return fileHashOfCell(ctx, cellId, cells);
}

function fileHashOfCell(ctx, cellId, cells) {
  const d = dirs(ctx);
  const rel = cellFile(ctx, cellId, cells);
  return rel ? fileHash(ctx, path.join(d.ui, ...rel.split('/'))) : null;
}

// #endregion

// #region Rows

function splitWhere(text) {
  const m = /^(.*?)(?:#([A-Za-z0-9_.-]+))?(?:\s+@\s*(\d+))?\s*$/.exec(String(text).trim());
  return { cell: m[1].trim(), anchor: m[2] || null, width: m[3] ? Number(m[3]) : null };
}

/** Parse reviewer rows: { rank: [looks] | null, rows: [{ severity, cell, anchor, width, refs, problem, fix, line }], bad: [line numbers], over: n }. */
function parseRows(text) {
  const out = { rank: null, rows: [], bad: [], over: 0 };
  String(text || '').replace(/^﻿/, '').split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith('```')) return;
    const rank = /^RANK:\s*(.+)$/i.exec(line);
    if (rank) {
      out.rank = rank[1].split('>').map((part) => part.trim()).filter(Boolean);
      return;
    }
    const parts = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((part) => part.trim());
    const severity = (parts[0] || '').toLowerCase();
    if (parts.length < 4 || !SEVERITIES.includes(severity) || parts[1] === '' || parts[3] === '') {
      out.bad.push(i + 1);
      return;
    }
    if (out.rows.length >= MAX_ROWS) {
      out.over += 1;
      return;
    }
    const where = splitWhere(parts[1]);
    const refs = /^(none|-|)$/i.test(parts[2]) ? [] : parts[2].split(/[,\s]+/).filter(Boolean);
    out.rows.push({ severity, cell: where.cell, anchor: where.anchor, width: where.width, refs, problem: parts[3], fix: parts.slice(4).join(' | '), line: i + 1 });
  });
  return out;
}

// #endregion

// #region Canary

function anchorOf(tag) {
  const m = /\bdata-ui\s*=\s*["']([^"']+)["']/.exec(tag);
  return m ? m[1] : null;
}

/** Plant one known defect in a copy of a cell: { html, kind, anchor } or null when the cell has no place for it. */
function plant(html, kind) {
  const text = String(html);
  if (kind === 'empty-name') {
    const m = /(<button\b[^>]*\bdata-ui\s*=[^>]*>)([^<]*\S[^<]*)(<\/button>)/i.exec(text);
    return m ? { html: text.replace(m[0], m[1] + m[3]), kind, anchor: anchorOf(m[1]) } : null;
  }
  if (kind === 'second-primary') {
    const m = /<(button|a)\b[^>]*\bclass\s*=\s*["'][^"']*--primary[^"']*["'][^>]*>[\s\S]*?<\/\1>/i.exec(text);
    return m ? { html: text.replace(m[0], m[0] + '\n' + m[0]), kind, anchor: anchorOf(m[0]) } : null;
  }
  if (kind === 'lost-label') {
    const m = /<label\b[^>]*>[\s\S]*?<\/label>/i.exec(text);
    if (!m) return null;
    const target = /\bfor\s*=\s*["']([^"']+)["']/.exec(m[0]);
    return { html: text.replace(m[0], ''), kind, anchor: anchorOf(m[0]) || (target ? target[1] : null) };
  }
  if (kind === 'empty-heading') {
    const m = /(<h1\b[^>]*>)([^<]*\S[^<]*)(<\/h1>)/i.exec(text);
    return m ? { html: text.replace(m[0], m[1] + m[3]), kind, anchor: anchorOf(m[1]) } : null;
  }
  throw fail('EUIPLANT', `ui packet: unknown canary kind "${kind}"`);
}

function plantAny(html, start) {
  for (let i = 0; i < PLANT_KINDS.length; i += 1) {
    const done = plant(html, PLANT_KINDS[(start + i) % PLANT_KINDS.length]);
    if (done) return done;
  }
  return null;
}

// #endregion

// #region Build

function stripComments(html) {
  return String(html).replace(/<!--[\s\S]*?-->/g, '');
}

function safeName(cellId) {
  return String(cellId).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120);
}

function tokensOf(text) {
  return Math.ceil(String(text).length / CHARS_PER_TOKEN);
}

function sourceHtml(ctx, cell, d) {
  const rel = cell.file || cellFile(ctx, cell.id);
  const text = rel ? readText(path.join(d.ui, ...String(rel).split('/'))) : null;
  return text === null ? null : { html: text, baked: false };
}

function bakedHtml(ctx, cell, d) {
  const render = [dep(ctx, 'ui-render'), dep(ctx, 'ui-lint')].find((mod) => mod && typeof mod.bakeCell === 'function');
  if (render) {
    try {
      const html = render.bakeCell(ctx, cell);
      if (typeof html === 'string' && html !== '') return { html, baked: true };
    } catch (err) {
      return sourceHtml(ctx, cell, d);
    }
  }
  return sourceHtml(ctx, cell, d);
}

function uiDecisionRows(ctx) {
  const text = readText(path.join(ctx.feature.docsAbs, 'decisions.md')) || '';
  return text.split(/\r?\n/).filter((line) => /^\s*\|?\s*D-\d{3}\b/.test(line) && /\bui\b/i.test(line));
}

function reportText(ctx) {
  try {
    const event = require('./store').lastEvent(ctx, 'ui.checked');
    if (!event) return 'Script checks: no run recorded yet.\n';
    const data = event.data || {};
    const notRun = Array.isArray(data.notRun) && data.notRun.length > 0 ? data.notRun.join('; ') : 'none';
    return `Script checks (scope ${data.scope}): ${data.ok ? 'GREEN' : 'RED'}, ${data.problems || 0} problems, ${data.cells || 0} cells, ${data.views || 0} views.\nnot run: ${notRun}\n`;
  } catch (err) {
    return 'Script checks: no run recorded yet.\n';
  }
}

function commonFiles(ctx, d) {
  const rubric = readText(path.join(ctx.pluginRoot, 'templates', 'ui', 'rubric.md'));
  return [
    { name: 'brief.md', text: readText(path.join(d.ui, 'brief.md')) || '# UI brief\n\nNo brief file.\n' },
    { name: 'flows.md', text: readText(path.join(d.ui, 'flows.md')) || '# Flows\n\nNot generated yet. Run: forgectl ui gen\n' },
    { name: 'rubric.md', text: rubric || '# Rubric\n\nThe rubric file is not in this plugin copy. Use the severity words of your brief.\n' },
    { name: 'report.txt', text: reportText(ctx) },
    { name: 'decisions.md', text: ['# Decisions of the user for the UI', ''].concat(uiDecisionRows(ctx)).join('\n') + '\n' },
  ];
}

function groupCells(cells) {
  const groups = new Map();
  for (const cell of cells) {
    const flow = Array.isArray(cell.flows) && cell.flows.length > 0 ? String(cell.flows[0]) : '';
    if (!groups.has(flow)) groups.set(flow, []);
    groups.get(flow).push(cell);
  }
  const named = [...groups.keys()].filter((key) => key !== '').sort().map((key) => ({ flow: key, cells: groups.get(key) }));
  return groups.has('') ? named.concat([{ flow: null, cells: groups.get('') }]) : named;
}

function pack(groups, costOf, base, cap) {
  const packets = [];
  let open = null;
  const start = () => {
    open = { flows: [], cells: [], tokens: base };
    packets.push(open);
  };
  for (const group of groups) {
    const cost = group.cells.reduce((sum, cell) => sum + costOf(cell), 0);
    if (!open || (open.cells.length > 0 && open.tokens + cost > cap)) start();
    for (const cell of group.cells) {
      if (open.cells.length > 0 && open.tokens + costOf(cell) > cap) start();
      open.cells.push(cell);
      open.tokens += costOf(cell);
      if (!open.flows.includes(group.flow)) open.flows.push(group.flow);
    }
  }
  return packets;
}

async function shootCell(ctx, probe, cell, width, file, browser) {
  if (!probe || typeof probe.shoot !== 'function') return false;
  try {
    const got = await probe.shoot(ctx, { cell: cell.id, width, theme: 'light' }, file, browser && browser.cdp ? { cdp: browser.cdp, label: browser.label } : {});
    return !(got && got.ok === false) && fs.existsSync(file);
  } catch (err) {
    return false;
  }
}

/** One browser for all pictures of a build: { cdp, label, release } or null (then `probe.shoot` starts its own, or reports "not run"). */
async function sharedBrowser(ctx, probe) {
  if (!probe || typeof probe.acquire !== 'function') return null;
  try {
    const got = await probe.acquire(ctx);
    return got && got.cdp ? got : { none: true };
  } catch (err) {
    return { none: true };
  }
}

/**
 * Build the reviewer packets of a round: [{ dir, rel, cells, tokens, flows, pictures }].
 * options: { round, cells: [ids], canary = true, built = false, cap }.
 * @remarks The canary record is written to the control folder, never into a packet. Without a browser a packet holds HTML only.
 */
async function build(ctx, options) {
  const opts = Object.assign({ canary: true, built: false, cap: TOKEN_CAP }, options);
  const d = dirs(ctx);
  const round = Number.isInteger(opts.round) && opts.round > 0 ? opts.round : uiState(ctx).round || 1;
  const all = cellsOf(ctx);
  const wanted = Array.isArray(opts.cells) && opts.cells.length > 0 ? all.filter((cell) => opts.cells.includes(cell.id) || opts.cells.includes(screenOf(cell.id))) : all;
  const found = opts.pictures === false ? null : dep(ctx, 'ui-probe');
  const browser = await sharedBrowser(ctx, found);
  const probe = browser && browser.none ? null : found;
  const sources = new Map();
  for (const cell of wanted) {
    const got = bakedHtml(ctx, cell, d);
    if (got) sources.set(cell.id, Object.assign(got, { html: stripComments(got.html) }));
  }
  const usable = wanted.filter((cell) => sources.has(cell.id));
  const common = commonFiles(ctx, d);
  const base = common.reduce((sum, file) => sum + tokensOf(file.text), 0);
  const picturesOf = (cell) => (probe ? (cell.top ? 2 : 1) : 0);
  const costOf = (cell) => tokensOf(sources.get(cell.id).html) + picturesOf(cell) * TOKENS_PER_PICTURE;
  const packets = pack(groupCells(usable), costOf, base, opts.cap);
  const roundDir = path.join(d.review, `round-${round}`);
  const canary = {};
  const out = [];
  try {
    for (let i = 0; i < packets.length; i += 1) {
      const packet = packets[i];
      const name = `packet-${i + 1}`;
      const dir = path.join(roundDir, name);
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(path.join(dir, 'cells'), { recursive: true });
      const planted = [];
      const picks = opts.canary ? packet.cells.slice(-CANARY_PER_PACKET).map((cell) => cell.id) : [];
      let pictures = 0;
      const listed = [];
      for (const cell of packet.cells) {
        let html = sources.get(cell.id).html;
        const at = picks.indexOf(cell.id);
        if (at !== -1) {
          const done = plantAny(html, at + i);
          if (done) {
            html = done.html;
            planted.push({ cell: cell.id, kind: done.kind, anchor: done.anchor });
          }
        }
        const file = safeName(cell.id);
        writeText(path.join(dir, 'cells', file + '.html'), html);
        const shots = [];
        for (const width of cell.top ? [1280, 375] : [1280]) {
          if (await shootCell(ctx, probe, cell, width, path.join(dir, 'cells', `${file}@${width}.png`), browser)) shots.push(width);
        }
        pictures += shots.length;
        const source = cell.file || cellFile(ctx, cell.id, all);
        listed.push({ id: cell.id, file: `cells/${file}.html`, source: source ? `${d.uiRel}/${source}` : null, kind: cell.kind || 'screen', pictures: shots, baked: sources.get(cell.id).baked });
      }
      for (const file of common) writeText(path.join(dir, file.name), file.text);
      const measure = opts.measures && typeof opts.measures === 'object' ? opts.measures : {};
      const own = {};
      for (const cell of packet.cells) if (measure[cell.id]) own[cell.id] = measure[cell.id];
      writeJson(path.join(dir, 'measure.json'), own);
      writeJson(path.join(dir, 'packet.json'), { round, packet: i + 1, built: Boolean(opts.built), flows: packet.flows.filter(Boolean), cells: listed, pictures });
      if (planted.length > 0) canary[name] = planted;
      out.push({ dir, rel: `${d.uiRel}/review/round-${round}/${name}`, cells: packet.cells.map((cell) => cell.id), tokens: packet.tokens, flows: packet.flows, pictures, canary: planted.length });
    }
  } finally {
    if (browser && typeof browser.release === 'function') await browser.release().catch(() => {});
  }
  writeJson(path.join(d.control, 'rounds', String(round), 'canary.json'), canary);
  return out;
}

// #endregion

// #region Findings

function lineOfAnchor(text, anchor) {
  if (!anchor) return null;
  const quoted = anchor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const test = new RegExp(`\\bdata-(?:ui|kit)\\s*=\\s*["']${quoted}["']`);
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((line) => test.test(line));
  return at === -1 ? null : at + 1;
}

function measureProblem(row, measure) {
  const claim = /\(measured\s+([a-z-]+)\s*=\s*(-?\d+(?:\.\d+)?)/i.exec(row.problem);
  if (!claim || !measure || !row.anchor) return null;
  const byAnchor = (measure[row.cell] || {})[row.anchor];
  if (!byAnchor) return null;
  const box = byAnchor[String(row.width || 1280)] || byAnchor;
  const real = box ? box[claim[1].toLowerCase()] : undefined;
  if (typeof real !== 'number') return null;
  const said = Number(claim[2]);
  const limit = Math.max(MEASURE_PX, Math.abs(real) * MEASURE_RATIO);
  return Math.abs(real - said) > limit ? `measured ${claim[1]}=${real}, the row says ${said}` : null;
}

function sameCell(a, b) {
  return String(a).replace(/\.html$/, '') === String(b).replace(/\.html$/, '') || safeName(a) === safeName(String(b).replace(/\.html$/, ''));
}

/** True when the file was written after the other one, or the other one is not there. */
function notOlder(file, other) {
  try {
    return fs.statSync(file).mtimeMs >= fs.statSync(other).mtimeMs;
  } catch (err) {
    return !fs.existsSync(other);
  }
}

/**
 * Check the reviewer rows of a round and write findings.json: { round, raised, kept, dropped, canary, missed, noFile, reviewed, findings, drops, rank }.
 * reviewed: the number of packets with a reviewer file that is not older than the packet itself.
 * @remarks Appends `ui.canary-missed` for every packet whose reviewer found none of its planted defects.
 */
function checkFindings(ctx, round) {
  const d = dirs(ctx);
  const roundDir = path.join(d.review, `round-${round}`);
  if (!fs.existsSync(roundDir)) throw fail('EUIPACKET', `ui check --findings: no packet folder for round ${round}. Run: forgectl ui shots`);
  const cells = cellsOf(ctx);
  const canary = readJson(path.join(d.control, 'rounds', String(round), 'canary.json')) || {};
  const rankMap = readJson(path.join(d.control, 'rounds', String(round), 'rank.json')) || {};
  const files = listFiles(roundDir).map((name) => /^findings-([a-z]+)-(\d+|all)(?:-[a-z0-9-]+)?\.txt$/.exec(name)).filter(Boolean)
    .filter((m) => m[2] !== 'all' || m[1] === 'refute').map((m) => ({ name: m[0], mode: m[1], k: m[2] === 'all' ? 0 : Number(m[2]) })).sort((a, b) => (a.mode === 'refute') - (b.mode === 'refute') || a.name.localeCompare(b.name));
  const result = { round, raised: 0, kept: 0, dropped: 0, canary: {}, missed: [], noFile: [], reviewed: 0, findings: [], drops: [], rank: [] };
  const found = {};
  const reviewed = new Set();
  const fresh = new Set();
  for (const file of files) {
    const parsed = parseRows(readText(path.join(roundDir, file.name)) || '');
    const packetName = `packet-${file.k}`;
    if (file.mode !== 'refute' && file.mode !== 'rank') {
      reviewed.add(packetName);
      if (notOlder(path.join(roundDir, file.name), path.join(roundDir, packetName, 'packet.json'))) fresh.add(packetName);
    }
    if (parsed.rank) result.rank.push({ file: file.name, order: parsed.rank.map((look) => rankMap[look] || rankMap[look.toUpperCase()] || look) });
    const measure = readJson(path.join(roundDir, packetName, 'measure.json'));
    for (const row of parsed.rows) {
      if (file.mode === 'refute') {
        if (/^REFUTED\b/i.test(row.problem)) {
          result.findings.filter((item) => sameCell(item.cell, row.cell) && (!row.anchor || item.anchor === row.anchor)).forEach((item) => {
            item.refuted = true;
            item.refuteText = row.problem.slice(0, 200);
          });
        }
        continue;
      }
      const seeded = (canary[packetName] || []).find((item) => sameCell(item.cell, row.cell) && (!row.anchor || !item.anchor || item.anchor === row.anchor));
      if (seeded) {
        found[packetName] = (found[packetName] || new Set()).add(seeded.cell + '|' + seeded.kind);
        continue;
      }
      result.raised += 1;
      const hit = cells.find((cell) => sameCell(cell.id, row.cell));
      const cellId = hit ? hit.id : row.cell;
      const rel = cellFile(ctx, cellId, cells);
      const text = rel ? readText(path.join(d.ui, ...rel.split('/'))) : null;
      const line = text !== null ? lineOfAnchor(text, row.anchor) : null;
      let reason = null;
      if (text === null) reason = 'the cell does not resolve';
      else if (row.anchor && line === null) reason = `the anchor "${row.anchor}" is not in ${rel}`;
      else reason = measureProblem(Object.assign({}, row, { cell: cellId }), measure);
      if (reason) {
        result.drops.push({ file: file.name, line: row.line, reason });
        continue;
      }
      result.findings.push({
        severity: row.severity, cell: cellId, anchor: row.anchor, width: row.width, refs: row.refs, file: `${d.uiRel}/${rel}`, line: line || 1,
        problem: row.problem, fix: row.fix, mode: file.mode, packet: file.k, cellHash: cellHash(ctx, cellId, cells),
      });
    }
  }
  for (const name of Object.keys(canary).sort()) {
    const planted = canary[name].length;
    const n = found[name] ? found[name].size : 0;
    result.canary[name] = `${n} of ${planted}`;
    if (!reviewed.has(name)) result.noFile.push(name);
    else if (planted > 0 && n === 0) result.missed.push(Number(name.slice('packet-'.length)));
  }
  result.reviewed = fresh.size;
  result.kept = result.findings.length;
  result.dropped = result.drops.length;
  writeJson(path.join(roundDir, 'findings.json'), { round, canary: result.canary, dropped: result.dropped, findings: result.findings });
  for (const packet of result.missed) ctx.append('ui.canary-missed', { round, packet });
  return result;
}

/**
 * What the reviewers of one round left on disk: { round, built, checked, packets, noFile, canary, missed }.
 * built: the round folder exists; checked: `ui check --findings` wrote findings.json; noFile: packets with no findings file; missed: packets that found 0 seeded defects.
 */
function reviewStatus(ctx, round) {
  const d = dirs(ctx);
  const roundDir = path.join(d.review, `round-${round}`);
  const out = { round, built: fs.existsSync(roundDir), checked: false, packets: [], noFile: [], canary: {}, missed: [] };
  if (!out.built) return out;
  out.packets = listFiles(roundDir).filter((name) => /^packet-\d+$/.test(name));
  const reviewed = new Set(listFiles(roundDir).map((name) => /^findings-([a-z]+)-(\d+)(?:-[a-z0-9-]+)?\.txt$/.exec(name))
    .filter((m) => m && m[1] !== 'refute' && m[1] !== 'rank').map((m) => `packet-${m[2]}`));
  out.noFile = out.packets.filter((name) => !reviewed.has(name));
  const data = readJson(path.join(roundDir, 'findings.json'));
  if (data && typeof data === 'object') {
    out.checked = true;
    out.canary = data.canary && typeof data.canary === 'object' ? data.canary : {};
    out.missed = Object.keys(out.canary).filter((name) => /^0 of [1-9]/.test(String(out.canary[name])) && reviewed.has(name)).sort();
  }
  return out;
}

/** Findings of the newest checked round, each with `open` (not refuted and its cell did not change since): [{ ...finding, open }]. */
function findings(ctx) {
  const d = dirs(ctx);
  const rounds = listFiles(d.review).map((name) => /^round-(\d+)$/.exec(name)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => b - a);
  const cells = cellsOf(ctx);
  for (const round of rounds) {
    const data = readJson(path.join(d.review, `round-${round}`, 'findings.json'));
    if (!data || !Array.isArray(data.findings)) continue;
    return data.findings.map((item) => Object.assign({ round }, item, { open: !item.refuted && cellHash(ctx, item.cell, cells) === item.cellHash }));
  }
  return [];
}

// #endregion

module.exports = {
  build, plant, parseRows, checkFindings, findings, reviewStatus,
  dep, dirs, readText, readJson, writeJson, writeText, uiState, setUi, cellsOf, cellFile, cellHash, fileHash, screenOf, safeName,
  PLANT_KINDS, TOKEN_CAP, MAX_ROWS,
};
