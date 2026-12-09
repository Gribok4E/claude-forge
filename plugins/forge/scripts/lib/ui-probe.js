'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const cdpLib = require('./ui-cdp');
const rules = require('./ui-probe-rules');

const AXE_FILE = path.join(__dirname, '..', '..', 'vendor', 'axe', 'axe.min.js');
const ERROR_EVENTS = ['Runtime.exceptionThrown', 'Runtime.consoleAPICalled', 'Log.entryAdded'];
const TARGET_MIN_PX = 24;
const TAB_REPEATS = 6;
const TAB_MAX_STEPS = 80;
const ANCHOR_MAX = 400;
const CACHE_VERSION = 3;
const RULE_SET = 'B01-B10,B12';
const NOT_BUILT = [];
const CELL_DIRS = ['screens', 'emails', 'print', 'system', 'kit/patterns', 'kit'];

const QUIET = "document.head && document.head.insertAdjacentHTML('beforeend', '<style>*{transition:none!important;animation:none!important;caret-color:transparent!important}</style>')";
const measureExpr = (width) => `(() => {
  const limit = ${Number(width) || 0} || window.innerWidth;
  const root = document.documentElement;
  const state = root.getAttribute('data-state');
  const shown = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const idOf = (el) => { const a = el.closest('[data-ui]'); return a ? a.getAttribute('data-ui') : '<' + el.tagName.toLowerCase() + '>'; };
  const when = Array.from(document.querySelectorAll('[data-when]'));
  const own = when.filter((el) => el.getAttribute('data-when').split(/\\s+/).indexOf(state) !== -1);
  const targets = Array.from(document.querySelectorAll('a[href], button, input:not([type=hidden]), select, textarea, [role=button]')).filter(shown);
  const wide = Array.from(document.querySelectorAll('[data-ui]')).filter((el) => {
    if (!shown(el)) return false;
    const box = el.getBoundingClientRect();
    return box.right > limit + 1 || (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX === 'visible');
  });
  const small = targets.filter((el) => {
    if (el.tagName === 'A' && getComputedStyle(el).display === 'inline') return false;
    const box = el.getBoundingClientRect();
    return box.width < ${TARGET_MIN_PX} || box.height < ${TARGET_MIN_PX};
  });
  const anchors = {};
  Array.from(document.querySelectorAll('[data-ui]')).filter(shown).slice(0, ${ANCHOR_MAX}).forEach((el) => {
    const id = el.getAttribute('data-ui');
    if (Object.prototype.hasOwnProperty.call(anchors, id)) return;
    const box = el.getBoundingClientRect();
    anchors[id] = { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height) };
  });
  return JSON.stringify({
    anchors: anchors,
    ready: root.getAttribute('data-forge-ready'), screen: root.getAttribute('data-screen'), state: state,
    scrollWidth: root.scrollWidth, innerWidth: limit,
    ownBlocks: own.length, ownVisible: own.filter(shown).length,
    wrongVisible: when.filter((el) => own.indexOf(el) === -1 && shown(el)).map(idOf),
    wide: wide.map(idOf),
    small: small.map((el) => { const box = el.getBoundingClientRect(); return { anchor: idOf(el), w: Math.round(box.width), h: Math.round(box.height) }; }),
    targets: targets.length
  });
})()`;
const ACTIVE = "(() => { const el = document.activeElement; if (!el || el === document.body) return null; if (!el.__forgeTab) el.__forgeTab = (window.__forgeTabs = (window.__forgeTabs || 0) + 1); return JSON.stringify({ id: el.getAttribute('data-ui') || '<' + el.tagName.toLowerCase() + '>', key: el.__forgeTab }); })()";
const WHERE = "JSON.stringify({ screen: document.documentElement.getAttribute('data-screen') || (document.body && document.body.getAttribute('data-screen')), state: document.documentElement.getAttribute('data-state') })";

function optional(name) {
  try {
    return require(name);
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND' && String(err.message).includes(name.replace(/^\.\//, ''))) return null;
    throw err;
  }
}

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** The absolute ui folder of the feature: `extra.ui.docsUi` of the control record, else `<docs>/ui`. */
function uiDirOf(ctx) {
  if (!ctx || !ctx.feature) throw fail('ENOFEATURE', 'ui: no armed feature here');
  const control = ctx.feature.control || {};
  const ui = (control.extra && control.extra.ui) || {};
  if (typeof ui.docsUi === 'string' && ui.docsUi !== '') return path.join(ctx.repo.top, ...ui.docsUi.split('/'));
  return path.join(ctx.feature.docsAbs, 'ui');
}

function controlUiDir(ctx) {
  return path.join(ctx.feature.dir, 'ui');
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return null;
  }
}

function splitCellId(id) {
  const text = String(id || '');
  const at = text.indexOf('?');
  return { screen: at === -1 ? text : text.slice(0, at), query: at === -1 ? '' : text.slice(at + 1) };
}

function findCellFile(uiDir, screen) {
  for (const dir of CELL_DIRS) {
    let names = [];
    try {
      names = fs.readdirSync(path.join(uiDir, ...dir.split('/'))).sort();
    } catch (err) {
      names = [];
    }
    const hit = names.find((name) => name.endsWith('.html') && (name === screen + '.html' || name.startsWith(screen + '-')));
    if (hit) return dir + '/' + hit;
  }
  return null;
}

/** Fill the fields of a cell from its id: 'SC-012?state=empty&role=clerk' or a cell object of ui-map. */
function normCell(uiDir, cell) {
  const base = typeof cell === 'string' ? { id: cell } : Object.assign({}, cell);
  const { screen, query } = splitCellId(base.id);
  const params = new URLSearchParams(query);
  base.screen = base.screen || screen;
  for (const key of ['state', 'role', 'record']) if (base[key] === undefined && params.has(key)) base[key] = params.get(key);
  if (!base.file) base.file = findCellFile(uiDir, base.screen);
  return base;
}

/** The file URL of one cell. `opts.urlOf(cell, opts)` wins, then `ui-map.cellUrl`, then the plain file link. */
function cellUrl(uiDir, cell, opts) {
  const options = opts || {};
  if (typeof options.urlOf === 'function') return options.urlOf(cell, options);
  const uiMap = optional('./ui-map');
  const base = pathToFileURL(uiDir + path.sep).href;
  if (uiMap && typeof uiMap.cellUrl === 'function' && cell.file && cell.state) {
    try {
      const made = uiMap.cellUrl(cell, { theme: options.theme, locale: options.locale, base });
      if (typeof made === 'string' && /^(file|http):/.test(made)) return made;
    } catch (err) {
      /* fall back to the plain link */
    }
  }
  if (!cell.file) throw fail('EUICELL', `ui: no source file for the cell ${cell.id}`);
  const query = new URLSearchParams();
  for (const key of ['state', 'role', 'record']) if (cell[key]) query.set(key, cell[key]);
  if (options.theme && options.theme !== 'light') query.set('theme', options.theme);
  if (options.locale) query.set('locale', options.locale);
  const text = query.toString();
  return pathToFileURL(path.join(uiDir, ...cell.file.split('/'))).href + (text ? '?' + text : '');
}

/** The file name of the picture of one cell at one width. */
function shotName(cellId, width) {
  return String(cellId).replace(/[^A-Za-z0-9._-]+/g, '_') + '-' + width + '.png';
}

function capabilityPath(ctx) {
  try {
    const stored = require('./cache').get(ctx, 'ui-capability');
    const file = stored && stored.browser && stored.browser.pipe ? stored.browser.path : null;
    return file && fs.existsSync(file) ? file : null;
  } catch (err) {
    return null;
  }
}

function tempProfile(ctx) {
  try {
    const created = require('./created');
    const made = created.makeTemp(ctx, { purpose: 'ui-profile' });
    return { dir: made.path, done: () => { fs.rmSync(made.path, { recursive: true, force: true, maxRetries: 3 }); try { created.markRemoved(ctx, made.id); } catch (err) { /* stays listed for clean */ } } };
  } catch (err) {
    return { dir: null, done: () => {} };
  }
}

/**
 * A browser for one run: { cdp, label, release } or { notRun: reason }.
 * Order: opts.cdp, opts.browser, the probed browser of cache/ui-capability.json, the first found browser.
 */
async function acquire(ctx, opts) {
  const options = opts || {};
  if (options.cdp) return { cdp: options.cdp, label: options.label || 'browser', release: async () => {} };
  const env = (ctx && ctx.env) || process.env;
  const found = options.browser || (env.FORGE_UI_BROWSER === 'none' ? null : capabilityPath(ctx) || (cdpLib.findBrowsers(env)[0] || {}).path);
  if (!found) return { notRun: 'no Chrome-family browser found' };
  const profile = tempProfile(ctx);
  try {
    const cdp = await cdpLib.launch(found, { profileDir: profile.dir, timeoutMs: options.timeoutMs });
    const info = await cdp.send('Browser.getVersion');
    const { name, version } = cdpLib.versionOf(info.product);
    return { cdp, label: [name || 'browser', version].filter(Boolean).join(' '), release: async () => { await cdp.close().catch(() => {}); profile.done(); } };
  } catch (err) {
    profile.done();
    return { notRun: 'the browser did not start (' + (err.reason || err.message) + ')' };
  }
}

/** One page of a launched browser: { call, evaluate, open, errors, click, tab, close, sessionId }. */
async function openSession(cdp) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const events = [];
  cdp.on((message) => {
    if (message.sessionId === sessionId && ERROR_EVENTS.includes(message.method)) events.push(message);
  });
  const call = (method, params) => cdp.send(method, params, sessionId);
  for (const domain of ['Page', 'Runtime', 'Log', 'DOM', 'CSS', 'Accessibility']) await call(domain + '.enable');
  await call('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});

  async function evaluate(expression) {
    const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw fail('EUIPAGE', 'page error: ' + (result.exceptionDetails.text || 'exception'));
    return result.result ? result.result.value : undefined;
  }

  function settle(waiting) {
    waiting.catch(() => {});
    return waiting;
  }

  async function open(url, width, height) {
    await call('Emulation.setDeviceMetricsOverride', { width: width || 1280, height: height || 900, deviceScaleFactor: 1, mobile: (width || 1280) < 768 });
    events.length = 0;
    const loaded = settle(cdp.waitFor('Page.loadEventFired', 10000, sessionId));
    const answer = await call('Page.navigate', { url });
    if (answer.errorText) throw fail('EUIPAGE', `cannot open ${url}: ${answer.errorText}`);
    await loaded;
    await evaluate(QUIET);
  }

  function errors() {
    return events.filter((event) => event.method === 'Runtime.exceptionThrown'
      || (event.method === 'Runtime.consoleAPICalled' && event.params.type === 'error')
      || (event.method === 'Log.entryAdded' && event.params.entry && event.params.entry.level === 'error')).length;
  }

  async function click(selector, navigates) {
    const box = await evaluate(`(() => { const all = Array.from(document.querySelectorAll(${JSON.stringify(selector)})).filter((el) => el.getClientRects().length > 0); if (!all.length) return null; const el = all[0]; el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 }); })()`);
    if (!box) return false;
    const point = JSON.parse(box);
    const loaded = navigates ? settle(cdp.waitFor('Page.loadEventFired', 5000, sessionId)) : null;
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
    if (loaded) await loaded.catch(() => {});
    return true;
  }

  async function tab() {
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    return evaluate(ACTIVE);
  }

  return { call, evaluate, open, errors, click, tab, sessionId, close: () => cdp.send('Target.closeTarget', { targetId }).catch(() => {}) };
}

function focused(value) {
  if (value === null || value === undefined) return null;
  let parsed = null;
  try {
    parsed = JSON.parse(value);
  } catch (err) {
    parsed = null;
  }
  return parsed && typeof parsed.id === 'string' ? parsed : { id: String(value), key: String(value) };
}

/**
 * Walk the page with Tab: { order: [anchor], trap: anchor or null }. A trap is more than 6 repeats on one element.
 * @remarks Elements are told apart by a mark on the element, not by the anchor name: five row links with no `data-ui` are five elements.
 */
async function tabWalk(session, targets) {
  const order = [];
  const seen = new Set();
  let last = null;
  let repeats = 0;
  const steps = Math.min(TAB_MAX_STEPS, (targets || 0) * 2 + 8);
  for (let i = 0; i < steps; i += 1) {
    const now = focused(await session.tab());
    if (!now) break;
    if (now.key === last) {
      repeats += 1;
      if (repeats > TAB_REPEATS) return { order, trap: now.id };
      continue;
    }
    repeats = 0;
    if (seen.has(now.key)) break;
    seen.add(now.key);
    last = now.key;
    order.push(now.id);
  }
  return { order, trap: null };
}

/** Pure rules B01, B02, B03, B05, B06 for one measured view. */
function judge(view, measure) {
  const problems = [];
  const add = (rule, anchor, msg, value) => problems.push({ rule, view, anchor: anchor || null, msg, value: value === undefined ? null : value });
  if (measure.errors > 0) add('B01', null, `${measure.errors} console error(s) while the page rendered`, measure.errors);
  if (measure.ownBlocks > 0 && measure.ownVisible === 0) add('B02', null, `the state "${measure.state}" shows none of its own blocks`, 0);
  for (const anchor of measure.wrongVisible || []) add('B02', anchor, `a block of another state is visible in the state "${measure.state}"`, null);
  if (measure.scrollWidth > measure.innerWidth) add('B03', null, `the page is wider than the window: ${measure.scrollWidth} px in ${measure.innerWidth} px`, measure.scrollWidth - measure.innerWidth);
  for (const anchor of new Set(measure.wide || [])) add('B03', anchor, 'the element is wider than its box or the window', null);
  for (const item of measure.small || []) add('B05', item.anchor, `the target is ${item.w} x ${item.h} px; the smallest allowed size is ${TARGET_MIN_PX} px`, `${item.w}x${item.h}`);
  if (measure.trap) add('B06', measure.trap, 'the Tab key stays on this element (keyboard trap)', null);
  return problems;
}

function axeFile() {
  return fs.existsSync(AXE_FILE) ? AXE_FILE : null;
}

/** Run axe-core in the page of a session: [{ rule, selector, impact, help }] or { notRun }. */
async function axe(session, options) {
  const file = (options && options.file) || axeFile();
  if (!file) return { notRun: 'axe file missing' };
  try {
    await session.evaluate(fs.readFileSync(file, 'utf8') + '\n;void 0');
    const text = await session.evaluate("axe.run(document, { resultTypes: ['violations'] }).then((r) => JSON.stringify(r.violations.flatMap((v) => v.nodes.map((n) => ({ rule: v.id, selector: n.target.join(' '), impact: v.impact, help: v.help })))))");
    return JSON.parse(text);
  } catch (err) {
    return { notRun: 'axe failed: ' + String(err.message).split('\n')[0].slice(0, 120) };
  }
}

function axeProblems(view, findings, baseline) {
  const known = new Set(baseline || []);
  return findings.filter((item) => !known.has(item.rule + '|' + item.selector))
    .map((item) => ({ rule: 'B04', view, anchor: item.selector, msg: `axe ${item.rule} (${item.impact || 'no impact'}): ${item.help}`, value: item.rule }));
}

function widthsFor(uiDir, options) {
  if (Array.isArray(options.widths) && options.widths.length) return options.widths;
  const map = readJson(path.join(uiDir, 'map.json')) || {};
  const kit = readJson(path.join(uiDir, 'kit', 'kit.json')) || {};
  const points = Array.isArray(kit.breakpoints) ? kit.breakpoints : Object.values(kit.breakpoints || {});
  const around = points.filter((n) => Number.isInteger(n)).flatMap((n) => [n - 1, n + 1]);
  const all = (Array.isArray(map.widths) && map.widths.length ? map.widths : [375, 1280]).concat(around);
  return Array.from(new Set(all)).sort((a, b) => a - b);
}

function themesFor(uiDir, options) {
  if (Array.isArray(options.themes) && options.themes.length) return options.themes;
  const map = readJson(path.join(uiDir, 'map.json')) || {};
  return Array.isArray(map.themes) && map.themes.length ? map.themes : ['light'];
}

function runtimeHash(uiDir) {
  const dir = path.join(uiDir, 'kit', 'runtime');
  const hash = crypto.createHash('sha256');
  let names = [];
  try {
    names = fs.readdirSync(dir).sort();
  } catch (err) {
    names = [];
  }
  for (const name of names) {
    try {
      hash.update(name + '\0').update(fs.readFileSync(path.join(dir, name))).update('\0');
    } catch (err) {
      hash.update(name + '\0?\0');
    }
  }
  return hash.digest('hex');
}

function cacheKey(uiDir, cell, width, theme, locale, runtime) {
  const uiHash = optional('./ui-hash');
  if (!uiHash || typeof uiHash.cellHash !== 'function') return null;
  try {
    const hash = uiHash.cellHash(uiDir, cell);
    if (!hash) return null;
    return crypto.createHash('sha256').update([hash, cell.id, width, theme, locale || '', RULE_SET, runtime, axeFile() ? 'axe' : 'no-axe'].join('\0')).digest('hex');
  } catch (err) {
    return null;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1) + '\n');
  fs.renameSync(tmp, file);
}

async function measureView(session, url, width, opts, after) {
  await session.open(url, width);
  const measure = JSON.parse(await session.evaluate(measureExpr(width)));
  measure.errors = session.errors();
  if (after) await after(measure);
  const walk = await tabWalk(session, measure.targets);
  measure.tabOrder = walk.order;
  measure.trap = walk.trap;
  const found = opts.axe === false ? { notRun: 'axe switched off' } : await axe(session);
  measure.axe = Array.isArray(found) ? found : null;
  measure.axeNotRun = Array.isArray(found) ? null : found.notRun;
  return measure;
}

function byRuleOf(problems) {
  const out = {};
  for (const item of problems) out[item.rule] = (out[item.rule] || 0) + 1;
  return out;
}

function cached(file, test) {
  const entry = file ? readJson(file) : null;
  return entry && entry.v === CACHE_VERSION && test(entry) ? entry : null;
}

/**
 * Browser checks for cells: { views, problems, notRun, measures, browser, ran, byRule }.
 * @remarks B12 skips email cells: the email subset (L14) has no script, so the browser shows the raw template and a bake has nothing to match.
 * No browser is never a pass: `views` is 0 and `notRun` names the reason.
 * `opts.scope` ('kit', 'flows', 'files') and `opts.files` choose the kit gallery files of B08; without a scope B08 reads `opts.kitFiles`.
 * `opts.bake(tree, options)` replaces `ui-render.bake` for B12 (tests only).
 */
async function probe(ctx, cells, opts) {
  const options = Object.assign({ cache: true }, opts);
  const uiDir = options.uiDir || uiDirOf(ctx);
  const out = { views: 0, problems: [], notRun: [], measures: {}, browser: null, ran: [], byRule: {} };
  const got = await acquire(ctx, options);
  if (got.notRun) {
    out.notRun.push('browser checks B01-B12: ' + got.notRun);
    return out;
  }
  out.browser = got.label;
  const cacheDir = ctx && ctx.feature && options.cache ? path.join(controlUiDir(ctx), 'cache') : null;
  const ran = new Set();
  const lines = new Set();
  const notRun = (rule, reason) => {
    const line = rules.notRunLine(rule, reason);
    if (!lines.has(line)) out.notRun.push(line);
    lines.add(line);
  };
  const widths = widthsFor(uiDir, options);
  const themes = themesFor(uiDir, options);
  const wide = Math.max(...widths);
  const narrow = Math.min(...widths);
  const mainTheme = themes.includes('light') ? 'light' : themes[0];
  const runtime = runtimeHash(uiDir);
  let data = null;
  let bakeDir = cacheDir ? path.join(cacheDir, 'bake') : null;
  let tempBake = null;
  const keyFile = (key) => (key && cacheDir ? path.join(cacheDir, key + '.json') : null);
  let session = null;
  const axeMissing = new Set();

  async function renderTwice(view, url, width, first) {
    if (!first.digest) return null;
    try {
      const second = await rules.secondDigest(openSession, got.cdp, url, width, measureExpr(width));
      return rules.judgeTwice(view, first.digest, second);
    } catch (err) {
      if (err.code === 'EUIBROWSER') throw err;
      notRun('B10', `${view}: ${rules.firstLine(err)}`);
      return null;
    }
  }

  async function bakeEqual(view, cell, width, key, first) {
    if (!first.ax) return null;
    let html;
    try {
      data = data || rules.bakeData(uiDir);
      html = rules.bakePage(uiDir, cell, data, options.bake);
    } catch (err) {
      return [{ rule: 'B12', view, anchor: null, msg: `bake failed: ${rules.firstLine(err)}`, value: null }];
    }
    try {
      if (!bakeDir) {
        tempBake = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'forge-bake-'));
        bakeDir = tempBake;
      }
      const file = path.join(bakeDir, (key || rules.sha(cell.id + '\0' + html)) + '.html');
      fs.mkdirSync(bakeDir, { recursive: true });
      fs.writeFileSync(file, html);
      await session.open(pathToFileURL(file).href, width);
      return rules.judgeBake(view, first.ax, await rules.axOf(session));
    } catch (err) {
      if (err.code === 'EUIBROWSER') throw err;
      notRun('B12', `${view}: ${rules.firstLine(err)}`);
      return null;
    }
  }

  async function plainView(cell, theme, width) {
    const view = `${cell.id}@${width}/${theme}`;
    const isWide = width === wide && theme === mainTheme;
    const key = cacheDir ? cacheKey(uiDir, cell, width, theme, '', runtime) : null;
    const file = keyFile(key);
    let entry = cached(file, (item) => item.measure && (!isWide || (Array.isArray(item.b10) && (Array.isArray(item.b12) || item.b12 === false))));
    if (!entry) {
      const url = cellUrl(uiDir, cell, Object.assign({}, options, { theme }));
      const first = {};
      const after = isWide ? async () => {
        try {
          first.digest = await rules.digest(session, measureExpr(width));
        } catch (err) {
          notRun('B10', `${view}: ${rules.firstLine(err)}`);
        }
        try {
          first.ax = await rules.axOf(session);
        } catch (err) {
          notRun('B12', `${view}: ${rules.firstLine(err)}`);
        }
      } : null;
      let measure;
      try {
        measure = await measureView(session, url, width, options, after);
      } catch (err) {
        if (err.code === 'EUIBROWSER') throw err;
        out.notRun.push(`${view}: ${String(err.message).split('\n')[0]}`);
        return;
      }
      entry = { v: CACHE_VERSION, view, measure };
      if (isWide) {
        entry.b10 = await renderTwice(view, url, width, first);
        entry.b12 = rules.kindOf(cell) === 'email' ? false : await bakeEqual(view, cell, width, key, first);
      }
      if (file && (!isWide || (entry.b10 && (entry.b12 || entry.b12 === false)))) writeJson(file, entry);
    }
    const measure = entry.measure;
    out.views += 1;
    out.measures[view] = measure;
    out.problems.push(...judge(view, measure));
    if (measure.axe) {
      ran.add('B04');
      out.problems.push(...axeProblems(view, measure.axe, options.axeBaseline));
    } else axeMissing.add(measure.axeNotRun || 'axe file missing');
    for (const rule of ['B10', 'B12']) {
      const found = entry[rule.toLowerCase()];
      if (!Array.isArray(found)) continue;
      ran.add(rule);
      out.problems.push(...found);
    }
  }

  async function longView(cell, width) {
    const view = `${cell.id}@${width}/light/pseudo`;
    const file = keyFile(cacheDir ? cacheKey(uiDir, cell, width, 'light', 'pseudo', runtime) : null);
    let entry = cached(file, (item) => Array.isArray(item.problems));
    if (!entry) {
      try {
        entry = { v: CACHE_VERSION, view, problems: await rules.checkLong(session, cellUrl(uiDir, cell, Object.assign({}, options, { theme: 'light', locale: 'pseudo' })), view, width) };
      } catch (err) {
        if (err.code === 'EUIBROWSER') throw err;
        notRun('B07', `${view}: ${rules.firstLine(err)}`);
        return;
      }
      if (file) writeJson(file, entry);
    }
    out.views += 1;
    ran.add('B07');
    out.problems.push(...entry.problems);
  }

  async function printView(cell) {
    const paper = rules.paperOf(readJson(path.join(uiDir, 'formats.json')));
    const view = `${cell.id}@${paper.px}/light`;
    const pdf = path.join(uiDir, 'review', 'print', shotName(cell.id, paper.px).replace(/\.png$/, '.pdf'));
    let result;
    try {
      result = await rules.checkPrint(session, cellUrl(uiDir, cell, Object.assign({}, options, { theme: 'light' })), view, paper, pdf);
    } catch (err) {
      if (err.code === 'EUIBROWSER') throw err;
      notRun('B09', `${view}: ${rules.firstLine(err)}`);
      return;
    }
    out.views += 1;
    ran.add('B09');
    out.problems.push(...result.problems);
    if (result.notRun) notRun('B09', result.notRun);
  }

  async function kitView(rel, theme, kit) {
    const file = keyFile(cacheDir ? rules.kitKey(uiDir, rel, wide, theme, CACHE_VERSION + RULE_SET) : null);
    let entry = cached(file, (item) => Array.isArray(item.problems));
    if (!entry) {
      try {
        const found = await rules.checkForced(session, pathToFileURL(path.join(uiDir, ...rel.split('/'))).href, rel, wide, theme, kit);
        entry = { v: CACHE_VERSION, view: `${rel}@${wide}/${theme}`, problems: found.problems, ran: found.ran };
      } catch (err) {
        if (err.code === 'EUIBROWSER') throw err;
        notRun('B08', err.code === 'EUICDP' ? rules.firstLine(err) : `${rel}@${wide}/${theme}: ${rules.firstLine(err)}`);
        return;
      }
      if (file) writeJson(file, entry);
    }
    out.views += 1;
    if (entry.ran) ran.add('B08');
    out.problems.push(...entry.problems);
  }

  try {
    session = await openSession(got.cdp);
    for (const raw of cells) {
      const cell = normCell(uiDir, raw);
      for (const theme of themes) for (const width of widths) await plainView(cell, theme, width);
      const kind = rules.kindOf(cell);
      if (['screen', 'email', 'system'].includes(kind) && cell.file) for (const width of Array.from(new Set([narrow, wide]))) await longView(cell, width);
      if (kind === 'print' && cell.file) await printView(cell);
    }
    const kitFiles = rules.kitFilesFor(uiDir, options);
    const kit = readJson(path.join(uiDir, 'kit', 'kit.json')) || {};
    for (const rel of kitFiles) for (const theme of themes) await kitView(rel, theme, kit);
  } catch (err) {
    out.notRun.push('browser checks stopped: ' + (err.reason || String(err.message).split('\n')[0]));
  } finally {
    if (session) await session.close();
    await got.release();
    if (tempBake) fs.rmSync(tempBake, { recursive: true, force: true });
  }
  for (const reason of axeMissing) out.notRun.push('B04 axe: ' + reason);
  const measured = Object.keys(out.measures).length > 0;
  out.ran = ['B01', 'B02', 'B03', 'B04', 'B05', 'B06', 'B07', 'B08', 'B09', 'B10', 'B12'].filter((rule) => (measured && ['B01', 'B02', 'B03', 'B05', 'B06'].includes(rule)) || ran.has(rule));
  out.byRule = byRuleOf(out.problems);
  return out;
}

/** Replay one flow of map.json with real clicks (B11): { ok, failedStep, reason }. `failedStep` counts from 1. */
async function replay(ctx, flow, opts) {
  const options = opts || {};
  const uiDir = options.uiDir || uiDirOf(ctx);
  const steps = (flow && flow.steps) || [];
  if (steps.length === 0) return { ok: true, failedStep: null, reason: '' };
  const got = await acquire(ctx, options);
  if (got.notRun) return { ok: false, failedStep: null, reason: 'not run: ' + got.notRun, notRun: got.notRun };
  let session = null;
  try {
    session = await openSession(got.cdp);
    const first = normCell(uiDir, steps[0].cell);
    if (flow.role && !first.role) first.role = flow.role;
    await session.open(cellUrl(uiDir, first, options), options.width || 1280);
    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index];
      const stop = (reason) => ({ ok: false, failedStep: index + 1, reason });
      const want = normCell(uiDir, step.cell);
      const here = JSON.parse(await session.evaluate(WHERE));
      if (here.screen !== want.screen || (want.state && here.state !== want.state)) {
        return stop(`the page is ${here.screen}/${here.state}, the step starts at ${want.screen}/${want.state || 'default'}`);
      }
      if (!step.action) continue;
      const clicked = await session.click(`[data-action="${step.action}"]`, Boolean(step.to) && !step.stay);
      if (!clicked) return stop(`no visible element with the action "${step.action}"`);
      if (!step.to) continue;
      const to = normCell(uiDir, step.to);
      const after = JSON.parse(await session.evaluate(WHERE));
      if (after.screen !== to.screen || (to.state && after.state !== to.state)) {
        return stop(`after "${step.action}" the page is ${after.screen}/${after.state}, the flow says ${to.screen}/${to.state || 'default'}`);
      }
    }
    if (session.errors() > 0) return { ok: false, failedStep: steps.length, reason: 'console errors during the flow' };
    return { ok: true, failedStep: null, reason: '' };
  } catch (err) {
    return { ok: false, failedStep: null, reason: 'not run: ' + (err.reason || String(err.message).split('\n')[0]), notRun: err.reason || err.message };
  } finally {
    if (session) await session.close();
    await got.release();
  }
}

/** Write a PNG of one view ({ url } or { cell, theme }, width, height, full) to `file`: { ok, file, bytes } or { ok: false, notRun }. */
async function shoot(ctx, view, file, opts) {
  const options = opts || {};
  const got = await acquire(ctx, options);
  if (got.notRun) return { ok: false, notRun: got.notRun };
  let session = null;
  try {
    session = await openSession(got.cdp);
    const uiDir = view.url ? null : options.uiDir || uiDirOf(ctx);
    const url = view.url || cellUrl(uiDir, normCell(uiDir, view.cell), Object.assign({}, options, { theme: view.theme }));
    await session.open(url, view.width || 1280, view.height || 900);
    const shot = await session.call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: view.full === true });
    const bytes = Buffer.from(shot.data, 'base64');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    return { ok: true, file, bytes: bytes.length };
  } catch (err) {
    return { ok: false, notRun: err.reason || String(err.message).split('\n')[0] };
  } finally {
    if (session) await session.close();
    await got.release();
  }
}

module.exports = {
  probe, replay, shoot, axe, judge, acquire, openSession, tabWalk, uiDirOf, controlUiDir, normCell, cellUrl, axeProblems,
  optional, readJson, writeJson, shotName, measureExpr, AXE_FILE, NOT_BUILT, TARGET_MIN_PX, CACHE_VERSION,
};
