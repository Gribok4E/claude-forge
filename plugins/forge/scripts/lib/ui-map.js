'use strict';
const fs = require('node:fs');
const path = require('node:path');
const uiHash = require('./ui-hash');

const KINDS = ['screen', 'email', 'print', 'export', 'system'];
const FOLDERS = { screen: 'screens', email: 'emails', print: 'print', export: 'print', system: 'system' };
const BASE_STATES = ['default', 'loading', 'load-error'];
const TRAIT_STATES = {
  list: ['empty', 'many', 'long'],
  filter: ['no-results'],
  paged: ['many'],
  detail: ['not-found'],
  form: ['validation-error', 'submit-failed', 'success'],
  edit: ['validation-error', 'submit-failed', 'success'],
  create: ['validation-error', 'submit-failed', 'success'],
  upload: ['upload-failed'],
  dialog: [],
};
const CALL_STATES = ['conflict', 'offline', 'first-use', 'session-expired', 'no-permission', 'partial'];
const LISTS = ['locales', 'themes', 'widths', 'roles', 'entries', 'objects', 'rules', 'screens', 'flows', 'brTable', 'noUi', 'kitNeeds', 'widgets', 'calls', 'asserts'];
const OBJECTS = ['acSurfaces', 'elements'];
const ID = { screen: /^SC-\d{3}$/, flow: /^FL-\d{3}$/, name: /^[a-z][a-z0-9-]*$/ };

function fail(code, message, extra) {
  const err = new Error(message);
  err.code = code;
  throw Object.assign(err, extra);
}

/** Folders of one feature for the UI modules. ctx: a forge ctx, or { uiDir, top?, specFile?, domainFile? } in a test. */
function paths(ctx) {
  if (ctx && ctx.uiDir) {
    return { uiDir: ctx.uiDir, top: ctx.top || null, specFile: ctx.specFile || path.join(ctx.uiDir, '..', 'spec.md'), domainFile: ctx.domainFile || null, featureDir: ctx.featureDir || null };
  }
  if (!ctx || !ctx.feature || !ctx.feature.docsAbs) fail('ENOFEATURE', 'ui: no armed feature with a docs folder');
  const control = ctx.feature.control || {};
  const top = ctx.repo ? ctx.repo.top : null;
  return {
    uiDir: path.join(ctx.feature.docsAbs, 'ui'),
    top,
    specFile: path.join(ctx.feature.docsAbs, 'spec.md'),
    domainFile: top && control.domainPath ? path.join(top, ...String(control.domainPath).split('/')) : null,
    featureDir: ctx.feature.dir || null,
  };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function unique(list, label, problems) {
  const seen = new Set();
  for (const id of list) {
    if (seen.has(id)) problems.push(label + ' "' + id + '" is used twice');
    seen.add(id);
  }
  return seen;
}

function checkScreens(map, problems) {
  const roles = new Set(map.roles.map((role) => role && role.id));
  const objects = new Set(map.objects.map((object) => object && object.id));
  for (const screen of map.screens) {
    const at = 'screen ' + (screen && screen.id);
    if (!isObject(screen) || !ID.screen.test(String(screen.id))) { problems.push('a screen needs an id like SC-012'); continue; }
    if (!KINDS.includes(screen.kind)) problems.push(at + ': kind must be one of ' + KINDS.join(', '));
    if (screen.kind === 'screen' && !ID.name.test(String(screen.name))) problems.push(at + ': name must be lower case words with "-"');
    if (!Array.isArray(screen.traits)) problems.push(at + ': traits must be a list');
    if (!Array.isArray(screen.roles)) problems.push(at + ': roles must be a list');
    if (!Array.isArray(screen.ac)) problems.push(at + ': ac must be a list');
    for (const role of Array.isArray(screen.roles) ? screen.roles : []) if (!roles.has(role)) problems.push(at + ': role "' + role + '" is not in roles');
    if (screen.object !== undefined && screen.object !== null && !objects.has(screen.object)) problems.push(at + ': object "' + screen.object + '" is not in objects');
    if (screen.states !== undefined && !isObject(screen.states)) problems.push(at + ': states must be an object of "designed" or "n/a: <reason>"');
  }
}

function checkFlows(map, problems) {
  const roles = new Set(map.roles.map((role) => role && role.id));
  for (const flow of map.flows) {
    const at = 'flow ' + (flow && flow.id);
    if (!isObject(flow) || !ID.flow.test(String(flow.id))) { problems.push('a flow needs an id like FL-001'); continue; }
    if (!roles.has(flow.role)) problems.push(at + ': role "' + flow.role + '" is not in roles');
    if (typeof flow.top !== 'boolean') problems.push(at + ': top must be true or false');
    if (!Array.isArray(flow.steps) || flow.steps.length === 0) problems.push(at + ': steps must be a list with one step or more');
    for (const step of Array.isArray(flow.steps) ? flow.steps : []) {
      if (!isObject(step) || typeof step.cell !== 'string') problems.push(at + ': every step needs a cell');
    }
  }
}

/** Problems of the shape of a parsed map; an empty list means the shape is valid. */
function validate(map) {
  const problems = [];
  if (!isObject(map)) return ['map.json must be an object'];
  if (map.v !== 1) problems.push('"v" must be 1');
  if (typeof map.now !== 'string' || Number.isNaN(Date.parse(map.now))) problems.push('"now" must be an ISO time');
  for (const key of LISTS) if (!Array.isArray(map[key])) problems.push('"' + key + '" must be a list (an empty list is legal)');
  for (const key of OBJECTS) if (!isObject(map[key])) problems.push('"' + key + '" must be an object');
  if (problems.length) return problems;
  for (const width of map.widths) if (!Number.isInteger(width) || width < 240) problems.push('width "' + width + '" must be a whole number of 240 or more');
  for (const role of map.roles) if (!isObject(role) || !ID.name.test(String(role.id))) problems.push('a role needs an id in lower case');
  for (const object of map.objects) {
    if (!isObject(object) || !ID.name.test(String(object.id))) { problems.push('an object needs an id in lower case'); continue; }
    for (const key of ['statuses', 'actions', 'attributes']) if (!Array.isArray(object[key])) problems.push('object ' + object.id + ': "' + key + '" must be a list');
  }
  unique(map.roles.map((role) => role && role.id), 'role', problems);
  unique(map.objects.map((object) => object && object.id), 'object', problems);
  unique(map.screens.map((screen) => screen && screen.id), 'screen', problems);
  unique(map.flows.map((flow) => flow && flow.id), 'flow', problems);
  checkScreens(map, problems);
  checkFlows(map, problems);
  return problems;
}

/** Load and validate map.json of a UI folder. Throws EUIMAP with problems[]. */
function load(uiDir) {
  const file = path.join(uiDir, 'map.json');
  let map;
  try {
    map = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch (cause) {
    const text = cause.code === 'ENOENT' ? 'map.json is missing' : 'map.json is not JSON: ' + cause.message;
    fail('EUIMAP', text, { problems: [text] });
  }
  const problems = validate(map);
  if (problems.length) fail('EUIMAP', problems[0] + (problems.length > 1 ? ' (+' + (problems.length - 1) + ' more)' : ''), { problems });
  return map;
}

function isNa(value) {
  return typeof value === 'string' && /^n\/a\b/i.test(value);
}

/** States a screen must have from its traits. Other kinds than "screen" have only "default". */
function traitStates(screen) {
  if (screen.kind !== 'screen') return ['default'];
  const out = BASE_STATES.slice();
  for (const trait of screen.traits || []) for (const state of TRAIT_STATES[trait] || []) if (!out.includes(state)) out.push(state);
  return out;
}

/** Designed states of a screen: trait states, plus states marked "designed", minus states marked "n/a: <reason>". */
function statesOf(screen) {
  const marks = screen.states || {};
  const out = traitStates(screen).filter((state) => !isNa(marks[state]));
  for (const state of Object.keys(marks)) if (!isNa(marks[state]) && !out.includes(state)) out.push(state);
  return out;
}

function fileOf(screen) {
  const folder = FOLDERS[screen.kind] || 'screens';
  return folder + '/' + screen.id + (screen.kind === 'screen' ? '-' + screen.name : '') + '.html';
}

function recordsOf(screen, map) {
  const traits = screen.traits || [];
  if (!screen.object || !(traits.includes('detail') || traits.includes('edit'))) return [];
  const object = map.objects.find((item) => item.id === screen.object);
  const statuses = object ? object.statuses : [];
  return Array.isArray(screen.records) ? statuses.filter((status) => screen.records.includes(status)) : statuses.slice();
}

function cellId(screen, state, role, record) {
  return screen + '?state=' + state + (role ? '&role=' + role : '') + (record ? '&record=' + record : '');
}

function parseCell(text) {
  const at = String(text).indexOf('?');
  const query = new URLSearchParams(at === -1 ? '' : String(text).slice(at + 1));
  return { screen: at === -1 ? String(text) : String(text).slice(0, at), state: query.get('state') || 'default', role: query.get('role'), record: query.get('record') };
}

function rawCells(map) {
  const out = [];
  for (const screen of map.screens) {
    const roles = screen.roles.length ? screen.roles : [null];
    const records = recordsOf(screen, map);
    for (const state of statesOf(screen)) {
      for (const role of roles) {
        for (const record of state === 'default' && records.length ? records : [null]) {
          out.push({ id: cellId(screen.id, state, role, record), screen: screen.id, state, role, record, file: fileOf(screen), kind: screen.kind, top: false });
        }
      }
    }
  }
  return out;
}

function pick(list, ref, role) {
  const want = typeof ref === 'string' ? parseCell(ref) : ref;
  const wantRole = want.role || role || null;
  const same = list.filter((cell) => cell.screen === want.screen && cell.state === want.state);
  const byRole = same.filter((cell) => !wantRole || cell.role === wantRole || cell.role === null);
  return byRole.find((cell) => (want.record ? cell.record === want.record : true)) || null;
}

/**
 * Every cell of the map: state x role, and one cell per record status in state "default" of detail and edit screens.
 * top: the cell is a step of a top flow.
 */
function cells(map) {
  const out = rawCells(map);
  for (const flow of map.flows.filter((item) => item.top)) {
    for (const step of flow.steps) {
      for (const ref of [step.cell, step.to]) {
        const cell = ref ? pick(out, ref, flow.role) : null;
        if (cell) cell.top = true;
      }
    }
  }
  return out;
}

/** The cell a flow step or an assert names ('SC-012?state=default'), for the role of the flow; null when no cell matches. */
function findCell(map, ref, role) {
  return pick(cells(map), ref, role);
}

function cellUrl(cell, options) {
  const opts = options || {};
  const query = ['state=' + encodeURIComponent(cell.state)];
  if (cell.role) query.push('role=' + encodeURIComponent(cell.role));
  if (cell.record) query.push('record=' + encodeURIComponent(cell.record));
  if (opts.theme && opts.theme !== 'light') query.push('theme=' + encodeURIComponent(opts.theme));
  if (opts.locale) query.push('locale=' + encodeURIComponent(opts.locale));
  const base = opts.base ? String(opts.base).replace(/\/+$/, '') + '/' : '';
  return base + cell.file + '?' + query.join('&');
}

/** One view per width and theme of the map. */
function views(map, cell) {
  const out = [];
  for (const theme of map.themes.length ? map.themes : ['light']) {
    for (const width of map.widths) out.push({ cell: cell.id, width, theme, url: cellUrl(cell, { theme }) });
  }
  return out;
}

/** The part of the map the user confirms at the gate ui-kit. */
function inventory(map) {
  return {
    roles: map.roles.map((role) => role.id).sort(),
    entries: map.entries.map((entry) => ({ role: entry.role, kind: entry.kind, to: entry.to })),
    screens: map.screens.map((screen) => ({ id: screen.id, kind: screen.kind, traits: (screen.traits || []).slice().sort(), states: statesOf(screen).sort(), roles: screen.roles.slice().sort() })),
    flows: map.flows.map((flow) => ({ id: flow.id, top: flow.top, role: flow.role, steps: flow.steps.map((step) => step.cell) })),
  };
}

function inventoryHash(map) {
  return uiHash.sha(JSON.stringify(uiHash.sortKeys(inventory(map))));
}

/** What a newer inventory lost or gained. Lost screens, flows and states are printed under "Weakened". */
function diffInventory(oldInv, newInv) {
  const before = oldInv || { screens: [], flows: [] };
  const after = newInv || { screens: [], flows: [] };
  const screensNow = new Map(after.screens.map((screen) => [screen.id, screen]));
  const screensOld = new Map(before.screens.map((screen) => [screen.id, screen]));
  const flowsNow = new Set(after.flows.map((flow) => flow.id));
  const flowsOld = new Set(before.flows.map((flow) => flow.id));
  const toNa = [];
  const addedStates = [];
  for (const screen of before.screens) {
    const now = screensNow.get(screen.id);
    if (!now) continue;
    for (const state of screen.states) if (!now.states.includes(state)) toNa.push({ screen: screen.id, state });
    for (const state of now.states) if (!screen.states.includes(state)) addedStates.push({ screen: screen.id, state });
  }
  return {
    removedScreens: before.screens.filter((screen) => !screensNow.has(screen.id)).map((screen) => screen.id),
    removedFlows: before.flows.filter((flow) => !flowsNow.has(flow.id)).map((flow) => flow.id),
    toNa,
    added: {
      screens: after.screens.filter((screen) => !screensOld.has(screen.id)).map((screen) => screen.id),
      flows: after.flows.filter((flow) => !flowsOld.has(flow.id)).map((flow) => flow.id),
      states: addedStates,
    },
  };
}

module.exports = {
  load, validate, cells, findCell, parseCell, statesOf, traitStates, recordsOf, fileOf, views, inventory, inventoryHash, diffInventory, cellUrl, paths,
  KINDS, FOLDERS, TRAIT_STATES, BASE_STATES, CALL_STATES,
};
