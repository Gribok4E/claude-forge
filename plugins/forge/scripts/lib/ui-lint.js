'use strict';
const fs = require('node:fs');
const path = require('node:path');
const uiScan = require('./ui-scan');
const uiMap = require('./ui-map');
const uiHash = require('./ui-hash');
const uiTokens = require('./ui-tokens');
const uiRender = require('./ui-render');

const RULES = {
  L01: 'HTML is inside the subset (doctype, double quotes, closed tags)',
  L02: 'no <style>, style=, on*= and no inline or unknown script',
  L03: 'only classes of the kit',
  L04: 'kit CSS uses only var(--*) tokens for colours and sizes',
  L05: 'the token files are valid',
  L06: 'states of the map and states in the file are the same',
  L07: 'a state block shows something of its own',
  L08: 'links and flow steps lead to a cell; every screen is reached; no dead end',
  L09: 'every mapped element and every AC of a screen has an anchor',
  L10: 'one text key has one text',
  L11: 'a counted text has every plural form of the language',
  L12: 'accessibility in source (lang, title, one h1, labels, alt, names)',
  L13: 'the kit gallery has a cell per component, variant and state',
  L14: 'an email keeps to the email subset and has a text twin',
  L15: 'looks differ on 3 of 5 axes',
  L16: 'one primary action per view',
  L17: 'no accessible name twice in one view',
  L18: 'region order equals the page template',
  L19: 'one action has one label everywhere',
  L20: 'every control and text has an anchor',
  L21: 'no stray file in the UI folder',
  L22: 'visible actions per role and status equal the rules table',
  L23: 'mock data keeps the mock rules',
  L24: 'no typed date or amount',
  L25: 'no data-kit-pending is left',
  L26: 'no approved kit file changed',
  L27: 'a kit addition has a gallery cell and a request line',
  L28: 'taste rules with a machine form hold',
  L29: 'stored asserts hold',
  L30: 'motion only from motion tokens and with a reduced-motion rule',
  L31: 'icons only from kit/icons/',
  L32: 'fonts only with a licence file',
  L33: 'no outside address in any file',
  L34: 'the runtime copy is a released version',
  M01: 'every (AC, surface) pair has a cell of that kind',
  M02: 'an AC with UI words names a surface',
  M03: 'every domain term is in the map or in noUi',
  M04: 'trait states are complete; n/a needs an answered judgement call',
  M05: 'the rules table is complete (role x status x action)',
  M06: 'the BR table is complete',
  M07: 'every role has an entry and reaches its screens',
  M08: 'every flow step cell exists',
  M09: 'every AC with a data effect has an appOnly assert',
  M10: 'one cell per record status on detail and edit screens',
  M11: 'no open judgement call',
  M12: 'every kit need is in the kit or in requests.json',
  P01: 'no colour literal in changed product UI files',
  P02: 'no size literal in changed product UI files',
  P03: 'only classes of the approved kit in changed product UI files',
};
const SCREEN_DIRS = ['screens', 'emails', 'print', 'system'];
const CONTROLS = ['a', 'button', 'input', 'select', 'textarea'];
const HEADINGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'];
const REGIONS = ['header', 'nav', 'main', 'aside', 'footer'];
const OWN_TEXT_STATES = ['empty', 'no-results', 'load-error', 'not-found', 'validation-error', 'submit-failed', 'upload-failed', 'conflict', 'offline', 'session-expired', 'no-permission'];
const DATA_STATES = ['many', 'long'];
const EMAIL_TAGS = ['html', 'head', 'body', 'title', 'meta', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'p', 'a', 'h1', 'h2', 'h3', 'img', 'span', 'strong', 'em', 'br', 'hr', 'ul', 'ol', 'li', 'div', 'link'];
const SCRIPT_OK = [/^\.\.\/mock\/[a-z0-9-]+\.js$/, /^\.\.\/kit\/runtime\/(shell|render|pin|data)\.js$/, /^(\.\.\/)?runtime\/(shell|render|pin|data)\.js$/];
const MOCK_LINE = /^window\.__forgeMock = window\.__forgeMock \|\| \{\}; window\.__forgeMock\.([a-z][a-z0-9_]*) = \{$/;
const EFFECT_WORDS = /\b(creates?|saves?|saved|deletes?|deleted|updates?|updated|sends?|sent|stores?|stored|removes?|removed|adds?|added|changes?|changed|imports?|approves?|approved|rejects?|cancels?|cancelled)\b/i;
const UI_WORDS = /\b(screen|page|button|click|form|dialog|menu|field|list|table|shows?|sees?|displays?|e-?mail|print|pdf|export|download)\b/i;
const SURFACE_KINDS = { web: ['screen', 'system'], email: ['email'], print: ['print'], export: ['export'] };
const KNOWN_FILES = /^(brief\.md|formats\.json|map\.json|product\.json|screens\.md|flows\.md|copy\.json|cells\.json|deviations\.json|kit\/(kit\.json|requests\.json|tokens\.css|kit\.css|index\.html|looks\/axes\.json))$/;
const KNOWN_DIRS = /^(screens|emails|print|system)\/SC-\d{3}[a-z0-9-]*\.(html|txt)$|^mock\/[a-z0-9-]+\.js$|^kit\/(tokens|looks)\/[a-z0-9-]+\.tokens\.json$|^kit\/(components|additions)\/[a-z0-9-]+\.(css|html)$|^kit\/(patterns|templates)\/[a-z0-9-]+\.html$|^kit\/icons\/[a-z0-9-]+\.svg$|^kit\/fonts\/|^kit\/runtime\/(shell\.js|shell\.css|pin\.js|render\.js|data\.js)$|^handoff\/(e2e|authz|kit-needs|trace)\.md$|^handoff\/seed\.json$|^review\//;

function words(value) {
  return String(value || '').split(/\s+/).filter(Boolean);
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  } catch (err) {
    return null;
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readText(file));
  } catch (err) {
    return fallback;
  }
}

function abs(env, rel) {
  return path.join(env.uiDir, ...rel.split('/'));
}

/** Parse one mock file: line 1 is fixed, then one JSON set per line. Throws EUIMOCK. */
function parseMock(text) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r\n?|\n/).filter((line) => line.trim() !== '');
  const head = MOCK_LINE.exec(lines[0] || '');
  const fault = (message) => Object.assign(new Error(message), { code: 'EUIMOCK' });
  if (!head) throw fault('line 1 must be: window.__forgeMock = window.__forgeMock || {}; window.__forgeMock.<object> = {');
  const body = lines.slice(1).join('\n').replace(/\}\s*;\s*$/, '');
  if (body === lines.slice(1).join('\n')) throw fault('the last line must end with "};"');
  try {
    return { object: head[1], sets: JSON.parse('{' + body + '}') };
  } catch (err) {
    throw fault('the sets are not JSON: ' + err.message);
  }
}

/** All mock sets of a UI folder: { mock: { object: { set: [records] } }, problems: [{ file, msg }] }. */
function loadMock(uiDir) {
  const mock = {};
  const problems = [];
  for (const rel of uiHash.listFiles(uiDir, 'mock', []).filter((name) => name.endsWith('.js')).sort()) {
    try {
      const parsed = parseMock(fs.readFileSync(path.join(uiDir, ...rel.split('/')), 'utf8'));
      mock[parsed.object] = parsed.sets;
    } catch (err) {
      problems.push({ file: rel, msg: err.message });
    }
  }
  return { mock, problems };
}

function kitClassesOf(env) {
  const classes = new Set();
  for (const rel of env.kitCss) {
    const css = (readText(abs(env, rel)) || '').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const rule of css.split('}')) for (const m of rule.split('{')[0].matchAll(/\.([a-zA-Z][\w-]*)/g)) classes.add(m[1]);
  }
  return classes;
}

/** The classes of the approved kit of a UI folder: kit/kit.css, kit/components/*.css and kit/additions/*.css. */
function kitClassesIn(uiDir) {
  const kitCss = ['kit/kit.css'].concat(uiHash.listFiles(uiDir, 'kit', []).filter((rel) => /^kit\/(components|additions)\/.+\.css$/.test(rel)).sort());
  return kitClassesOf({ uiDir, kitCss });
}

function makeEnv(ctx) {
  const p = uiMap.paths(ctx);
  const env = { ctx, p, uiDir: p.uiDir, map: null, mapProblems: [], cache: new Map() };
  try {
    env.map = uiMap.load(p.uiDir);
  } catch (err) {
    if (err.code !== 'EUIMAP') throw err;
    env.mapProblems = err.problems;
  }
  env.all = uiHash.listFiles(p.uiDir, '', []).filter((rel) => !rel.startsWith('review/')).sort();
  env.screenFiles = env.all.filter((rel) => SCREEN_DIRS.includes(rel.split('/')[0]) && rel.endsWith('.html'));
  env.kitHtml = env.all.filter((rel) => /^kit\/(components|additions|patterns|templates)\/.+\.html$/.test(rel));
  env.kitCss = env.all.filter((rel) => /^kit\/(components|additions)\/.+\.css$/.test(rel));
  env.kit = readJson(abs(env, 'kit/kit.json'), {}) || {};
  env.formats = readJson(abs(env, 'formats.json'), {}) || {};
  env.kitClasses = kitClassesOf(env);
  env.mockLoad = loadMock(p.uiDir);
  env.screens = new Map((env.map ? env.map.screens : []).map((screen) => [uiMap.fileOf(screen), screen]));
  return env;
}

function doc(env, rel) {
  if (env.cache.has(rel)) return env.cache.get(rel);
  const text = readText(abs(env, rel));
  const parsed = uiScan.scan(text === null ? '' : text, rel);
  const info = { rel, text, missing: text === null, root: parsed.root, errors: parsed.errors, all: uiScan.elements(parsed.root), screen: env.screens.get(rel) || null };
  env.cache.set(rel, info);
  return info;
}

function chain(node) {
  const out = [];
  for (let current = node; current && current.tag !== '#root'; current = current.parent) if (current.tag) out.push(current);
  return out;
}

function shownIn(node, state, role, status) {
  return chain(node).every((item) => {
    const attrs = {};
    for (const key of ['data-when', 'data-roles']) if (key in item.attrs) attrs[key] = item.attrs[key];
    if (status && 'data-if' in item.attrs) attrs['data-if'] = item.attrs['data-if'];
    return uiRender.visible({ attrs }, { state, role: role || '', record: status || '' }, null, status ? { status } : null);
  });
}

function statesFor(info) {
  return info.screen ? uiMap.statesOf(info.screen) : ['default'];
}

function rolesFor(info) {
  return info.screen && info.screen.roles.length ? info.screen.roles : [null];
}

function nameOf(node) {
  return node.attrs['aria-label'] || uiScan.textOf(node);
}

function targetOf(env, fromRel, target) {
  const [file, query] = String(target).split('?');
  const rel = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), file));
  return { rel, screen: env.screens.get(rel) || null, state: new URLSearchParams(query || '').get('state') || 'default' };
}

function linksOf(info) {
  const out = [];
  for (const node of info.all) {
    if (node.tag === 'link') continue;
    for (const attr of ['href', 'data-next']) {
      if (attr in node.attrs && !/^([a-z]+:|#.)/.test(node.attrs[attr])) out.push({ node, attr, target: node.attrs[attr] });
    }
  }
  return out;
}

function hit(file, line, msg, cell) {
  return { file, line: line || 0, cell: cell || null, msg };
}

const CHECKS = {};

CHECKS.L01 = (env, scope) => scope.screens.concat(scope.kitHtml).flatMap((rel) => doc(env, rel).errors.map((text) => {
  const m = /^(.*?):(\d+) (.*)$/.exec(text);
  return hit(rel, m ? Number(m[2]) : 0, m ? m[3] : text);
}));

CHECKS.L02 = (env, scope) => scope.screens.concat(scope.kitHtml).flatMap((rel) => doc(env, rel).all.flatMap((node) => {
  const out = [];
  if (node.tag === 'style') out.push(hit(rel, node.line, '<style> is not allowed'));
  if ('style' in node.attrs) out.push(hit(rel, node.line, 'style attribute is not allowed'));
  for (const name of Object.keys(node.attrs)) if (/^on[a-z]+$/.test(name)) out.push(hit(rel, node.line, 'attribute "' + name + '" is not allowed'));
  if (node.tag === 'script' && !node.attrs.src) out.push(hit(rel, node.line, 'inline <script> is not allowed'));
  else if (node.tag === 'script' && !SCRIPT_OK.some((pattern) => pattern.test(node.attrs.src))) out.push(hit(rel, node.line, 'script "' + node.attrs.src + '" is not a mock or runtime file'));
  return out;
}));

CHECKS.L03 = (env, scope) => scope.screens.concat(scope.kitHtml).flatMap((rel) => doc(env, rel).all.flatMap((node) => words(node.attrs.class)
  .filter((name) => !env.kitClasses.has(name)).map((name) => hit(rel, node.line, 'class "' + name + '" is not in the kit'))));

CHECKS.L04 = (env, scope) => scope.kitCss.flatMap((rel) => {
  const out = [];
  (readText(abs(env, rel)) || '').replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).split(/\r?\n/).forEach((line, at) => {
    if (/^\s*@/.test(line) || !line.includes(':')) return;
    const value = line.slice(line.indexOf(':')).replace(/var\([^()]*\)/g, '');
    if (/#[0-9a-fA-F]{3,8}\b|\b(rgb|rgba|hsl|hsla|oklch|oklab)\(/.test(value)) out.push(hit(rel, at + 1, 'colour literal in the kit CSS (use a token)'));
    if (/(^|[\s:(,-])\d*\.?\d+(px|rem|em)\b/.test(value)) out.push(hit(rel, at + 1, 'size literal in the kit CSS (use a token)'));
  });
  return out;
});

CHECKS.L05 = (env) => uiTokens.build(env.uiDir).errors.map((text) => hit('kit/tokens', 0, text));

CHECKS.L06 = (env, scope) => scope.screens.flatMap((rel) => {
  const info = doc(env, rel);
  if (!info.screen) return [];
  const states = statesFor(info);
  const used = new Set();
  const out = [];
  for (const node of info.all) {
    for (const state of words(node.attrs['data-when'])) {
      used.add(state);
      if (!states.includes(state)) out.push(hit(rel, node.line, 'state "' + state + '" is not a state of ' + info.screen.id + ' in the map'));
    }
  }
  for (const state of states) if (state !== 'default' && !used.has(state)) out.push(hit(rel, 0, 'state "' + state + '" is in the map but no element shows it', info.screen.id + '?state=' + state));
  return out;
});

CHECKS.L07 = (env, scope) => scope.screens.flatMap((rel) => {
  const info = doc(env, rel);
  if (!info.screen) return [];
  const out = [];
  for (const state of statesFor(info).filter((name) => name !== 'default')) {
    const own = info.all.filter((node) => chain(node).some((item) => words(item.attrs['data-when']).includes(state) && !words(item.attrs['data-when']).includes('default')));
    const named = info.all.some((node) => words(node.attrs['data-when']).includes(state));
    if (!named) continue;
    const sets = (info.screen.object && env.mockLoad.mock[info.screen.object]) || {};
    if (DATA_STATES.includes(state) && Array.isArray(sets[state]) && sets[state].length && JSON.stringify(sets[state]) !== JSON.stringify(sets.default)) continue;
    if (own.length === 0) out.push(hit(rel, 0, 'state "' + state + '" shows nothing of its own', info.screen.id + '?state=' + state));
    else if (OWN_TEXT_STATES.includes(state) && !own.some((node) => 'data-copy' in node.attrs && uiScan.textOf(node))) {
      out.push(hit(rel, own[0].line, 'state "' + state + '" has no text of its own that says what happened', info.screen.id + '?state=' + state));
    }
  }
  return out;
});

function edgesOf(env) {
  const edges = new Map();
  const add = (from, to) => edges.set(from, (edges.get(from) || new Set()).add(to));
  for (const rel of env.screenFiles) {
    const info = doc(env, rel);
    if (!info.screen) continue;
    for (const link of linksOf(info)) {
      const target = targetOf(env, rel, link.target);
      if (target.screen) add(info.screen.id, target.screen.id);
    }
  }
  for (const flow of env.map.flows) {
    for (const step of flow.steps) if (step.to) add(uiMap.parseCell(step.cell).screen, uiMap.parseCell(step.to).screen);
  }
  return edges;
}

CHECKS.L08 = (env, scope) => {
  const out = [];
  if (!env.map) return out;
  for (const rel of scope.screens) {
    const info = doc(env, rel);
    for (const link of linksOf(info)) {
      const target = targetOf(env, rel, link.target);
      if (link.target === '' || link.target === '#') out.push(hit(rel, link.node.line, link.attr + ' is empty'));
      else if (!target.screen || !fs.existsSync(abs(env, target.rel))) out.push(hit(rel, link.node.line, link.attr + ' points to "' + link.target.split('?')[0] + '", which is not a screen of the map'));
      else if (!uiMap.statesOf(target.screen).includes(target.state)) out.push(hit(rel, link.node.line, link.attr + ' uses state "' + target.state + '", which ' + target.screen.id + ' does not have'));
    }
  }
  for (const flow of env.map.flows) {
    flow.steps.forEach((step, at) => {
      const cell = uiMap.findCell(env.map, step.cell, flow.role);
      if (!cell || !step.action || !scope.screens.includes(cell.file)) return;
      const offered = doc(env, cell.file).all.some((node) => node.attrs['data-action'] === step.action && shownIn(node, cell.state, cell.role, cell.record));
      if (!offered) out.push(hit(cell.file, 0, flow.id + ' step ' + (at + 1) + ': no visible element offers the action "' + step.action + '"', cell.id));
    });
  }
  if (!scope.all) return out;
  const edges = edgesOf(env);
  for (const role of env.map.roles) {
    const reached = new Set();
    const queue = [role.start].concat(env.map.entries.filter((entry) => entry.role === role.id).map((entry) => entry.to)).filter(Boolean);
    while (queue.length) {
      const id = queue.shift();
      if (reached.has(id)) continue;
      reached.add(id);
      for (const next of edges.get(id) || []) queue.push(next);
    }
    for (const screen of env.map.screens) {
      if (screen.kind === 'screen' && screen.roles.includes(role.id) && !reached.has(screen.id)) out.push(hit(uiMap.fileOf(screen), 0, screen.id + ' cannot be reached by role ' + role.id + ' from its start or entries'));
    }
  }
  for (const screen of env.map.screens) {
    if (screen.kind === 'screen' && !(edges.get(screen.id) || new Set()).size) out.push(hit(uiMap.fileOf(screen), 0, screen.id + ' has no way out (dead end)'));
  }
  return out;
};

CHECKS.L09 = (env, scope) => scope.screens.flatMap((rel) => {
  const info = doc(env, rel);
  if (!info.screen || !env.map) return [];
  const rows = env.map.elements[info.screen.id] || [];
  const anchors = new Set(uiScan.anchors(info.root).map((item) => item.ui));
  const out = rows.filter((row) => !anchors.has(row.ui)).map((row) => hit(rel, 0, 'the map lists the element "' + row.ui + '" but the file has no data-ui="' + row.ui + '"'));
  for (const ac of info.screen.ac) {
    if (!rows.some((row) => (row.ac || []).includes(ac) && anchors.has(row.ui))) out.push(hit(rel, 0, ac + ' has no element on ' + info.screen.id));
  }
  return out;
});

function crossText(env, scope, attr, label) {
  const first = new Map();
  const out = [];
  for (const rel of env.screenFiles) {
    for (const node of doc(env, rel).all) {
      if (!(attr in node.attrs) || 'data-bind' in node.attrs) continue;
      const text = attr === 'data-action' ? nameOf(node) : uiScan.textOf(node);
      if (!text) continue;
      const key = node.attrs[attr];
      if (!first.has(key)) first.set(key, { text, rel });
      else if (first.get(key).text !== text && (scope.screens.includes(rel) || scope.screens.includes(first.get(key).rel))) {
        out.push(hit(rel, node.line, label + ' "' + key + '" has two texts: "' + first.get(key).text + '" (' + first.get(key).rel + ') and "' + text + '"'));
      }
    }
  }
  return out;
}

CHECKS.L10 = (env, scope) => crossText(env, scope, 'data-copy', 'key');

CHECKS.L11 = (env, scope) => scope.screens.flatMap((rel) => {
  const out = [];
  const locale = env.map ? env.map.locales[0] : 'en';
  let needed = ['one', 'other'];
  try {
    needed = new Intl.PluralRules(locale).resolvedOptions().pluralCategories;
  } catch (err) { /* an unknown locale keeps one and other */ }
  const info = doc(env, rel);
  uiScan.walk(info.root, (node) => {
    if (node.text !== undefined && node.text.includes('{count}') && !uiScan.closest(node.parent, (item) => 'data-plural' in item.attrs)) {
      out.push(hit(rel, node.line, 'the text "' + node.text.slice(0, 40) + '" counts something and has no plural forms (data-plural)'));
    }
    if (node.tag && 'data-count' in node.attrs) {
      const forms = node.children.filter((child) => child.tag && 'data-plural' in child.attrs).map((child) => child.attrs['data-plural']);
      if (forms.length) for (const form of needed) if (!forms.includes(form)) out.push(hit(rel, node.line, 'plural form "' + form + '" is missing for ' + locale));
    }
  });
  return out;
});

CHECKS.L12 = (env, scope) => scope.screens.flatMap((rel) => {
  const info = doc(env, rel);
  const out = [];
  const html = info.all.find((node) => node.tag === 'html');
  if (!html || !html.attrs.lang) out.push(hit(rel, 1, '<html lang> is missing'));
  if (!info.all.some((node) => node.tag === 'title' && uiScan.textOf(node))) out.push(hit(rel, 1, '<title> is missing'));
  const labelled = new Set(info.all.filter((node) => node.tag === 'label' && node.attrs.for).map((node) => node.attrs.for));
  for (const node of info.all) {
    if (node.tag === 'img' && !('alt' in node.attrs)) out.push(hit(rel, node.line, '<img> without alt'));
    if (node.tag === 'th' && !node.attrs.scope) out.push(hit(rel, node.line, '<th> without scope'));
    if (['input', 'select', 'textarea'].includes(node.tag) && node.attrs.type !== 'hidden') {
      const wrapped = uiScan.closest(node.parent, (item) => item.tag === 'label');
      if (!wrapped && !node.attrs['aria-label'] && !node.attrs['aria-labelledby'] && !(node.attrs.id && labelled.has(node.attrs.id))) out.push(hit(rel, node.line, '<' + node.tag + '> without a label'));
    }
    if ((node.tag === 'button' || node.tag === 'a') && !nameOf(node) && !('data-bind' in node.attrs) && !node.children.some((child) => child.tag && ('data-bind' in child.attrs || child.attrs.alt))) {
      out.push(hit(rel, node.line, '<' + node.tag + '> without a name'));
    }
    if (Number(node.attrs.tabindex) > 0) out.push(hit(rel, node.line, 'tabindex above 0'));
  }
  if (info.screen && info.screen.kind === 'screen') {
    for (const state of statesFor(info)) {
      const role = rolesFor(info)[0];
      const count = info.all.filter((node) => node.tag === 'h1' && shownIn(node, state, role)).length;
      if (count !== 1) out.push(hit(rel, 0, 'state "' + state + '" has ' + count + ' <h1> (exactly one is needed)', info.screen.id + '?state=' + state));
    }
  }
  return out;
});

function galleryCells(env, rel) {
  return doc(env, rel).all.filter((node) => 'data-kit' in node.attrs).map((node) => node.attrs['data-kit']);
}

CHECKS.L13 = (env) => {
  const out = [];
  for (const [name, spec] of Object.entries(env.kit.components || {})) {
    const rel = 'kit/components/' + name + '.html';
    if (!fs.existsSync(abs(env, rel))) { out.push(hit(rel, 0, 'component "' + name + '" has no gallery file')); continue; }
    if (!fs.existsSync(abs(env, 'kit/components/' + name + '.css'))) out.push(hit('kit/components/' + name + '.css', 0, 'component "' + name + '" has no CSS file'));
    const have = new Set(galleryCells(env, rel));
    for (const variant of spec.variants && spec.variants.length ? spec.variants : ['default']) {
      for (const state of spec.states && spec.states.length ? spec.states : ['default']) {
        const id = name + '.' + variant + '.' + state;
        const na = spec.na || {};
        if (!have.has(id) && !na[variant + '.' + state] && !na[state] && !na[variant]) out.push(hit(rel, 0, 'gallery cell "' + id + '" is missing (add it, or name a reason in kit.json "na")'));
      }
    }
  }
  return out;
};

CHECKS.L14 = (env, scope) => scope.screens.filter((rel) => rel.startsWith('emails/')).flatMap((rel) => {
  const out = [];
  const twin = readText(abs(env, rel.replace(/\.html$/, '.txt')));
  if (twin === null || !twin.trim()) out.push(hit(rel, 0, 'the email has no text twin (' + rel.replace(/\.html$/, '.txt') + ')'));
  for (const node of doc(env, rel).all) if (!EMAIL_TAGS.includes(node.tag)) out.push(hit(rel, node.line, '<' + node.tag + '> is outside the email subset'));
  return out;
});

CHECKS.L15 = (env) => {
  const looks = env.all.filter((rel) => /^kit\/looks\/.+\.tokens\.json$/.test(rel)).map((rel) => ({ rel, tokens: readJson(abs(env, rel), {}) }));
  const out = [];
  for (let i = 0; i < looks.length; i += 1) {
    for (let j = i + 1; j < looks.length; j += 1) {
      const result = uiTokens.looksDiffer(looks[i].tokens, looks[j].tokens);
      if (!result.ok) out.push(hit(looks[j].rel, 0, 'looks ' + path.posix.basename(looks[i].rel, '.tokens.json') + ' and ' + path.posix.basename(looks[j].rel, '.tokens.json') + ' differ on ' + result.axes + ' of 5 axes (3 are needed)'));
    }
  }
  return out;
};

function perView(env, rel, visit) {
  const info = doc(env, rel);
  for (const state of statesFor(info)) for (const role of rolesFor(info)) visit(info, state, role, info.all.filter((node) => shownIn(node, state, role)));
}

CHECKS.L16 = (env, scope) => scope.screens.flatMap((rel) => {
  const out = [];
  perView(env, rel, (info, state, role, shown) => {
    const count = shown.filter((node) => words(node.attrs.class).includes('kit-button--primary') && !uiScan.closest(node, (item) => 'data-each' in item.attrs || item.tag === 'dialog')).length;
    if (count > 1) out.push(hit(rel, 0, 'state "' + state + '"' + (role ? ' for ' + role : '') + ' has ' + count + ' primary actions', (info.screen ? info.screen.id : rel) + '?state=' + state));
  });
  return out;
});

CHECKS.L17 = (env, scope) => scope.screens.flatMap((rel) => {
  const out = [];
  const told = new Set();
  perView(env, rel, (info, state, role, shown) => {
    const seen = new Map();
    for (const node of shown) {
      if (!['a', 'button'].includes(node.tag) || uiScan.closest(node, (item) => 'data-each' in item.attrs)) continue;
      const name = nameOf(node);
      const target = node.attrs['data-action'] || node.attrs['data-next'] || node.attrs.href || '';
      if (!name) continue;
      if (seen.has(name) && seen.get(name) !== target && !told.has(name)) {
        told.add(name);
        out.push(hit(rel, node.line, 'two controls are named "' + name + '" in state "' + state + '" and do different things'));
      } else if (!seen.has(name)) seen.set(name, target);
    }
  });
  return out;
});

function regionsOf(info) {
  const body = info.all.find((node) => node.tag === 'body');
  return body ? body.children.filter((node) => REGIONS.includes(node.tag)).map((node) => node.tag) : [];
}

CHECKS.L18 = (env, scope) => scope.screens.flatMap((rel) => {
  const info = doc(env, rel);
  if (!info.screen || info.screen.kind !== 'screen') return [];
  const body = info.all.find((node) => node.tag === 'body');
  const name = (body && body.attrs['data-template']) || info.screen.template;
  if (!name) return [hit(rel, body ? body.line : 0, '<body data-template> is missing')];
  const template = 'kit/templates/' + name + '.html';
  if (!fs.existsSync(abs(env, template))) return [hit(rel, body ? body.line : 0, 'page template "' + name + '" is not in kit/templates/')];
  const want = regionsOf(doc(env, template)).join(' ');
  const have = regionsOf(info).join(' ');
  return want === have ? [] : [hit(rel, body.line, 'regions are "' + have + '" but the template ' + name + ' has "' + want + '"')];
});

CHECKS.L19 = (env, scope) => crossText(env, scope, 'data-action', 'action');

CHECKS.L20 = (env, scope) => scope.screens.flatMap((rel) => {
  const info = doc(env, rel);
  if (info.screen && info.screen.kind === 'email') return [];
  return info.all.filter((node) => (CONTROLS.includes(node.tag) || HEADINGS.includes(node.tag) || 'data-copy' in node.attrs || 'data-bind' in node.attrs)
    && node.attrs.type !== 'hidden' && uiScan.closest(node, (item) => item.tag === 'body') && !uiScan.closest(node, (item) => 'data-ui' in item.attrs))
    .map((node) => hit(rel, node.line, '<' + node.tag + '> has no anchor (data-ui on it or on a parent)'));
});

CHECKS.L21 = (env) => env.all.filter((rel) => !KNOWN_FILES.test(rel) && !KNOWN_DIRS.test(rel))
  .map((rel) => hit(rel, 0, 'this file does not belong in the UI folder (notes and plans go into your answer)'));

CHECKS.L22 = (env, scope) => scope.screens.flatMap((rel) => {
  const info = doc(env, rel);
  const screen = info.screen;
  if (!env.map || !screen || !uiMap.recordsOf(screen, env.map).length) return [];
  const object = env.map.objects.find((item) => item.id === screen.object);
  const out = [];
  for (const role of screen.roles) {
    for (const status of object.statuses) {
      for (const action of object.actions) {
        const nodes = info.all.filter((node) => node.attrs['data-action'] === action);
        if (!nodes.length) continue;
        const rule = env.map.rules.find((row) => row.role === role && row.object === object.id && row.status === status && row.action === action);
        const visible = nodes.some((node) => shownIn(node, 'default', role, status));
        const cell = screen.id + '?state=default&role=' + role + '&record=' + status;
        if (visible && rule && rule.allowed === false) {
          out.push(hit(rel, nodes[0].line, 'action "' + action + '" is visible for ' + role + ' on status ' + status + '; rules table says denied' + (rule.br ? ' (' + rule.br + ')' : ''), cell));
        } else if (!visible && rule && rule.allowed === true) {
          out.push(hit(rel, nodes[0].line, 'action "' + action + '" is hidden for ' + role + ' on status ' + status + '; rules table says allowed', cell));
        }
      }
    }
  }
  return out;
});

function mockRecordProblems(env, object, sets, rel) {
  const out = [];
  const spec = env.map && env.map.objects.find((item) => item.id === object);
  const byId = new Map();
  for (const [setName, records] of Object.entries(sets)) {
    if (!Array.isArray(records)) { out.push(hit(rel, 0, 'set "' + setName + '" must be a list')); continue; }
    for (const record of records) {
      for (const value of Object.values(record)) {
        const host = typeof value === 'string' && (/@([a-z0-9.-]+)$/i.exec(value) || /^https?:\/\/([a-z0-9.-]+)/i.exec(value));
        if (host && !/(^|\.)example\.com$|\.test$/i.test(host[1])) out.push(hit(rel, 0, 'set "' + setName + '": "' + value + '" is not example.com or .test data'));
      }
      const types = new Map();
      for (const attr of spec ? spec.attributes : []) {
        if (record[attr.id] === undefined || !['money', 'date', 'number'].includes(attr.type)) continue;
        const key = attr.type + ':' + JSON.stringify(record[attr.id]);
        if (types.has(key)) out.push(hit(rel, 0, 'set "' + setName + '", record ' + record.id + ': "' + types.get(key) + '" and "' + attr.id + '" have the same ' + attr.type + ' value, so a wrong bind would pass'));
        types.set(key, attr.id);
      }
      if (record.id === undefined) continue;
      const known = byId.get(record.id);
      if (!known) byId.set(record.id, record);
      else for (const key of Object.keys(record)) if (key in known && JSON.stringify(known[key]) !== JSON.stringify(record[key])) out.push(hit(rel, 0, 'record ' + record.id + ' has two values for "' + key + '" in two sets'));
    }
  }
  if (!Array.isArray(sets.default)) out.push(hit(rel, 0, 'the set "default" is missing'));
  if (Array.isArray(sets.empty) && sets.empty.length) out.push(hit(rel, 0, 'the set "empty" must have 0 records'));
  return out;
}

CHECKS.L23 = (env) => env.mockLoad.problems.map((item) => hit(item.file, 1, item.msg))
  .concat(Object.entries(env.mockLoad.mock).flatMap(([object, sets]) => mockRecordProblems(env, object, sets, 'mock/' + object + '.js')));

CHECKS.L24 = (env, scope) => scope.screens.flatMap((rel) => {
  const out = [];
  uiScan.walk(doc(env, rel).root, (node) => {
    if (node.text === undefined || uiScan.closest(node.parent, (item) => ['title', 'script', 'style'].includes(item.tag) || 'data-bind' in item.attrs)) return;
    if (/\b\d{1,2}[./]\d{1,2}[./]\d{2,4}\b|\b\d{4}-\d{2}-\d{2}\b|[€$£]\s?\d|\d\s?(€|EUR|USD|GBP)\b|\b\d+[.,]\d{2}\b/.test(node.text)) {
      out.push(hit(rel, node.line, 'typed date or amount "' + node.text.slice(0, 40) + '" (use data-bind with data-format)'));
    }
  });
  return out;
});

CHECKS.L25 = (env, scope) => {
  const out = scope.screens.concat(scope.kitHtml).flatMap((rel) => doc(env, rel).all.filter((node) => 'data-kit-pending' in node.attrs)
    .map((node) => hit(rel, node.line, 'data-kit-pending is left on <' + node.tag + '>')));
  for (const request of readJson(abs(env, 'kit/requests.json'), []) || []) {
    if (request && request.state !== 'done') out.push(hit('kit/requests.json', 0, 'kit request "' + request.name + '" is not done'));
  }
  return out;
};

/** The approved kit copy: { dir, sealed }. sealed(rel) is false when the copy of a kit file does not match the ui-kit approval. */
function approvedKit(env) {
  if (env.ctx.approvedKitDir) return { dir: env.ctx.approvedKitDir, sealed: () => true };
  try {
    const approved = require('./approved');
    const docsRel = env.ctx.feature.docsRel;
    const dir = path.join(approved.dir(env.ctx, 'ui-kit'), ...docsRel.split('/'), 'ui');
    return { dir, sealed: (rel) => approved.text(env.ctx, 'ui-kit', docsRel + '/ui/' + rel) !== null };
  } catch (err) {
    return null;
  }
}

CHECKS.L26 = (env) => {
  const kit = approvedKit(env);
  if (!kit || !fs.existsSync(kit.dir)) return [];
  return uiHash.manifest(kit.dir, 'ui-kit').filter((file) => file.path.startsWith('kit/')).flatMap((file) => {
    if (!kit.sealed(file.path)) return [hit(file.path, 0, 'the approved copy of a kit file does not match the ui-kit approval: ' + file.path + '. Run /forge:doctor')];
    const now = fs.existsSync(abs(env, file.path)) ? uiHash.fileHash(abs(env, file.path)) : null;
    return now === file.hash ? [] : [hit(file.path, 0, 'an approved kit file ' + (now ? 'changed' : 'was removed') + ': ' + file.path)];
  });
};

CHECKS.L27 = (env) => {
  const requests = (readJson(abs(env, 'kit/requests.json'), []) || []).map((row) => row && row.name);
  const names = new Set(env.all.filter((rel) => /^kit\/additions\/.+\.(css|html)$/.test(rel)).map((rel) => path.posix.basename(rel).replace(/\.(css|html)$/, '')));
  const out = [];
  for (const name of names) {
    const rel = 'kit/additions/' + name + '.html';
    if (!fs.existsSync(abs(env, rel)) || !galleryCells(env, rel).length) out.push(hit(rel, 0, 'kit addition "' + name + '" has no gallery cell (data-kit)'));
    if (!requests.includes(name)) out.push(hit('kit/requests.json', 0, 'kit addition "' + name + '" has no line in kit/requests.json'));
  }
  return out;
};

function tasteRules(env) {
  const brief = readText(abs(env, 'brief.md')) || '';
  const at = brief.indexOf('## Taste lessons in use');
  if (at === -1) return [];
  const rules = [];
  for (const m of brief.slice(at).split(/\n## /)[0].matchAll(/`(\{[^`]+\})`/g)) {
    try {
      rules.push(JSON.parse(m[1]));
    } catch (err) { /* a line without a machine form is advice only */ }
  }
  return rules;
}

CHECKS.L28 = (env) => {
  const rules = tasteRules(env);
  if (!rules.length) return [];
  const css = uiTokens.build(env.uiDir).css;
  return rules.flatMap((rule) => {
    const found = new RegExp('^\\s*' + uiTokens.cssName(String(rule.token)).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ':\\s*([^;]+);', 'm').exec(css);
    if (!found) return [hit('brief.md', 0, 'taste rule: token "' + rule.token + '" does not exist')];
    const value = parseFloat(found[1]);
    if (rule.max !== undefined && value > parseFloat(rule.max)) return [hit('kit/tokens', 0, 'taste rule: ' + rule.token + ' is ' + found[1].trim() + ', above ' + rule.max)];
    if (rule.min !== undefined && value < parseFloat(rule.min)) return [hit('kit/tokens', 0, 'taste rule: ' + rule.token + ' is ' + found[1].trim() + ', below ' + rule.min)];
    return [];
  });
};

/** Cell with state, role and record; a cells.json row has them only in its id. */
function fullCell(cell) {
  if (typeof cell.id !== 'string') return cell;
  const parsed = uiMap.parseCell(cell.id);
  const out = Object.assign({}, cell);
  if (!out.state) out.state = parsed.state;
  if (out.role === undefined) out.role = parsed.role;
  if (out.record === undefined) out.record = parsed.record;
  return out;
}

/** The rendered tree of one cell, from source (no browser). */
function renderCell(env, cell, options) {
  const info = doc(env, cell.file);
  return uiRender.render(info.root, { map: env.map, mock: env.mockLoad.mock, formats: env.formats, cell: Object.assign(fullCell(cell), options) });
}

CHECKS.L29 = (env) => (env.map ? env.map.asserts : []).flatMap((item) => {
  const cell = uiMap.findCell(env.map, item.cell);
  if (!cell || !fs.existsSync(abs(env, cell.file))) return [hit('map.json', 0, 'assert ' + (item.fd || '') + ': the cell "' + item.cell + '" does not exist')];
  const anchor = /\[data-ui=["']?([^"'\]]+)["']?\]/.exec(String(item.selector));
  const node = anchor && uiScan.elements(renderCell(env, cell)).find((el) => el.attrs['data-ui'] === anchor[1]);
  if (!node) return [hit(cell.file, 0, 'assert ' + (item.fd || '') + ': "' + item.selector + '" is not in the cell', cell.id)];
  const value = item.property === 'text' || !item.property ? uiScan.textOf(node) : String(node.attrs[String(item.property).replace(/^attr:/, '')] || '');
  return new RegExp(item.matches).test(value) ? [] : [hit(cell.file, 0, 'assert ' + (item.fd || '') + ': ' + item.selector + ' is "' + value + '", it must match "' + item.matches + '"', cell.id)];
});

CHECKS.L30 = (env, scope) => scope.kitCss.flatMap((rel) => {
  const css = (readText(abs(env, rel)) || '').replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  const out = [];
  let moves = false;
  css.split(/\r?\n/).forEach((line, at) => {
    const decl = /^\s*(transition|animation)(-[a-z-]+)?\s*:\s*([^;]+)/.exec(line);
    if (!decl || /^\s*none\s*$/.test(decl[3])) return;
    moves = true;
    if (!/var\(--motion-/.test(decl[3])) out.push(hit(rel, at + 1, decl[1] + ' must use a motion token (var(--motion-...))'));
  });
  if (moves && !/@media\s*\(prefers-reduced-motion/.test(css)) out.push(hit(rel, 0, 'motion without a "@media (prefers-reduced-motion: reduce)" rule'));
  return out;
});

CHECKS.L31 = (env, scope) => scope.screens.concat(scope.kitHtml).flatMap((rel) => doc(env, rel).all.flatMap((node) => {
  if (node.tag === 'svg') return [hit(rel, node.line, 'inline <svg> is not allowed (use a file of kit/icons/)')];
  const src = node.tag === 'img' ? node.attrs.src : node.tag === 'use' ? node.attrs.href : null;
  if (!src || /^\{/.test(src)) return [];
  const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), src.split('#')[0]));
  return /^kit\/icons\/[^/]+\.svg$/.test(target) && fs.existsSync(abs(env, target)) ? [] : [hit(rel, node.line, 'picture "' + src + '" is not a file of kit/icons/')];
}));

CHECKS.L32 = (env) => {
  const fonts = env.all.filter((rel) => /^kit\/fonts\/.+\.(woff2?|ttf|otf)$/i.test(rel));
  const licence = env.all.some((rel) => /^kit\/fonts\/[^/]*(licen[cs]e|ofl)[^/]*$/i.test(rel));
  return fonts.length && !licence ? fonts.map((rel) => hit(rel, 0, 'font without a licence file in kit/fonts/')) : [];
};

CHECKS.L33 = (env, scope) => {
  const files = scope.all ? env.all.filter((rel) => /\.(html|css|js|json|svg|txt|md)$/.test(rel) && !rel.startsWith('kit/runtime/')) : scope.screens.concat(scope.kitHtml, scope.kitCss);
  return files.flatMap((rel) => {
    const out = [];
    (readText(abs(env, rel)) || '').split(/\r?\n/).forEach((line, at) => {
      for (const m of line.matchAll(/(https?:)?\/\/([a-z0-9][a-z0-9.-]*\.[a-z]{2,})/gi)) {
        const host = m[2].toLowerCase();
        if (rel.endsWith('.svg') && host === 'www.w3.org') continue;
        if ((rel.startsWith('mock/') || rel.startsWith('emails/')) && /(^|\.)example\.com$|\.test$/.test(host)) continue;
        out.push(hit(rel, at + 1, 'outside address "' + m[0] + '"'));
      }
    });
    return out;
  });
};

function releasedHashes() {
  const table = readJson(path.join(__dirname, '..', '..', 'templates', 'ui', 'runtime-hashes.json'), {}) || {};
  const out = {};
  for (const version of Object.values(table)) for (const [name, hash] of Object.entries(version)) (out[name] = out[name] || []).push(hash);
  return out;
}

CHECKS.L34 = (env) => {
  const released = releasedHashes();
  return ['shell.js', 'shell.css', 'pin.js', 'render.js'].flatMap((name) => {
    const rel = 'kit/runtime/' + name;
    if (!fs.existsSync(abs(env, rel))) return [hit(rel, 0, 'the runtime file is missing. Run: forgectl ui init')];
    return (released[name] || []).includes(uiHash.fileHash(abs(env, rel))) ? [] : [hit(rel, 0, 'the runtime file is not a released version (it was edited). Run: forgectl ui init')];
  });
};

function specAcs(env) {
  const out = [];
  for (const line of (readText(env.p.specFile) || '').split(/\r?\n/)) {
    const m = /^\s*-\s*(AC-\d{3}\.\d+)\b(.*)$/.exec(line);
    if (m && !/\(withdrawn\)/.test(line)) out.push({ id: m[1], text: m[2], surfaces: (/surface:\s*([a-z, ]+)/i.exec(m[2]) || ['', ''])[1].split(',').map((item) => item.trim().toLowerCase()).filter(Boolean) });
  }
  return out;
}

function surfacesOf(env) {
  const out = Object.assign({}, env.map.acSurfaces);
  for (const ac of specAcs(env)) if (ac.surfaces.length && !out[ac.id]) out[ac.id] = ac.surfaces;
  return out;
}

const inMap = (msg, cell) => hit('map.json', 0, msg, cell);

CHECKS.M01 = (env) => Object.entries(surfacesOf(env)).flatMap(([ac, surfaces]) => surfaces.filter((surface) => {
  const kinds = SURFACE_KINDS[surface] || [];
  return !env.map.screens.some((screen) => kinds.includes(screen.kind) && screen.ac.includes(ac));
}).map((surface) => inMap(ac + ' names the surface "' + surface + '" and no ' + (SURFACE_KINDS[surface] || [surface]).join(' or ') + ' cell carries it')));

CHECKS.M02 = (env) => {
  const surfaces = surfacesOf(env);
  const noUi = new Set(env.map.noUi.map((row) => row.ref));
  return specAcs(env).filter((ac) => UI_WORDS.test(ac.text) && !surfaces[ac.id] && !noUi.has(ac.id))
    .map((ac) => inMap(ac.id + ' uses UI words and names no surface (add it to acSurfaces or to noUi)'));
};

function norm(text) {
  return String(text).trim().toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-|-$/g, '');
}

CHECKS.M03 = (env) => {
  const text = env.p.domainFile ? readText(env.p.domainFile) || '' : '';
  const at = text.indexOf('## Glossary');
  if (at === -1) return [];
  const known = new Set(env.map.noUi.flatMap((row) => [norm(row.ref), norm(String(row.ref).split('.').pop())]));
  for (const object of env.map.objects) {
    known.add(norm(object.id));
    for (const attr of object.attributes) { known.add(norm(attr.id)); known.add(norm(object.id + '.' + attr.id)); }
  }
  const out = [];
  for (const line of text.slice(at + 11).split(/\n## /)[0].split(/\r?\n/)) {
    const m = /^-\s+([^:<]+):/.exec(line);
    if (m && !known.has(norm(m[1]))) out.push(inMap('the domain term "' + m[1].trim() + '" is not an object or attribute of the map and not in noUi'));
  }
  return out;
};

CHECKS.M04 = (env) => env.map.screens.flatMap((screen) => {
  const marks = screen.states || {};
  const required = uiMap.traitStates(screen);
  const out = [];
  for (const trait of screen.traits) if (!(trait in uiMap.TRAIT_STATES)) out.push(inMap(screen.id + ': unknown trait "' + trait + '"'));
  for (const [state, mark] of Object.entries(marks)) {
    if (mark === 'designed') continue;
    const reason = /^n\/a:\s*(\S.*)$/i.exec(String(mark));
    if (!reason) { out.push(inMap(screen.id + ': state "' + state + '" must be "designed" or "n/a: <reason>"', screen.id + '?state=' + state)); continue; }
    if (!required.includes(state)) continue;
    const call = /judgement call (\d+)/i.exec(reason[1]);
    const answered = call && env.map.calls.some((item) => String(item.id) === call[1] && item.answer !== null && item.answer !== undefined);
    if (!answered) out.push(inMap(screen.id + ': state "' + state + '" is asked by a trait; "n/a" needs an answered judgement call', screen.id + '?state=' + state));
  }
  return out;
});

CHECKS.M05 = (env) => env.map.objects.flatMap((object) => {
  const roles = new Set(env.map.screens.filter((screen) => screen.object === object.id).flatMap((screen) => screen.roles));
  const out = [];
  for (const role of roles) for (const status of object.statuses) for (const action of object.actions) {
    const rows = env.map.rules.filter((row) => row.role === role && row.object === object.id && row.status === status && row.action === action);
    if (rows.length !== 1 || typeof rows[0].allowed !== 'boolean') out.push(inMap('rules: ' + (rows.length > 1 ? 'two rows' : 'no row') + ' for ' + role + ' x ' + object.id + ' x ' + status + ' x ' + action));
  }
  return out;
});

function brRefs(map) {
  const refs = new Set();
  const add = (value) => [].concat(value || []).forEach((id) => /^BR-\d{3}$/.test(id) && refs.add(id));
  for (const object of map.objects) for (const attr of object.attributes) add(attr.br);
  for (const rule of map.rules) add(rule.br);
  for (const rows of Object.values(map.elements)) for (const row of rows) add(row.br);
  return refs;
}

CHECKS.M06 = (env) => {
  const out = [];
  for (const id of brRefs(env.map)) if (!env.map.brTable.some((row) => row.br === id)) out.push(inMap('brTable has no row for ' + id));
  for (const row of env.map.brTable) {
    if (!['server', 'client', 'display'].includes(row.kind)) out.push(inMap('brTable ' + row.br + ': kind must be server, client or display'));
    if (row.kind === 'server' && (!row.error || !row.copy || !row.cell)) out.push(inMap('brTable ' + row.br + ': a server rule needs error, copy and cell'));
    if (row.cell && !uiMap.findCell(env.map, row.cell)) out.push(inMap('brTable ' + row.br + ': the cell "' + row.cell + '" does not exist', row.cell));
  }
  return out;
};

CHECKS.M07 = (env) => env.map.roles.flatMap((role) => {
  const out = [];
  const ids = new Map(env.map.screens.map((screen) => [screen.id, screen]));
  const entries = env.map.entries.filter((entry) => entry.role === role.id);
  if (!entries.length) out.push(inMap('role ' + role.id + ' has no entry'));
  for (const to of [role.start].concat(entries.map((entry) => entry.to))) {
    if (!to || !ids.has(to)) out.push(inMap('role ' + role.id + ': start or entry "' + to + '" is not a screen'));
    else if (!ids.get(to).roles.includes(role.id)) out.push(inMap('role ' + role.id + ' enters ' + to + ', which does not list this role'));
  }
  const used = new Set([role.start].concat(entries.map((entry) => entry.to)));
  for (const flow of env.map.flows.filter((item) => item.role === role.id)) for (const step of flow.steps) for (const ref of [step.cell, step.to]) if (ref) used.add(uiMap.parseCell(ref).screen);
  for (const screen of env.map.screens) {
    if (screen.kind === 'screen' && screen.roles.includes(role.id) && !used.has(screen.id)) out.push(inMap(screen.id + ' is for role ' + role.id + ' but no entry and no flow of this role reaches it'));
  }
  return out;
});

CHECKS.M08 = (env) => env.map.flows.flatMap((flow) => flow.steps.flatMap((step, at) => [step.cell, step.to].filter((ref) => ref && !uiMap.findCell(env.map, ref, flow.role))
  .map((ref) => inMap(flow.id + ' step ' + (at + 1) + ': the cell "' + ref + '" does not exist', ref))));

CHECKS.M09 = (env) => {
  const asserted = new Set(env.map.flows.flatMap((flow) => (flow.appOnly || []).map((row) => row.ac)));
  const mapped = new Set(env.map.screens.flatMap((screen) => screen.ac).concat(env.map.flows.flatMap((flow) => flow.steps.flatMap((step) => step.ac || []))));
  return specAcs(env).filter((ac) => mapped.has(ac.id) && EFFECT_WORDS.test(ac.text) && !asserted.has(ac.id))
    .map((ac) => inMap(ac.id + ' changes data and no flow has an appOnly assert for it'));
};

CHECKS.M10 = (env) => env.map.screens.flatMap((screen) => {
  if (screen.kind !== 'screen' || !(screen.traits.includes('detail') || screen.traits.includes('edit'))) return [];
  const object = env.map.objects.find((item) => item.id === screen.object);
  if (!object) return [inMap(screen.id + ' is a detail or edit screen and names no object')];
  const have = uiMap.recordsOf(screen, env.map);
  return object.statuses.filter((status) => !have.includes(status)).map((status) => inMap(screen.id + ' has no cell for the record status "' + status + '"', screen.id + '?state=default&record=' + status));
});

CHECKS.M11 = (env) => env.map.calls.filter((call) => call.answer === null || call.answer === undefined || call.answer === '')
  .map((call) => inMap('judgement call ' + call.id + ' is open: ' + call.q));

CHECKS.M12 = (env) => {
  const have = new Set(Object.keys(env.kit.components || {}).concat((readJson(abs(env, 'kit/requests.json'), []) || []).map((row) => row && row.name)));
  return env.map.kitNeeds.filter((name) => !have.has(name)).map((name) => inMap('kit need "' + name + '" is not in the kit and not in kit/requests.json'));
};

const L_RULES = Object.keys(RULES).filter((id) => id[0] === 'L');
const M_RULES = Object.keys(RULES).filter((id) => id[0] === 'M');
const FILE_RULES = ['L01', 'L02', 'L03', 'L04', 'L06', 'L07', 'L08', 'L09', 'L10', 'L11', 'L12', 'L14', 'L16', 'L17', 'L18', 'L19', 'L20', 'L22', 'L24', 'L30', 'L31', 'L33'];
const KIT_RULES = ['L01', 'L02', 'L03', 'L04', 'L05', 'L13', 'L15', 'L28', 'L30', 'L31', 'L32', 'L33', 'L34'];

function run(env, rules, scope) {
  const problems = [];
  if (!env.map && rules.some((id) => id[0] === 'M' || !KIT_RULES.includes(id))) {
    return { ok: false, problems: env.mapProblems.map((msg) => ({ rule: 'M00', file: 'map.json', line: 0, cell: null, msg })) };
  }
  for (const id of rules) {
    for (const problem of CHECKS[id](env, scope)) problems.push(Object.assign({ rule: id }, problem));
  }
  problems.sort((a, b) => (a.rule + a.file).localeCompare(b.rule + b.file) || a.line - b.line);
  return { ok: problems.length === 0, problems };
}

function relOf(env, file) {
  const full = path.isAbsolute(file) ? file : env.p.top && fs.existsSync(path.join(env.p.top, file)) ? path.join(env.p.top, file) : path.join(env.uiDir, file);
  return path.relative(env.uiDir, full).split(path.sep).join('/');
}

function scopeOf(env, files, all) {
  const set = new Set(files);
  return {
    all,
    screens: env.screenFiles.filter((rel) => set.has(rel)),
    kitHtml: env.kitHtml.filter((rel) => set.has(rel)),
    kitCss: env.kitCss.filter((rel) => set.has(rel)),
  };
}

/** Source rules for the given files only (the self-check of an agent). files: paths in the UI folder, in the repo, or absolute. */
function lintFiles(ctx, files) {
  const env = makeEnv(ctx);
  return run(env, FILE_RULES, scopeOf(env, (files || []).map((file) => relOf(env, file)), false));
}

function pilotFiles(env) {
  if (!env.map) return [];
  const flow = env.map.flows.find((item) => item.top);
  if (!flow) return [];
  const ids = new Set(flow.steps.flatMap((step) => [step.cell, step.to]).filter(Boolean).map((ref) => uiMap.parseCell(ref).screen));
  return env.map.screens.filter((screen) => ids.has(screen.id)).map(uiMap.fileOf).filter((rel) => env.screenFiles.includes(rel));
}

/** Source rules for the kit and for the pilot (the screens of the first top flow). */
function lintKit(ctx) {
  const env = makeEnv(ctx);
  const kit = run(env, KIT_RULES, scopeOf(env, env.kitHtml.concat(env.kitCss), false));
  if (!env.map) return kit;
  const pilot = run(env, FILE_RULES.filter((id) => !['L04', 'L30'].includes(id)), scopeOf(env, pilotFiles(env), false));
  const problems = kit.problems.concat(pilot.problems);
  return { ok: problems.length === 0, problems };
}

/** Every source rule on every file. */
function lintFlows(ctx) {
  const env = makeEnv(ctx);
  return run(env, L_RULES, scopeOf(env, env.screenFiles.concat(env.kitHtml, env.kitCss), true));
}

/** Map rules M01-M12 against spec.md and the domain file. */
function lintMap(ctx) {
  const env = makeEnv(ctx);
  return run(env, M_RULES, scopeOf(env, [], true));
}

/** One line per problem, as "forgectl ui check" prints it. */
function formatProblem(problem) {
  return problem.rule + ' ' + (problem.cell && !problem.line ? problem.cell : problem.file + (problem.line ? ':' + problem.line : '')) + ' ' + problem.msg;
}

/** Static HTML of one cell (no browser): the input of packets and of the bake compare. */
function bakeCell(ctx, cell, options) {
  const env = makeEnv(ctx);
  return uiRender.html(renderCell(env, cell, options));
}

module.exports = { lintFiles, lintKit, lintFlows, lintMap, kitClassesIn, RULES, CHECKS, formatProblem, parseMock, loadMock, bakeCell, FILE_RULES, KIT_RULES };
