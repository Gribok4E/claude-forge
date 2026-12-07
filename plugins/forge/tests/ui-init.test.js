'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const uiInit = require('../scripts/lib/ui-init');
const uiHash = require('../scripts/lib/ui-hash');
const uiMap = require('../scripts/lib/ui-map');
const uiTokens = require('../scripts/lib/ui-tokens');
const { makeRepo } = require('./helpers/repo');
const { armFixture } = require('./helpers/store');

const EXTRACT = path.join(__dirname, 'fixtures', '10-frontend-track', 'extract');
const SPEC_UI = '# Spec\n\n- AC-001.1: Given invoices, when the clerk opens the list, then the page shows them. surface: web\n- AC-001.2: Given a sent invoice, then the customer gets a message. surface: email, print\n- AC-001.3 (withdrawn): old. surface: export\n';
const SPEC_NONE = '# Spec\n\n- AC-001.1: Given a job, when the timer fires, then the totals are computed again.\n';

function makeWorld(spec, tier) {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-uiinit-')));
  const write = (rel, text) => {
    const file = path.join(top, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  write('docs/inv/spec.md', spec);
  const ctx = { uiDir: path.join(top, 'docs', 'inv', 'ui'), top, specFile: path.join(top, 'docs', 'inv', 'spec.md'), control: { tier: tier || 'M' } };
  return { top, ctx, write, cleanup: () => fs.rmSync(top, { recursive: true, force: true }) };
}

function modeOf(spec, tier, setup, facts) {
  const world = makeWorld(spec, tier);
  try {
    if (setup) setup(world);
    return uiInit.decideMode(world.ctx, facts);
  } finally {
    world.cleanup();
  }
}

test('ui-init: mode table, one case per row', () => {
  const none = modeOf(SPEC_NONE, 'M');
  assert.equal(none.mode, 'none');
  assert.deepEqual(none.surfaces, {});
  const m = modeOf(SPEC_UI, 'M');
  assert.equal(m.mode, 'M');
  assert.deepEqual(m.surfaces, { web: 1, email: 1, print: 1 });
  assert.match(m.reasons.join(' '), /no kit yet/);
  assert.equal(modeOf(SPEC_UI, 'L').mode, 'M');
  assert.equal(modeOf(SPEC_UI, 'M', (w) => w.write('src/site.css', ':root {\n  --brand: #112233;\n}\n')).mode, 'M-existing');
  assert.equal(modeOf(SPEC_UI, 'L', (w) => w.write('docs/base/ui/kit/kit.json', '{"version":2}')).mode, 'M-existing');
  assert.equal(modeOf(SPEC_UI, 'M', (w) => w.write('App/MainPage.xaml', '<ContentPage />')).mode, 'flows-only');
  assert.equal(modeOf(SPEC_UI, 'S').mode, 'S-text');
  assert.equal(modeOf(SPEC_UI, 'S', (w) => w.write('docs/inv/ui/screens/SC-001-list.html', '<!doctype html>')).mode, 'S');
  const words = modeOf('- AC-001.1: Given a list, when the user clicks the button, then the dialog closes.\n', 'M');
  assert.equal(words.mode, 'M');
  assert.match(words.reasons[0], /1 AC lines use UI words and name no surface/);
});

test('ui-init: S to M above 3 screens, with a new component or a new flow', () => {
  const proto = (w) => w.write('docs/inv/ui/screens/SC-001-list.html', '<!doctype html>');
  const big = modeOf(SPEC_UI + '\nUI delta: SC-001, SC-002, SC-003, SC-004\n', 'S', proto);
  assert.equal(big.mode, 'M');
  assert.equal(big.raiseTier, true);
  assert.match(big.reasons.join(' '), /4 screens/);
  assert.equal(modeOf(SPEC_UI + '\nUI delta: SC-001, SC-002, SC-003\n', 'S', proto).mode, 'S');
  assert.match(modeOf(SPEC_UI + '\nThis needs a new component: timeline.\n', 'S', proto).reasons.join(' '), /1 new component/);
  assert.equal(modeOf(SPEC_UI, 'S', proto, { newFlow: true }).mode, 'M');
  assert.equal(modeOf(SPEC_UI, 'S', proto, { screens: 9, kit: true }).mode, 'M-existing');
  assert.equal(uiInit.isLighter('S', 'M'), true);
  assert.equal(uiInit.isLighter('M', 'S'), false);
  assert.equal(uiInit.isLighter('M', 'M'), false);
  assert.throws(() => uiInit.isLighter('XL', 'M'), { code: 'EUIMODE' });
});

test('ui-init: extract reads 4 sources and writes partial tokens that build', () => {
  const world = makeWorld(SPEC_UI);
  try {
    fs.cpSync(EXTRACT, path.join(world.top, 'src', 'theme'), { recursive: true });
    world.write('node_modules/x/x.css', ':root { --ignored: #000000; }');
    world.write('docs/other/ui/kit/tokens.css', ':root { --also-ignored: #000000; }');
    const dry = uiInit.extract(world.ctx, { write: false });
    assert.equal(fs.existsSync(path.join(world.ctx.uiDir, 'kit')), false);
    const result = uiInit.extract(world.ctx);
    assert.deepEqual(result, dry);
    assert.equal(result.origin, 'extracted-partial');
    const byToken = Object.fromEntries(result.table.map((row) => [row.token, row]));
    assert.equal(byToken['color.brand-primary'].value, '#0b6b73');
    assert.equal(byToken['color.brand-primary'].source, 'src/theme/vars.css:2');
    assert.equal(byToken['space.page-gap'].value, '16px');
    assert.equal(byToken['radius.card-radius'].value, '6px');
    assert.equal(byToken['color.mint-500'].source, 'src/theme/tailwind.css:3');
    assert.equal(byToken['font.font-sans'].value, '"Inter", sans-serif');
    assert.equal(byToken['color.danger'].source, 'src/theme/bootstrap.css:2');
    assert.equal(byToken['radius.border-radius'].value, '0.375rem');
    assert.equal(byToken['color.secondary'].value, '#594AE2');
    assert.equal(byToken['radius.default-border-radius'].source, 'src/theme/AppTheme.cs:12');
    assert.equal(result.found, result.table.length);
    assert.equal(result.table.some((row) => /ignored|derived/.test(row.token)), false);
    const kit = JSON.parse(fs.readFileSync(path.join(world.ctx.uiDir, 'kit', 'kit.json'), 'utf8'));
    assert.equal(kit.origin, 'extracted-partial');
    const built = uiTokens.build(world.ctx.uiDir);
    assert.deepEqual(built.errors, []);
    assert.match(built.css, /--color-secondary: #594ae2;/);
    assert.match(built.css, /--font-font-sans: "Inter", sans-serif;/);
  } finally {
    world.cleanup();
  }
});

test('ui-init: no kit to extract gives origin seed and writes nothing', () => {
  const world = makeWorld(SPEC_UI);
  try {
    world.write('src/app.css', 'body { color: #000; }');
    assert.deepEqual(uiInit.extract(world.ctx), { origin: 'seed', found: 0, table: [] });
    assert.equal(fs.existsSync(path.join(world.ctx.uiDir, 'kit')), false);
    assert.equal(uiInit.pickBase(world.ctx), null);
  } finally {
    world.cleanup();
  }
});

test('ui-init: pickBase takes the newest kit of another feature', () => {
  const world = makeWorld(SPEC_UI);
  try {
    world.write('docs/alpha/ui/kit/kit.json', '{"version":2}');
    world.write('docs/beta/ui/kit/kit.json', '{"version":5}');
    world.write('docs/broken/ui/kit/kit.json', '{ nope');
    world.write('docs/inv/ui/kit/kit.json', '{"version":9}');
    assert.deepEqual(uiInit.pickBase(world.ctx), { dir: 'docs/beta/ui/kit', version: 5 });
  } finally {
    world.cleanup();
  }
});

test('ui-init: copySeed, copyRuntime and writeSkeleton for an armed feature; nothing is overwritten', () => {
  const repo = makeRepo({ files: { 'README.md': 'x\n' } });
  try {
    const ctx = armFixture(repo, { feature: 'inv', tier: 'M' });
    const uiDir = uiMap.paths(ctx).uiDir;
    assert.equal(uiDir, path.join(repo.top, 'docs', 'inv', 'ui'));
    const seed = uiInit.copySeed(ctx);
    assert.equal(seed.components, 24);
    assert.equal(seed.files.filter((rel) => /^components\/.+\.css$/.test(rel)).length, 25);
    assert.equal(seed.files.filter((rel) => rel.startsWith('patterns/')).length, 6);
    assert.equal(seed.files.filter((rel) => rel.startsWith('icons/')).length, 24);
    assert.equal(seed.files.filter((rel) => rel.startsWith('templates/')).length, 7);
    assert.equal(seed.files.filter((rel) => rel.startsWith('tokens/')).length, 3);
    fs.writeFileSync(path.join(uiDir, 'kit', 'components', 'button.css'), '.kit-button {}\n');
    assert.deepEqual(uiInit.copySeed(ctx).files, []);
    assert.equal(fs.readFileSync(path.join(uiDir, 'kit', 'components', 'button.css'), 'utf8'), '.kit-button {}\n');
    assert.deepEqual(uiInit.copyRuntime(ctx).sort(), ['kit/runtime/pin.js', 'kit/runtime/render.js', 'kit/runtime/shell.css', 'kit/runtime/shell.js']);
    for (const name of ['shell.js', 'shell.css', 'pin.js', 'render.js']) {
      assert.match(fs.readFileSync(path.join(uiDir, 'kit', 'runtime', name), 'utf8').split('\n')[0], /^\/\* forge-ui-runtime \d+\.\d+\.\d+ \*\/$/);
    }
    assert.deepEqual(uiInit.writeSkeleton(ctx), ['review/.gitignore', 'map.json', 'formats.json']);
    assert.equal(fs.readFileSync(path.join(uiDir, 'review', '.gitignore'), 'utf8'), '*\n');
    assert.deepEqual(uiMap.cells(uiMap.load(uiDir)), []);
    assert.deepEqual(uiInit.writeSkeleton(ctx), []);
    const kitHash = uiHash.gateHash(uiDir, 'ui-kit');
    assert.ok(kitHash.files > 80);
    assert.deepEqual(uiTokens.build(uiDir).errors, []);
  } finally {
    repo.cleanup();
  }
});

test('ui-init: the runtime files equal a released entry of runtime-hashes.json', () => {
  const table = require('../templates/ui/runtime-hashes.json');
  const version = uiInit.runtimeVersion();
  assert.match(version, /^\d+\.\d+\.\d+$/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-rt-'));
  try {
    const files = uiInit.runtimeFiles();
    for (const name of Object.keys(files)) {
      fs.writeFileSync(path.join(dir, name), files[name]);
      assert.equal(uiHash.fileHash(path.join(dir, name)), (table[version] || {})[name],
        name + ' changed: raise the version in line 1 of templates/ui/runtime/*.{js,css} and add its hashes to templates/ui/runtime-hashes.json');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ui-init: no file of the seed kit or the runtime names an outside address', () => {
  const root = path.join(uiInit.UI_TEMPLATES);
  for (const rel of uiHash.listFiles(root, '', [])) {
    const text = fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');
    const found = (text.match(/https?:\/\/[^\s"')]+/g) || []).filter((url) => !(rel.endsWith('.svg') && url === 'http://www.w3.org/2000/svg'));
    assert.deepEqual(found, [], rel);
  }
});
