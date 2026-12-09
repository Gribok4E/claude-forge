'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const guides = require('../scripts/lib/guides');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge guides test '));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', '01', 'guide-filter.md'), 'utf8').replace(/\r\n/g, '\n');

function pluginWith(files) {
  const plugin = fs.mkdtempSync(path.join(root, 'plugin '));
  fs.mkdirSync(path.join(plugin, 'guides'));
  for (const name of Object.keys(files)) fs.writeFileSync(path.join(plugin, 'guides', name), files[name]);
  return plugin;
}

function ctxOf(plugin, control) {
  return { pluginRoot: plugin, feature: control ? { control } : null };
}

test('filter: tier S keeps the S block and drops the M and L blocks', () => {
  assert.deepStrictEqual(guides.filter(FIXTURE, { tier: 'S', depth: 'standard', repo: 'existing', ui: 'no' }),
    ['# Build', 'always 1', 'only S', 'existing repo', 'always 2']);
});

test('filter: tier M deep keeps the list block, the joined block and the deep block', () => {
  assert.deepStrictEqual(guides.filter(FIXTURE, { tier: 'M', depth: 'deep', repo: 'existing', ui: 'no' }),
    ['# Build', 'always 1', 'M or L', 'M and deep', 'deep', 'existing repo', 'always 2']);
});

test('filter: several keys in one marker are joined with "and"', () => {
  assert.ok(!guides.filter(FIXTURE, { tier: 'M', depth: 'standard', repo: 'new', ui: 'no' }).includes('M and deep'));
  assert.ok(!guides.filter(FIXTURE, { tier: 'L', depth: 'deep', repo: 'new', ui: 'no' }).includes('M and deep'));
});

test('filter: new product and existing repository', () => {
  const fresh = guides.filter(FIXTURE, { tier: 'L', depth: 'standard', repo: 'new', ui: 'yes' });
  assert.deepStrictEqual(fresh, ['# Build', 'always 1', 'M or L', 'new product', 'with screens', 'always 2']);
  const old = guides.filter(FIXTURE, { tier: 'L', depth: 'standard', repo: 'existing', ui: 'yes' });
  assert.ok(old.includes('existing repo') && !old.includes('new product'));
});

test('filter: marker lines are never printed; a key without a value keeps its blocks', () => {
  const all = guides.filter(FIXTURE, {});
  assert.ok(!all.some((line) => line.includes('forge:')));
  assert.strictEqual(all.length, 10);
  assert.deepStrictEqual(guides.filter(FIXTURE), all);
});

test('filter: CRLF, a BOM and spaces around a marker give the same lines', () => {
  const text = '\uFEFF' + FIXTURE.replace(/<!-- forge:end -->/g, '  <!--forge:end-->  ').replace(/\n/g, '\r\n');
  assert.deepStrictEqual(guides.filter(text, { tier: 'S', depth: 'standard', repo: 'existing', ui: 'no' }),
    ['# Build', 'always 1', 'only S', 'existing repo', 'always 2']);
});

test('filter: a nested block, an open block, a stray end and a bad condition are errors', () => {
  const nested = '<!-- forge:if tier=S -->\na\n<!-- forge:if depth=deep -->\nb\n<!-- forge:end -->\n<!-- forge:end -->\n';
  for (const text of [
    nested,
    '<!-- forge:if tier=S -->\na\n',
    'a\n<!-- forge:end -->\n',
    '<!-- forge:if size=S -->\na\n<!-- forge:end -->\n',
    '<!-- forge:if tier=XL -->\na\n<!-- forge:end -->\n',
    '<!-- forge:if tier -->\na\n<!-- forge:end -->\n',
  ]) {
    assert.throws(() => guides.filter(text, { tier: 'S' }), { code: 'EGUIDE' }, text);
  }
  assert.throws(() => guides.filter(nested, {}), /line 3: a forge:if block is inside the block of line 1/);
});

test('list: the guide names of the plugin copy, sorted; other files are ignored', () => {
  const plugin = pluginWith({ 'spec.md': 'x\n', 'build.md': 'x\n', 'notes.txt': 'x\n', 'Bad Name.md': 'x\n' });
  assert.deepStrictEqual(guides.list(ctxOf(plugin)), ['build', 'spec']);
  assert.deepStrictEqual(guides.list({ pluginRoot: path.join(root, 'missing') }), []);
});

test('read: takes the filter values from the feature record', () => {
  const plugin = pluginWith({ 'build.md': FIXTURE });
  const small = guides.read(ctxOf(plugin, { tier: 'S', depth: 'standard', repoType: 'existing', ui: false }), 'build');
  assert.deepStrictEqual(small, { lines: ['# Build', 'always 1', 'only S', 'existing repo', 'always 2'], cut: false });
  const deep = guides.read(ctxOf(plugin, { tier: 'M', depth: 'deep', repoType: 'new', ui: true }), 'build');
  assert.deepStrictEqual(deep.lines, ['# Build', 'always 1', 'M or L', 'M and deep', 'deep', 'new product', 'with screens', 'always 2']);
  const given = guides.read(ctxOf(plugin, { tier: 'M', depth: 'deep' }), 'build', { tier: 'S', depth: 'standard', repo: 'new', ui: 'no' });
  assert.deepStrictEqual(given.lines, ['# Build', 'always 1', 'only S', 'new product', 'always 2']);
});

test('read: ui not decided yet (null) keeps the ui blocks; no feature keeps every block', () => {
  const plugin = pluginWith({ 'build.md': FIXTURE });
  assert.ok(guides.read(ctxOf(plugin, { tier: 'M', depth: 'standard', repoType: 'existing', ui: null }), 'build').lines.includes('with screens'));
  assert.strictEqual(guides.read(ctxOf(plugin), 'build').lines.length, 10);
});

test('read: a missing guide, a bad name and another letter case throw ENOGUIDE', () => {
  const plugin = pluginWith({ 'build.md': FIXTURE });
  for (const name of ['spec', 'Build', '../build', 'build.md', '', undefined]) {
    assert.throws(() => guides.read(ctxOf(plugin), name), { code: 'ENOGUIDE' }, String(name));
  }
});

test('read: a guide over 150 lines is cut and says so', () => {
  const long = Array.from({ length: 200 }, (_, i) => 'line ' + (i + 1)).join('\n') + '\n';
  const edge = Array.from({ length: 150 }, (_, i) => 'line ' + (i + 1)).join('\n') + '\n';
  const plugin = pluginWith({ 'long.md': long, 'edge.md': edge });
  const cut = guides.read(ctxOf(plugin), 'long');
  assert.strictEqual(cut.lines.length, 150);
  assert.strictEqual(cut.lines[149], 'line 150');
  assert.strictEqual(cut.cut, true);
  assert.deepStrictEqual(guides.read(ctxOf(plugin), 'edge').cut, false);
  assert.strictEqual(guides.read(ctxOf(plugin), 'edge').lines.length, 150);
});

function combos() {
  const list = [];
  for (const tier of ['S', 'M', 'L']) {
    for (const depth of ['standard', 'deep']) {
      for (const repo of ['new', 'existing']) {
        for (const ui of ['yes', 'no']) list.push({ tier, depth, repo, ui });
      }
    }
  }
  return list;
}

function problemsOf(ctx) {
  const problems = [];
  for (const name of guides.list(ctx)) {
    for (const vars of combos()) {
      try {
        if (guides.read(ctx, name, vars).cut) problems.push(`${name}: over 150 lines for ${JSON.stringify(vars)}`);
      } catch (err) {
        problems.push(`${name}: ${err.message}`);
        break;
      }
    }
  }
  return problems;
}

test('the guide check finds a nested block and a card over 150 lines', () => {
  const long = '<!-- forge:if tier=L -->\n' + 'x\n'.repeat(151) + '<!-- forge:end -->\n';
  const plugin = pluginWith({
    'good.md': FIXTURE,
    'nested.md': '<!-- forge:if tier=S -->\n<!-- forge:if depth=deep -->\n<!-- forge:end -->\n<!-- forge:end -->\n',
    'long.md': long,
  });
  const problems = problemsOf(ctxOf(plugin));
  assert.strictEqual(problems.length, 9, problems.join('\n'));
  assert.ok(problems.slice(0, 8).every((line) => line.startsWith('long: over 150 lines for {"tier":"L"')));
  assert.strictEqual(problems[8], 'nested: line 2: a forge:if block is inside the block of line 1');
});

test('every guide of this plugin passes the filter and has at most 150 lines for each tier, depth, repo type and ui value', () => {
  assert.deepStrictEqual(problemsOf({ pluginRoot: path.join(__dirname, '..') }), []);
});

function withRecipes(plugin, files) {
  for (const rel of Object.keys(files)) {
    const file = path.join(plugin, 'recipes', ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, files[rel]);
  }
  return plugin;
}

test('recipes: the folders of recipes/ that hold a recipe.md, sorted', () => {
  const plugin = withRecipes(pluginWith({ 'spec.md': 'x\n' }), {
    'generic/recipe.md': '# Generic\n', 'dotnet-sqlserver/recipe.md': '# Dotnet\n', 'empty/quality.json': '{}\n', 'Bad Name/recipe.md': 'x\n', 'notes.md': 'x\n',
  });
  assert.deepStrictEqual(guides.recipes(ctxOf(plugin)), ['dotnet-sqlserver', 'generic']);
  assert.deepStrictEqual(guides.list(ctxOf(plugin)), ['spec']);
  assert.deepStrictEqual(guides.recipes(ctxOf(pluginWith({}))), []);
});

test('read: a recipe name prints recipes/<name>/recipe.md after the filter; a guide of the same name wins', () => {
  const plugin = withRecipes(pluginWith({ 'generic.md': '# The guide\n' }), {
    'generic/recipe.md': '# The recipe\n', 'dotnet-sqlserver/recipe.md': FIXTURE, 'empty/quality.json': '{}\n',
  });
  assert.deepStrictEqual(guides.read(ctxOf(plugin), 'generic').lines, ['# The guide']);
  assert.deepStrictEqual(guides.read(ctxOf(plugin, { tier: 'S' }), 'dotnet-sqlserver').lines, guides.filter(FIXTURE, { tier: 'S' }));
  for (const name of ['empty', 'recipe', 'dotnet-sqlserver/recipe', 'Generic']) {
    assert.throws(() => guides.read(ctxOf(plugin), name), { code: 'ENOGUIDE' }, name);
  }
});

test('every recipe of this plugin can be read as a guide and has at most 150 lines', () => {
  const ctx = { pluginRoot: path.join(__dirname, '..'), feature: null };
  for (const name of guides.recipes(ctx)) {
    const got = guides.read(ctx, name);
    assert.strictEqual(got.cut, false, name);
    assert.ok(got.lines.length > 0, name);
  }
});

test('ui-build guide: the plan holds both --product commands and a milestone 1 task runs gen --product', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'guides', 'ui-build.md'), 'utf8');
  assert.ok(!/not built in this version/.test(text), 'no "not built" line is left');
  assert.ok(!/no script writes them/.test(text));
  assert.match(text, /verify commands of every milestone and of finish hold `forgectl ui gen --product --check`, `forgectl ui check --product`/);
  assert.match(text, /a milestone 1 task runs `forgectl ui gen --product`/);
  assert.match(text, /Write `ui\/product\.json` in the plan step/);
});
