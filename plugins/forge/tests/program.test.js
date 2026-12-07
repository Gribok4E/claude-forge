'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { isolateGit } = require('./helpers/store');
const store = require('../scripts/lib/store');
const gitLib = require('../scripts/lib/git');
const program = require('../scripts/lib/program');
const card = require('../scripts/cards/program');
const { makeProgram, ROADMAP } = require('./fixtures/04-program/world');
const { makeWorld } = require('./fixtures/04-design-plan-tiers/world');

isolateGit();

const worlds = [];
test.after(() => worlds.forEach((world) => world.repo.cleanup()));

function world(options) {
  const made = makeProgram(options);
  worlds.push(made);
  return made;
}

function ids(problems) {
  return problems.map((item) => item.id);
}

function stateMap(ctx) {
  const out = {};
  for (const row of program.itemStates(ctx)) out[row.id] = row.state;
  return out;
}

// #region Parse

test('parseRoadmap: items, later line, branch model and name', () => {
  const roadmap = program.parseRoadmap(ROADMAP);
  assert.deepStrictEqual(roadmap.errors, []);
  assert.strictEqual(roadmap.name, 'Billing');
  assert.deepStrictEqual(roadmap.items.map((item) => item.id), ['F-00', 'F-01', 'F-02', 'F-03']);
  assert.deepStrictEqual(roadmap.items[2], {
    id: 'F-02', title: 'Export', kind: 'feature', covers: ['R-002'], dependsOn: ['F-01'], tier: 'S', size: 'S', risk: 'low', hot: [], slug: 'export',
  });
  assert.deepStrictEqual(roadmap.items[1].hot, ['invoice-schema']);
  assert.deepStrictEqual(roadmap.later, ['R-004']);
  assert.deepStrictEqual(roadmap.model, { value: 'integration', d: 'D-011' });
});

test('parseRoadmap: CRLF text, a template row and a table in a code fence', () => {
  const text = ROADMAP.replace('| F-03 |', '| <F-nn> | <title> | feature | - | - | M | M | low | - |\n| F-03 |').replace(/\n/g, '\r\n') + '\r\n```\r\n| F-09 | x |\r\n```\r\n';
  const roadmap = program.parseRoadmap(text);
  assert.deepStrictEqual(roadmap.items.map((item) => item.id), ['F-00', 'F-01', 'F-02', 'F-03']);
  assert.deepStrictEqual(roadmap.later, ['R-004']);
});

test('parseRoadmap: a missing section or column is an error, never a throw', () => {
  assert.deepStrictEqual(program.parseRoadmap('# Roadmap: x\n').errors, ['the section "## Items" is missing']);
  assert.deepStrictEqual(program.parseRoadmap('## Items\n\ntext\n').errors, ['the section "Items" has no table']);
  assert.match(program.parseRoadmap('## Items\n\n| Item | Title |\n|---|---|\n| F-00 | P |\n').errors[0], /has no column "kind", "covers"/);
  assert.deepStrictEqual(program.parseRoadmap(null).items, []);
});

test('parseRoadmap: an item ID never matches FL- or FD- IDs', () => {
  const w = world();
  w.edit('roadmap', '| F-02 | Export |', '| FL-02 | Export |');
  assert.ok(program.lintProgram(w.ctx).some((item) => item.id === 'L3' && /FL-02: an item ID has the form F-nn/.test(item.msg)));
});

test('productRequirements: only the lines of the section Requirements define an R', () => {
  assert.deepStrictEqual(program.productRequirements('## Goals\n\n- R-009 no\n\n## Requirements\n\n- R-001 a (see R-007)\n* R-002 b\nR-003 c\n- R-001 again\n'), ['R-001', 'R-002', 'R-003']);
});

// #endregion

// #region Lint

test('lintProgram: the good documents have no problem', () => {
  assert.deepStrictEqual(program.lintProgram(world().ctx), []);
});

test('lintProgram: an R without an item is red; "later" covers it', () => {
  const w = world();
  w.edit('roadmap', 'later: R-004', 'later: none');
  const problems = program.lintProgram(w.ctx);
  assert.deepStrictEqual(ids(problems), ['L2']);
  assert.match(problems[0].msg, /^R-004: no item covers it/);
  w.edit('roadmap', '| R-003 |', '| R-003, R-004, R-077 |');
  assert.match(program.lintProgram(w.ctx)[0].msg, /F-03 covers R-077, which product\.md does not define/);
});

test('lintProgram: a cycle and an unknown dependency are red', () => {
  const w = world();
  w.edit('roadmap', '| F-01 | Invoices | feature | R-001 | F-00 |', '| F-01 | Invoices | feature | R-001 | F-00, F-02 |');
  const cycle = program.lintProgram(w.ctx);
  assert.deepStrictEqual(ids(cycle), ['L4']);
  assert.match(cycle[0].msg, /the items F-01, F-02 depend on each other in a circle/);
  const other = world();
  other.edit('roadmap', '| R-003 | F-00 |', '| R-003 | F-00, F-07 |');
  assert.match(program.lintProgram(other.ctx)[0].msg, /F-03 depends on F-07, which is not an item/);
});

test('lintProgram: the F-00 rule of a new product; an existing repo needs no platform', () => {
  const w = world();
  w.edit('roadmap', '| R-003 | F-00 |', '| R-003 | - |');
  assert.match(program.lintProgram(w.ctx)[0].msg, /^F-03 does not depend on F-00/);
  const two = world();
  two.edit('roadmap', '| F-03 | Dunning | feature |', '| F-03 | Dunning | platform |');
  assert.deepStrictEqual(ids(program.lintProgram(two.ctx)), ['L5', 'L5']);
  const none = ROADMAP.replace(/\| F-00 .*\n/, '').replace(/\| F-00 \|/g, '| - |');
  assert.match(program.lintProgram(world({ texts: { roadmap: none } }).ctx)[0].msg, /a new product needs the platform item F-00/);
  assert.deepStrictEqual(program.lintProgram(world({ repoType: 'existing', texts: { roadmap: none } }).ctx), []);
});

test('lintProgram: IDs are unique, tier is S or M, the kind is known, titles differ', () => {
  const w = world();
  w.edit('roadmap', '| F-02 | Export | feature | R-002 | F-01 | S |', '| F-01 | Invoices | job | R-002 | F-00 | L |');
  assert.deepStrictEqual(ids(program.lintProgram(w.ctx)), ['L3', 'L6', 'L6', 'L9']);
});

test('lintProgram: the branch model needs a decision of the user', () => {
  const w = world();
  w.edit('roadmap', 'branch model: integration (D-011)', 'branch model: integration (D-008)');
  assert.match(program.lintProgram(w.ctx)[0].msg, /^D-008 was picked by forge/);
  w.edit('roadmap', 'branch model: integration (D-008)', 'branch model: trunk (D-011)');
  assert.match(program.lintProgram(w.ctx)[0].msg, /Use integration or host/);
  w.edit('roadmap', 'branch model: trunk (D-011)', 'no model');
  assert.deepStrictEqual(ids(program.lintProgram(w.ctx)), ['L8']);
  w.edit('roadmap', 'no model', 'branch model: host (D-099)');
  assert.match(program.lintProgram(w.ctx)[0].msg, /D-099 is not in decisions\.md/);
});

test('lintProgram: a missing document, a budget and a branch that is no program', () => {
  const w = world({ texts: { product: null } });
  assert.match(program.lintProgram(w.ctx)[0].msg, /^product\.md does not exist/);
  const long = world();
  long.write('roadmap', long.read('roadmap') + Array.from({ length: 101 }, (_, n) => `line ${n}`).join('\n\n') + '\n');
  assert.match(program.lintProgram(long.ctx).find((item) => item.id === 'L7').msg, /roadmap\.md has 10\d prose lines, budget 100/);
  const plain = makeWorld();
  worlds.push(plain);
  assert.deepStrictEqual(ids(program.lintProgram(plain.ctx)), ['L1']);
});

// #endregion

// #region States, start, drift

test('itemStates: computed from the registry and from the finished documents; a squash merge counts', () => {
  const w = world();
  w.approve();
  assert.deepStrictEqual(stateMap(w.ctx), { 'F-00': 'ready', 'F-01': 'planned', 'F-02': 'planned', 'F-03': 'planned' });
  const own = w.feature('F-00', '2026-12-01-platform');
  assert.strictEqual(stateMap(own)['F-00'], 'active');
  assert.strictEqual(program.itemStates(own)[0].branch, 'feature/2026-12-01-platform');
  w.finish(own, '2026-12-01-platform');
  assert.strictEqual(stateMap(own)['F-00'], 'waiting-for-merge', 'an item that is not merged is not done');
  assert.strictEqual(stateMap(own)['F-01'], 'planned');
  const main = w.squash('2026-12-01-platform');
  assert.strictEqual(gitLib.isAncestor(w.repo.top, 'feature/2026-12-01-platform', 'main'), false, 'after a squash merge the branch is no ancestor');
  assert.deepStrictEqual(stateMap(main), { 'F-00': 'done', 'F-01': 'ready', 'F-02': 'planned', 'F-03': 'ready' });
});

test('itemStates: done by the folder name alone, after the feature record is gone', () => {
  const w = world();
  w.approve();
  w.repo.write('docs/export/verify.md', '| Gate | When |\n|---|---|\n| `finish` | 2026-12-05 |\n');
  w.repo.write('docs/pla-7-platform/verify.md', '| Gate | When |\n|---|---|\n| plan | 2026-12-05 |\n');
  w.repo.commit('docs');
  const states = stateMap(w.fresh());
  assert.strictEqual(states['F-02'], 'done');
  assert.strictEqual(states['F-00'], 'ready', 'a verify.md without a finish row is not done');
});

test('itemStates: no program gives an empty list; a feature of a program sees the same states', () => {
  const plain = makeWorld();
  worlds.push(plain);
  assert.deepStrictEqual(program.itemStates(plain.ctx), []);
  assert.strictEqual(program.programOf(plain.ctx), null);
  const w = world();
  w.approve();
  const own = w.feature('F-00', '2026-12-01-platform');
  assert.strictEqual(program.programOf(own).own, false);
  assert.strictEqual(program.itemStates(own).length, 4);
});

test('checkStart: refuses before the approval, an unknown item and a dependency that is not merged', () => {
  const w = world();
  const sha = w.repo.git(['rev-parse', 'HEAD']);
  assert.match(program.checkStart(w.ctx, 'F-00', sha).msg, /^The gate product is not approved/);
  w.approve();
  assert.deepStrictEqual(program.checkStart(w.ctx, 'F-00', sha), { ok: true, missing: [], msg: '' });
  assert.strictEqual(program.checkStart(w.ctx, 'F-09', sha).msg, 'F-09 is not an item of the approved roadmap.');
  assert.deepStrictEqual(program.checkStart(w.ctx, 'F-01', sha), {
    ok: false, missing: ['F-00'],
    msg: 'F-01 depends on F-00, which is not on main yet (state: ready). Merge it first, or ask the user about a stacked start.',
  });
  const own = w.feature('F-00', '2026-12-01-platform');
  w.finish(own, '2026-12-01-platform');
  const tip = w.repo.git(['rev-parse', 'HEAD']);
  w.repo.git(['switch', '-q', 'main']);
  const main = w.fresh();
  assert.match(program.checkStart(main, 'F-01', sha).msg, /F-00, which is not on main yet \(state: waiting-for-merge\)/);
  assert.match(program.checkStart(main, 'F-00', sha).msg, /^F-00 is already started on the branch feature\/2026-12-01-platform/);
  assert.strictEqual(program.checkStart(main, 'F-01', tip).ok, true, 'a stacked start from the tip of the dependency branch');
  const merged = w.squash('2026-12-01-platform');
  assert.strictEqual(program.checkStart(merged, 'F-01', w.repo.git(['rev-parse', 'HEAD'])).ok, true);
  assert.match(program.checkStart(merged, 'F-00', w.repo.git(['rev-parse', 'HEAD'])).msg, /^F-00 is done/);
});

test('checkStart: a branch without a program is refused', () => {
  const plain = makeWorld();
  worlds.push(plain);
  assert.deepStrictEqual(program.checkStart(plain.ctx, 'F-01', 'HEAD'), { ok: false, missing: [], msg: 'Only a program (tier L) has roadmap items. This branch has none.' });
});

test('a branch with no record finds the program by name: slot checkout or the default branch of the model host', () => {
  const w = world();
  w.approve();
  const sha = w.repo.git(['rev-parse', 'HEAD']);
  w.repo.git(['switch', '-q', '-c', 'feature/2026-12-01-platform']);
  const bare = w.fresh();
  assert.strictEqual(bare.feature, null);
  assert.strictEqual(program.programOf(bare), null);
  assert.deepStrictEqual(program.programNames(bare), ['billing']);
  const name = program.programNames(bare)[0];
  const found = program.programOf(bare, { program: name });
  assert.strictEqual(found.own, false);
  assert.strictEqual(found.docsRoot, 'docs');
  assert.match(program.checkStart(bare, 'F-00', sha).msg, /^Only a program/);
  assert.deepStrictEqual(program.checkStart(bare, 'F-00', sha, { program: name }), { ok: true, missing: [], msg: '' });
  assert.deepStrictEqual(program.checkStart(bare, 'F-01', sha, { program: name }).missing, ['F-00']);
  assert.strictEqual(program.itemStates(bare, { program: name }).length, 4);
  assert.deepStrictEqual(program.drift(bare, 'HEAD', { program: name }), { ok: true, changed: [], approved: true });
  assert.match(program.programHashes(bare, 'HEAD', { program: name }).product, /^sha256:/);
  assert.strictEqual(program.checkStart(bare, 'F-00', sha, { program: 'nothing' }).msg, 'nothing is not a program (tier L) of this repository.');
  assert.strictEqual(program.programOf(bare, { program: '../x' }), null);
});

test('programOf: a named program that is not the one of the branch is read from its record; a feature is no program', () => {
  const w = world();
  w.approve();
  const name = w.ctx.feature.name;
  assert.strictEqual(program.programOf(w.ctx, { program: name }).own, true);
  const own = w.feature('F-00', '2026-12-01-platform');
  assert.strictEqual(program.programOf(own, { program: name }).own, false);
  assert.strictEqual(program.programOf(own, { program: '2026-12-01-platform' }), null);
  assert.deepStrictEqual(program.programNames(own), [name]);
});

test('drift: a program document committed after the approval is found, also from a feature branch', () => {
  const w = world();
  assert.deepStrictEqual(program.drift(w.ctx), { ok: false, changed: [], approved: false });
  w.approve();
  assert.deepStrictEqual(program.drift(w.ctx), { ok: true, changed: [], approved: true });
  const before = program.programHashes(w.ctx);
  assert.match(before.product, /^sha256:/);
  w.edit('architecture', 'Only an accountant may call the export.', 'Anybody may call the export.');
  assert.strictEqual(program.drift(w.ctx).ok, true, 'the file of the checkout does not count, HEAD does');
  w.repo.commit('docs: architecture');
  assert.deepStrictEqual(program.drift(w.fresh()), { ok: false, changed: ['architecture.md'], approved: true });
  assert.notStrictEqual(program.programHashes(w.ctx).architecture, before.architecture);
  assert.match(program.checkStart(w.ctx, 'F-00', 'HEAD').msg, /^architecture\.md changed after the approval of the gate product/);
  const own = w.feature('F-00', '2026-12-01-platform');
  assert.deepStrictEqual(program.drift(own).changed, ['architecture.md']);
});

// #endregion

// #region Parallel

test('parallelSets: no dependency path and no shared hot area', () => {
  const items = program.parseRoadmap(ROADMAP).items;
  assert.deepStrictEqual(program.parallelSets(items), [['F-01', 'F-03'], ['F-02', 'F-03']]);
  const hot = items.map((item) => (item.id === 'F-03' ? Object.assign({}, item, { hot: ['Invoice-Schema'] }) : item));
  assert.deepStrictEqual(program.parallelSets(hot), [['F-02', 'F-03']]);
  const free = [{ id: 'F-01', dependsOn: [], hot: [] }, { id: 'F-02', dependsOn: [], hot: [] }, { id: 'F-03', dependsOn: [], hot: [] }];
  assert.deepStrictEqual(program.parallelSets(free), [['F-01', 'F-02', 'F-03']]);
  assert.deepStrictEqual(program.parallelSets(null), []);
});

// #endregion

// #region Card and record

test('card program: a branch with no record shows the roadmap of the only program; two programs give no line', () => {
  const w = world();
  w.approve();
  w.repo.git(['switch', '-q', '-c', 'chore/readme']);
  const bare = w.fresh();
  assert.strictEqual(bare.feature, null);
  assert.deepStrictEqual(card.status(bare), [
    'program billing | roadmap: F-00 ready, F-01 planned, F-02 planned, F-03 planned',
    'ready to start: F-00 -> forgectl guide program, step 5',
  ]);
  const real = program.programNames;
  program.programNames = () => ['billing', 'shop'];
  try {
    assert.deepStrictEqual(card.status(bare), []);
  } finally {
    program.programNames = real;
  }
});

test('baseOf: integration uses the program branch, host the default branch, the record wins after the approval', () => {
  const found = { control: { branch: 'program/billing', base: { ref: 'main' }, extra: {} } };
  assert.deepStrictEqual(program.baseOf(found, { model: { value: 'integration' } }), { model: 'integration', baseBranch: 'program/billing' });
  assert.deepStrictEqual(program.baseOf(found, { model: { value: 'host' } }), { model: 'host', baseBranch: 'main' });
  assert.deepStrictEqual(program.baseOf(found, null), { model: 'integration', baseBranch: 'program/billing' });
  found.control.extra = { branchModel: 'host', baseBranch: 'develop' };
  assert.deepStrictEqual(program.baseOf(found, { model: { value: 'integration' } }), { model: 'host', baseBranch: 'develop' });
});

test('card program: the roadmap line, the next line, the stacked line; never more than 2 lines', () => {
  const w = world();
  w.approve();
  assert.deepStrictEqual(card.status(w.ctx), [
    'roadmap: F-00 ready, F-01 planned, F-02 planned, F-03 planned',
    'ready to start: F-00 -> forgectl guide program, step 5',
  ]);
  const own = w.feature('F-00', '2026-12-01-platform');
  assert.deepStrictEqual(card.status(own), ['program billing: F-00 active (feature/2026-12-01-platform)']);
  w.finish(own, '2026-12-01-platform');
  const tip = w.repo.git(['rev-parse', 'HEAD']);
  const next = w.feature('F-01', '2026-12-02-invoices', { stackedOn: { branch: 'feature/2026-12-01-platform', tip } });
  assert.deepStrictEqual(card.status(next), ['program billing: F-01 active (feature/2026-12-02-invoices)']);
  w.repo.git(['switch', '-q', 'main']);
  assert.match(card.status(w.fresh())[1], /^waiting for the merge by the user: F-00 \(feature\/2026-12-01-platform\)/);
  const merged = w.squash('2026-12-01-platform');
  assert.deepStrictEqual(card.status(merged), [
    'roadmap: F-00 done, F-01 active (feature/2026-12-02-invoices), F-02 planned, F-03 ready',
    `F-01 was stacked on feature/2026-12-01-platform, which is merged. The user runs: git rebase --onto main ${tip} feature/2026-12-02-invoices`,
  ]);
  assert.strictEqual(card.name, 'program');
  const plain = makeWorld();
  worlds.push(plain);
  assert.deepStrictEqual(card.status(plain.ctx), []);
  assert.deepStrictEqual(card.status(null), []);
  assert.ok(store.listFeatures(merged.repo).length >= 3);
});

// #endregion

// #region Guide and templates

const ROOT = path.join(__dirname, '..');
const readPlugin = (...names) => fs.readFileSync(path.join(ROOT, ...names), 'utf8');

test('templates: roadmap.md parses, product.md has requirements, architecture.md has the 10 sections of its profile', () => {
  const roadmap = program.parseRoadmap(readPlugin('templates', 'roadmap.md'));
  assert.deepStrictEqual(roadmap.errors, []);
  assert.deepStrictEqual(roadmap.items.map((item) => [item.id, item.kind]), [['F-00', 'platform'], ['F-01', 'feature']]);
  assert.deepStrictEqual(program.productRequirements(readPlugin('templates', 'product.md')), ['R-001', 'R-002']);
  for (const head of ['Goals', 'Non-goals', 'Users and roles', 'Requirements', 'Numbers', 'Assumptions', 'Not yet specified']) {
    assert.ok(readPlugin('templates', 'product.md').includes(`\n## ${head}\n`), head);
  }
  const designdoc = require('../scripts/lib/designdoc');
  const wanted = designdoc.SECTIONS.filter((row) => row.profiles.includes('architecture')).map((row) => `## ${row.id} ${row.title}`);
  const found = readPlugin('templates', 'architecture.md').split(/\r?\n/).filter((line) => line.startsWith('## '));
  assert.deepStrictEqual(found, wanted);
  assert.strictEqual(wanted.length, 10);
});

test('guide program: header lines, size limit, the commands it names, no personal data', () => {
  const text = readPlugin('guides', 'program.md');
  const lines = text.split(/\r?\n/);
  assert.ok(lines.length <= 150, 'at most 150 lines');
  assert.match(lines[0], /^Used by: /);
  assert.strictEqual(lines[2], 'Exit: forgectl propose product');
  for (const wanted of ['/forge:approve product', 'forgectl intake arm --item F-nn', 'git rebase --onto <base> <tip> <feature branch>', 'waiting-for-merge', 'inherits: architecture']) {
    assert.ok(text.includes(wanted), wanted);
  }
  for (const name of ['guides/program.md', 'templates/product.md', 'templates/architecture.md', 'templates/roadmap.md']) {
    assert.doesNotMatch(readPlugin(...name.split('/')), /\/Users\/|\/home\/|[A-Za-z0-9._-]+@[a-z0-9-]+\.[a-z]{2,}/, name);
  }
});

test('guide program: the example slugs pass the slug rule of the intake', () => {
  const line = readPlugin('guides', 'program.md').split(/\r?\n/).find((text) => text.includes('forgectl intake arm --item F-nn'));
  const slugs = /\(item "Invoices": `([^`]+)` or `([^`]+)`\)/.exec(line).slice(1);
  assert.deepStrictEqual(slugs, ['20261207-invoices', 'fin-12-invoices']);
  for (const slug of slugs) assert.match(slug, /^[a-z0-9][a-z0-9-]{2,39}$/, slug);
  assert.match(slugs[0], /^\d{8}-/);
  assert.ok(slugs[1].startsWith('FIN-12'.toLowerCase() + '-'));
});

test('guides design and plan: trace --ids always has a list of prefixes that the catalogue knows', () => {
  const known = JSON.parse(readPlugin('rules', 'catalogue.json')).prefixes.map((row) => row.id);
  const wanted = { design: ['R', 'AC'], plan: ['AC', 'AB', 'S', 'FL', 'DS'] };
  for (const name of Object.keys(wanted)) {
    const found = [...readPlugin('guides', name + '.md').matchAll(/forgectl trace --ids([^`]*)`/g)].map((hit) => hit[1].trim().split(/\s+/).filter(Boolean));
    assert.deepStrictEqual(found, [wanted[name]], name);
    for (const prefix of found[0]) assert.ok(known.includes(prefix), prefix);
  }
});

// #endregion
