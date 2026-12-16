'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, approveFixture, ctxFor, isolateGit, SESSION } = require('./helpers/store');
const state = require('../scripts/lib/state');
const store = require('../scripts/lib/store');
const check = require('../scripts/lib/check');
const card = require('../scripts/lib/card');

isolateGit();

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge card test ')));
const repos = [];
test.after(() => {
  for (const repo of repos) repo.cleanup();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const BUILD_GUIDE = '# Build\nbuild for all\n<!-- forge:if tier=S -->\nbuild small\n<!-- forge:end -->\n<!-- forge:if tier=M,L -->\nbuild full\n<!-- forge:end -->\n';
const GUIDES = {
  intake: '# Intake\nintake text\n', discover: '# Discover\ndiscover text\n', spec: '# Spec\nspec text\n', build: BUILD_GUIDE,
  design: '# Design\ndesign text\n', finish: '# Finish\nfinish text\n', fix: '# Fix\nfix text\n', small: '# Small\nsmall text\n',
};

function makePlugin(guides, cards) {
  const plugin = fs.mkdtempSync(path.join(root, 'plugin '));
  if (cards) {
    fs.mkdirSync(path.join(plugin, 'scripts', 'cards'), { recursive: true });
    for (const name of Object.keys(cards)) fs.writeFileSync(path.join(plugin, 'scripts', 'cards', name), cards[name]);
  }
  fs.mkdirSync(path.join(plugin, '.claude-plugin'));
  fs.writeFileSync(path.join(plugin, '.claude-plugin', 'plugin.json'), '{"name":"forge","version":"1.0.0"}\n');
  fs.mkdirSync(path.join(plugin, 'guides'));
  const files = guides || GUIDES;
  for (const name of Object.keys(files)) fs.writeFileSync(path.join(plugin, 'guides', name + '.md'), files[name]);
  return plugin;
}

const plugin = makePlugin();
const DOCS = { 'docs/feat/spec.md': 'spec v1\n', 'docs/feat/design.md': 'design v1\n', 'docs/feat/plan.md': 'contract\n<!-- forge:tasks -->\ncards\n', 'src/a.js': 'let a = 1;\n' };

function armed(options) {
  const opts = options || {};
  const repo = makeRepo({ files: DOCS });
  repos.push(repo);
  const ctx = armFixture(repo, Object.assign({ ui: false }, opts, { ctx: Object.assign({ pluginRoot: opts.plugin || plugin }, opts.ctx) }));
  return { repo, ctx };
}

function approveDocs(ctx) {
  approveFixture(ctx, 'spec', ['docs/feat/spec.md']);
  if (ctx.feature.control.tier === 'S') return;
  approveFixture(ctx, 'design', ['docs/feat/design.md']);
  approveFixture(ctx, 'plan', ['docs/feat/plan.md#contract'], { milestones: 3 });
}

function inBuild(options) {
  const made = armed(options);
  approveDocs(made.ctx);
  return made;
}

test('statusLines: the block of a feature in build, milestone 2 of 3', () => {
  const { ctx } = inBuild();
  store.append(ctx, 'verify.recorded', { scope: 'milestone', milestone: 1, verdict: 'green', tree: ctx.live.tree(), counts: { total: 3 }, log: 'evidence/m1.log' });
  approveFixture(ctx, 'm1', {}, { tree: ctx.live.tree() });
  store.append(ctx, 'task.started', { task: 'T-001', milestone: 1 });
  store.append(ctx, 'task.red', { task: 'T-001', milestone: 1, tests: {} });
  store.append(ctx, 'task.green', { task: 'T-001', verdict: 'pass', tree: null });
  store.append(ctx, 'task.started', { task: 'T-002', milestone: 2 });
  store.append(ctx, 'task.red', { task: 'T-002', milestone: 2, tests: {} });
  store.append(ctx, 'task.started', { task: 'T-003', milestone: 2 });
  store.append(ctx, 'task.started', { task: 'T-004', milestone: 2 });
  store.append(ctx, 'task.green', { task: 'T-004', verdict: 'pass', tree: null });
  store.append(ctx, 'task.committed', { task: 'T-004', commit: 'abc1234', tree: null });
  store.append(ctx, 'note.added', { text: 'a note' });
  store.append(ctx, 'gate.denied', { tool: 'Write', path: 'src/a.js', rule: 'frozen' });
  assert.deepStrictEqual(card.statusLines(ctx), [
    'forge 1.0.0 | feat | branch main | tier M, standard',
    'phase: build, milestone 2 of 3 | code: open | hooks: alive',
    'gates: spec ok | design ok | plan ok | m1 ok | m2 - | m3 - | finish -',
    'evidence m2: none',
    'tasks: 1 done, 1 green, 1 red (T-002), 1 started | notes 1 | denied 1',
    'limits: none',
    'check: none',
    'next (claude): finish the open tasks, then forgectl verify --milestone',
  ]);
});

test('statusLines: stale evidence names the changed files from the check', () => {
  const { repo, ctx } = inBuild();
  store.append(ctx, 'verify.recorded', { scope: 'milestone', milestone: 1, verdict: 'green', tree: ctx.live.tree(), counts: { total: 3 }, log: 'x' });
  repo.write('src/a.js', 'let a = 2222;\n');
  repo.write('src/b.js', 'let b = 2;\n');
  ctx.reload();
  ctx.check = check.run(ctx);
  const lines = card.statusLines(ctx);
  assert.strictEqual(lines[3], 'evidence m1: stale (code changed after the green run: src/a.js and 1 more)');
  assert.match(lines[6], /^check: code changed after the green run \(2 files: src\/a\.js, src\/b\.js\)\. Run: forgectl verify --milestone$/);
  assert.strictEqual(lines[7], 'next (claude): forgectl verify --milestone');
});

test('statusLines: a locked feature says which gate and why; dead hooks are named', () => {
  const { repo, ctx } = armed();
  const file = path.join(ctx.controlRoot, 'alive');
  const then = new Date(Date.now() - 120000);
  fs.utimesSync(file, then, then);
  ctx.reload();
  let lines = card.statusLines(ctx);
  assert.strictEqual(lines[1], 'phase: discover | code: locked (spec not approved) | hooks: not running');
  assert.strictEqual(lines[2], 'gates: spec - | design - | plan - | finish -');
  store.append(ctx, 'gate.proposed', { gate: 'spec', hashes: { 'docs/feat/spec.md': store.hashKey(repo.top, 'docs/feat/spec.md') }, tree: null });
  lines = card.statusLines(ctx);
  assert.strictEqual(lines[1], 'phase: spec, waiting for the user | code: locked (spec waiting for approval) | hooks: not running');
  assert.strictEqual(lines[2], 'gates: spec proposed | design - | plan - | finish -');
  assert.strictEqual(lines[lines.length - 1], 'next (user): /forge:approve spec ' + state.proposalId({ 'docs/feat/spec.md': store.hashKey(repo.top, 'docs/feat/spec.md') }, []));
});

test('statusLines: an edited approved document shows stale and blocked gates', () => {
  const { repo, ctx } = inBuild();
  repo.write('docs/feat/spec.md', 'spec v2\n');
  ctx.reload();
  ctx.check = check.run(ctx);
  const lines = card.statusLines(ctx);
  assert.strictEqual(lines[1], 'phase: spec | code: locked (spec changed after approval) | hooks: alive');
  assert.strictEqual(lines[2], 'gates: spec stale | design blocked | plan blocked | m1 - | m2 - | m3 - | finish -');
  assert.ok(lines.some((line) => line.startsWith('check: docs/feat/spec.md changed after the approval of gate spec.')));
});

test('statusLines: at most 9 lines; "all" prints every check line', () => {
  const { ctx } = inBuild();
  ctx.check = [1, 2, 3, 4, 5].map((n) => ({ code: 'K0' + n, level: 'warn', line: 'mismatch ' + n, action: null }));
  ctx.check.push({ code: 'K12', level: 'info', line: null, action: null });
  const short = card.statusLines(ctx);
  assert.strictEqual(short.length, 9);
  assert.deepStrictEqual(short.slice(5), ['limits: none', 'check: mismatch 1', 'check: 4 more: run forgectl status', 'next (claude): finish the open tasks, then forgectl verify --milestone']);
  const all = card.statusLines(ctx, { all: true });
  assert.strictEqual(all.filter((line) => line.startsWith('check: ')).length, 5);
  assert.strictEqual(all[all.length - 1], 'next (claude): finish the open tasks, then forgectl verify --milestone');
});

test('statusLines: limits, a paused feature and a quick record', () => {
  const { repo, ctx } = armed();
  for (let i = 1; i <= 4; i += 1) {
    repo.write('docs/feat/spec.md', 'spec try ' + i + '\n');
    store.append(ctx, 'gate.proposed', { gate: 'spec', hashes: { 'docs/feat/spec.md': store.hashKey(repo.top, 'docs/feat/spec.md') }, tree: null });
  }
  assert.strictEqual(card.statusLines(ctx)[4], 'limits: gate spec: proposed 4 times without approval. Stop patching. Ask the user what is wrong at the root.');
  store.setState(ctx, 'paused');
  const paused = card.statusLines(ctx);
  assert.match(paused[1], /^phase: spec \(paused\) \| code: free \| hooks: alive$/);
  assert.strictEqual(paused[paused.length - 1], 'next (user): /forge:start');
});

test('statusLines: no feature on the branch', () => {
  const repo = makeRepo({ files: { 'a.txt': 'a\n' } });
  repos.push(repo);
  const ctx = ctxFor(repo, { pluginRoot: plugin });
  assert.deepStrictEqual(card.statusLines(ctx), ['forge 1.0.0 | no feature on branch "main". The user starts one with /forge:start <idea>']);
  assert.deepStrictEqual(card.resumeLines(ctx, { bound: true }), []);
});

test('resumeLines: a session that is not bound gets the two exact lines', () => {
  const { repo, ctx } = armed({ feature: 'inv-export' });
  assert.deepStrictEqual(card.resumeLines(ctx, { bound: false }), [
    'Forge feature "inv-export" is active on this branch (phase discover).',
    'Type /forge:start to continue it. Do not continue it on your own.',
  ]);
  repo.write('docs/inv-export/spec.md', 'spec\n');
  store.append(ctx, 'gate.proposed', { gate: 'spec', hashes: { 'docs/inv-export/spec.md': store.hashKey(repo.top, 'docs/inv-export/spec.md') }, tree: null });
  assert.deepStrictEqual(card.resumeLines(ctx), [
    `Forge feature "inv-export" is active on this branch (phase spec, waiting for /forge:approve spec ${state.proposalId({ 'docs/inv-export/spec.md': store.hashKey(repo.top, 'docs/inv-export/spec.md') }, [])}).`,
    'Type /forge:start to continue it. Do not continue it on your own.',
  ]);
});

test('resumeLines: the card of a bound session holds facts from the files', () => {
  let clock = new Date('2026-12-07T10:00:00.000Z');
  const { ctx } = inBuild({ ctx: { now: () => clock } });
  store.append(ctx, 'task.started', { task: 'T-013', milestone: 1 });
  store.append(ctx, 'task.green', { task: 'T-013', verdict: 'pass', tree: null });
  store.append(ctx, 'note.added', { text: 'split T-013 in two' });
  store.append(ctx, 'task.started', { task: 'T-014', milestone: 1 });
  store.append(ctx, 'task.red', { task: 'T-014', milestone: 1, tests: {} });
  store.append(ctx, 'cmd.run', { args: '', exit: 0, ms: 1 });
  clock = new Date('2026-12-07T10:04:10.000Z');
  assert.strictEqual(store.isBound(ctx.feature.control, SESSION), true);
  const lines = card.resumeLines(ctx, { bound: true });
  assert.deepStrictEqual(lines, [
    'Forge state, read from files now. It wins over any summary above.',
    'feature feat | branch main | tier M, standard | forge 1.0.0',
    'phase build, milestone 1 of 3 | code: open',
    'gates: spec ok | design ok | plan ok | m1 - | m2 - | m3 - | finish -',
    'current task: T-014 (red) | evidence m1: none',
    'last events: task.red T-014 (4 min ago) | task.started T-014 | note "split T-013 in two"',
    'check: none',
    'next: finish the open tasks, then forgectl verify --milestone',
  ]);
});

test('resumeLines: at most 15 lines with limits and many check lines; paused and done features', () => {
  const { repo, ctx } = armed();
  for (let i = 1; i <= 4; i += 1) {
    repo.write('docs/feat/spec.md', 'spec try ' + i + '\n');
    store.append(ctx, 'gate.proposed', { gate: 'spec', hashes: { 'docs/feat/spec.md': store.hashKey(repo.top, 'docs/feat/spec.md') }, tree: null });
  }
  ctx.check = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ code: 'K0' + n, level: 'warn', line: 'mismatch ' + n, action: null }));
  const lines = card.resumeLines(ctx, { bound: true });
  assert.ok(lines.length <= 15, String(lines.length));
  assert.ok(lines.includes('check: 6 more: run forgectl status'));
  assert.ok(lines.some((line) => line.startsWith('limits: gate spec: proposed 4 times')));
  assert.strictEqual(lines[lines.length - 1], 'next (user): /forge:approve spec ' + state.proposalId({ 'docs/feat/spec.md': store.hashKey(repo.top, 'docs/feat/spec.md') }, []));
  store.setState(ctx, 'paused');
  assert.deepStrictEqual(card.resumeLines(ctx, { bound: true }), ['Forge feature "feat" is paused on this branch. The user resumes it with /forge:start']);
});

test('nextLines: a waiting gate prints the three lines and no guide', () => {
  const { repo, ctx } = armed({ feature: 'inv-export' });
  repo.write('docs/inv-export/spec.md', 'spec\n');
  store.append(ctx, 'gate.proposed', { gate: 'spec', hashes: { 'docs/inv-export/spec.md': store.hashKey(repo.top, 'docs/inv-export/spec.md') }, tree: null });
  assert.deepStrictEqual(card.nextLines(ctx), [
    'forge: inv-export | phase spec | waiting for the user',
    'The user types: /forge:approve spec ' + state.proposalId({ 'docs/inv-export/spec.md': store.hashKey(repo.top, 'docs/inv-export/spec.md') }, []),
    'Stop here. Do not edit code. Feedback from the user: change the document, then run forgectl propose spec again.',
  ]);
});

test('nextLines: depth deep adds the "allowed while waiting" line, standard never does', () => {
  const { repo, ctx } = armed({ depth: 'deep' });
  store.append(ctx, 'gate.proposed', { gate: 'spec', hashes: { 'docs/feat/spec.md': store.hashKey(repo.top, 'docs/feat/spec.md') }, tree: null });
  const lines = card.nextLines(ctx);
  assert.strictEqual(lines.length, 4);
  assert.strictEqual(lines[3], 'Allowed while waiting: read-only preparation of the next phase (guide: design)');
  const standard = armed();
  store.append(standard.ctx, 'gate.proposed', { gate: 'spec', hashes: { 'docs/feat/spec.md': store.hashKey(standard.repo.top, 'docs/feat/spec.md') }, tree: null });
  assert.ok(!card.nextLines(standard.ctx).some((line) => line.startsWith('Allowed while waiting')));
});

test('nextLines: a waiting milestone gate does not talk about documents', () => {
  const { ctx } = inBuild();
  const tree = ctx.live.tree();
  store.append(ctx, 'verify.recorded', { scope: 'milestone', milestone: 1, verdict: 'green', tree, counts: { total: 3 }, log: 'x' });
  store.append(ctx, 'gate.proposed', { gate: 'm1', hashes: {}, tree });
  assert.deepStrictEqual(card.nextLines(ctx), [
    'forge: feat | phase build | waiting for the user',
    'The user types: /forge:approve m1 ' + state.proposalId({}, []),
    'Stop here. Feedback from the user: run forgectl rework, change the code, run verify, then run forgectl propose m1 again.',
  ]);
});

test('nextLines: three head lines, then the guide of the phase after the tier filter', () => {
  const { ctx } = inBuild();
  assert.deepStrictEqual(card.nextLines(ctx), [
    'forge: feat | phase build, milestone 1 of 3 | tier M, standard',
    'code: open | evidence m1: none | hooks: alive',
    'next (claude): finish the open tasks, then forgectl verify --milestone',
    '# Build',
    'build for all',
    'build full',
  ]);
  const small = inBuild({ tier: 'S' });
  const lines = card.nextLines(small.ctx);
  assert.strictEqual(lines[0], 'forge: feat | phase build | tier S, standard');
  assert.deepStrictEqual(lines.slice(3), ['# Small', 'small text', '# Build', 'build for all', 'build small'], 'tier S: the guide small comes first');
  const noSmall = inBuild({ tier: 'S', plugin: makePlugin({ build: BUILD_GUIDE }) });
  assert.deepStrictEqual(card.nextLines(noSmall.ctx).slice(3), ['forge: guide "small" is missing in this plugin version', '# Build', 'build for all', 'build small']);
});

test('nextLines: check lines and at most 5 lessons come between the head and the guide', () => {
  const { ctx } = inBuild();
  ctx.check = [{ code: 'K08', level: 'info', line: 'a merge is in progress. Finish it before verify.', action: null }];
  const asked = [];
  const lessons = (c, query) => {
    asked.push(query);
    return ['one', 'two\nlines', 'three', 'four', 'five', 'six'];
  };
  const lines = card.nextLines(ctx, { lessons });
  assert.deepStrictEqual(lines.slice(3, 10), [
    'check: a merge is in progress. Finish it before verify.',
    'lesson: one', 'lesson: two lines', 'lesson: three', 'lesson: four', 'lesson: five',
    '# Build',
  ]);
  assert.deepStrictEqual(asked, [{ phase: 'build', stack: null, max: 5, via: 'next' }]);
  const none = card.nextLines(ctx, { lessons: () => [] });
  assert.strictEqual(none[4], '# Build');
  const broken = card.nextLines(ctx, { lessons: () => { throw new Error('bad file'); } });
  assert.strictEqual(broken[4], 'lesson: the lessons could not be read (bad file)');
});

test('nextLines: limits come first with the order to stop and ask', () => {
  const { repo, ctx } = armed();
  for (let i = 1; i <= 4; i += 1) {
    repo.write('docs/feat/spec.md', 'spec try ' + i + '\n');
    store.append(ctx, 'gate.proposed', { gate: 'spec', hashes: { 'docs/feat/spec.md': store.hashKey(repo.top, 'docs/feat/spec.md') }, tree: null });
  }
  const lines = card.nextLines(ctx);
  assert.strictEqual(lines[0], 'limits: gate spec: proposed 4 times without approval. Stop patching. Ask the user what is wrong at the root.');
  assert.strictEqual(lines[1], 'Stop and ask the user before any other step.');
  assert.strictEqual(lines[2], 'forge: feat | phase spec | waiting for the user');
});

test('nextLines: each phase asks for its guide; a missing guide throws ENOGUIDE with the name', () => {
  const { ctx } = armed();
  assert.deepStrictEqual(card.nextLines(ctx).slice(3), ['# Discover', 'discover text']);
  store.append(ctx, 'playback.confirmed', {});
  assert.deepStrictEqual(card.nextLines(ctx).slice(3), ['# Spec', 'spec text']);
  approveFixture(ctx, 'spec', ['docs/feat/spec.md']);
  assert.deepStrictEqual(card.nextLines(ctx).slice(3), ['# Design', 'design text']);
  approveFixture(ctx, 'design', ['docs/feat/design.md']);
  assert.throws(() => card.nextLines(ctx), (err) => err.code === 'ENOGUIDE' && err.guide === 'plan');
  assert.deepStrictEqual(
    ['none', 'discover', 'spec', 'ui', 'design', 'plan', 'build', 'finish', 'done', 'program', 'product', 'quick', 'damaged'].map(card.guideOfPhase),
    ['intake', 'discover', 'spec', 'ui', 'design', 'plan', 'build', 'finish', 'fix', 'program', 'program', 'quick', null]);
});

test('nextLines: a program in phase discover asks for the guide discover-product, a feature never does', () => {
  assert.deepStrictEqual(['discover', 'product', 'program'].map((phase) => card.guideOfPhase(phase, 'program')), ['discover-product', 'program', 'program']);
  assert.deepStrictEqual(['feature', 'quick', null, undefined].map((kind) => card.guideOfPhase('discover', kind)), ['discover', 'discover', 'discover', 'discover']);
  const { ctx } = armed({ feature: 'shop', kind: 'program', tier: 'L' });
  assert.strictEqual(ctx.state().phase, 'discover');
  assert.throws(() => card.nextLines(ctx), (err) => err.code === 'ENOGUIDE' && err.guide === 'discover-product');
});

test('nextLines: no feature prints the intake guide', () => {
  const repo = makeRepo({ files: { 'a.txt': 'a\n' } });
  repos.push(repo);
  const ctx = ctxFor(repo, { pluginRoot: plugin });
  assert.deepStrictEqual(card.nextLines(ctx), [
    'forge: no feature | phase none | branch main',
    'code: free | hooks: not running',
    'next (user): /forge:start <idea>',
    '# Intake',
    'intake text',
  ]);
});

test('nextLines: a damaged record prints the adopt line and no guide', () => {
  const { ctx } = inBuild();
  fs.appendFileSync(ctx.feature.paths.ledger, 'not json\n{"v":1,"seq":999}\n');
  ctx.reload();
  ctx.check = check.run(ctx);
  const lines = card.nextLines(ctx);
  assert.strictEqual(lines[0], 'forge: feat | record damaged | code locked');
  assert.match(lines[1], /^check: the record of "feat" is damaged/);
  assert.deepStrictEqual(lines.slice(2), ['Run: forgectl propose adopt feat', 'Then the user types: /forge:approve adopt', 'Stop here. Do not edit code.']);
});

test('nextLines: an edited approved document stops with the check line, without a guide', () => {
  const { repo, ctx } = inBuild();
  repo.write('docs/feat/spec.md', 'spec v2\n');
  ctx.reload();
  ctx.check = check.run(ctx);
  const lines = card.nextLines(ctx);
  assert.strictEqual(lines[2], 'next (user): /forge:change <what changed>, or undo the edit');
  assert.match(lines[3], /^check: docs\/feat\/spec\.md changed after the approval of gate spec/);
  assert.strictEqual(lines[lines.length - 1], 'Stop here. Tell the user the lines above.');
  assert.ok(!lines.includes('# Spec'));
});

test('nextLines: an edited approved document with an open change shows the change, not the stop line', () => {
  const cards = { 'change.js': "module.exports = { name: 'change', next: () => ['Change D-014 is open: \"new rule\"', 'Finish it first: forgectl change impact. Guide: forgectl guide change'] };\n" };
  const { repo, ctx } = inBuild({ plugin: makePlugin(GUIDES, cards) });
  repo.write('docs/feat/spec.md', 'spec v2\n');
  ctx.reload();
  ctx.check = check.run(ctx);
  const lines = card.nextLines(ctx);
  assert.deepStrictEqual(lines.slice(-2), ['Change D-014 is open: "new rule"', 'Finish it first: forgectl change impact. Guide: forgectl guide change']);
  assert.ok(!lines.includes('Stop here. Tell the user the lines above.'));
  assert.ok(!lines.includes('# Spec'));
});

test('nextLines: the card never has more than 150 lines', () => {
  const long = Array.from({ length: 150 }, (_, i) => 'guide line ' + (i + 1)).join('\n') + '\n';
  const big = makePlugin({ build: long });
  const { ctx } = inBuild({ plugin: big });
  const lines = card.nextLines(ctx, { lessons: () => ['a', 'b'] });
  assert.strictEqual(lines.length, 150);
  assert.strictEqual(lines[5], 'guide line 1');
  assert.strictEqual(lines[149], '... the guide is cut. Full text: forgectl guide build');
});

const CARDS = {
  'task.js': "'use strict';\nmodule.exports = { name: 'task', order: 10, status: () => ['task: status line'], next: (ctx) => ['task: next step for ' + ctx.feature.name], resume: () => ['task: resume 1', 'task: resume 2', 'task: resume 3', 'task: resume 4'] };\n",
  'change.js': "'use strict';\nmodule.exports = { name: 'change', order: 5, status: () => ['change: open D-007', 'change: line 2', 'change: line 3'], next: () => Array.from({ length: 12 }, (_, i) => 'change: next ' + (i + 1)) };\n",
  'throws.js': "'use strict';\nmodule.exports = { name: 'throws', order: 1, status() { throw new Error('boom'); }, next() { throw new Error('boom'); }, resume() { throw new Error('boom'); } };\n",
  'odd.js': "'use strict';\nmodule.exports = { name: 'odd', order: 2, status: () => 'not a list', next: () => [7, null, '', '  two\\nlines  '], resume: () => null };\n",
  'syntax.js': "'use strict';\nmodule.exports = {;\n",
  'Not-A-Card.txt': 'ignored\n',
};

test('card modules: status lines come after the block, in order, 2 per module, inside the 9 lines', () => {
  const { ctx } = inBuild({ plugin: makePlugin(GUIDES, CARDS) });
  const all = card.statusLines(ctx, { all: true });
  assert.strictEqual(all[all.length - 4], 'next (claude): finish the open tasks, then forgectl verify --milestone');
  assert.deepStrictEqual(all.slice(-3), ['change: open D-007', 'change: line 2', 'task: status line']);
  const short = card.statusLines(ctx);
  assert.strictEqual(short.length, 9);
  assert.deepStrictEqual(short.slice(-2), ['next (claude): finish the open tasks, then forgectl verify --milestone', 'change: open D-007'], 'the block has 8 lines here: room for one');
  assert.deepStrictEqual(card.extraLines(ctx, 'status'), ['change: open D-007', 'change: line 2', 'task: status line']);
});

test('card modules: next lines come before the guide, 8 per module; a module that fails gives no line', () => {
  const { ctx } = inBuild({ plugin: makePlugin(GUIDES, CARDS) });
  const lines = card.nextLines(ctx);
  assert.deepStrictEqual(lines.slice(3), [
    'two lines',
    ...Array.from({ length: 8 }, (_, i) => 'change: next ' + (i + 1)),
    'task: next step for feat',
    '# Build', 'build for all', 'build full',
  ]);
  const big = Array.from({ length: 200 }, (_, i) => 'guide line ' + (i + 1)).join('\n') + '\n';
  const long = inBuild({ plugin: makePlugin(Object.assign({}, GUIDES, { build: big }), CARDS) });
  const cut = card.nextLines(long.ctx);
  assert.strictEqual(cut.length, 150);
  assert.ok(cut.includes('task: next step for feat'), 'a long guide does not push the card lines out');
});

test('card modules: a waiting gate shows the next lines too; a damaged record shows none', () => {
  const { repo, ctx } = armed({ plugin: makePlugin(GUIDES, CARDS) });
  store.append(ctx, 'gate.proposed', { gate: 'spec', hashes: { 'docs/feat/spec.md': store.hashKey(repo.top, 'docs/feat/spec.md') }, tree: null });
  const waiting = card.nextLines(ctx);
  assert.strictEqual(waiting[1], 'The user types: /forge:approve spec ' + state.proposalId({ 'docs/feat/spec.md': store.hashKey(repo.top, 'docs/feat/spec.md') }, []));
  assert.strictEqual(waiting[waiting.length - 1], 'task: next step for feat');
  fs.appendFileSync(ctx.feature.paths.ledger, 'not json\n{"v":1,"seq":999}\n');
  ctx.reload();
  assert.ok(!card.nextLines(ctx).some((line) => line.startsWith('task:')));
});

test('card modules: resume lines only for a bound session, 3 per module, inside the 15 lines; state done gets only them', () => {
  const { ctx } = inBuild({ plugin: makePlugin(GUIDES, CARDS) });
  assert.strictEqual(card.resumeLines(ctx, { bound: false }).length, 2);
  const lines = card.resumeLines(ctx, { bound: true });
  assert.strictEqual(lines[lines.length - 4], 'next: finish the open tasks, then forgectl verify --milestone');
  assert.deepStrictEqual(lines.slice(-3), ['task: resume 1', 'task: resume 2', 'task: resume 3']);
  ctx.check = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ code: 'K0' + n, level: 'warn', line: 'mismatch ' + n, action: null }));
  assert.ok(card.resumeLines(ctx, { bound: true }).length <= 15);
  ctx.check = [];
  approveFixture(ctx, 'm1', {}, { tree: 't' });
  approveFixture(ctx, 'm2', {}, { tree: 't' });
  approveFixture(ctx, 'm3', {}, { tree: 't' });
  approveFixture(ctx, 'finish', {}, { tree: 't' });
  assert.strictEqual(ctx.state().state, 'done');
  assert.deepStrictEqual(card.resumeLines(ctx, { bound: false }), ['task: resume 1', 'task: resume 2', 'task: resume 3']);
  const plain = inBuild();
  approveFixture(plain.ctx, 'finish', {}, { tree: 't' });
  assert.deepStrictEqual(card.resumeLines(plain.ctx, { bound: true }), [], 'no card folder: a done feature prints nothing');
});

test('nextLines: a done feature asks for the guide fix; tier S gets no small guide there', () => {
  const { ctx } = inBuild({ tier: 'S' });
  approveFixture(ctx, 'finish', {}, { tree: ctx.live.tree() });
  const after = card.nextLines(ctx);
  assert.strictEqual(after[2], 'next (claude): commit verify.md, then forgectl pr and forgectl pr --body');
  assert.deepStrictEqual(after.slice(3), ['Show the push command and the pull request text, each in one code block. Do not type the push command into the shell. Then stop.', 'The full step: forgectl guide finish, step 13.']);
  assert.strictEqual(card.statusLines(ctx).pop(), 'next (claude): commit verify.md, then forgectl pr and forgectl pr --body');
  store.append(ctx, 'pr.printed', { mode: 'command' });
  const lines = card.nextLines(ctx);
  assert.strictEqual(lines[2], 'next (user): push and open the pull request');
  assert.deepStrictEqual(lines.slice(-2), ['# Fix', 'fix text']);
  assert.ok(!lines.includes('# Small'));
});

test('the line "next" names the real step in every phase and never forgectl next', () => {
  const fresh = armed({ tier: 'S' });
  const lineOf = (ctx) => card.nextLines(ctx).find((line) => line.startsWith('next ('));
  assert.strictEqual(lineOf(fresh.ctx), 'next (claude): finish discover, write the documents of gate spec, then forgectl propose spec');
  store.append(fresh.ctx, 'playback.confirmed', {});
  assert.strictEqual(lineOf(fresh.ctx), 'next (claude): write the documents of gate spec, then forgectl propose spec');
  approveDocs(fresh.ctx);
  assert.strictEqual(lineOf(fresh.ctx), 'next (claude): finish the open tasks, then forgectl verify --final');
  store.append(fresh.ctx, 'verify.recorded', { scope: 'final', verdict: 'green', tree: fresh.ctx.live.tree() });
  assert.strictEqual(fresh.ctx.state().phase, 'finish');
  assert.strictEqual(lineOf(fresh.ctx), 'next (claude): forgectl done; when it prints READY: forgectl propose finish');
  assert.strictEqual(card.statusLines(fresh.ctx).pop(), 'next (claude): forgectl done; when it prints READY: forgectl propose finish');
  const full = inBuild();
  assert.strictEqual(lineOf(full.ctx), 'next (claude): finish the open tasks, then forgectl verify --milestone');
  for (const made of [fresh, full]) {
    for (const lines of [card.statusLines(made.ctx, { all: true }), card.resumeLines(made.ctx, { bound: true }), card.nextLines(made.ctx).slice(0, 3)]) {
      assert.ok(!lines.some((line) => /^next.*: forgectl next$/.test(line)), lines.join('\n'));
    }
  }
});

test('statusLines: without a feature the card modules add their status lines; a damaged registry names the repair command', () => {
  const cards = { 'program.js': "'use strict';\nmodule.exports = { name: 'program', status: () => ['program: roadmap line 1', 'program: roadmap line 2', 'program: line 3'] };\n" };
  const repo = makeRepo({ files: { 'a.txt': 'a\n' } });
  repos.push(repo);
  const ctx = ctxFor(repo, { pluginRoot: makePlugin(GUIDES, cards) });
  assert.deepStrictEqual(card.statusLines(ctx, { all: true }), [
    'forge 1.0.0 | no feature on branch "main". The user starts one with /forge:start <idea>', 'program: roadmap line 1', 'program: roadmap line 2',
  ]);
  const made = armed({ plugin: makePlugin(GUIDES, cards) });
  fs.writeFileSync(path.join(made.ctx.controlRoot, 'registry.json'), '{"v":1,"branches":');
  made.ctx.reload();
  made.ctx.check = require('../scripts/lib/check').run(made.ctx);
  const lines = card.statusLines(made.ctx, { all: true });
  assert.strictEqual(lines[0], 'forge 1.0.0 | the registry of this repository is damaged. Run: forgectl doctor --repair');
  assert.match(lines[1], /^check: the record of "registry" is damaged \(.+\)\. Code stays locked\. Run: forgectl doctor --repair$/);
  assert.strictEqual(lines.length, 2, 'no card module line for a damaged registry');
  const next = card.nextLines(made.ctx);
  assert.deepStrictEqual(next.slice(-2), ['Run: forgectl doctor --repair', 'Stop here. Do not edit code.']);
});

test('printNext: guide lines are printed whole, the head lines are cut at 240 characters', () => {
  const long = '2. ' + 'step '.repeat(70) + 'the last words are `files`, `lines`.';
  const made = inBuild({ plugin: makePlugin(Object.assign({}, GUIDES, { build: '# Build\n' + long + '\n' })) });
  const written = [];
  const ctx = ctxFor(made.repo, { pluginRoot: made.ctx.pluginRoot, maxLines: 150, stream: { write: (text) => written.push(text) } });
  ctx.check = [{ code: 'K99', level: 'warn', line: 'x'.repeat(300) }];
  card.printNext(ctx);
  ctx.out.finish();
  const printed = written.join('').split('\n').slice(0, -1);
  assert.deepStrictEqual(printed.slice(-2), ['# Build', long]);
  assert.ok(long.length > 240);
  assert.strictEqual(printed[3], 'check: ' + 'x'.repeat(230) + '...');
  assert.deepStrictEqual(printed.map((line) => line.replace(/\.\.\.$/, '')).length, card.nextLines(ctx).length);
});

test('lostDocsLines and resumeLines: one warning when verify.md exists and no record does', () => {
  const repo = makeRepo({ files: { 'docs/old-one/verify.md': '# v\n', 'docs/old-two/verify.md': '# v\n', 'docs/notes/readme.md': 'x\n', 'docs/verify.md': 'top level\n' } });
  repos.push(repo);
  const ctx = ctxFor(repo, { pluginRoot: plugin });
  const warn = 'forge: documents found in docs/old-one (and 1 more), but this branch is not armed. To take them over the user types /forge:approve adopt';
  assert.deepStrictEqual(card.lostDocsLines(ctx), [warn]);
  assert.deepStrictEqual(card.resumeLines(ctx, { bound: false }), [warn]);
  const clean = makeRepo({ files: { 'docs/notes/readme.md': 'x\n' } });
  repos.push(clean);
  assert.deepStrictEqual(card.resumeLines(ctxFor(clean, { pluginRoot: plugin })), []);
  const none = makeRepo({ files: { 'a.txt': 'a\n' } });
  repos.push(none);
  assert.deepStrictEqual(card.lostDocsLines(ctxFor(none, { pluginRoot: plugin })), []);
});

test('lostDocsLines: documents of a feature the registry knows give no warning, on any branch', () => {
  const { repo, ctx } = armed();
  repo.write('docs/feat/verify.md', '# v\n');
  assert.deepStrictEqual(card.lostDocsLines(ctx), [], 'the armed branch itself');
  repo.git(['checkout', '-q', '-b', 'other']);
  const other = ctxFor(repo, { pluginRoot: plugin });
  assert.strictEqual(other.feature, null);
  assert.deepStrictEqual(card.lostDocsLines(other), []);
  const custom = makeRepo({ files: DOCS });
  repos.push(custom);
  armFixture(custom, { feature: 'shop-812', docsPath: 'docs/exports', ctx: { pluginRoot: plugin } });
  custom.write('docs/exports/verify.md', '# v\n');
  custom.git(['checkout', '-q', '-b', 'other']);
  assert.deepStrictEqual(card.lostDocsLines(ctxFor(custom, { pluginRoot: plugin })), [], 'the docs path of the record counts, not only the feature name');
});

const SHIPPED = path.join(__dirname, '..');
const SHIPPED_CARDS = ['change', 'fix', 'jobs', 'lessons', 'program', 'subjects', 'task'];

function realCtx(options) {
  const repo = makeRepo({ files: DOCS });
  repos.push(repo);
  return armFixture(repo, Object.assign({ ui: false }, options, { ctx: { pluginRoot: SHIPPED } }));
}

test('shipped plugin: every phase and every next gate has its guide file', () => {
  const have = new Set(fs.readdirSync(path.join(SHIPPED, 'guides')).map((file) => file.replace(/\.md$/, '')));
  const phases = ['none', 'discover', 'spec', 'ui', 'design', 'plan', 'build', 'finish', 'done', 'program', 'product', 'quick'];
  const names = phases.map((phase) => card.guideOfPhase(phase, 'feature')).concat(card.guideOfPhase('discover', 'program'), 'small');
  assert.deepStrictEqual(names.filter((name) => !have.has(name)), []);
  assert.strictEqual(card.guideOfPhase('discover', 'program'), 'discover-product');
});

test('shipped plugin: the real card modules keep the contract on a real feature and never throw', () => {
  const dir = path.join(SHIPPED, 'scripts', 'cards');
  assert.deepStrictEqual(fs.readdirSync(dir).filter((file) => file.endsWith('.js')).map((file) => file.slice(0, -3)).sort(), SHIPPED_CARDS);
  const ctx = realCtx();
  approveDocs(ctx);
  store.append(ctx, 'task.started', { task: 'T-001', milestone: 1 });
  ctx.reload();
  for (const name of SHIPPED_CARDS) {
    const mod = require(path.join(dir, name + '.js'));
    assert.strictEqual(mod.name, name);
    assert.ok(Number.isFinite(mod.order), name + ' order');
    for (const kind of ['status', 'next', 'resume']) {
      if (mod[kind] === undefined) continue;
      const lines = mod[kind](ctx);
      assert.ok(Array.isArray(lines) && lines.every((line) => typeof line === 'string'), `${name}.${kind} gives a list of strings`);
    }
  }
});

test('shipped plugin: status, next and resume cards of every phase stay inside their caps with the real cards, guides and lessons', () => {
  const walk = (ctx) => {
    assert.ok(card.statusLines(ctx).length <= 9);
    assert.ok(card.resumeLines(ctx, { bound: true }).length <= 15);
    const next = card.nextLines(ctx);
    assert.ok(next.length > 3 && next.length <= card.MAX_NEXT);
    return next;
  };
  const ctx = realCtx();
  assert.match(walk(ctx)[0], /^forge: feat \| phase discover \| tier M, standard$/);
  approveFixture(ctx, 'spec', ['docs/feat/spec.md']);
  assert.match(walk(ctx)[0], /phase design/);
  approveFixture(ctx, 'design', ['docs/feat/design.md']);
  assert.match(walk(ctx)[0], /phase plan/);
  approveFixture(ctx, 'plan', ['docs/feat/plan.md#contract'], { milestones: 1 });
  assert.match(walk(ctx)[0], /phase build, milestone 1 of 1/);
  const small = realCtx({ tier: 'S' });
  approveFixture(small, 'spec', ['docs/feat/spec.md']);
  const lines = walk(small);
  assert.match(lines[0], /phase finish|phase build/);
  const program = realCtx({ kind: 'program', tier: 'L' });
  assert.match(walk(program)[0], /phase discover \| program$/);
});

test('nextLines: an open fix names the guide fix and its open findings before the guide of the phase', () => {
  const { ctx } = inBuild({ tier: 'S' });
  approveFixture(ctx, 'finish', {}, { tree: 't' });
  store.setState(ctx, 'reopened', { reason: 'fix', n: 1 });
  store.append(ctx, 'fix.opened', { n: 1, kind: 'bug', ref: null, tree: ctx.live.tree() });
  const empty = card.nextLines(ctx);
  assert.notStrictEqual(ctx.state().phase, 'done');
  const at = empty.indexOf('fix F1 is open (bug): follow forgectl guide fix. Every finding of the fix is closed before forgectl propose finish.');
  assert.ok(at > 0, empty.join('\n'));
  assert.strictEqual(empty[at + 1], 'no finding of F1 is recorded yet: record each one first (forgectl guide fix)');
  assert.deepStrictEqual(empty.slice(empty.indexOf('# Small'), empty.indexOf('# Small') + 4), ['# Small', 'small text', '# Fix', 'fix text']);
  store.append(ctx, 'finding.added', { id: 'FD-001', round: 0, scope: 'fix', milestone: null, fix: 1, source: 'bug', severity: 'major', title: 'total is wrong', file: 'src/a.js', line: 1, refs: [], evidence: 'e', failing: null, fingerprint: 'abc', tree: ctx.live.tree() });
  const lines = card.nextLines(ctx);
  assert.strictEqual(lines[lines.indexOf(empty[at]) + 1], 'open finding FD-001 major: total is wrong');
  store.append(ctx, 'fix.closed', { n: 1, findings: ['FD-001'], tree: ctx.live.tree() });
  assert.ok(!card.nextLines(ctx).some((line) => line.startsWith('fix F1') || line === '# Fix'), 'a closed fix adds nothing');
});
