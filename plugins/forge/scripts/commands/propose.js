'use strict';
const fs = require('node:fs');
const path = require('node:path');
const hash = require('../lib/hash');
const live = require('../lib/live');
const paths = require('../lib/paths');
const state = require('../lib/state');

const GATE = /^(spec|ui-kit|ui-flows|design|plan|finish|product|adopt|m[1-9][0-9]?)$/;
const TEXT_EXT = new Set(['md', 'html', 'htm', 'css', 'json', 'svg', 'txt', 'js', 'ts', 'http', 'yml', 'yaml', 'csv']);
const MANIFEST = '.forge-presented.json';
const ID = /\b[A-Z]{1,5}-\d{1,4}\b/g;
const MAX_COPY_FILES = 500;
const MAX_DIFF_CELLS = 4000000;
const MAX_ITEM_CHARS = 200;
const MAX_LINT_LINES = 20;
const FILL_LINES = 34;
const NO_TESTS = 'No automated tests in this repo.';
const CUT_MARK = ' (see the full lists)';
/** Summary lines that end with a path the user may open: they are printed whole, the other lines are cut by ctx.out.line. */
const PATH_LINE = /^(?:Changed since last approval|Full lists): /;
const AGENT_DIR = '.claude/worktrees/';
const REJECTED_NOTE = 'This gate was rejected 3 times. Stop patching. Ask the user what is wrong at the root.';

function fail(code, message, extra) {
  return Object.assign(new Error(message), { code }, extra);
}

function slash(p) {
  return String(p).replace(/\\/g, '/');
}

function oneLine(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

/** A gate word of the command line: { name, kind, n }, or null. "M1" is read as "m1". */
function parseGate(word) {
  const name = typeof word === 'string' ? word.toLowerCase() : '';
  if (!GATE.test(name)) return null;
  const milestone = /^m(\d+)$/.exec(name);
  return milestone ? { name, kind: 'milestone', n: Number(milestone[1]) } : { name, kind: name, n: null };
}

function hasBuild(control) {
  return control.kind !== 'program' && control.kind !== 'quick';
}

/** The gate names of a feature, in order. Milestones are listed when the plan gave their number. */
function gatesOf(control) {
  const list = state.gatesFor(control).slice();
  if (!hasBuild(control)) return list;
  if (control.tier !== 'S') {
    const count = Number.isInteger(control.milestones) ? control.milestones : 0;
    for (let k = 1; k <= count; k += 1) list.push('m' + k);
    if (count === 0) list.push('m<N>');
  }
  list.push('finish');
  return list;
}

/** Is the gate part of this feature: null, or 'unknown' (no such gate), or 'tier' (not in this tier or kind). */
function membership(control, gate) {
  if (gate.kind === 'adopt') return null;
  if (gate.kind === 'milestone') {
    if (!hasBuild(control) || control.tier === 'S') return 'tier';
    return Number.isInteger(control.milestones) && gate.n > control.milestones ? 'unknown' : null;
  }
  if (gate.kind === 'finish') return hasBuild(control) ? null : 'tier';
  return state.gatesFor(control).includes(gate.name) ? null : 'tier';
}

/** The gate module scripts/gates/<kind>.js of a plugin copy, or null when it is not built yet. */
function loadGate(pluginRoot, kind) {
  const file = path.join(pluginRoot, 'scripts', 'gates', kind + '.js');
  if (!fs.existsSync(file)) return null;
  const mod = require(file);
  return mod !== null && typeof mod === 'object' ? mod : null;
}

/** Hash key of one documents() entry. */
function keyOf(doc) {
  if (typeof doc.key === 'string' && doc.key !== '') return doc.key;
  return doc.part === 'contract' ? doc.path + '#contract' : doc.path;
}

/** File or folder path of a hash key. */
function pathOfKey(key) {
  const at = String(key).lastIndexOf('#');
  return at === -1 ? String(key) : String(key).slice(0, at);
}

function documentsOf(mod, ctx) {
  const list = typeof mod.documents === 'function' ? mod.documents(ctx) : [];
  if (!Array.isArray(list)) throw fail('EGATE', 'documents() of the gate module gave no list');
  return list.filter((doc) => doc !== null && typeof doc === 'object' && typeof doc.path === 'string' && doc.path !== '')
    .map((doc) => Object.assign({}, doc, { path: slash(doc.path) }));
}

/** Live hashes of documents: { hashes: { key: hash }, missing: [path, or "path (part X)" for a part key] }. */
function hashDocs(top, docs) {
  const hashes = {};
  const missing = [];
  for (const doc of docs) {
    const key = keyOf(doc);
    const value = live.hashKey(top, key);
    if (value === null) missing.push(key === doc.path ? doc.path : `${doc.path} (part ${key.includes('#') ? key.slice(key.lastIndexOf('#') + 1) : key})`);
    else hashes[key] = value;
  }
  return { hashes, missing };
}

/** Short form of a hash: sha256:9f2c..41. */
function short(value) {
  const hex = String(value).replace(/^sha256:/, '');
  return hex.length > 8 ? `sha256:${hex.slice(0, 4)}..${hex.slice(-2)}` : String(value);
}

function inside(base, rel) {
  const file = path.resolve(base, ...slash(rel).split('/'));
  const back = path.relative(path.resolve(base), file);
  return back === '' || back.startsWith('..') || path.isAbsolute(back) ? null : file;
}

function walk(dir, prefix, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix + '/' + entry.name;
    if (entry.isDirectory()) walk(path.join(dir, entry.name), rel, out);
    else if (entry.isFile()) out.push(rel);
    if (out.length > MAX_COPY_FILES) throw fail('EGATE', `more than ${MAX_COPY_FILES} files to copy under ${prefix}`);
  }
  return out;
}

function expand(top, rel) {
  const clean = slash(rel).replace(/\/+$/, '');
  const abs = inside(top, clean);
  if (abs === null) return [];
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch (err) {
    return [];
  }
  return stat.isDirectory() ? walk(abs, clean, []) : [clean];
}

function isText(rel) {
  return TEXT_EXT.has(path.extname(rel).slice(1).toLowerCase());
}

function copyOne(from, to, rel) {
  const target = inside(to, rel);
  if (target === null) return false;
  const content = fs.readFileSync(from);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  fs.writeFileSync(target, isText(rel) ? hash.normalize(content) : content, { mode: 0o600 });
  return true;
}

/** Copy repo-relative files or folders into a fresh folder as <dest>/<repo-relative path>; text is normalized. Returns the copied paths. */
function copyInto(top, files, dest) {
  fs.rmSync(dest, { recursive: true, force: true, maxRetries: 3 });
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  const done = [];
  for (const item of files) {
    for (const rel of expand(top, item)) {
      if (!done.includes(rel) && copyOne(inside(top, rel), dest, rel)) done.push(rel);
    }
  }
  return done;
}

function filesOf(docs) {
  const out = [];
  for (const doc of docs) {
    const list = Array.isArray(doc.files) && doc.files.length > 0 ? doc.files : [pathOfKey(keyOf(doc))];
    for (const rel of list) if (typeof rel === 'string' && rel !== '' && !out.includes(slash(rel))) out.push(slash(rel));
  }
  return out;
}

/** Folder of the presented copies of a gate. For adopt: <control root>/adopt/<feature>/presented. */
function presentedDir(ctx, gateName, adoptFeature) {
  if (gateName === 'adopt') return path.join(ctx.controlRoot, 'adopt', adoptFeature, 'presented');
  return path.join(ctx.feature.dir, 'presented', gateName);
}

/** Folder of the approved copies of a gate. */
function approvedDir(ctx, gateName) {
  return path.join(ctx.feature.paths.approved, gateName);
}

function readJsonOrNull(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch (err) {
    return null;
  }
}

/** The adopt proposals saved for a branch, newest first: [{ feature, dir, manifest }]. */
function adoptProposals(ctx) {
  if (!ctx.controlRoot) return [];
  let names = [];
  try {
    names = fs.readdirSync(path.join(ctx.controlRoot, 'adopt'));
  } catch (err) {
    return [];
  }
  return names.map((feature) => {
    const dir = presentedDir(ctx, 'adopt', feature);
    return { feature, dir, manifest: readJsonOrNull(path.join(dir, MANIFEST)) };
  }).filter((item) => item.manifest && item.manifest.v === 1 && item.manifest.branch === ctx.branch
    && item.manifest.hashes !== null && typeof item.manifest.hashes === 'object')
    .sort((a, b) => (b.manifest.time || 0) - (a.manifest.time || 0));
}

/**
 * What stops a gate because of the gates before it: null, or { why: 'stale' | 'missing', gate, file }.
 * Document gates come in order; a milestone and finish need every document gate and the milestones before.
 */
function earlier(ctx, gate) {
  const control = ctx.feature.control;
  const hashes = ctx.live.hashes();
  const docGates = state.gatesFor(control);
  const upTo = docGates.includes(gate.name) ? docGates.indexOf(gate.name) : docGates.length;
  for (const name of docGates.slice(0, upTo)) {
    const record = control.gates[name];
    const own = state.ownOf(control, name, hashes[name]);
    if (own === 'approved') continue;
    if (own !== 'stale') return { why: 'missing', gate: name, file: null };
    const approved = record.approved.hashes;
    const key = Object.keys(approved).find((k) => !hashes[name] || hashes[name][k] !== approved[k]);
    return { why: 'stale', gate: name, file: pathOfKey(key) };
  }
  if (gate.kind !== 'milestone' && gate.kind !== 'finish') return null;
  const last = gate.kind === 'finish' ? (control.tier === 'S' ? 0 : control.milestones || 0) : gate.n - 1;
  for (let k = 1; k <= last; k += 1) {
    const record = control.gates['m' + k];
    if (!record || !record.approved) return { why: 'milestone', gate: 'm' + k, file: null };
  }
  return null;
}

function stampOf(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

function logsDir(ctx) {
  return ctx.feature ? ctx.feature.paths.logs : path.join(ctx.tempRoot, 'logs');
}

/** Write a log of this proposal; every log of one proposal shares one stamp. Returns the path, or null when it could not be written. */
function writeLog(ctx, name, lines, stamp) {
  const file = path.join(logsDir(ctx), `${stamp || stampOf(ctx.now())}-propose-${name}.log`);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
    return fs.existsSync(file) ? file : null;
  } catch (err) {
    return null;
  }
}

function linesOf(text) {
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function lcsTable(a, b) {
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * width + j] = a[i] === b[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  return table;
}

function middleDiff(a, b, base, out) {
  if (a.length * b.length > MAX_DIFF_CELLS) {
    a.forEach((line) => out.push({ sign: '-', line, at: base }));
    b.forEach((line, j) => out.push({ sign: '+', line, at: base + j }));
    return;
  }
  const width = b.length + 1;
  const table = lcsTable(a, b);
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i += 1;
      j += 1;
    } else if (i < a.length && (j === b.length || table[(i + 1) * width + j] >= table[i * width + j + 1])) {
      out.push({ sign: '-', line: a[i], at: base + j });
      i += 1;
    } else {
      out.push({ sign: '+', line: b[j], at: base + j });
      j += 1;
    }
  }
}

/** Line diff of two texts: [{ sign: '+' | '-', line, at }] ('at' is the line index in the new text). */
function diffLines(oldText, newText) {
  const a = linesOf(hash.normalize(oldText));
  const b = linesOf(hash.normalize(newText));
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const out = [];
  middleDiff(a.slice(head, a.length - tail), b.slice(head, b.length - tail), head, out);
  return out;
}

function idsOf(changes, newText) {
  const lines = linesOf(hash.normalize(newText));
  const ids = [];
  const add = (text) => {
    for (const id of String(text).match(ID) || []) if (!ids.includes(id)) ids.push(id);
  };
  for (const change of changes.filter((item) => item.line.trim() !== '')) {
    add(change.line);
    for (let k = Math.min(change.at, lines.length - 1); k >= 0; k -= 1) {
      if (lines[k].startsWith('#')) {
        add(lines[k]);
        break;
      }
    }
  }
  return ids;
}

function readOrNull(file) {
  try {
    return fs.readFileSync(file);
  } catch (err) {
    return null;
  }
}

/** The line "Changed since last approval": text plus the full diff as log lines. */
function changedSince(ctx, gateName, docs, hashes) {
  const record = ctx.feature ? ctx.feature.control.gates[gateName] : null;
  if (!record || !record.approved) return { text: 'first proposal', log: [] };
  const approved = record.approved.hashes || {};
  const keys = Object.keys(hashes);
  if (keys.length === Object.keys(approved).length && keys.every((key) => approved[key] === hashes[key])) {
    return { text: 'none (same text as the last approval)', log: [] };
  }
  let plus = 0;
  let minus = 0;
  let compared = 0;
  const ids = [];
  const log = [];
  for (const rel of filesOf(docs).flatMap((item) => expand(ctx.repo.top, item))) {
    const now = readOrNull(inside(ctx.repo.top, rel));
    const before = readOrNull(inside(approvedDir(ctx, gateName), rel) || '');
    if (now === null || before === null || !isText(rel)) continue;
    compared += 1;
    const changes = diffLines(before.toString('utf8'), now.toString('utf8'));
    if (changes.length === 0) continue;
    plus += changes.filter((c) => c.sign === '+').length;
    minus += changes.filter((c) => c.sign === '-').length;
    for (const id of idsOf(changes, now.toString('utf8'))) if (!ids.includes(id)) ids.push(id);
    log.push('--- ' + rel, ...changes.map((c) => c.sign + ' ' + c.line));
  }
  if (compared === 0) return { text: 'changed (no approved copy to compare with)', log: [] };
  const where = ids.length > 0 ? ' in ' + ids.slice(0, 8).join(', ') + (ids.length > 8 ? ', ...' : '') : '';
  return { text: `+${plus} -${minus} lines${where}`, log };
}

/** Files outside the docs folder that differ from the base commit, minus the dirty set of intake and the agent worktrees: { names, error, agents }. */
function changedOutside(ctx) {
  const control = ctx.feature.control;
  const { git, statusPorcelain } = require('../lib/git');
  const names = new Set();
  try {
    for (const entry of statusPorcelain(ctx.repo.top)) names.add(slash(entry.path));
    const base = control.base && typeof control.base.sha === 'string' ? control.base.sha : null;
    if (base) {
      const r = git(ctx.repo.top, ['diff', '--name-only', '-z', base, 'HEAD']);
      if (r.code === 0) r.stdout.split('\0').filter(Boolean).forEach((name) => names.add(slash(name)));
    }
  } catch (err) {
    return { names: [], error: oneLine(err.message), agents: 0 };
  }
  const agents = [...names].filter((name) => name.toLowerCase().startsWith(AGENT_DIR));
  agents.forEach((name) => names.delete(name));
  const docs = ctx.feature.docsRel ? ctx.feature.docsRel.toLowerCase() + '/' : null;
  const domain = typeof control.domainPath === 'string' ? control.domainPath.toLowerCase() : null;
  const dirty = new Set((Array.isArray(control.dirtyAtIntake) ? control.dirtyAtIntake : []).map((p) => slash(p).toLowerCase()));
  const kept = [...names].filter((name) => {
    const low = name.toLowerCase();
    return !(docs && low.startsWith(docs)) && low !== domain && !dirty.has(low);
  }).sort();
  return { names: kept, error: null, agents: agents.length };
}

function cutList(items) {
  const list = (Array.isArray(items) ? items : []).map(oneLine).filter((item) => item !== '');
  if (list.length === 0) return { text: 'none', rest: [] };
  let text = '';
  let used = 0;
  for (const item of list) {
    const next = text === '' ? item : text + '; ' + item;
    if (next.length > MAX_ITEM_CHARS && used > 0) break;
    text = next;
    used += 1;
  }
  if (used === list.length) return { text, rest: [] };
  return { text: `${text}; and ${list.length - used} more${CUT_MARK}`, rest: list.slice(used) };
}

/** The items that the cut summary lines leave out, at most max lines: the line to type must stay inside the 40 lines of a command. Claude may not open the lists file, so they are printed. */
function restLines(rest, max) {
  if (rest.length <= max) return rest;
  if (max < 2) return [];
  return rest.slice(0, max - 1).concat(`  ... ${rest.length - max + 1} more: only the user can open the file`);
}

function lineCount(top, doc) {
  const content = readOrNull(inside(top, pathOfKey(keyOf(doc))) || '');
  return content === null ? null : linesOf(hash.normalize(content)).length;
}

function documentLines(top, docs, hashes) {
  const rows = docs.map((doc) => {
    const count = lineCount(top, doc);
    return `${doc.path}  ${short(hashes[keyOf(doc)])}${count === null ? '' : `  ${count} lines`}`;
  });
  const shown = rows.slice(0, 4);
  if (rows.length > shown.length) shown[shown.length - 1] += `  (and ${rows.length - shown.length} more)`;
  if (shown.length === 0) return ['Documents: none'];
  return shown.map((row, i) => (i === 0 ? 'Documents: ' : '           ') + row);
}

/** The open weakened items of area 09b (diffcheck.weakenedOpen); [] when the module is missing or fails. */
function openWeakened(ctx) {
  const diffcheck = optionalLib(ctx, 'diffcheck');
  if (!ctx.feature || !diffcheck || typeof diffcheck.weakenedOpen !== 'function') return [];
  try {
    const items = diffcheck.weakenedOpen(ctx);
    return (Array.isArray(items) ? items : []).filter((item) => item && typeof item.key === 'string' && item.key !== '');
  } catch (err) {
    return [];
  }
}

function weakenedLine(item) {
  const kind = [item.kind, item.rule].filter(Boolean).join(' ');
  const where = item.file ? ` ${item.file}${item.line ? ':' + item.line : ''}` : '';
  return `${kind || 'weakened'}${where} (${item.key}; ${item.reason ? oneLine(item.reason) : 'no reason given'})`;
}

function summaryOf(mod, ctx) {
  const raw = typeof mod.summary === 'function' ? mod.summary(ctx) : null;
  const s = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const list = (value) => (Array.isArray(value) ? value.map(String) : []);
  const weakened = list(s.weakened);
  const sandbox = require('../lib/protected-sandbox').weakenedItem(ctx);
  if (sandbox && !weakened.includes(sandbox)) weakened.unshift(sandbox);
  const open = openWeakened(ctx);
  for (const item of open) if (!weakened.some((line) => line.includes(item.key))) weakened.push(weakenedLine(item));
  return {
    what: list(s.what), sourcesNotChecked: list(s.sourcesNotChecked), weakened,
    notVerified: list(s.notVerified), veto: list(s.veto), extra: list(s.extra), weakenedKeys: open.map((item) => item.key),
  };
}

async function runLints(mod, ctx) {
  const list = typeof mod.lints === 'function' ? mod.lints(ctx) : [];
  const out = { names: [], failed: [], warned: [], log: [], lines: [] };
  for (const lint of Array.isArray(list) ? list : []) {
    if (!lint || typeof lint.run !== 'function') continue;
    const name = String(lint.name || 'lint');
    const result = (await lint.run()) || {};
    const lines = Array.isArray(result.lines) ? result.lines.map(String) : [];
    out.names.push(name);
    out.log.push(`${name}: ${result.ok ? 'ok' : result.warn ? 'warn' : 'FAILED'}`, ...lines.map((line) => '  ' + line));
    if (result.ok) continue;
    if (result.warn === true) out.warned.push(`${name}: ${oneLine(lines[0] || 'a newer rule does not pass')} (warning, newer than the approval)`);
    else {
      out.failed.push(name);
      out.lines.push(...lines.map(oneLine).filter(Boolean));
    }
  }
  return out;
}

function optionalLib(ctx, name) {
  const file = path.join(ctx.pluginRoot, 'scripts', 'lib', name + '.js');
  try {
    return fs.existsSync(file) ? require(file) : null;
  } catch (err) {
    return null;
  }
}

function refuse(ctx, code, text) {
  (/ Log: /.test(text) ? ctx.out.long : ctx.out.line)(`REFUSED ${code}: ${text}`);
  return 1;
}

function stop(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function adoptName(ctx, docs) {
  if (ctx.gate && paths.validFeatureName(ctx.gate.feature)) return ctx.gate.feature;
  const named = ctx.gateArgs.find((arg) => !arg.startsWith('-'));
  if (paths.validFeatureName(named)) return named;
  const folder = docs.length > 0 ? path.posix.basename(path.posix.dirname(docs[0].path)) : '';
  return paths.validFeatureName(folder) ? folder : null;
}

function featureChecks(ctx, gate) {
  if (!ctx.feature) {
    throw stop(3, `forgectl: no forge feature on branch "${ctx.branch || '(detached)'}". The user starts one with /forge:start <idea>`);
  }
  const control = ctx.feature.control;
  if (control.state === 'paused') throw stop(3, `forgectl: feature "${ctx.feature.name}" is paused. The user resumes it with /forge:start`);
  const member = membership(control, gate);
  const kind = control.kind === 'feature' || !control.kind ? `tier ${control.tier}` : `a ${control.kind} record`;
  if (member === 'unknown') return ['P01', `unknown gate "${gate.name}". Gates of this feature: ${gatesOf(control).join(', ') || 'none'}`];
  if (member === 'tier') return ['P02', `gate ${gate.name} is not part of ${kind}`];
  const before = earlier(ctx, gate);
  if (before && before.why === 'stale') {
    return ['P04', `${before.file} changed after the user approved gate ${before.gate}. Run: forgectl propose ${before.gate}`];
  }
  if (before && before.why === 'missing') return ['P03', `gate ${before.gate} is not approved yet. Propose ${before.gate} first.`];
  if (before) return ['P08', `milestone ${before.gate} is not approved`];
  return null;
}

function saveAdopt(ctx, docs, hashes) {
  const feature = adoptName(ctx, docs);
  if (feature === null) throw fail('EGATE', 'the adopt gate module named no feature');
  const dir = presentedDir(ctx, 'adopt', feature);
  const old = readJsonOrNull(path.join(dir, MANIFEST));
  for (const other of adoptProposals(ctx)) fs.rmSync(other.dir, { recursive: true, force: true, maxRetries: 3 });
  copyInto(ctx.repo.top, filesOf(docs), dir);
  const n = old && old.branch === ctx.branch && Number.isInteger(old.n) ? old.n + 1 : 1;
  const manifest = { v: 1, gate: 'adopt', feature, branch: ctx.branch, hashes, args: ctx.gateArgs, n, time: ctx.now().getTime() };
  fs.writeFileSync(path.join(dir, MANIFEST), JSON.stringify(manifest) + '\n', { mode: 0o600 });
  return { feature, n };
}

function unlocksCode(ctx, gate) {
  const docGates = state.gatesFor(ctx.feature.control);
  return docGates.length > 0 && docGates[docGates.length - 1] === gate.name;
}

function outsideLine(ctx) {
  const found = changedOutside(ctx);
  if (found.error) return 'not checked (' + found.error + ')';
  const agents = found.agents > 0 ? ` (agent worktrees in ${AGENT_DIR} are left out)` : '';
  if (found.names.length === 0) return 'none' + agents;
  const shown = found.names.slice(0, 5).join(', ');
  return (found.names.length > 5 ? `${shown} and ${found.names.length - 5} more` : shown) + agents;
}

function withoutTests(ctx) {
  const loop = optionalLib(ctx, 'taskloop');
  return Boolean(loop && typeof loop.withoutTests === 'function' && loop.withoutTests(ctx));
}

function printSummary(ctx, gate, info) {
  const s = info.summary;
  const featureName = ctx.feature ? ctx.feature.name : info.feature;
  const tier = ctx.feature && ctx.feature.control.tier ? `  tier ${ctx.feature.control.tier}` : '';
  const record = ctx.feature ? ctx.feature.control.gates[gate.name] : null;
  const since = record && record.approved ? ' since its last approval' : '';
  const replaces = info.n >= 2 ? `, replaces proposal ${info.n - 1}` : '';
  const lines = [`PROPOSAL ${gate.name}  feature ${featureName}${tier}  (proposal ${info.n} for this gate${since}${replaces})`];
  lines.push(...documentLines(ctx.repo.top, info.docs, info.hashes));
  const what = s.what.map(oneLine).filter(Boolean).slice(0, 3);
  if (ctx.feature && withoutTests(ctx)) what.unshift(NO_TESTS);
  lines.push('What it is: ' + (what[0] || 'none'), ...what.slice(1).map((line) => '  ' + line));
  lines.push(...s.extra.slice(0, 20).map((line) => line.replace(/\s+$/, '')));
  lines.push('Changed since last approval: ' + info.changed.text + (info.diffLog ? ` (full diff: ${info.diffLog})` : ''));
  const notVerified = s.notVerified.concat(info.lints.warned);
  const full = [
    'Sources not checked:', ...s.sourcesNotChecked, 'Weakened:', ...s.weakened, 'Not verified:', ...notVerified, 'Veto list (O3):', ...s.veto,
  ];
  const lists = [['Sources not checked', s.sourcesNotChecked], ['Weakened', s.weakened], ['Not verified', notVerified], ['Veto list (O3)', s.veto]]
    .map(([title, items]) => Object.assign({ title }, cutList(items)));
  lines.push(...lists.map((item) => `${item.title}: ${item.text}`));
  const rest = lists.flatMap((item) => item.rest.map((line) => `  ${item.title}: ${line}`));
  if (rest.length > 0) {
    lines.push('Full lists: ' + (writeLog(ctx, gate.name + '-lists', full, info.stamp) || '(not written)'));
    lines.push(...restLines(rest, FILL_LINES - lines.length - 3));
  }
  if (ctx.feature && unlocksCode(ctx, gate)) lines.push('Changed outside docs: ' + outsideLine(ctx));
  lines.push(`To approve, the user types alone on one line:  /forge:approve ${gate.name} ${state.proposalId(info.hashes, gate.kind === 'adopt' ? ctx.gateArgs : [])}`);
  if (info.n >= 4) lines.push(REJECTED_NOTE);
  for (const line of lines) (PATH_LINE.test(line) ? ctx.out.long : ctx.out.line)(line);
  return lines;
}

function startJobs(ctx, gate) {
  const bg = optionalLib(ctx, 'bg');
  if (!bg || typeof bg.startGateJobs !== 'function') return;
  try {
    bg.startGateJobs(ctx, gate.name);
  } catch (err) {
    ctx.out.line('check: the background jobs of this gate did not start (' + oneLine(err.message) + ')');
  }
}

function relLog(ctx, file) {
  if (!file || !ctx.feature) return null;
  return slash(path.relative(ctx.feature.dir, file));
}

/** forgectl propose <gate>: checks, lints, hashes, presented copy, ledger event, summary. deps: { load(kind) }. */
async function runWith(ctx, argv, deps) {
  const args = Array.isArray(argv) ? argv : [];
  const gate = parseGate(args[0]);
  if (args.length === 0) throw stop(2, 'forgectl propose: usage: forgectl propose <gate>');
  if (!gate) {
    const known = ctx.feature ? gatesOf(ctx.feature.control).join(', ') : 'spec, ui-kit, ui-flows, design, plan, m<N>, finish, product, adopt';
    return refuse(ctx, 'P01', `unknown gate "${oneLine(args[0]).slice(0, 40)}". Gates of this feature: ${known || 'none'}`);
  }
  if (gate.kind !== 'adopt' && args.length > 1) throw stop(2, 'forgectl propose: usage: forgectl propose <gate>');
  const isAdopt = gate.kind === 'adopt';
  if (!isAdopt) {
    const refusal = featureChecks(ctx, gate);
    if (refusal) return refuse(ctx, refusal[0], refusal[1]);
  }
  const load = deps && typeof deps.load === 'function' ? deps.load : (kind) => loadGate(ctx.pluginRoot, kind);
  const mod = load(gate.kind);
  if (!mod) return refuse(ctx, 'P00', `the gate module "${gate.kind}" is missing in this plugin version`);
  ctx.gate = { name: gate.name, kind: gate.kind, n: gate.n, args: args.slice(1) };
  ctx.gateArgs = args.slice(1);

  const docs = documentsOf(mod, ctx);
  const { hashes, missing } = hashDocs(ctx.repo.top, docs);
  if (missing.length > 0) return refuse(ctx, 'P05', `missing document: ${missing[0]}`);
  if ((gate.kind === 'milestone' || gate.kind === 'finish') && typeof mod.canApprove === 'function') {
    const can = mod.canApprove(ctx) || {};
    if (!can.ok) {
      const list = Array.isArray(can.lines) ? can.lines.map(oneLine).filter((line) => line !== '') : [];
      if (list.length === 0) return refuse(ctx, 'P07', oneLine(can.reason || 'the gate cannot be approved now'));
      ctx.out.line('REFUSED P07:');
      ctx.out.lines(list.map((line) => '  ' + line));
      return 1;
    }
  }
  if (!isAdopt && state.gatesFor(ctx.feature.control).includes(gate.name) && state.ownOf(ctx.feature.control, gate.name, hashes) === 'approved') {
    const cards = gate.name === 'plan' ? ' Edits of task cards below the marker need no approval: commit them.' : '';
    return refuse(ctx, 'P09', `gate ${gate.name} is already approved for this text: there is nothing to approve.${cards} Next: forgectl next`);
  }
  const lints = await runLints(mod, ctx);
  const stamp = stampOf(ctx.now());
  if (lints.failed.length > 0) {
    const log = writeLog(ctx, gate.name + '-lint', lints.log, stamp);
    const code = refuse(ctx, 'P06', `lint failed: ${lints.failed.join(', ')}. Fix and propose again. Log: ${log || '(not written)'}`);
    lints.lines.slice(0, MAX_LINT_LINES).forEach((line) => ctx.out.line('  ' + line));
    if (lints.lines.length > MAX_LINT_LINES) ctx.out.line(`  ... ${lints.lines.length - MAX_LINT_LINES} more: fix these, then propose again`);
    return code;
  }

  const summary = summaryOf(mod, ctx);
  const changed = changedSince(ctx, gate.name, docs, hashes);
  const diffLog = changed.log.length > 0 ? writeLog(ctx, gate.name + '-diff', changed.log, stamp) : null;
  const info = { docs, hashes, summary, lints, changed, diffLog, stamp, n: 1, feature: null };
  if (isAdopt) {
    Object.assign(info, saveAdopt(ctx, docs, hashes));
  } else {
    copyInto(ctx.repo.top, filesOf(docs), presentedDir(ctx, gate.name));
    const data = { gate: gate.name, hashes, tree: ctx.live.tree(), lintSet: lints.names };
    if (diffLog) data.summary = relLog(ctx, diffLog);
    if (summary.weakenedKeys.length > 0) data.weakenedKeys = summary.weakenedKeys;
    const result = require('../lib/store').append(ctx, 'gate.proposed', data);
    info.n = result.control.gates[gate.name].proposals;
  }
  printSummary(ctx, gate, info);
  if (!isAdopt) startJobs(ctx, gate);
  return 0;
}

module.exports = {
  name: 'propose',
  summary: 'Check a gate, save what is shown to the user and print the proposal summary',
  usage: 'forgectl propose <gate>   (spec | ui-kit | ui-flows | design | plan | m<N> | finish | product | adopt)',
  needs: { repo: true, feature: false, alive: 'armed' },
  run: (ctx, argv) => runWith(ctx, argv, null),
  runWith,
  lib: {
    parseGate, gatesOf, membership, loadGate, keyOf, pathOfKey, documentsOf, hashDocs, short, copyInto, filesOf,
    presentedDir, approvedDir, adoptProposals, earlier, diffLines, changedOutside, optionalLib, openWeakened, proposalId: state.proposalId, MANIFEST, REJECTED_NOTE,
  },
};
