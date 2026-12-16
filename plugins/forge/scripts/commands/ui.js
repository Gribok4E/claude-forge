'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const gateparts = require('../lib/gateparts');
const packet = require('../lib/ui-packet');
const feedback = require('../lib/ui-feedback');
const handoff = require('../lib/ui-handoff');
const product = require('../lib/ui-product');

const USAGE = 'forgectl ui init | gen | check | shots | page | feedback | needs-design';
const USAGES = {
  init: 'forgectl ui init [--extract] [--mode <mode>]',
  gen: 'forgectl ui gen [--stubs | --handoff | --product] [--check]',
  check: 'forgectl ui check --map | --kit | --flows | --files <paths> | --findings <round> | --impact | --product | --built [--all] [--sabotage] --base-url <url> [--json]',
  shots: 'forgectl ui shots [--round <n>] [--cells <list>] [--built --base-url <url>] [--no-canary] [--url <loopback url>]',
  page: 'forgectl ui page [--text | --stop | --built | --round <n>]',
  'needs-design': 'forgectl ui needs-design --task <T-nnn> --screen <SC-nnn> --what "<text>"',
  feedback: 'forgectl ui feedback list | import [<file>] | verify | withdraw <FD> --reason "<text>" | revert <cell> | cards',
};
const MODES = ['none', 'S-text', 'S', 'flows-only', 'M-existing', 'M', 'L'];
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const MAX_PROBLEMS = 30;
const LOOKS = ['a', 'b', 'c'];
const NOT_BUILT = 'is not in this plugin copy';
const MAX_WHAT = 200;
const KIT_GALLERY = /^kit\/(components|additions)\/[^/]+\.html$/;

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function usage(sub) {
  return refusal(2, `forgectl ui: usage: ${USAGES[sub] || USAGE}`);
}

function count(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function list(value) {
  return Array.isArray(value) ? value : [];
}

/** Parse flags: { _: [words], <flag>: true | value }. spec: { flags: [names], values: [names] }. An unknown flag is a usage error. */
function parse(argv, sub, spec) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const word = String(argv[i]);
    if (!word.startsWith('--')) {
      out._.push(word);
      continue;
    }
    const eq = word.indexOf('=');
    const name = eq === -1 ? word.slice(2) : word.slice(2, eq);
    if (spec.flags.includes(name)) out[name] = true;
    else if (spec.values.includes(name)) {
      const value = eq === -1 ? argv[i + 1] : word.slice(eq + 1);
      if (value === undefined || (eq === -1 && String(value).startsWith('--'))) throw usage(sub);
      out[name] = String(value);
      if (eq === -1) i += 1;
    } else throw usage(sub);
  }
  return out;
}

// #region Common refusals

const U = {
  U01: 'ui: the gate spec is not approved. The UI track starts after the approval of spec.',
  U02: 'ui: this feature has no UI (mode none). If that is wrong: /forge:change "add UI: <what>".',
  U03: 'ui: run "forgectl ui init" first.',
  U05: (sub, gate) => `ui: ${sub} needs the gate ${gate} approved. Run: forgectl propose ${gate}, then the user types the line that it prints`,
  U06: (host) => `ui: only loopback addresses are allowed (127.0.0.1, localhost, [::1]). Got: ${host}`,
  U07: 'ui: data targets are not confirmed. Run: forgectl targets',
};

function needUi(ctx) {
  const ui = packet.uiState(ctx);
  if (!ui.mode) throw refusal(1, U.U03);
  if (ui.mode === 'none') throw refusal(1, U.U02);
  return ui;
}

function needGate(ctx, sub, gate) {
  if (gateparts.ownState(ctx, gate) !== 'approved') throw refusal(1, U.U05(sub, gate));
}

function needLoopback(value) {
  let host = String(value);
  try {
    const url = new URL(value);
    host = url.hostname;
    if (!/^https?:$/.test(url.protocol)) throw new Error('scheme');
  } catch (err) {
    throw refusal(1, U.U06(host));
  }
  if (!LOOPBACK.has(host)) throw refusal(1, U.U06(host));
}

function needTargets(ctx) {
  const targets = packet.dep(ctx, 'targets');
  const verdict = targets && typeof targets.guard === 'function' ? targets.guard(ctx, 'integration') : null;
  if (!verdict || verdict.ok !== true) throw refusal(1, U.U07);
}

function logFile(ctx, sub, lines) {
  const dir = (ctx.feature.paths && ctx.feature.paths.logs) || path.join(ctx.feature.dir, 'logs');
  const seq = (ctx.feature.control.ledger && ctx.feature.control.ledger.seq) || Date.now();
  const file = path.join(dir, `ui-${sub}-${seq}.log`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, lines.join('\n') + '\n');
    return file;
  } catch (err) {
    return null;
  }
}

function mapRefusal(ctx, sub, err) {
  const problems = list(err.problems).length > 0 ? err.problems : [err.message];
  const log = logFile(ctx, sub, problems.map(String));
  return refusal(1, `ui: map.json is not valid: ${problems[0]}${problems.length > 1 ? ` (+${problems.length - 1} more)` : ''}. Log: ${log || 'not written'}`);
}

/** The refusal for an error of a UI library, or the error itself when it is not one. */
function translate(ctx, sub, err) {
  if (err.code === 'EUIMAP') return mapRefusal(ctx, sub, err);
  if (['EUIGEN', 'EUIFEEDBACK', 'EUIPACKET', 'EUILOOPBACK', 'EUICELLS', 'EUIDEP', 'EUIPRODUCT'].includes(err.code)) return refusal(1, err.message);
  if (err.code === 'EUIUSAGE') return refusal(2, err.message);
  return err;
}

function guardMap(ctx, sub, fn) {
  try {
    return fn();
  } catch (err) {
    throw translate(ctx, sub, err);
  }
}

/** The review server module (`scripts/ui-server.js`), or null. `ctx.uiDeps['ui-server']` wins. */
function serverModule(ctx) {
  if (ctx.uiDeps && Object.prototype.hasOwnProperty.call(ctx.uiDeps, 'ui-server')) return ctx.uiDeps['ui-server'];
  try {
    return require('../ui-server');
  } catch (err) {
    return null;
  }
}

/** The first milestone with no approval, or null when the plan has none or all are approved. */
function milestoneNow(ctx) {
  const control = ctx.feature.control;
  const total = Number(control.milestones) || 0;
  for (let n = 1; n <= total; n += 1) if (!(control.gates && control.gates['m' + n] && control.gates['m' + n].approved)) return n;
  return null;
}

/** Record one thing for `forgectl clean`; false when it could not be recorded. */
function remember(ctx, entry) {
  const created = packet.dep(ctx, 'created');
  if (!created || typeof created.add !== 'function') return false;
  try {
    created.add(ctx, Object.assign({ scope: 'feature' }, entry));
    return true;
  } catch (err) {
    return false;
  }
}

// #endregion

// #region init

function capability(ctx) {
  try {
    return require('../lib/cache').get(ctx, 'ui-capability') || {};
  } catch (err) {
    return {};
  }
}

function seedNumber(name) {
  return crypto.createHash('sha256').update(String(name)).digest().readUInt32BE(0);
}

function writeAxes(ctx) {
  const tokens = packet.dep(ctx, 'ui-tokens');
  if (!tokens || typeof tokens.assignAxes !== 'function') return 0;
  const file = path.join(packet.dirs(ctx).ui, 'kit', 'looks', 'axes.json');
  if (fs.existsSync(file)) return LOOKS.length;
  try {
    const tuples = tokens.assignAxes(seedNumber(ctx.feature.name), [], []);
    const out = {};
    LOOKS.forEach((look, i) => { out[look] = tuples[i]; });
    packet.writeJson(file, out);
    return LOOKS.length;
  } catch (err) {
    return 0;
  }
}

function runInit(ctx, argv) {
  const args = parse(argv, 'init', { flags: ['extract'], values: ['mode'] });
  if (args._.length > 0 || (args.mode && !MODES.includes(args.mode))) throw usage('init');
  const tier = ctx.feature.control.tier;
  if (tier !== 'S' && gateparts.ownState(ctx, 'spec') !== 'approved') throw refusal(1, U.U01);
  const before = packet.uiState(ctx);
  if (before.mode && !args.mode && !args.extract) {
    ctx.out.line(`ui init: already done. mode ${before.mode}, step ${before.step || '-'}, gate ${before.gate || '-'}, round ${before.round || '-'}`);
    ctx.out.line('Nothing was changed. next: forgectl next');
    return 0;
  }
  const init = packet.dep(ctx, 'ui-init');
  if (!init || typeof init.decideMode !== 'function') throw refusal(1, `ui init: not run: the init module ${NOT_BUILT} (forge stage 3 is not complete).`);
  const decided = init.decideMode(ctx);
  let mode = decided.mode;
  if (args.mode && args.mode !== mode) {
    const lighter = typeof init.isLighter === 'function' ? init.isLighter(args.mode, mode) : MODES.indexOf(args.mode) < MODES.indexOf(mode);
    if (lighter) throw refusal(1, `ui init: --mode ${args.mode} is lighter than the computed mode ${mode} (${list(decided.reasons).join(', ') || 'no reason given'}).`);
    mode = args.mode;
  }
  const cap = capability(ctx);
  const browser = cap.browser && cap.browser.name ? `${cap.browser.name} ${cap.browser.version || ''}`.trim() : null;
  const surfaces = decided.surfaces || {};
  const d = packet.dirs(ctx);
  if (mode === 'none' || mode === 'S-text') {
    packet.setUi(ctx, { mode, docsUi: d.uiRel });
    ctx.append('ui.inited', { mode, kitOrigin: null, surfaces, browser, fallback: browser ? 0 : 1 });
    ctx.out.line(mode === 'none' ? 'ui init: mode none (the spec names no UI surface). No UI track.' : 'ui init: mode S-text. Write the table "UI delta" in spec.md. No prototype, no agent.');
    ctx.out.line('next: forgectl next');
    return 0;
  }
  if (typeof init.writeSkeleton === 'function') init.writeSkeleton(ctx);
  if (typeof init.copyRuntime === 'function') init.copyRuntime(ctx);
  const brief = path.join(d.ui, 'brief.md');
  if (!fs.existsSync(brief)) packet.writeText(brief, packet.readText(path.join(ctx.pluginRoot, 'templates', 'ui-brief.md')) || '# UI brief\n');
  const base = typeof init.pickBase === 'function' ? init.pickBase(ctx) : null;
  let kitOrigin = 'seed';
  let extracted = null;
  let components = 0;
  if (base) kitOrigin = 'extends';
  else if (args.extract && typeof init.extract === 'function') {
    extracted = init.extract(ctx);
    if (extracted && extracted.found > 0) kitOrigin = extracted.origin || 'extracted-partial';
  }
  if (!base && typeof init.copySeed === 'function') {
    const seed = init.copySeed(ctx);
    components = Number(seed && seed.components) || list(seed && seed.components).length || 0;
  }
  const looks = mode === 'M' || mode === 'L' ? writeAxes(ctx) : 0;
  packet.setUi(ctx, { mode, kitMode: 'own', kitOrigin, extends: base ? base.dir : null, step: 'U1', gate: 'ui-kit', round: 1, look: null, mapHash: null, browser, fallback: browser ? 0 : 1, docsUi: d.uiRel });
  const recorded = packet.dep(ctx, 'created') === null || remember(ctx, { kind: 'dir', ref: d.review });
  if (!recorded) ctx.out.line('note: the review folder could not be recorded for cleanup; remove it by hand after finish');
  ctx.append('ui.inited', { mode, kitOrigin, surfaces, browser, fallback: browser ? 0 : 1 });
  const kitText = base ? `kit extends ${base.dir}` : `kit ${kitOrigin}${components ? ` ${count(components, 'component')}` : ''}`;
  ctx.out.line(`ui init: mode ${mode} (${ctx.feature.control.repoType === 'new' ? 'new product' : 'existing product'}), ${kitText}, looks ${looks}`);
  ctx.out.line(`surfaces in spec: ${Object.keys(surfaces).map((key) => `${key} ${surfaces[key]}`).join(', ') || 'none named'}`);
  ctx.out.line(`browser: ${browser ? `${browser}${cap.browser.pipe ? ' (pipe ok)' : ''}` : 'not probed'}, port ${cap.port === true ? '127.0.0.1 ok' : 'not probed'}, axe ${cap.axe || 'not found'}`);
  if (!browser) ctx.out.line('not available: browser checks (run forgectl doctor). Only source rules run; every gate summary says so.');
  if (args.extract && (!extracted || !(extracted.found > 0))) {
    ctx.out.line(`ui init: no kit found to extract (looked for CSS variables, Tailwind @theme, --bs-*, MudTheme). The mode stays ${mode} with origin "seed"; confirm the token table in the brief.`);
  }
  if (tier !== 'S' && ctx.feature.control.ui !== true && /^(M|L|flows)/.test(mode)) {
    ctx.out.line('The spec was approved without the UI track, so the gates ui-kit and ui-flows are not in this feature.');
    ctx.out.line('next: the user types /forge:change "add the UI track", then approves the spec again');
    return 0;
  }
  ctx.out.line('next: forgectl next   (guide ui, step U1 brief)');
  return 0;
}

// #endregion

// #region gen

function genProduct(ctx, check) {
  needGate(ctx, 'gen --product', 'plan');
  const result = product.generate(ctx, { check });
  ctx.append('ui.generated', { form: 'product', files: result.files.length, cells: 0, check, stale: result.stale.length, designHash: result.design });
  if (check) {
    if (result.stale.length > 0) {
      ctx.out.line(`ui gen --product --check: stale or hand-edited: ${result.stale[0]}${result.stale.length > 1 ? ` (+${result.stale.length - 1} more)` : ''}. Run: forgectl ui gen --product`);
      return 1;
    }
    ctx.out.line(`ui gen --product --check: ${count(result.files.length, 'file')} up to date`);
    return 0;
  }
  ctx.out.line(`ui gen --product: ${count(result.written, 'file')} written, ${result.unchanged} unchanged (design ${result.design.slice(0, 11)}..)`);
  const tokens = result.files.find((file) => file.kind === 'tokens');
  ctx.out.line(`tokens: ${tokens.rel} (${count(result.vars, 'variable')}, ${result.themes})`);
  const texts = result.files.filter((file) => file.kind === 'copy');
  if (result.config.copy === null) ctx.out.line('texts: not written ("copy" is null in product.json)');
  else if (texts.length === 0) ctx.out.line('texts: not written (map.json names no language)');
  else ctx.out.line(`texts: ${texts.map((file, i) => `${i === 0 ? file.rel : path.posix.basename(file.rel)} (${count(file.keys.length, 'key')})`).join(', ')}`);
  return 0;
}

function runGen(ctx, argv) {
  const args = parse(argv, 'gen', { flags: ['stubs', 'handoff', 'product', 'check'], values: [] });
  const forms = ['stubs', 'handoff', 'product'].filter((name) => args[name]);
  if (args._.length > 0 || forms.length > 1 || (args.stubs && args.check)) throw usage('gen');
  needUi(ctx);
  const form = forms[0] || 'base';
  if (form === 'product') return genProduct(ctx, args.check === true);
  if (form === 'stubs') {
    const made = guardMap(ctx, 'gen', () => handoff.stubs(ctx));
    ctx.append('ui.generated', { form, files: made.written.length, cells: 0 });
    ctx.out.line(`ui gen --stubs: ${count(made.written.length, 'stub')} written, ${count(made.kept.length, 'file')} kept (they have a design)`);
    return 0;
  }
  const result = guardMap(ctx, 'gen', () => (form === 'handoff' ? handoff.handoff(ctx, { check: args.check }) : handoff.generate(ctx, { check: args.check })));
  const flag = form === 'handoff' ? ' --handoff' : '';
  ctx.append('ui.generated', { form, files: result.files.length, cells: result.cells === undefined ? packet.cellsOf(ctx).length : result.cells, check: args.check === true, stale: result.stale.length });
  if (args.check) {
    if (result.stale.length > 0) {
      ctx.out.line(`ui gen${flag} --check: stale or hand-edited: ${result.stale[0]}${result.stale.length > 1 ? ` (+${result.stale.length - 1} more)` : ''}. Run: forgectl ui gen${flag}`);
      return 1;
    }
    ctx.out.line(`ui gen${flag} --check: ${count(result.files.length, 'file')} up to date`);
    return 0;
  }
  ctx.out.line(`ui gen${flag}: ${count(result.written, 'file')} written, ${result.unchanged} unchanged`);
  if (form === 'base') {
    if (result.tokens) ctx.out.line(`tokens: ${result.tokens.vars}, contrast pairs ${result.tokens.contrast} of ${result.tokens.contrast} pass`);
    for (const item of result.notRun) ctx.out.line(`not run: ${item}`);
    ctx.out.line(`cells: ${result.cells} (${count(list(result.map.screens).length, 'screen')}), kit gallery cells: ${result.kitCells}`);
    if (result.clash.length > 0) ctx.out.line(`warning: one key with two texts: ${result.clash.slice(0, 5).join(', ')}`);
  }
  return 0;
}

// #endregion

// #region check

function formatProblem(ctx, problem) {
  const lint = packet.dep(ctx, 'ui-lint');
  if (lint && typeof lint.formatProblem === 'function' && problem.file !== undefined) {
    try {
      return lint.formatProblem(problem);
    } catch (err) {
      return `${problem.rule} ${problem.file || problem.cell || ''} ${problem.msg || ''}`;
    }
  }
  if (problem.view) return `${problem.rule} ${problem.view}${problem.anchor ? ` anchor "${problem.anchor}"` : ''} ${problem.msg || ''}`.trim();
  return `${problem.rule} ${problem.file || problem.cell || ''}${problem.line ? ':' + problem.line : ''} ${problem.msg || ''}`.trim();
}

/**
 * The probe measures in the shape of a packet `measure.json`: { cell: { anchor: { width: { x, y, w, h, width, height } } } }.
 * @remarks The probe keys a view as `<cell>@<width>/<theme>`; only the light theme is kept. A value that already has the packet shape passes unchanged.
 */
function anchorMeasures(measures) {
  const out = {};
  for (const [view, measure] of Object.entries(measures || {})) {
    const m = /^(.*)@(\d+)\/([a-z0-9-]+)$/i.exec(view);
    if (!m) {
      out[view] = measure;
      continue;
    }
    if (m[3] !== 'light' || !measure || typeof measure.anchors !== 'object' || measure.anchors === null) continue;
    for (const [anchor, box] of Object.entries(measure.anchors)) {
      out[m[1]] = out[m[1]] || {};
      out[m[1]][anchor] = out[m[1]][anchor] || {};
      out[m[1]][anchor][m[2]] = Object.assign({ width: box.w, height: box.h }, box);
    }
  }
  return out;
}

async function browserChecks(ctx, cells, scope) {
  const empty = { views: 0, problems: [], notRun: [], browser: null, measures: {}, ran: [], byRule: {} };
  const probe = packet.dep(ctx, 'ui-probe');
  if (!probe || typeof probe.probe !== 'function') return Object.assign(empty, { notRun: [`browser checks B01-B12: the probe module ${NOT_BUILT}`] });
  const kitInScope = scope.scope === 'kit' || scope.scope === 'flows' || list(scope.files).some((file) => KIT_GALLERY.test(file));
  if (cells.length === 0 && !kitInScope) return Object.assign(empty, { notRun: ['browser checks B01-B12: no cell to check'] });
  try {
    const got = await probe.probe(ctx, cells, scope);
    return { views: got.views || 0, problems: list(got.problems), notRun: list(got.notRun), browser: got.browser || null, measures: anchorMeasures(got.measures), ran: list(got.ran), byRule: got.byRule && typeof got.byRule === 'object' ? got.byRule : {} };
  } catch (err) {
    return Object.assign(empty, { notRun: ['browser checks B01-B12: ' + String(err.message).slice(0, 120)] });
  }
}

function sourceLint(ctx, fn, ...rest) {
  const lint = packet.dep(ctx, 'ui-lint');
  if (!lint || typeof lint[fn] !== 'function') return { problems: [], notRun: [`source rules: the lint module ${NOT_BUILT}`] };
  const result = lint[fn](ctx, ...rest);
  return { problems: list(result && result.problems), notRun: [] };
}

function gateLintProblems(ctx, names) {
  const gate = require('../gates/ui-flows');
  const out = [];
  for (const lint of gate.lints(ctx).filter((item) => names.includes(item.name))) {
    const result = lint.run();
    if (result.ok !== true) for (const line of result.lines) out.push({ rule: lint.name, text: line });
  }
  return out;
}

function setHash(ctx, scope) {
  const gate = scope === 'kit' ? 'ui-kit' : scope === 'flows' ? 'ui-flows' : null;
  if (!gate) return null;
  const set = require('../gates/ui-kit').shared.setOf(ctx, gate);
  return set ? set.hash : null;
}

async function checkSet(ctx, scope, args) {
  const started = Date.now();
  let source;
  let cells = packet.cellsOf(ctx);
  let files = [];
  const extra = [];
  if (scope === 'map') {
    source = guardMap(ctx, 'check', () => sourceLint(ctx, 'lintMap'));
    cells = [];
    extra.push(...require('../gates/ui-flows').mapCuts(ctx).map((text) => ({ rule: 'map', text })));
  } else if (scope === 'kit') {
    source = guardMap(ctx, 'check', () => sourceLint(ctx, 'lintKit'));
    cells = cells.filter((cell) => cell.top === true);
  } else if (scope === 'flows') {
    source = guardMap(ctx, 'check', () => sourceLint(ctx, 'lintFlows'));
    extra.push(...gateLintProblems(ctx, ['pending', 'kit-base']));
  } else {
    const d = packet.dirs(ctx);
    files = String(args.files).split(/[,\s]+/).filter(Boolean).map((file) => {
      const rel = file.replace(/\\/g, '/');
      return rel.startsWith(d.uiRel + '/') ? rel.slice(d.uiRel.length + 1) : rel;
    });
    source = guardMap(ctx, 'check', () => sourceLint(ctx, 'lintFiles', files));
    cells = cells.filter((cell) => files.includes(cell.file));
  }
  const browser = scope === 'map' ? { views: 0, problems: [], notRun: [], browser: null, measures: {}, ran: [], byRule: {} } : await browserChecks(ctx, cells, scope === 'files' ? { scope, files } : { scope });
  const lines = source.problems.map((item) => formatProblem(ctx, item)).concat(extra.map((item) => item.text), browser.problems.map((item) => formatProblem(ctx, item)));
  const notRun = source.notRun.concat(browser.notRun);
  const ok = lines.length === 0 && source.notRun.length === 0;
  const hit = new Set(source.problems.map((item) => item.file).filter(Boolean));
  const ms = Date.now() - started;
  if (Object.keys(browser.measures).length > 0) {
    const file = path.join(packet.dirs(ctx).control, 'measures.json');
    packet.writeJson(file, Object.assign({}, packet.readJson(file), browser.measures));
  }
  const event = ctx.append('ui.checked', { scope, ok, problems: lines.length, cells: scope === 'map' ? packet.cellsOf(ctx).length : cells.length, views: browser.views, notRun: notRun.map((item) => String(item).slice(0, 160)).slice(0, 8), ms, hash: setHash(ctx, scope), tree: null, browser: browser.browser, ran: browser.ran, byRule: browser.byRule });
  if (args.json) {
    ctx.out.line(JSON.stringify({ scope, ok, problems: lines.slice(0, 200), cells: cells.length, views: browser.views, notRun, browser: browser.browser }));
    return ok ? 0 : 1;
  }
  const head = `ui check --${scope}: ${ok ? 'GREEN' : 'RED'}`;
  ctx.out.line(`${head}  ${count(lines.length, 'problem')}${hit.size > 0 ? ` in ${count(hit.size, 'file')}` : ''} (${count(cells.length, 'cell')}, ${count(browser.views, 'view')}, ${(ms / 1000).toFixed(1)} s)`);
  for (const line of lines.slice(0, MAX_PROBLEMS)) ctx.out.line(line);
  if (lines.length > MAX_PROBLEMS) ctx.out.line(`... and ${lines.length - MAX_PROBLEMS} more`);
  ctx.out.line(`browser: ${browser.browser || 'none'}. not run: ${notRun.length === 0 ? 'none' : notRun.join('; ')}`);
  if (lines.length > MAX_PROBLEMS || !ok) {
    const log = logFile(ctx, 'check', lines.concat(notRun.map((item) => 'not run: ' + item)));
    if (log) ctx.out.line(`log: ${log}`);
  }
  return ok && event ? 0 : 1;
}

function checkFindings(ctx, value) {
  const round = Number(value);
  if (!Number.isInteger(round) || round < 1) throw usage('check');
  const result = guardMap(ctx, 'check', () => packet.checkFindings(ctx, round));
  ctx.append('ui.findings-checked', { round, raised: result.raised, kept: result.kept, dropped: result.dropped, canaryMissed: result.missed.length, reviewed: result.reviewed });
  ctx.out.line(`ui check --findings: round ${round}, raised ${result.raised}, kept ${result.kept}, dropped ${result.dropped}`);
  const canary = Object.keys(result.canary).map((name) => `${name} ${result.canary[name]}`).join(', ');
  ctx.out.line(`seeded defects found: ${canary || 'none planted'}`);
  for (const drop of result.drops.slice(0, 10)) ctx.out.line(`dropped: ${drop.file}:${drop.line} ${drop.reason}`);
  for (const item of result.rank) ctx.out.line(`rank (${item.file}): ${item.order.join(' > ')}`);
  for (const name of result.noFile) ctx.out.line(`not reviewed: ${name} has no findings file`);
  const heavy = result.findings.filter((item) => item.severity !== 'minor' && !item.refuted);
  for (const item of heavy.slice(0, 12)) ctx.out.line(`${item.severity} ${item.cell}${item.anchor ? '#' + item.anchor : ''} ${String(item.problem).slice(0, 120)}`);
  ctx.out.line(`file: ${packet.dirs(ctx).uiRel}/review/round-${round}/findings.json`);
  for (const n of result.missed) ctx.out.line(`ui check --findings: packet ${n} missed both seeded defects. Start a fresh forge:ui-reviewer on the same packet.`);
  return result.missed.length > 0 ? 1 : 0;
}

function checkImpact(ctx) {
  const gates = ['ui-kit', 'ui-flows'].filter((gate) => {
    const record = ctx.feature.control.gates && ctx.feature.control.gates[gate];
    return Boolean(record && record.approved);
  });
  if (gates.length === 0) throw refusal(1, 'ui check --impact: no UI gate is approved yet. Nothing to compare with.');
  const approved = packet.dep(ctx, 'approved');
  const d = packet.dirs(ctx);
  const changed = [];
  for (const gate of gates) {
    const set = require('../gates/ui-kit').shared.setOf(ctx, gate);
    const now = new Map((set ? set.manifest : []).map((file) => [file.path, file.hash]));
    let base = null;
    try {
      base = approved && typeof approved.dir === 'function' ? approved.dir(ctx, gate) : null;
    } catch (err) {
      base = null;
    }
    if (!base || !fs.existsSync(base)) throw refusal(1, `ui check --impact: not run: the approved copy of the gate ${gate} is missing.`);
    const copyRoot = path.join(base, ...d.uiRel.split('/'));
    for (const [rel, hash] of now) {
      const old = packet.fileHash(ctx, path.join(copyRoot, ...rel.split('/')));
      if (old !== hash) changed.push({ gate, file: rel, kind: old === null ? 'added' : 'changed' });
    }
  }
  const cells = packet.cellsOf(ctx);
  const wide = changed.some((item) => item.file.startsWith('kit/') || item.file === 'formats.json' || item.file.startsWith('mock/'));
  const hit = wide ? cells : cells.filter((cell) => changed.some((item) => item.file === cell.file));
  const flows = [...new Set(hit.flatMap((cell) => list(cell.flows)))].sort();
  const milestones = [...new Set(hit.map((cell) => cell.milestone).filter((n) => n !== null && n !== undefined))].sort();
  const kind = changed.length === 0 ? 'none' : changed.some((item) => item.file === 'map.json') ? 'contract'
    : changed.every((item) => item.file.startsWith('kit/tokens/') || item.file === 'brief.md') ? 'cosmetic' : 'structure';
  ctx.append('ui.checked', { scope: 'impact', ok: true, problems: 0, cells: hit.length, views: 0, notRun: [], ms: 0, tree: null, class: kind });
  ctx.out.line(`ui check --impact: class ${kind}, ${count(changed.length, 'file')} changed since the approval (${gates.join(', ')})`);
  for (const item of changed.slice(0, 12)) ctx.out.line(`${item.kind} ${item.file} (gate ${item.gate})`);
  if (changed.length > 12) ctx.out.line(`... and ${changed.length - 12} more`);
  ctx.out.line(`cells: ${hit.length} of ${cells.length}; flows: ${flows.join(', ') || 'none'}; milestones: ${milestones.map((n) => 'M' + n).join(', ') || 'none'}`);
  if (changed.length > 0) ctx.out.line('An approved UI file changes only with /forge:change. The later gates close too.');
  return 0;
}

function pastEvents(ctx, type) {
  const store = packet.dep(ctx, 'store');
  if (!store || typeof store.events !== 'function') return null;
  try {
    return store.events(ctx, { type });
  } catch (err) {
    return null;
  }
}

/** Append `ui.deviation-accepted` once for each accepted deviation of a parity record in a milestone. */
function acceptedDeviations(ctx, record, milestone) {
  const ids = [...new Set(list(record.groups).map((group) => group.accepted).filter((id) => typeof id === 'string' && id))];
  if (ids.length === 0) return;
  const past = pastEvents(ctx, 'ui.deviation-accepted') || [];
  for (const id of ids) {
    if (!past.some((event) => event.data && event.data.id === id && event.data.milestone === milestone)) ctx.append('ui.deviation-accepted', { id, milestone });
  }
}

async function checkBuilt(ctx, args) {
  needGate(ctx, 'check --built', 'plan');
  if (!args['base-url']) throw usage('check');
  needLoopback(args['base-url']);
  needTargets(ctx);
  const flowsGate = ctx.feature.control.gates && ctx.feature.control.gates['ui-flows'];
  if (!flowsGate || !flowsGate.approved || gateparts.ownState(ctx, 'ui-flows') !== 'approved') {
    throw refusal(1, 'ui check --built: no approved ui-flows set for this hash. Run: forgectl propose ui-flows, then the user types the line that it prints');
  }
  const compare = packet.dep(ctx, 'ui-compare');
  if (!compare || typeof compare.compareBuilt !== 'function') {
    ctx.append('ui.checked', { scope: 'built', ok: false, problems: 0, cells: 0, views: 0, notRun: [`the compare module ${NOT_BUILT}`], ms: 0, tree: null });
    ctx.out.line(`ui check --built: not run: the compare module ${NOT_BUILT}.`);
    return 1;
  }
  const milestone = milestoneNow(ctx);
  const record = await compare.compareBuilt(ctx, { baseUrl: args['base-url'], all: args.all === true, sabotage: args.sabotage === true, milestone, shotsDir: path.join(packet.dirs(ctx).review, 'built') });
  const levels = record.levels || {};
  const green = record.verdict === 'green';
  const notRun = list(record.notRun).map((item) => String(item).slice(0, 160)).slice(0, 8);
  if (record.verdict === 'not-run') {
    ctx.append('ui.checked', { scope: 'built', ok: false, problems: 0, cells: 0, views: 0, notRun, ms: 0, tree: null });
    ctx.out.line(`ui check --built: not run: ${notRun.join('; ') || 'no reason given'}. No parity record was written.`);
    return 1;
  }
  ctx.append('ui.checked', { scope: 'built', ok: green, problems: Object.values(levels).reduce((sum, n) => sum + (Number(n) || 0), 0), cells: record.cells || 0, views: 0, notRun, ms: 0, tree: record.tree || null });
  const planted = record.sabotage ? `${record.sabotage.found}/${record.sabotage.planted}` : null;
  ctx.append('ui.parity-recorded', { ok: green, tree: record.tree || null, designHash: record.designHash || null, milestone, verdict: record.verdict, groups: list(record.groups).length, sabotage: planted });
  ctx.out.line(`ui check --built: ${green ? 'GREEN' : 'RED'}  ${record.cells || 0} cells on ${record.browser || 'no browser'}`);
  ctx.out.line(`levels: ${Object.keys(levels).map((key) => `${key} ${levels[key]}`).join(', ') || 'none'}; groups: ${list(record.groups).length}`);
  for (const group of list(record.groups).slice(0, 10)) ctx.out.line(`group: ${group.component} ${group.property} ${group.delta} (${group.cells} cells)${group.accepted ? ' accepted ' + group.accepted : ''}`);
  const flagged = list(record.mustLook);
  if (flagged.length > 0) ctx.out.line(`pixels: the picture of ${count(flagged.length, 'cell')} differs from the approved picture (a flag, not a difference): ${flagged.slice(0, 5).join(', ')}${flagged.length > 5 ? ', ...' : ''}. Look at them: forgectl ui page --built`);
  for (const item of list(record.notRun)) ctx.out.line(`not run: ${item}`);
  acceptedDeviations(ctx, record, milestone);
  const sabotage = record.sabotage;
  if (args.sabotage && sabotage && sabotage.found < sabotage.planted) {
    ctx.out.line(`ui check --built --sabotage: the compare missed ${sabotage.planted - sabotage.found} of ${sabotage.planted} planted changes: ${list(sabotage.missed).join(', ') || 'see the record'}. The parity record is red.`);
    return 1;
  }
  return green ? 0 : 1;
}

function codeTree(ctx) {
  try {
    const docsRel = ctx.feature.docsRel;
    return require('../lib/treeid').codeTreeId(ctx.repo.top, { exclude: docsRel ? [docsRel] : [] });
  } catch (err) {
    return null;
  }
}

function checkProduct(ctx, args) {
  needGate(ctx, 'check --product', 'plan');
  const started = Date.now();
  const result = product.check(ctx);
  const lines = result.problems.map((item) => formatProblem(ctx, item));
  const ok = lines.length === 0 && result.notRun.length === 0;
  const ms = Date.now() - started;
  ctx.append('ui.checked', { scope: 'product', ok, problems: lines.length, cells: 0, views: 0, notRun: result.notRun, ms, tree: result.notRun.length > 0 ? null : codeTree(ctx), files: result.files, skipped: result.skipped, byRule: result.byRule });
  if (args.json) {
    ctx.out.line(JSON.stringify({ scope: 'product', ok, problems: lines.slice(0, 200), files: result.files, skipped: result.skipped, notRun: result.notRun }));
    return ok ? 0 : 1;
  }
  if (result.notRun.length > 0) {
    ctx.out.line(`ui check --product: not run: ${result.notRun[0]}`);
    return 1;
  }
  if (result.files === 0) {
    ctx.out.line('ui check --product: GREEN  0 files changed under the roots');
    return 0;
  }
  const files = new Set(result.problems.map((item) => item.file));
  const timing = `${count(result.files, 'file')} checked, ${(ms / 1000).toFixed(1)} s`;
  ctx.out.line(`ui check --product: ${ok ? 'GREEN' : 'RED'}  ${count(lines.length, 'problem')}${files.size > 0 ? ` in ${count(files.size, 'file')}` : ''} (${timing})`);
  for (const line of lines.slice(0, MAX_PROBLEMS)) ctx.out.line(line);
  if (lines.length > MAX_PROBLEMS) ctx.out.line(`... and ${lines.length - MAX_PROBLEMS} more`);
  if (result.skipped > 0) ctx.out.line(`skipped: ${count(result.skipped, 'class list')} built at run time (not checked)`);
  if (!ok) {
    const log = logFile(ctx, 'check', lines);
    if (log) ctx.out.line(`log: ${log}`);
  }
  return ok ? 0 : 1;
}

async function runCheck(ctx, argv) {
  const args = parse(argv, 'check', { flags: ['map', 'kit', 'flows', 'impact', 'product', 'built', 'all', 'sabotage', 'json'], values: ['files', 'findings', 'base-url'] });
  const scopes = ['map', 'kit', 'flows', 'files', 'findings', 'impact', 'product', 'built'].filter((name) => args[name] !== undefined);
  if (scopes.length !== 1 || args._.length > 0) throw usage('check');
  needUi(ctx);
  const scope = scopes[0];
  const kitGate = ctx.feature.control.gates && ctx.feature.control.gates['ui-kit'];
  if (scope === 'flows' && !(kitGate && kitGate.approved)) throw refusal(1, U.U05('check --flows', 'ui-kit'));
  if (scope === 'findings') return checkFindings(ctx, args.findings);
  if (scope === 'impact') return checkImpact(ctx);
  if (scope === 'built') return checkBuilt(ctx, args);
  if (scope === 'product') return checkProduct(ctx, args);
  return checkSet(ctx, scope, args);
}

// #endregion

// #region shots

function writeRank(ctx, round) {
  const file = path.join(packet.dirs(ctx).control, 'rounds', String(round), 'rank.json');
  if (fs.existsSync(file)) return;
  const order = LOOKS.map((look) => ({ look, key: crypto.createHash('sha256').update(`${ctx.feature.name}|${round}|${look}`).digest('hex') })).sort((a, b) => a.key.localeCompare(b.key));
  packet.writeJson(file, { X: order[0].look, Y: order[1].look, Z: order[2].look });
}

async function runShots(ctx, argv) {
  const args = parse(argv, 'shots', { flags: ['built', 'canary', 'no-canary'], values: ['round', 'cells', 'base-url', 'url'] });
  if (args._.length > 0 || (args.round !== undefined && !(Number(args.round) >= 1))) throw usage('shots');
  const ui = needUi(ctx);
  for (const key of ['url', 'base-url']) if (args[key]) needLoopback(args[key]);
  const d = packet.dirs(ctx);
  const round = args.round ? Number(args.round) : ui.round || 1;
  if (args.url) {
    const probe = packet.dep(ctx, 'ui-probe');
    const file = path.join(d.review, 'shots', `page-${Date.now()}.png`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let reason = `the probe module ${NOT_BUILT}`;
    if (probe && typeof probe.shoot === 'function') {
      try {
        const got = await probe.shoot(ctx, { url: args.url, width: 1280, theme: 'light' }, file);
        reason = got && got.notRun ? got.notRun : null;
      } catch (err) {
        reason = String(err.message).slice(0, 120);
      }
    }
    const made = reason === null && fs.existsSync(file);
    ctx.append('ui.shot', { round, packets: 0, cells: made ? 1 : 0, canary: false, url: true });
    ctx.out.line(made ? `ui shots: 1 picture of the running page: ${d.uiRel}/review/shots/${path.basename(file)}` : `ui shots: not run: ${reason || 'no picture was written'}`);
    return made ? 0 : 1;
  }
  guardMap(ctx, 'shots', () => handoff.loadMap(ctx));
  const measures = packet.readJson(path.join(d.control, 'measures.json')) || {};
  const cells = args.cells ? args.cells.split(/[,\s]+/).filter(Boolean) : undefined;
  const canary = args['no-canary'] !== true;
  const packets = await packet.build(ctx, { round, cells, canary, built: args.built === true, measures });
  if (ui.gate === 'ui-kit' && !ui.look) writeRank(ctx, round);
  const total = packets.reduce((sum, item) => sum + item.cells.length, 0);
  const pictures = packets.reduce((sum, item) => sum + item.pictures, 0);
  ctx.append('ui.shot', { round, packets: packets.length, cells: total, canary });
  ctx.out.line(`ui shots: round ${round}, ${count(packets.length, 'packet')}, ${count(total, 'cell')}, ${count(pictures, 'picture')}, canary ${canary ? 'on' : 'off'}`);
  packets.slice(0, 30).forEach((item, i) => {
    const flows = item.flows.filter(Boolean);
    ctx.out.line(`packet-${i + 1} ${flows.length > 0 ? 'flow ' + flows.join(' ') : 'kit and non-screen'} (${count(item.cells.length, 'cell')})  ${item.rel}`);
  });
  if (pictures === 0) ctx.out.line('ui shots: no browser. Packets hold baked HTML only; reviewers cannot judge the look.');
  return 0;
}

// #endregion

// #region page

function copySources(ctx, gate, round, set, cells) {
  const d = packet.dirs(ctx);
  const dir = path.join(d.control, 'rounds', String(round));
  const files = {};
  for (const file of set.manifest) {
    const from = path.join(d.ui, ...file.path.split('/'));
    const to = path.join(dir, 'files', ...file.path.split('/'));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    files[file.path] = file.hash;
  }
  packet.writeJson(path.join(dir, 'manifest.json'), { round, gate, setHash: set.hash, files, cells, t: new Date(ctx.now()).toISOString() });
  return files;
}

/** Open a new round when the presented set changed since the last one: { round, opened, changedCells }. */
function openRound(ctx, gate) {
  const d = packet.dirs(ctx);
  const ui = packet.uiState(ctx);
  const shared = require('../gates/ui-kit').shared;
  const parts = gate === 'ui-flows' ? ['ui-kit', 'ui-flows'] : ['ui-kit'];
  const sets = parts.map((name) => shared.setOf(ctx, name)).filter(Boolean);
  if (sets.length !== parts.length) return { round: ui.round || 1, opened: false, changedCells: 0, notRun: `the UI hash module ${NOT_BUILT}` };
  const set = { hash: sets.map((item) => item.hash).join('+'), manifest: sets.flatMap((item) => item.manifest) };
  const last = Number.isInteger(ui.round) ? ui.round : 0;
  const before = last > 0 ? packet.readJson(path.join(d.control, 'rounds', String(last), 'manifest.json')) : null;
  const cells = packet.cellsOf(ctx);
  if (before && before.setHash === set.hash && before.gate === gate) return { round: last, opened: false, changedCells: 0 };
  const round = before ? last + 1 : Math.max(last, 1);
  const old = (before && before.files) || {};
  const moved = new Set(set.manifest.filter((file) => old[file.path] !== file.hash).map((file) => file.path));
  const wide = [...moved].some((file) => file.startsWith('kit/') || file.startsWith('mock/'));
  const changedCells = before ? (wide ? cells.length : cells.filter((cell) => moved.has(cell.file)).length) : cells.length;
  copySources(ctx, gate, round, set, cells.length);
  ctx.append('ui.round-opened', { gate, round, setHash: set.hash.slice(0, 160), changedCells });
  packet.setUi(ctx, { round });
  return { round, opened: true, changedCells };
}

function textPage(ctx, gate) {
  const cells = packet.cellsOf(ctx);
  const must = cells.filter((cell) => cell.mustLook);
  const lines = [`ui page --text: gate ${gate}, round ${packet.uiState(ctx).round || 1}, ${count(cells.length, 'cell')}, must look ${must.length}`];
  for (const cell of must.slice(0, 12)) lines.push(`must look: ${cell.id}  ${packet.dirs(ctx).uiRel}/${cell.file}`);
  if (must.length > 12) lines.push(`... and ${must.length - 12} more must-look cells (cells.json)`);
  const open = packet.findings(ctx).filter((item) => item.open && item.severity !== 'minor');
  for (const item of open.slice(0, 8)) lines.push(`finding ${item.severity}: ${item.cell}${item.anchor ? '#' + item.anchor : ''} ${String(item.problem).slice(0, 100)}`);
  for (const item of feedback.list(ctx).slice(0, 8)) lines.push(`comment ${item.fd} ${item.weight}: ${item.cell || 'page'} "${String(item.text).slice(0, 80)}"`);
  lines.push('No browser is needed for this list. The look is not judged here.');
  return lines;
}

/**
 * Append `ui.step-done` for a round that is ready for the user: { ms, agents }, or null with no start to measure from.
 * @remarks The time runs from the last `ui.step-done`, or from `ui.inited` for the first round. `agents` counts the `agent.started` events in that time.
 */
function stepDone(ctx, round) {
  const events = pastEvents(ctx, ['ui.inited', 'ui.step-done', 'agent.started']);
  if (!events) return null;
  let from = -1;
  events.forEach((event, i) => { if (event.type !== 'agent.started') from = i; });
  const start = from === -1 ? NaN : Date.parse(events[from].t);
  if (Number.isNaN(start)) return null;
  const ms = Math.max(0, new Date(ctx.now()).getTime() - start);
  const agents = events.length - from - 1;
  ctx.append('ui.step-done', { step: packet.uiState(ctx).step || null, round, ms, agents });
  return { ms, agents };
}

async function runPage(ctx, argv) {
  const args = parse(argv, 'page', { flags: ['text', 'stop', 'built'], values: ['round'] });
  if (args._.length > 0 || ['text', 'stop', 'built'].filter((name) => args[name]).length > 1) throw usage('page');
  const ui = needUi(ctx);
  const gate = ui.gate || (gateparts.ownState(ctx, 'ui-kit') === 'approved' ? 'ui-flows' : 'ui-kit');
  const page = packet.dep(ctx, 'ui-page');
  const d = packet.dirs(ctx);
  if (args.stop) {
    const server = serverModule(ctx);
    if (!server || typeof server.stop !== 'function' || typeof server.info !== 'function') {
      const sent = require('../gates/ui-flows').stopServer(ctx);
      ctx.out.line(sent ? 'ui page: stop sent to the review server' : 'ui page: no review server is recorded');
      return 0;
    }
    const record = server.info(d.control);
    if (!record) ctx.out.line('ui page: no review server is recorded');
    else if (!record.pid) ctx.out.line('ui page: the review server is already stopped');
    else ctx.out.line((await server.stop(d.control)).stopped ? 'ui page: stop sent to the review server' : 'ui page: the review server does not answer. It is already stopped.');
    return 0;
  }
  if (args.text) {
    let lines = null;
    if (page && typeof page.text === 'function') {
      try {
        lines = list(page.text(ctx));
      } catch (err) {
        lines = null;
      }
    }
    ctx.out.lines((lines && lines.length > 0 ? lines : textPage(ctx, gate)).slice(0, 38));
    return 0;
  }
  if (!page || typeof page.build !== 'function') {
    ctx.out.line(`ui page: not run: the review page module ${NOT_BUILT}. Use: forgectl ui page --text`);
    return 1;
  }
  const round = args.round ? { round: Number(args.round), opened: false, changedCells: 0 } : openRound(ctx, gate);
  const built = await page.build(ctx, { gate, round: round.round, built: args.built === true });
  const shown = Array.isArray(built.cells) ? built.cells.length : Number(built.cells) || 0;
  ctx.out.line(`ui page: round ${round.round} of gate ${gate}, ${count(shown, 'cell')}, must look ${list(built.mustLook).length}${round.round > 1 ? `, changed since round ${round.round - 1}: ${round.changedCells}` : ''}`);
  let served = null;
  let why = `the server module ${NOT_BUILT}`;
  const server = serverModule(ctx);
  if (server && typeof server.start === 'function') {
    try {
      served = await server.start({ root: d.ui, stateDir: d.control, round: round.round, gate });
    } catch (err) {
      why = String(err.message).slice(0, 120);
    }
  }
  const file = built.fileUrl || (built.file ? pathToFileURL(built.file).href : `${d.uiRel}/review/index.html`);
  if (served && served.url) {
    ctx.out.line(`open: ${served.url}     (macOS: open "<url>"; Windows: start "" "<url>"; Linux: xdg-open "<url>")`);
    ctx.out.line(`fallback: ${file}  (feedback by "Copy feedback")`);
    const created = packet.dep(ctx, 'created');
    if (created && served.reused !== true) {
      const meta = { purpose: 'ui review server', stop: 'forgectl ui page --stop' };
      const startedAt = Number.isInteger(served.pid) && typeof created.startedAt === 'function' ? created.startedAt(served.pid) : null;
      if (startedAt) meta.startedAt = startedAt;
      if (!Number.isInteger(served.pid) || !remember(ctx, { kind: 'process', ref: String(served.pid), pid: served.pid, meta })) {
        ctx.out.line('note: stop the server at the end with: forgectl ui page --stop');
      }
    }
  } else {
    ctx.out.line(`ui page: cannot bind a loopback port (${why}). Use the file link above; doctor prints the sandbox lines.`.replace('above', 'below'));
    ctx.out.line(`fallback: ${file}  (feedback by "Copy feedback")`);
  }
  ctx.out.line('The page waits for you. Send your comments on the page, then tell Claude "sent".');
  const measured = round.opened ? stepDone(ctx, round.round) : null;
  if (measured) ctx.out.line(`measured: round ${round.round} took ${measured.ms < 60000 ? 'less than 1 min' : Math.round(measured.ms / 60000) + ' min'} and ${count(measured.agents, 'agent start')}`);
  return 0;
}

// #endregion

// #region feedback

function runFeedback(ctx, argv) {
  const sub = argv[0];
  const args = parse(argv.slice(1), 'feedback', { flags: [], values: ['reason'] });
  needUi(ctx);
  if (sub === 'list' && args._.length === 0) {
    const open = feedback.list(ctx);
    ctx.out.line(`ui feedback list: ${count(open.length, 'open comment')}`);
    for (const item of open.slice(0, 36)) ctx.out.line(`${item.fd} ${item.weight} ${item.cell || 'page'}${item.anchor ? '#' + item.anchor : ''} "${String(item.text).slice(0, 90)}"${item.url ? '  ' + item.url : ''}`);
    return 0;
  }
  if (sub === 'import' && args._.length <= 1) {
    const result = guardMap(ctx, 'feedback', () => feedback.importFrom(ctx, args._[0]));
    ctx.out.line(`ui feedback import: ${count(result.added, 'comment')} of round ${result.round} (${result.must} must), via ${result.via}`);
    for (const item of result.comments.slice(0, 30)) ctx.out.line(`${item.fd} ${item.weight} ${item.cell || 'page'}${item.anchor ? '#' + item.anchor : ''} "${String(item.text).slice(0, 90)}"`);
    if (result.pick) ctx.out.line(`look picked: ${result.pick.look}${Object.keys(result.pick.mix || {}).length > 0 ? ' with a mix' : ''}. Build the token set, then check and review the new files.`);
    ctx.out.line('next: say each comment back in one English line, fix, then: forgectl ui feedback verify');
    return 0;
  }
  if (sub === 'verify' && args._.length === 0) {
    const result = feedback.verify(ctx);
    const total = result.fixed.length + result.open.length + result.answered.length + result.withdrawn.length;
    ctx.out.line(`ui feedback verify: ${count(total, 'comment')} of round ${feedback.load(ctx).round}`);
    ctx.out.line(`fixed ${result.fixed.length} (cell hash changed, ${count(result.asserts, 'assert')} pass)   open ${result.open.length}   question answered ${result.answered.length}   withdrawn ${result.withdrawn.length}`);
    for (const item of result.open.slice(0, 30)) ctx.out.line(`open: ${item.fd} ${item.weight} ${item.cell || 'page'}${item.anchor ? '#' + item.anchor : ''} "${String(item.text).slice(0, 80)}"  ${item.why}`);
    if (total === 0) ctx.append('ui.checked', { scope: 'feedback', ok: true, problems: 0, cells: 0, views: 0, notRun: [], ms: 0, tree: null });
    return result.open.some((item) => item.weight === 'must') ? 1 : 0;
  }
  if (sub === 'withdraw' && args._.length === 1) {
    if (!/^FD-\d{3,}$/.test(args._[0]) || !args.reason) throw usage('feedback');
    const comment = guardMap(ctx, 'feedback', () => feedback.withdraw(ctx, args._[0], args.reason));
    ctx.out.line(`ui feedback withdraw: ${comment.fd} closed at the user's word (via claude). It is printed under "Weakened" at the gate.`);
    return 0;
  }
  if (sub === 'revert' && args._.length === 1) {
    const result = guardMap(ctx, 'feedback', () => feedback.revert(ctx, args._[0]));
    ctx.out.line(`ui feedback revert: ${result.file} restored from round ${result.round}. Run: forgectl ui gen, then forgectl ui check --files ${result.file}`);
    return 0;
  }
  if (sub === 'cards' && args._.length === 0) {
    const cards = feedback.cards(ctx);
    packet.writeJson(path.join(packet.dirs(ctx).control, 'cards.json'), cards);
    ctx.out.line(`ui feedback cards: ${count(cards.length, 'card')} for the next round`);
    for (const card of cards.slice(0, 36)) {
      ctx.out.line(card.kind === 'comment' ? `comment ${card.fd} ${card.state}: ${card.cell || 'page'} "${String(card.text).slice(0, 80)}"` : `kit ${card.file}: ${count(card.cells, 'cell')}, only this file changed; samples: ${card.samples.join(', ')}`);
    }
    return 0;
  }
  throw usage('feedback');
}

// #endregion

// #region needs-design

function runNeedsDesign(ctx, argv) {
  const args = parse(argv, 'needs-design', { flags: [], values: ['task', 'screen', 'what'] });
  const what = String(args.what || '').replace(/\s+/g, ' ').trim();
  if (args._.length > 0 || !/^T-\d{3,}$/.test(args.task || '') || !/^[A-Z]{2}-\d{3,}$/.test(args.screen || '') || what === '') throw usage('needs-design');
  needUi(ctx);
  ctx.append('ui.needs-design', { task: args.task, screen: args.screen, what: what.slice(0, MAX_WHAT) });
  ctx.out.line(`ui needs-design: recorded for ${args.screen} (task ${args.task}): ${what.slice(0, MAX_WHAT)}`);
  ctx.out.line('The builder does not invent UI. Run: forgectl incident. Then the user types: /forge:change "add UI: <what>"');
  return 0;
}

// #endregion

module.exports = {
  name: 'ui',
  summary: 'UI track: init, generated files, checks, reviewer packets, review page, comments',
  usage: USAGE,
  async run(ctx, argv) {
    const sub = argv[0];
    const rest = argv.slice(1);
    const subs = { init: runInit, gen: runGen, check: runCheck, shots: runShots, page: runPage, feedback: runFeedback, 'needs-design': runNeedsDesign };
    if (!Object.prototype.hasOwnProperty.call(subs, sub)) throw usage();
    try {
      return await subs[sub](ctx, rest);
    } catch (err) {
      throw Number.isInteger(err.exit) ? err : translate(ctx, sub, err);
    }
  },
  U,
  parse,
};
