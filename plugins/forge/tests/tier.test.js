'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sabotage = require('./fixtures/03-intake-discover-spec/sabotage');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge tier test ')));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const BASE = { features: 1, req: 1, areas: 1, data: 'none', contract: 'none', component: 'no', ui: 'none', routes: 'no', tags: [], files: 2, lines: 20 };

/** [name, changes to BASE, repo kind, tier, depth, quick hint]. */
const TABLE = [
  ['typo fix', {}, 'existing', 'S', 'standard', true],
  ['rounding fix in one function (money)', { tags: ['money'] }, 'existing', 'S', 'standard', false],
  ['3 requirements, 1 area', { req: 3, files: 9, lines: 300 }, 'existing', 'S', 'standard', false],
  ['4 requirements', { req: 4 }, 'existing', 'M', 'standard', false],
  ['2 areas', { areas: 2 }, 'existing', 'M', 'standard', false],
  ['new nullable column', { data: 'additive' }, 'existing', 'M', 'standard', false],
  ['one new endpoint in an existing API', { contract: 'add', req: 2 }, 'existing', 'S', 'standard', false],
  ['breaking contract and money', { contract: 'break', tags: ['money'] }, 'existing', 'M', 'deep', false],
  ['new screens', { ui: 'new', req: 3 }, 'existing', 'M', 'standard', false],
  ['new component', { component: 'yes' }, 'existing', 'M', 'standard', false],
  ['new product, small', { req: 1 }, 'new', 'M', 'standard', false],
  ['new product with payments and users', { req: 9, areas: 3, component: 'yes', tags: ['money', 'personal-data'] }, 'new', 'M', 'deep', false],
  ['two features in an existing repo', { features: 2, req: 8 }, 'existing', 'M', 'standard', false],
  ['two features in a new product', { features: 2, req: 8 }, 'new', 'L', 'standard', false],
  ['three features in an existing repo', { features: 3, req: 9 }, 'existing', 'L', 'standard', false],
  ['product: 4 features, money and personal data', { features: 4, req: 30, areas: 5, component: 'yes', tags: ['money', 'personal-data'] }, 'new', 'L', 'deep', false],
  ['13 requirements', { req: 13 }, 'existing', 'L', 'standard', false],
  ['12 requirements stay M', { req: 12 }, 'existing', 'M', 'standard', false],
  ['data migration and permissions', { data: 'migrate', tags: ['permissions'], req: 5 }, 'existing', 'M', 'deep', false],
  ['one deep reason is not enough', { req: 4, tags: ['money'] }, 'existing', 'M', 'standard', false],
  ['S never goes deep', { tags: ['money', 'permissions'] }, 'existing', 'S', 'standard', false],
];

/** True when a copy of tier.js gives a wrong row. */
function tableFails(libDir) {
  const tier = require(path.join(libDir, 'tier.js'));
  return TABLE.some(([, change, kind, want, depth, quick]) => {
    const got = tier.proposeTier(Object.assign({}, BASE, change), kind);
    return got.tier !== want || got.depth !== depth || got.quickHint !== quick;
  });
}

const tier = require('../scripts/lib/tier');

test('proposeTier: every row of the rule table', () => {
  for (const [name, change, kind, want, depth, quick] of TABLE) {
    const got = tier.proposeTier(Object.assign({}, BASE, change), kind);
    assert.deepStrictEqual([got.tier, got.depth, got.quickHint], [want, depth, quick], name);
    assert.ok(got.why.length > 0, name + ': a reason is given');
  }
});

test('proposeTier: split advice, quick hint limits and the attacker at tier S', () => {
  const run = (change, kind) => tier.proposeTier(Object.assign({}, BASE, change), kind || 'existing');
  assert.strictEqual(run({ features: 2 }).split, true);
  assert.strictEqual(run({}).split, false);
  assert.strictEqual(run({ files: 6 }).quickHint, false);
  assert.strictEqual(run({ lines: 151 }).quickHint, false);
  assert.strictEqual(run({ files: undefined }).quickHint, false, 'unknown files = no hint');
  assert.strictEqual(run({ lines: undefined }).quickHint, false, 'unknown lines = no hint');
  assert.strictEqual(run({ contract: 'add' }).quickHint, false);
  assert.strictEqual(run({}).attackerAtS, false);
  assert.strictEqual(run({ contract: 'add' }).attackerAtS, true);
  assert.strictEqual(run({ routes: 'yes' }).attackerAtS, true);
  assert.strictEqual(run({ tags: ['state'] }).attackerAtS, true);
  assert.strictEqual(run({ req: 4, routes: 'yes' }).attackerAtS, false, 'only tier S uses the flag');
  assert.deepStrictEqual(run({ data: 'migrate', contract: 'break', req: 4 }).depthWhy, ['existing data is migrated', 'breaking contract change']);
});

test('parseShape and formatShape: round trip, both separators, optional keys', () => {
  const text = 'features=1,req=2,areas=1,data=none,contract=add,component=no,ui=none,routes=yes,tags=money+state,files=2,lines=20';
  const shape = tier.parseShape(text);
  assert.deepStrictEqual(shape, { features: 1, req: 2, areas: 1, data: 'none', contract: 'add', component: 'no', ui: 'none', routes: 'yes', tags: ['money', 'state'], files: 2, lines: 20 });
  assert.strictEqual(tier.formatShape(shape), text);
  const short = tier.parseShape('features=1; req=2; areas=1; data=none; contract=add; component=no; ui=none');
  assert.deepStrictEqual(short.tags, []);
  assert.strictEqual(short.routes, undefined);
  assert.strictEqual(tier.formatShape(short), 'features=1,req=2,areas=1,data=none,contract=add,component=no,ui=none');
});

test('parseShape: bad input gives one line per error and never a shape', () => {
  const bad = tier.parseShape('features=1,req=0,areas=1,data=big,contract=add,component=no,ui=none');
  assert.deepStrictEqual(bad.error, ['req must be a whole number >= 1', 'data must be one of: none, additive, migrate']);
  assert.deepStrictEqual(tier.parseShape('req=2').error.length, 6, 'each missing key is named');
  assert.match(tier.parseShape('features=1,req=1,areas=1,data=none,contract=none,component=no,ui=none,tags=gold').error[0], /^unknown tag: gold/);
  assert.match(tier.parseShape('features=1,req=1,areas=1,data=none,contract=none,component=no,ui=none,size=3').error[0], /^unknown key: size/);
  assert.match(tier.parseShape('features=1,features=2,req=1,areas=1,data=none,contract=none,component=no,ui=none').error[0], /features is given twice/);
  assert.match(tier.parseShape('features=1.5,req=1,areas=1,data=none,contract=none,component=no,ui=none').error[0], /features must be a whole number/);
  assert.match(tier.parseShape('features').error[0], /must have the form key=value/);
  assert.ok(tier.parseShape('').error && tier.parseShape(null).error);
});

test('tierRank and baseGates', () => {
  assert.deepStrictEqual(['S', 'M', 'L', 'X'].map(tier.tierRank), [0, 1, 2, -1]);
  assert.deepStrictEqual(tier.baseGates('S'), ['spec', 'finish']);
  assert.deepStrictEqual(tier.baseGates('M'), ['spec', 'design', 'plan', 'finish']);
  assert.deepStrictEqual(tier.baseGates('L'), ['product']);
});

test('sabotage: every broken copy of tier.js fails the rule table', () => {
  const libDir = sabotage.copyLib(path.join(root, 'copy'));
  assert.strictEqual(tableFails(libDir), false, 'the clean copy passes');
  for (const variant of sabotage.TIER) assert.ok(sabotage.caught(libDir, variant, tableFails), 'not caught: ' + variant[1]);
});
