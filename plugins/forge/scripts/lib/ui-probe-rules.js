'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const NAMES = {
  B07: 'pseudo-locale and long data',
  B08: 'forced states',
  B09: 'print to PDF',
  B10: 'render twice',
  B12: 'bake equals browser',
};
const PROPS = ['color', 'background-color', 'background-image', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
  'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width', 'outline-color', 'outline-style', 'outline-width', 'outline-offset',
  'box-shadow', 'text-decoration-line', 'opacity', 'transform', 'font-weight', 'cursor'];
const FORCED = { hover: ['hover'], focus: ['focus', 'focus-visible'], active: ['active'] };
const SHOWN_AS = { hover: ':hover', focus: ':focus-visible', active: ':active' };
const PAPER = { A4: { width: 8.27, height: 11.69, px: 718 }, Letter: { width: 8.5, height: 11, px: 739 } };
const SHIFT_MS = (36 * 60 + 7) * 60 * 1000;
const AX_PROPS = ['checked', 'disabled', 'required', 'expanded', 'level'];
const KIT_GALLERY = /^kit\/(components|additions)\/[^/]+\.html$/;

const SHOWN = "const shown = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';";

/** Page expression of B07: page width, anchors wider than their box, anchors with cut text. */
const longExpr = (width) => `(() => {
  const limit = ${Number(width) || 0} || window.innerWidth;
  ${SHOWN}
  const anchors = Array.from(document.querySelectorAll('[data-ui]')).filter(shown);
  const wide = anchors.filter((el) => {
    const box = el.getBoundingClientRect();
    return box.right > limit + 1 || (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX === 'visible');
  }).map((el) => el.getAttribute('data-ui'));
  const cut = anchors.filter((el) => {
    const style = getComputedStyle(el);
    return style.overflowX !== 'visible' && el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1 && style.textOverflow !== 'ellipsis' && !el.hasAttribute('title');
  }).map((el) => ({ anchor: el.getAttribute('data-ui'), text: el.scrollWidth, box: el.clientWidth }));
  return JSON.stringify({ scrollWidth: document.documentElement.scrollWidth, innerWidth: limit, wide: wide, cut: cut });
})()`;

/** Page expression of B09: the shown [data-bind] anchors, and in print media the overflow per anchor. */
const printExpr = (width) => `(() => {
  const limit = ${Number(width) || 0};
  ${SHOWN}
  const keyOf = (el) => el.getAttribute('data-ui') || el.getAttribute('data-bind');
  const shownKeys = Array.from(new Set(Array.from(document.querySelectorAll('[data-bind]')).filter(shown).map(keyOf)));
  const wide = [];
  Array.from(document.querySelectorAll('[data-ui]')).filter(shown).forEach((el) => {
    const box = el.getBoundingClientRect();
    const out = Math.round(box.right - limit);
    const over = el.clientWidth > 0 && getComputedStyle(el).overflowX === 'visible' ? el.scrollWidth - el.clientWidth : 0;
    const by = Math.max(out, over);
    if (by > 1) wide.push({ anchor: el.getAttribute('data-ui'), by: by });
  });
  return JSON.stringify({ scrollWidth: document.documentElement.scrollWidth, shown: shownKeys, wide: wide });
})()`;

/** Page expression of B08: mark the drawn and the real element of each state cell; return the pairs. */
const PAIRS = `(() => {
  const cells = Array.from(document.querySelectorAll('[data-kit]'));
  const byId = {};
  cells.forEach((cell) => { byId[cell.getAttribute('data-kit')] = cell; });
  const out = [];
  cells.forEach((cell) => {
    const id = cell.getAttribute('data-kit');
    const parts = id.split('.');
    const state = parts[parts.length - 1];
    if (parts.length < 3 || ['hover', 'focus', 'active'].indexOf(state) === -1) return;
    const item = { kit: id, name: parts[0], variant: parts.slice(1, -1).join('.'), state: state, n: out.length };
    out.push(item);
    const drawn = cell.querySelector('.kit-is-' + state);
    if (!drawn) { item.problem = 'the cell has no element with class kit-is-' + state; return; }
    const base = byId[item.name + '.' + item.variant + '.default'];
    if (!base) { item.problem = 'there is no cell ' + item.name + '.' + item.variant + '.default'; return; }
    const first = Array.from(drawn.classList).find((name) => name.indexOf('kit-') === 0 && name.indexOf('kit-is-') !== 0);
    const tag = drawn.tagName.toLowerCase();
    const real = Array.from(base.querySelectorAll(tag)).find((el) => !first || el.classList.contains(first));
    if (!real) { item.problem = 'the default cell has no <' + tag + (first ? ' class="' + first + '"' : '') + '>'; return; }
    drawn.setAttribute('data-forge-b08', 'd' + item.n);
    real.setAttribute('data-forge-b08-r' + item.n, '');
  });
  return JSON.stringify(out);
})()`;

const styleExpr = (selector) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  const style = getComputedStyle(el);
  return JSON.stringify(${JSON.stringify(PROPS)}.map((name) => style.getPropertyValue(name)));
})()`;

/** The script of the second load of B10: the clock moves by 36 h 7 min, Math.random gives 0.5, 0.25, 0.75, ... */
const SHIFT_SCRIPT = `(() => {
  const Real = Date;
  const shift = ${SHIFT_MS};
  function Shifted(...args) {
    if (!new.target) return new Real(Real.now() + shift).toString();
    return args.length ? new Real(...args) : new Real(Real.now() + shift);
  }
  Shifted.prototype = Real.prototype;
  Shifted.now = () => Real.now() + shift;
  Shifted.parse = Real.parse;
  Shifted.UTC = Real.UTC;
  window.Date = Shifted;
  let n = 0;
  Math.random = () => {
    n += 1;
    let value = 0;
    let part = 0.5;
    for (let i = n; i > 0; i = Math.floor(i / 2)) { if (i % 2) value += part; part /= 2; }
    return value;
  };
})();`;

const digestExpr = (measureExpr) => `document.fonts.ready.then(() => JSON.stringify({ html: document.body ? document.body.outerHTML : '', anchors: JSON.parse(${measureExpr}).anchors }))`;

function parsed(text, what) {
  const value = typeof text === 'string' ? JSON.parse(text) : null;
  if (!value || typeof value !== 'object') throw new Error(`the page gave no ${what}`);
  return value;
}

function problem(rule, view, anchor, msg, value) {
  return { rule, view, anchor: anchor || null, msg, value: value === undefined ? null : value };
}

function firstLine(err) {
  return String((err && (err.message || err.reason)) || err).split('\n')[0].slice(0, 160);
}

function notRunLine(rule, reason) {
  return `${rule} ${NAMES[rule]}: not run: ${reason}`;
}

function sha(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function kindOf(cell) {
  if (cell.kind) return cell.kind;
  const dir = String(cell.file || '').split('/')[0];
  return { screens: 'screen', emails: 'email', print: 'print', system: 'system' }[dir] || 'kit';
}

// #region B07

/** Pure rule B07 for one measured view. */
function judgeLong(view, m) {
  const out = [];
  if (m.scrollWidth > m.innerWidth + 1) out.push(problem('B07', view, null, `the page is wider than the window: ${m.scrollWidth} px in ${m.innerWidth} px`, m.scrollWidth - m.innerWidth));
  for (const anchor of new Set(m.wide || [])) out.push(problem('B07', view, anchor, 'the element is wider than its box or the window'));
  const cut = new Set();
  for (const item of (m.cut || []).filter((entry) => !cut.has(entry.anchor) && cut.add(entry.anchor))) out.push(problem('B07', view, item.anchor, `the text is cut (${item.text} px of text in a ${item.box} px box, no ellipsis, no title)`, item.text - item.box));
  return out;
}

async function checkLong(session, url, view, width) {
  await session.open(url, width);
  return judgeLong(view, parsed(await session.evaluate(longExpr(width)), 'measure'));
}

// #endregion

// #region B08

function skipped(kit, item) {
  const na = (((kit || {}).components || {})[item.name] || {}).na;
  if (Array.isArray(na)) return na.includes(item.state) || na.includes(item.variant + '.' + item.state);
  return Boolean(na && (na[item.state] !== undefined || na[item.variant + '.' + item.state] !== undefined));
}

function cutValue(text) {
  const value = String(text);
  return value.length > 40 ? value.slice(0, 37) + '...' : value;
}

/** Pure rule B08 for one pair: drawn, unforced real and forced real computed values in the order of PROPS. */
function judgeForced(view, state, drawn, plain, forced) {
  const differ = PROPS.map((name, i) => ({ name, real: forced[i], drawn: drawn[i] })).filter((item) => item.real !== item.drawn);
  const out = [];
  if (differ.length > 0) {
    const shown = differ.slice(0, 2).map((item) => `${item.name} ${cutValue(item.real)} / ${cutValue(item.drawn)}`).join('; ');
    out.push(problem('B08', view, null, `the real ${SHOWN_AS[state]} differs from the drawn state in ${differ.length} of ${PROPS.length} properties: ${shown}`, differ.length));
  }
  if (PROPS.every((name, i) => plain[i] === forced[i])) out.push(problem('B08', view, null, `${SHOWN_AS[state]} changes none of the ${PROPS.length} properties`, 0));
  return out;
}

/** B08 on one kit file in one theme: { problems, ran } or throws an error with code EUICDP. */
async function checkForced(session, url, rel, width, theme, kit) {
  await session.open(url, width);
  if (theme !== 'light') await session.evaluate(`document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)})`);
  const pairs = parsed(await session.evaluate(PAIRS), 'list of state cells');
  const out = [];
  let ran = false;
  for (const item of pairs) {
    if (skipped(kit, item)) continue;
    const view = `${rel}#${item.kit}@${width}/${theme}`;
    ran = true;
    if (item.problem) {
      out.push(problem('B08', view, null, item.problem));
      continue;
    }
    const real = `[data-forge-b08-r${item.n}]`;
    const drawn = parsed(await session.evaluate(styleExpr(`[data-forge-b08="d${item.n}"]`)), 'style');
    const plain = parsed(await session.evaluate(styleExpr(real)), 'style');
    let nodeId;
    try {
      const doc = await session.call('DOM.getDocument', { depth: 0 });
      nodeId = (await session.call('DOM.querySelector', { nodeId: doc.root.nodeId, selector: real })).nodeId;
      await session.call('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: FORCED[item.state] });
    } catch (err) {
      throw Object.assign(new Error(firstLine(err)), { code: 'EUICDP' });
    }
    const forced = parsed(await session.evaluate(styleExpr(real)), 'style');
    await session.call('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] }).catch(() => {});
    out.push(...judgeForced(view, item.state, drawn, plain, forced));
  }
  return { problems: out, ran };
}

/** Kit gallery files that B08 reads: --kit all, --flows the additions, --files the listed ones. */
function kitFilesFor(uiDir, options) {
  const list = (dir) => {
    try {
      return fs.readdirSync(path.join(uiDir, 'kit', dir)).filter((name) => name.endsWith('.html')).sort().map((name) => `kit/${dir}/${name}`);
    } catch (err) {
      return [];
    }
  };
  if (options.scope === 'kit') return list('components').concat(list('additions'));
  if (options.scope === 'flows') return list('additions');
  const given = options.scope === 'files' ? options.files : options.kitFiles;
  return (Array.isArray(given) ? given : []).map((file) => String(file).replace(/\\/g, '/')).filter((rel) => KIT_GALLERY.test(rel) && fs.existsSync(path.join(uiDir, ...rel.split('/'))));
}

function kitKey(uiDir, rel, width, theme, extra) {
  const read = (file) => {
    try {
      return fs.readFileSync(path.join(uiDir, ...file.split('/')));
    } catch (err) {
      return Buffer.alloc(0);
    }
  };
  const hash = crypto.createHash('sha256');
  for (const file of [rel, 'kit/kit.css', 'kit/tokens.css', 'kit/kit.json']) hash.update(file + '\0').update(read(file)).update('\0');
  return hash.update([width, theme, extra].join('\0')).digest('hex');
}

// #endregion

// #region B09

function paperOf(formats) {
  const name = formats && formats.paper === 'Letter' ? 'Letter' : 'A4';
  return Object.assign({ name }, PAPER[name]);
}

function pageCount(bytes) {
  return (bytes.toString('latin1').match(/\/Type\s*\/Page(?!s)/g) || []).length;
}

/** Pure rule B09 from the screen keys, the print measure and the PDF bytes. */
function judgePrint(view, width, screenKeys, m, bytes) {
  const out = [];
  if (m.scrollWidth > width + 1) out.push(problem('B09', view, null, `the page is wider than the printed page: ${m.scrollWidth} px in ${width} px`, m.scrollWidth - width));
  const widest = new Map();
  for (const item of m.wide || []) if (!widest.has(item.anchor) || item.by > widest.get(item.anchor)) widest.set(item.anchor, item.by);
  for (const [anchor, by] of widest) out.push(problem('B09', view, anchor, `wider than the printed page by ${by} px`, by));
  const printed = new Set(m.shown || []);
  for (const key of screenKeys) if (!printed.has(key)) out.push(problem('B09', view, key, 'is hidden in print'));
  if (bytes) {
    if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') out.push(problem('B09', view, null, 'the PDF is not valid (it does not start with %PDF-)'));
    else if (pageCount(bytes) < 1) out.push(problem('B09', view, null, 'the PDF has no page'));
  }
  return out;
}

/** B09 for one print cell: { problems, notRun, file }. */
async function checkPrint(session, url, view, paper, pdfFile) {
  const width = paper.px;
  await session.open(url, width);
  const screen = parsed(await session.evaluate(printExpr(width)), 'measure');
  try {
    await session.call('Emulation.setEmulatedMedia', { media: 'print' });
    const m = parsed(await session.evaluate(printExpr(width)), 'print measure');
    let bytes = null;
    let notRun = null;
    try {
      const pdf = await session.call('Page.printToPDF', { printBackground: true, preferCSSPageSize: true, paperWidth: paper.width, paperHeight: paper.height });
      bytes = Buffer.from(pdf.data || '', 'base64');
      fs.mkdirSync(path.dirname(pdfFile), { recursive: true });
      fs.writeFileSync(pdfFile, bytes);
    } catch (err) {
      notRun = firstLine(err);
    }
    return { problems: judgePrint(view, width, screen.shown, m, bytes), notRun, file: bytes ? pdfFile : null };
  } finally {
    await session.call('Emulation.setEmulatedMedia', { media: '' }).catch(() => {});
  }
}

// #endregion

// #region B10

function around(text, at) {
  return '…' + text.slice(Math.max(0, at - 20), at + 20).replace(/\s+/g, ' ') + '…';
}

/** Pure rule B10: two digests { html, anchors } of one view. */
function judgeTwice(view, first, second) {
  if (sha(first.html) !== sha(second.html)) {
    let at = 0;
    while (at < first.html.length && first.html[at] === second.html[at]) at += 1;
    return [problem('B10', view, null, `the second render differs: body at offset ${at} "${around(first.html, at)}" / "${around(second.html, at)}"`, at)];
  }
  const names = Array.from(new Set(Object.keys(first.anchors || {}).concat(Object.keys(second.anchors || {}))));
  for (const name of names) {
    const a = (first.anchors || {})[name];
    const b = (second.anchors || {})[name];
    const place = (box) => (box ? `${box.x},${box.y}` : '(missing)');
    if (!a || !b || a.x !== b.x || a.y !== b.y || a.w !== b.w || a.h !== b.h) {
      const moved = a && b && (a.x !== b.x || a.y !== b.y);
      return [problem('B10', view, name, moved || !a || !b ? `moved: ${place(a)} / ${place(b)}` : `changed size: ${a.w}x${a.h} / ${b.w}x${b.h}`)];
    }
  }
  return [];
}

async function digest(session, measureExpr) {
  const value = parsed(await session.evaluate(digestExpr(measureExpr)), 'digest');
  if (typeof value.html !== 'string') throw new Error('the page gave no digest');
  return value;
}

/** The second load of B10 in a new page target with the moved clock. */
async function secondDigest(openSession, cdp, url, width, measureExpr) {
  const session = await openSession(cdp);
  try {
    await session.call('Page.addScriptToEvaluateOnNewDocument', { source: SHIFT_SCRIPT });
    await session.open(url, width);
    return await digest(session, measureExpr);
  } finally {
    await session.close();
  }
}

// #endregion

// #region B12

function axLine(node, depth) {
  const props = {};
  for (const item of node.properties || []) props[item.name] = item.value ? item.value.value : undefined;
  const parts = [String(depth), (node.role && node.role.value) || '', JSON.stringify(String((node.name && node.name.value) || ''))];
  const value = node.value ? node.value.value : undefined;
  if (value !== undefined && value !== null && value !== '') parts.push('value=' + value);
  for (const name of AX_PROPS) if (props[name] !== undefined && props[name] !== null && props[name] !== '') parts.push(name + '=' + props[name]);
  return parts.join(' ');
}

/** Lines of an accessibility tree: nodes not ignored, in tree order, depth counted over shown nodes. Inline text boxes are layout, not content. */
function axLines(nodes) {
  const list = Array.isArray(nodes) ? nodes : [];
  const byId = new Map(list.map((node) => [node.nodeId, node]));
  const roots = list.filter((node) => !node.parentId || !byId.has(node.parentId));
  const out = [];
  const seen = new Set();
  const walk = (node, depth) => {
    if (seen.has(node.nodeId)) return;
    seen.add(node.nodeId);
    const role = node.role && node.role.value;
    const shown = !node.ignored && role !== 'InlineTextBox';
    if (shown) out.push(axLine(node, depth));
    for (const id of node.childIds || []) if (byId.has(id)) walk(byId.get(id), shown ? depth + 1 : depth);
  };
  roots.forEach((node) => walk(node, 0));
  return out;
}

function lcsLength(a, b) {
  let prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i += 1) {
    const row = new Array(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j += 1) row[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], row[j - 1]);
    prev = row;
  }
  return prev[b.length];
}

/** Pure rule B12: the browser lines and the bake lines of one view. */
function judgeBake(view, browser, baked) {
  if (browser.length === baked.length && browser.every((line, i) => line === baked[i])) return [];
  let at = 0;
  while (at < browser.length && browser[at] === baked[at]) at += 1;
  const differ = Math.max(browser.length, baked.length) - lcsLength(browser, baked);
  return [problem('B12', view, null, `bake differs from the browser in ${differ} of ${browser.length} lines; first at line ${at + 1}: ${browser[at] === undefined ? '(missing)' : browser[at]} / ${baked[at] === undefined ? '(missing)' : baked[at]}`, differ)];
}

async function axOf(session) {
  const tree = await session.call('Accessibility.getFullAXTree', {});
  return axLines(tree.nodes);
}

/** The data a bake needs: { map, mock, copy, formats }. */
function bakeData(uiDir) {
  const read = (name) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(uiDir, name), 'utf8'));
    } catch (err) {
      return null;
    }
  };
  let mock = {};
  try {
    mock = require('./ui-lint').loadMock(uiDir).mock;
  } catch (err) {
    mock = {};
  }
  return { map: read('map.json') || {}, mock, copy: read('copy.json') || {}, formats: read('formats.json') || {} };
}

function firstRole(map) {
  const role = ((map && map.roles) || [])[0];
  return role && typeof role === 'object' ? role.id || '' : role || '';
}

/** The static page of one cell as the browser gets it: shell.js dropped, a base link to the source folder added. */
function bakePage(uiDir, cell, data, bakeFn) {
  const file = path.join(uiDir, ...String(cell.file).split('/'));
  const tree = require('./ui-scan').scan(fs.readFileSync(file, 'utf8'), cell.file).root;
  const options = {
    map: data.map, mock: data.mock, copy: data.copy, formats: data.formats,
    cell: { screen: cell.screen, state: cell.state || 'default', role: cell.role || firstRole(data.map), record: cell.record || '', theme: 'light', locale: '' },
  };
  const html = (bakeFn || require('./ui-render').bake)(tree, options);
  const base = pathToFileURL(path.dirname(file) + path.sep).href;
  return html.replace(/<script\b[^>]*\bsrc="[^"]*kit\/runtime\/shell\.js"[^>]*><\/script>\n?/g, '')
    .replace(/<head(\s[^>]*)?>/, (whole) => `${whole}<base href="${base}">`);
}

// #endregion

module.exports = {
  NAMES, PROPS, PAPER, SHIFT_MS, SHIFT_SCRIPT,
  notRunLine, firstLine, kindOf, sha,
  judgeLong, checkLong, longExpr,
  judgeForced, checkForced, kitFilesFor, kitKey,
  paperOf, pageCount, judgePrint, checkPrint,
  judgeTwice, digest, secondDigest,
  axLines, judgeBake, axOf, bakeData, bakePage,
};
