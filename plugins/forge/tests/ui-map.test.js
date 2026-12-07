'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const uiMap = require('../scripts/lib/ui-map');
const { cleanCopy } = require('./fixtures/10-frontend-track/helper');

function withMap(fn) {
  const f = cleanCopy();
  try {
    return fn(uiMap.load(f.uiDir), f);
  } finally {
    f.cleanup();
  }
}

test('ui-map: cells from traits, 20 cells for the fixture', () => withMap((map) => {
  const cells = uiMap.cells(map);
  assert.equal(cells.length, 20);
  assert.deepEqual(uiMap.statesOf(map.screens[0]), ['default', 'loading', 'load-error', 'empty', 'many', 'long']);
  assert.deepEqual(uiMap.statesOf(map.screens[1]), ['default', 'loading', 'load-error', 'not-found', 'submit-failed']);
  assert.deepEqual(uiMap.statesOf(map.screens[2]), ['default']);
  assert.equal(cells.filter((cell) => cell.screen === 'SC-001').length, 12);
  assert.deepEqual(cells.filter((cell) => cell.screen === 'SC-002' && cell.state === 'default').map((cell) => cell.id),
    ['SC-002?state=default&role=clerk&record=draft', 'SC-002?state=default&role=clerk&record=sent', 'SC-002?state=default&role=clerk&record=paid']);
  assert.deepEqual(cells[cells.length - 1], { id: 'SC-003?state=default', screen: 'SC-003', state: 'default', role: null, record: null, file: 'emails/SC-003.html', kind: 'email', top: false });
  assert.deepEqual(cells.filter((cell) => cell.top).map((cell) => cell.id), ['SC-001?state=default&role=clerk', 'SC-002?state=default&role=clerk&record=draft']);
  assert.equal(new Set(cells.map((cell) => cell.id)).size, 20);
}));

test('ui-map: "n/a" removes a state and "designed" adds one', () => withMap((map) => {
  const screen = Object.assign({}, map.screens[0], { states: { long: 'n/a: judgement call 1', offline: 'designed' } });
  assert.deepEqual(uiMap.statesOf(screen), ['default', 'loading', 'load-error', 'empty', 'many', 'offline']);
  assert.deepEqual(uiMap.traitStates(screen), ['default', 'loading', 'load-error', 'empty', 'many', 'long']);
}));

test('ui-map: findCell, views and cell URLs', () => withMap((map) => {
  const cell = uiMap.findCell(map, 'SC-002?state=default&record=paid', 'clerk');
  assert.equal(cell.id, 'SC-002?state=default&role=clerk&record=paid');
  assert.equal(uiMap.findCell(map, 'SC-001?state=default', 'viewer').role, 'viewer');
  assert.equal(uiMap.findCell(map, 'SC-002?state=gone'), null);
  assert.equal(uiMap.findCell(map, 'SC-009?state=default'), null);
  assert.equal(uiMap.cellUrl(cell, { theme: 'dark', locale: 'pseudo' }), 'screens/SC-002-invoice-detail.html?state=default&role=clerk&record=paid&theme=dark&locale=pseudo');
  assert.equal(uiMap.cellUrl(cell, { theme: 'light', base: 'http://127.0.0.1:4000/ui/' }), 'http://127.0.0.1:4000/ui/screens/SC-002-invoice-detail.html?state=default&role=clerk&record=paid');
  const views = uiMap.views(map, cell);
  assert.equal(views.length, 8);
  assert.deepEqual(views[0], { cell: cell.id, width: 320, theme: 'light', url: 'screens/SC-002-invoice-detail.html?state=default&role=clerk&record=paid' });
  assert.equal(uiMap.cells(map).length * 8, 160);
}));

test('ui-map: inventory diff names a removed flow, a removed screen and a "designed -> n/a" change', () => withMap((map) => {
  const before = uiMap.inventory(map);
  const hash = uiMap.inventoryHash(map);
  assert.match(hash, /^sha256:[0-9a-f]{64}$/);
  const next = JSON.parse(JSON.stringify(map));
  next.flows = next.flows.filter((flow) => flow.id !== 'FL-002');
  next.screens = next.screens.filter((screen) => screen.id !== 'SC-003');
  next.screens[1].states = { 'submit-failed': 'n/a: not needed' };
  next.screens[0].states = { offline: 'designed' };
  next.flows.push({ id: 'FL-009', role: 'clerk', task: 'x', top: false, steps: [{ cell: 'SC-001?state=default' }] });
  const diff = uiMap.diffInventory(before, uiMap.inventory(next));
  assert.deepEqual(diff.removedFlows, ['FL-002']);
  assert.deepEqual(diff.removedScreens, ['SC-003']);
  assert.deepEqual(diff.toNa, [{ screen: 'SC-002', state: 'submit-failed' }]);
  assert.deepEqual(diff.added, { screens: [], flows: ['FL-009'], states: [{ screen: 'SC-001', state: 'offline' }] });
  assert.notEqual(uiMap.inventoryHash(next), hash);
  const same = JSON.parse(JSON.stringify(map));
  same.asserts = [];
  same.screens[0].route = '/other';
  assert.equal(uiMap.inventoryHash(same), hash, 'parts outside the inventory do not move the hash');
  assert.deepEqual(uiMap.diffInventory(before, before), { removedScreens: [], removedFlows: [], toNa: [], added: { screens: [], flows: [], states: [] } });
}));

test('ui-map: bad map throws EUIMAP with every problem', () => {
  const f = cleanCopy();
  try {
    f.json('map.json', (map) => {
      delete map.kitNeeds;
      map.v = 2;
    });
    assert.throws(() => uiMap.load(f.uiDir), (err) => err.code === 'EUIMAP' && err.problems.length === 2 && /\(\+1 more\)/.test(err.message));
    f.json('map.json', (map) => {
      map.v = 1;
      map.kitNeeds = [];
      map.screens[0].kind = 'popup';
      map.screens[1].roles = ['boss'];
      map.screens.push(Object.assign({}, map.screens[2]));
      map.flows[0].role = 'nobody';
      map.flows[1].steps = [];
    });
    assert.throws(() => uiMap.load(f.uiDir), (err) => {
      const text = err.problems.join('\n');
      return /kind must be one of/.test(text) && /role "boss" is not in roles/.test(text) && /screen "SC-003" is used twice/.test(text)
        && /role "nobody" is not in roles/.test(text) && /steps must be a list/.test(text);
    });
    f.write('map.json', '{ not json');
    assert.throws(() => uiMap.load(f.uiDir), (err) => err.code === 'EUIMAP' && /not JSON/.test(err.problems[0]));
    f.rm('map.json');
    assert.throws(() => uiMap.load(f.uiDir), (err) => err.code === 'EUIMAP' && err.problems[0] === 'map.json is missing');
  } finally {
    f.cleanup();
  }
});

test('ui-map: the skeleton of the plugin is a valid empty map', () => {
  const skeleton = require('../templates/ui/map.json');
  assert.deepEqual(uiMap.validate(skeleton), []);
  assert.deepEqual(uiMap.cells(skeleton), []);
});
