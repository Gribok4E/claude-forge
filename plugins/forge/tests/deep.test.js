'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { spawnSync } = require('node:child_process');
const { armFixture, approveFixture, ctxFor, envFor, isolateGit, touchAlive } = require('./helpers/store');
const store = require('../scripts/lib/store');
const deep = require('../scripts/lib/deep');
const command = require('../scripts/commands/deep');

isolateGit();

const SPEC = [
  '# Spec', '',
  '## Requirements', '',
  '- R-001 Refund rules. AC-001.1 a refund is made once. AC-001.2 a second refund is refused.',
  '- R-002 Export. AC-002.1 the export holds every refund.',
  '- R-003 Limits. AC-003.1 the limit is checked.',
  '',
  '## Abuse', '',
  '| AB-001 | replay | user | AC-001.2 |',
  '| AB-002 | authz-horizontal | insider | AC-002.1 |',
  '',
].join('\n');

const DESIGN = [
  '# Design', '',
  '## DS-01 Summary', '', 'Text.', '',
  '## DS-02 Costly decisions', '',
  '| D | Decision | Options | Choice | Why | Undo cost |',
  '|---|---|---|---|---|---|',
  '| D-003 | Where refund jobs run, see NFR-002 | queue; cron; inline call | queue | R-001 needs retries | high |',
  '| D-004 | One option only | keep | keep | none | low |',
  '',
].join('\n');

const PLAN = [
  '# Plan', '', '## Milestones', '', '### M1 Rules', '', '### M2 Export', '', '## Tasks', '',
  '### T-001 Refund rules', '- milestone: M1', '- covers: AC-001.1', '- files: src/rules/**', '- tests: refund once', '- size: M', '- risk: low', '- parallel-safe: yes', '',
  '### T-002 Export', '- milestone: M2', '- covers: AC-002.1', '- files: src/export/**, tests/export/**', '- tests: export all', '- size: M', '- risk: low', '- parallel-safe: yes', '',
].join('\n');

function world(t, options) {
  const opts = Object.assign({ depth: 'deep', tier: 'M' }, options);
  const repo = makeRepo({ files: { 'README.md': 'x\n', 'src/a.js': 'let a = 1;\n' } });
  const main = armFixture(repo, { feature: 'feat', tier: opts.tier, depth: opts.depth, ui: opts.ui });
  const docs = 'docs/feat/';
  repo.write(docs + 'spec.md', SPEC);
  repo.write(docs + 'design.md', DESIGN);
  repo.write(docs + 'plan.md', PLAN);
  const lines = [];
  const stream = { write(text) { lines.push(...String(text).split(/\r?\n/).filter(Boolean)); return true; } };
  const ctx = ctxFor(repo, { origin: 'cli', command: 'deep', stream });
  t.after(() => {
    fs.rmSync(main.tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    repo.cleanup();
  });
  return { repo, ctx, main, lines, docs };
}

function change(w) {
  w.repo.write('src/a.js', 'let a = 2;\n');
  w.repo.write('src/rules/r.js', 'let r = 1;\n');
  w.repo.write('tests/r.test.js', 'let t = 1;\n');
  w.repo.write('web/app.js', 'let w = 1;\n');
  w.repo.write('top.txt', 'x\n');
  w.repo.commit('work');
  w.ctx.reload();
}

function propose(w, gate, keys) {
  const live = require('../scripts/lib/live');
  const hashes = {};
  for (const key of keys) hashes[key] = live.hashKey(w.repo.top, key);
  store.append(w.ctx, 'gate.proposed', { gate, hashes, tree: null });
  w.ctx.reload();
  return hashes;
}

async function run(w, argv, deps) {
  const saved = command.deps;
  command.deps = Object.assign({ guard: () => ({ ok: true }), stack: () => ({ up: true, baseUrl: 'http://127.0.0.1:5080' }) }, deps);
  w.lines.length = 0;
  try {
    return { code: await command.run(w.ctx, argv), message: null };
  } catch (err) {
    if (!Number.isInteger(err.exit)) throw err;
    return { code: err.exit, message: err.message };
  } finally {
    command.deps = saved;
    w.ctx.reload();
  }
}

function resultFile(w, name, json) {
  const dir = fs.mkdtempSync(path.join(w.repo.root, 'out with space-'));
  const file = path.join(dir, name + '.json');
  fs.writeFileSync(file, typeof json === 'string' ? json : JSON.stringify(json));
  return file;
}

const REVIEW = {
  round: 1,
  findings: [
    { lens: 'tests', severity: 'major', file: 'src/a.js', line: 1, ids: ['AC-001.1'], claim: 'c', evidence: 'e', verdict: 'confirmed', note: 'n' },
    { lens: 'design', severity: 'major', file: 'src/a.js', line: 9, ids: [], claim: 'c', evidence: 'e', verdict: 'refuted', note: 'n' },
    { lens: 'design', severity: 'minor', file: 'src/b.js', line: 2, ids: [], claim: 'c', evidence: 'e', verdict: 'unverified', note: '' },
  ],
  counts: { confirmed: 1, refuted: 1, unverified: 1 },
  incomplete: false,
};

// #region Library

test('deep: the workflow table names the five workflows of this area, the two UI workflows and the modes of attack', () => {
  assert.deepStrictEqual(Object.keys(deep.WORKFLOWS), ['prep', 'design-options', 'review', 'attack', 'final-verify', 'ui-screens', 'ui-review']);
  assert.deepStrictEqual(deep.WORKFLOWS.attack.modes, ['spec', 'design', 'final']);
  for (const name of Object.keys(deep.WORKFLOWS)) assert.ok(deep.WORKFLOWS[name].shape && Array.isArray(deep.WORKFLOWS[name].modes));
  assert.throws(() => deep.checkResult('wave', {}), { code: 'EDEEP_UNKNOWN' });
});

test('deep: buildArgs gives plain JSON under 8 KB without document text', (t) => {
  const w = world(t);
  change(w);
  propose(w, 'spec', ['docs/feat/spec.md']);
  const all = {
    prep: deep.buildArgs(w.ctx, 'prep', { gate: 'spec' }),
    'design-options': deep.buildArgs(w.ctx, 'design-options', {}),
    review: deep.buildArgs(w.ctx, 'review', {}),
    attack: deep.buildArgs(w.ctx, 'attack', { mode: 'spec' }),
    'final-verify': deep.buildArgs(w.ctx, 'final-verify', {}),
  };
  for (const name of Object.keys(all)) {
    const text = JSON.stringify(all[name]);
    assert.deepStrictEqual(JSON.parse(text), all[name], name + ' is plain JSON');
    assert.ok(Buffer.byteLength(text) < 8192, name + ' is under 8 KB');
    assert.strictEqual(all[name].feature, 'feat');
    assert.strictEqual(all[name].docsRel, 'docs/feat');
    assert.strictEqual(all[name].top, w.repo.top.split(path.sep).join('/'));
    for (const phrase of ['a refund is made once', 'Refund rules', 'Where refund jobs run', 'needs retries']) {
      assert.ok(!text.includes(phrase), `${name} holds no document text ("${phrase}")`);
    }
  }
});

test('deep: buildArgs prep: topics per gate, inputs are the proposed hashes, at most 6 topics', (t) => {
  const w = world(t);
  assert.throws(() => deep.buildArgs(w.ctx, 'prep', { gate: 'spec' }), { code: 'EDEEP_PRECONDITION', message: /the gate spec is not proposed/ });
  assert.throws(() => deep.buildArgs(w.ctx, 'prep', {}), { code: 'EDEEP_PRECONDITION' });
  assert.throws(() => deep.buildArgs(w.ctx, 'prep', { gate: 'plan' }), { code: 'EDEEP_PRECONDITION' });
  const hashes = propose(w, 'spec', ['docs/feat/spec.md']);
  const spec = deep.buildArgs(w.ctx, 'prep', { gate: 'spec' });
  assert.deepStrictEqual(spec.inputs, hashes);
  assert.deepStrictEqual(spec.topics.map((topic) => topic.id), ['conventions', 'paths-R-001', 'paths-R-002', 'paths-R-003', 'external']);
  assert.ok(spec.topics[1].question.includes('R-001'));
  propose(w, 'design', ['docs/feat/design.md']);
  assert.deepStrictEqual(deep.buildArgs(w.ctx, 'prep', { gate: 'design' }).topics.map((topic) => topic.id), ['file-map', 'test-projects']);
  propose(w, 'm1', ['docs/feat/plan.md']);
  const m1 = deep.buildArgs(w.ctx, 'prep', { gate: 'm1' });
  assert.deepStrictEqual(m1.topics.map((topic) => [topic.id, topic.paths]), [['T-002', ['src/export/**', 'tests/export/**']]]);
  propose(w, 'm2', ['docs/feat/plan.md']);
  assert.throws(() => deep.buildArgs(w.ctx, 'prep', { gate: 'm2' }), { code: 'EDEEP_PRECONDITION', message: /no prep topic/ });
  w.repo.write('docs/feat/spec.md', Array.from({ length: 40 }, (_, i) => `- R-${String(i + 1).padStart(3, '0')} x`).join('\n'));
  assert.strictEqual(deep.buildArgs(w.ctx, 'prep', { gate: 'spec' }).topics.length, 6);
});

test('deep: buildArgs design-options: costly decisions with two or more options, ids only', (t) => {
  const w = world(t);
  const args = deep.buildArgs(w.ctx, 'design-options', {});
  assert.deepStrictEqual(args.decisions, [
    { id: 'D-003', question: 'Which option is best for decision D-003?', options: ['queue', 'cron', 'inline call'], constraints: ['NFR-002', 'R-001'] },
  ]);
  w.repo.write('docs/feat/design.md', '# Design\n');
  assert.throws(() => deep.buildArgs(w.ctx, 'design-options', {}), { code: 'EDEEP_PRECONDITION' });
});

test('deep: buildArgs review: range from the base, lenses x chunks at most 12, docs are no chunk', (t) => {
  const w = world(t);
  assert.throws(() => deep.buildArgs(w.ctx, 'review', {}), { code: 'EDEEP_PRECONDITION', message: /nothing to review/ });
  const base = w.ctx.feature.control.base.sha;
  change(w);
  const args = deep.buildArgs(w.ctx, 'review', { round: '2' });
  assert.strictEqual(args.range, `${base}..${w.repo.git('rev-parse HEAD')}`);
  assert.strictEqual(args.round, 2);
  assert.deepStrictEqual(args.lenses, deep.LENSES);
  assert.ok(args.lenses.length * args.chunks.length <= 12);
  assert.deepStrictEqual(args.chunks, [{ id: 'c1', paths: ['src/'] }, { id: 'c2', paths: ['.', 'tests/', 'web/'] }]);
  assert.deepStrictEqual(args.open, []);
  assert.strictEqual(args.ui, false);
  assert.throws(() => deep.buildArgs(w.ctx, 'review', { round: 6 }), { code: 'EDEEP_PRECONDITION', message: /at most 5 rounds/ });
  assert.throws(() => deep.buildArgs(w.ctx, 'review', { round: 'x' }), { code: 'EDEEP_PRECONDITION' });
});

test('deep: buildArgs attack and final-verify', (t) => {
  const w = world(t);
  assert.throws(() => deep.buildArgs(w.ctx, 'attack', {}), { code: 'EDEEP_PRECONDITION', message: /--mode/ });
  assert.throws(() => deep.buildArgs(w.ctx, 'attack', { mode: 'm1' }), { code: 'EDEEP_PRECONDITION' });
  const spec = deep.buildArgs(w.ctx, 'attack', { mode: 'spec' });
  assert.ok(spec.actors.length >= 1 && spec.actors.length <= 4);
  for (const actor of spec.actors) assert.ok(/^a\d$/.test(actor.id) && actor.name && actor.goal);
  assert.deepStrictEqual(spec.abuse, ['AB-001', 'AB-002']);
  assert.strictEqual(spec.baseUrl, null);
  assert.strictEqual(spec.attackDir, null);
  const final = deep.buildArgs(w.ctx, 'attack', { mode: 'final', baseUrl: 'http://127.0.0.1:5080' });
  assert.strictEqual(final.baseUrl, 'http://127.0.0.1:5080');
  assert.strictEqual(final.attackDir, 'tests/attack');
  const verify = deep.buildArgs(w.ctx, 'final-verify', {});
  assert.strictEqual(verify.head, w.repo.git('rev-parse HEAD'));
  assert.strictEqual(verify.guide, 'docs/feat/test-guide.md');
  assert.deepStrictEqual(verify.groups.map((group) => group.acs), [['AC-001.1', 'AC-001.2'], ['AC-002.1'], ['AC-003.1']]);
  w.repo.write('docs/feat/spec.md', Array.from({ length: 20 }, (_, i) => `AC-${String(i + 1).padStart(3, '0')}.1`).join('\n'));
  const many = deep.buildArgs(w.ctx, 'final-verify', {});
  assert.ok(many.groups.length <= 8);
  assert.strictEqual(many.groups.flatMap((group) => group.acs).length, 20);
  w.repo.write('docs/feat/spec.md', '# Spec\n');
  assert.throws(() => deep.buildArgs(w.ctx, 'final-verify', {}), { code: 'EDEEP_PRECONDITION' });
});

test('deep: buildArgs final-verify groups by the requirement of spec.md and names the tests of the real evidence record and the task paths', (t) => {
  const evidence = require('../scripts/lib/evidence');
  const { planText } = require('./fixtures/06-parallel/wave-world');
  const w = world(t);
  const spec = ['# Spec', '', '## Requirements', '', '### R-001 Refund rules', '- AC-001.1: a refund is made once.', '- AC-002.1: the export holds every refund.', '',
    '### R-002 Limits', '- AC-001.2: a second refund is refused.', ''].join('\n');
  w.repo.write('docs/feat/spec.md', spec);
  w.repo.write('docs/feat/plan.md', planText());
  w.repo.commit('docs');
  w.ctx.reload();
  const bare = deep.buildArgs(w.ctx, 'final-verify', {});
  assert.deepStrictEqual(bare.groups.map((group) => [group.acs, group.tests]), [[['AC-001.1', 'AC-002.1'], []], [['AC-001.2'], []]]);
  assert.deepStrictEqual(bare.groups.map((group) => group.paths), [['src/contracts/**', 'src/a/**', 'src/c/**'], ['src/b/**']]);

  const copy = path.join(w.ctx.feature.paths.approved, 'plan', 'docs', 'feat', 'plan.md');
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.writeFileSync(copy, planText());
  approveFixture(w.main, 'spec', ['docs/feat/spec.md'], { ui: false });
  approveFixture(w.main, 'design', ['docs/feat/design.md']);
  approveFixture(w.main, 'plan', ['docs/feat/plan.md#contract'], { milestones: 1 });
  w.ctx.reload();
  const run = evidence.newRun(w.ctx, { kind: 'final', scope: 'final', contract: 'sha256:c1', baseline: 'sha256:b1' });
  run.record.status = 'green';
  run.record.ids = {
    'AC-001.1': [{ test: 'AC-001.1 refund once', status: 'passed' }],
    'AC-002.1': [{ test: 'AC-002.1 export all', status: 'passed' }, { test: 'x'.repeat(300), status: 'passed' }],
  };
  run.finish();
  w.ctx.reload();
  const args = deep.buildArgs(w.ctx, 'final-verify', {});
  assert.deepStrictEqual(args.groups[0].tests, ['AC-001.1 refund once', 'AC-002.1 export all', 'x'.repeat(120)]);
  assert.deepStrictEqual(args.groups[1].tests, []);

  const second = evidence.newRun(w.ctx, { kind: 'final', scope: 'final', contract: 'sha256:c1', baseline: 'sha256:b1' });
  second.record.status = 'green';
  second.record.ids = Object.fromEntries(['AC-001.1', 'AC-001.2', 'AC-002.1'].map((id) => [id, Array.from({ length: 40 }, (_, i) => ({ test: `${id} ${i} ` + 'y'.repeat(110), status: 'passed' }))]));
  const big = planText({ tasks: Array.from({ length: 30 }, (_, i) => ['### T-' + String(i + 1).padStart(3, '0') + ' Part', '- milestone: M1', `- covers: AC-00${(i % 2) + 1}.1`, `- files: src/${'p'.repeat(200)}${i}/**`, '- tests: a test', '- size: M', '- risk: low', '- parallel-safe: yes', ''].join('\n')) });
  second.finish();
  w.ctx.reload();
  const full = deep.buildArgs(w.ctx, 'final-verify', {});
  assert.ok(full.groups.every((group) => group.tests.length <= 12));
  w.repo.write('docs/feat/plan.md', big);
  w.ctx.reload();
  const cut = deep.buildArgs(w.ctx, 'final-verify', {});
  assert.ok(Buffer.byteLength(JSON.stringify(cut)) <= 8192);
  assert.deepStrictEqual(cut.groups.map((group) => group.acs), [['AC-001.1', 'AC-002.1'], ['AC-001.2']]);
});

test('deep: checkResult rejects a missing field and an over-long list', () => {
  assert.deepStrictEqual(deep.checkResult('review', REVIEW), { ok: true, errors: [] });
  const noCounts = Object.assign({}, REVIEW, { counts: undefined });
  assert.deepStrictEqual(deep.checkResult('review', noCounts), { ok: false, errors: ['counts: missing'] });
  const noClaim = JSON.parse(JSON.stringify(REVIEW));
  delete noClaim.findings[1].claim;
  assert.deepStrictEqual(deep.checkResult('review', noClaim).errors, ['findings[1].claim: missing']);
  const long = Object.assign({}, REVIEW, { findings: Array.from({ length: 31 }, () => REVIEW.findings[0]) });
  assert.deepStrictEqual(deep.checkResult('review', long).errors, ['findings: list has more than 30 items']);
  const text = JSON.parse(JSON.stringify(REVIEW));
  text.findings[0].evidence = 'x'.repeat(301);
  assert.deepStrictEqual(deep.checkResult('review', text).errors, ['findings[0].evidence: text is longer than 300 characters']);
  const verdict = JSON.parse(JSON.stringify(REVIEW));
  verdict.findings[0].verdict = 'unclear';
  assert.deepStrictEqual(deep.checkResult('review', verdict).errors, ['findings[0].verdict: one of confirmed, refuted, unverified expected']);
  for (const bad of [null, [], 'text', 7]) assert.strictEqual(deep.checkResult('review', bad).ok, false);
  assert.strictEqual(deep.checkResult('prep', REVIEW).ok, false);
  assert.strictEqual(deep.checkResult('review', Object.assign({}, REVIEW, { incomplete: 'yes' })).ok, false);
});

test('deep: checkResult accepts { error } in the place of a failed agent; the result counts as incomplete', () => {
  const json = { gate: 'spec', inputs: {}, notes: [{ error: 'no answer for topic t1' }, { id: 'a', summary: 's', refs: ['a.js:1'] }] };
  assert.strictEqual(deep.checkResult('prep', json).ok, true);
  assert.strictEqual(deep.isIncomplete(json), true);
  assert.strictEqual(deep.isIncomplete(REVIEW), false);
  assert.strictEqual(deep.checkResult('prep', { gate: 'spec', inputs: {}, notes: [{ error: 'x', id: 'a' }] }).ok, false);
  assert.strictEqual(deep.checkResult('attack', { mode: 'final', findings: [{ actor: 'a1', ab: 'AB-001', title: 't', steps: ['s'], test: null, severity: 'major', verdict: 'confirmed' }] }).ok, true);
  assert.strictEqual(deep.checkResult('attack', { mode: 'm1', findings: [] }).ok, false);
  assert.strictEqual(deep.checkResult('final-verify', { head: 'abc', acs: [{ id: 'AC-001.1', verdict: 'proven', note: '' }], walk: [{ step: '1', result: 'ok', note: '' }] }).ok, true);
  assert.strictEqual(deep.checkResult('design-options', { decisions: [{ id: 'D-003', options: [{ name: 'a', summary: '', cost: '', risks: [], violates: [] }], recommend: 'a', why: 'w' }] }).ok, true);
});

test('deep: storeResult numbers the files; a bad result is not stored', (t) => {
  const w = world(t);
  const first = deep.storeResult(w.ctx, 'review', REVIEW);
  const second = deep.storeResult(w.ctx, 'review', REVIEW);
  assert.strictEqual(deep.fileRel(w.ctx, first), 'deep/review-1.json');
  assert.strictEqual(deep.fileRel(w.ctx, second), 'deep/review-2.json');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(first, 'utf8')), REVIEW);
  assert.throws(() => deep.storeResult(w.ctx, 'review', { round: 1 }), { code: 'EDEEP_SHAPE' });
  assert.throws(() => deep.storeResult(w.ctx, 'prep', { gate: 'plan', inputs: {}, notes: [] }), { code: 'EDEEP_SHAPE' });
  assert.deepStrictEqual(fs.readdirSync(path.join(w.ctx.feature.dir, 'deep')).sort(), ['review-1.json', 'review-2.json']);
  assert.ok(!first.startsWith(w.repo.top + path.sep + 'docs'));
});

test('deep: prepState none, fresh, stale after a hash change', (t) => {
  const w = world(t);
  assert.strictEqual(deep.prepState(w.ctx, 'spec'), 'none');
  assert.strictEqual(deep.prepState(w.ctx, 'plan'), 'none');
  assert.strictEqual(deep.prepState(w.ctx, undefined), 'none');
  const hashes = propose(w, 'spec', ['docs/feat/spec.md']);
  const file = deep.storeResult(w.ctx, 'prep', { gate: 'spec', inputs: hashes, notes: [{ id: 'conventions', summary: 's', refs: ['src/a.js:1'] }] });
  assert.strictEqual(deep.fileRel(w.ctx, file), 'prep/spec.json');
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepStrictEqual([stored.v, stored.gate, stored.inputs, stored.notes.length], [1, 'spec', hashes, 1]);
  assert.strictEqual(deep.prepState(w.ctx, 'spec'), 'fresh');
  w.main.reload();
  approveFixture(w.main, 'spec', ['docs/feat/spec.md']);
  w.ctx.reload();
  assert.strictEqual(deep.prepState(w.ctx, 'spec'), 'fresh');
  w.repo.write('docs/feat/spec.md', SPEC + '\n- R-004 New rule.\n');
  propose(w, 'spec', ['docs/feat/spec.md']);
  w.main.reload();
  approveFixture(w.main, 'spec', ['docs/feat/spec.md']);
  w.ctx.reload();
  assert.strictEqual(deep.prepState(w.ctx, 'spec'), 'stale');
  fs.writeFileSync(file, '{ not json');
  assert.strictEqual(deep.prepState(w.ctx, 'spec'), 'none');
});

test('deep: prepState without a gate record compares with the files now', (t) => {
  const w = world(t);
  const live = require('../scripts/lib/live');
  const inputs = { 'docs/feat/spec.md': live.hashKey(w.repo.top, 'docs/feat/spec.md') };
  deep.storeResult(w.ctx, 'prep', { gate: 'design', inputs, notes: [] });
  assert.strictEqual(deep.prepState(w.ctx, 'design'), 'fresh');
  w.repo.write('docs/feat/spec.md', SPEC + 'more\n');
  assert.strictEqual(deep.prepState(w.ctx, 'design'), 'stale');
});

test('deep: argsHash does not depend on the key order', () => {
  assert.strictEqual(deep.argsHash({ a: 1, b: [{ c: 1, d: 2 }] }), deep.argsHash({ b: [{ d: 2, c: 1 }], a: 1 }));
  assert.notStrictEqual(deep.argsHash({ a: 1 }), deep.argsHash({ a: 2 }));
  assert.match(deep.argsHash({}), /^sha256:[0-9a-f]{64}$/);
});

// #endregion

// #region Command

test('deep start: refuses at depth standard, for an unknown workflow and for bad arguments', async (t) => {
  const standard = world(t, { depth: 'standard' });
  change(standard);
  assert.deepStrictEqual(await run(standard, ['start', 'review']), { code: 1, message: 'refused: depth is standard: use the single-agent steps of forgectl next' });
  assert.deepStrictEqual(store.events(standard.ctx, { type: 'deep.started' }), []);
  const w = world(t);
  assert.deepStrictEqual(await run(w, ['start', 'wave']), { code: 1, message: 'refused: unknown workflow wave. Known: prep design-options review attack final-verify ui-screens ui-review' });
  for (const argv of [[], ['run', 'review'], ['start'], ['start', 'review', '--gate'], ['start', 'review', '--file', 'x'], ['start', 'review', 'attack'], ['start', 'review', '--what'], ['done', 'review'], ['done', 'review', '--copy', '--file', 'x']]) {
    const out = await run(w, argv);
    assert.strictEqual(out.code, 2, argv.join(' '));
    assert.ok(out.message.startsWith('deep: usage: forgectl deep start'), argv.join(' '));
  }
  assert.deepStrictEqual(await run(w, ['start', 'review']), { code: 1, message: 'refused: no code change in ' + w.ctx.feature.control.base.sha.slice(0, 7) + '..' + w.ctx.feature.control.base.sha.slice(0, 7) + ': nothing to review' });
});

test('deep start review: prints the exact tool call and records deep.started', async (t) => {
  const w = world(t);
  change(w);
  const out = await run(w, ['start', 'review']);
  assert.deepStrictEqual(out, { code: 0, message: null });
  const args = deep.buildArgs(w.ctx, 'review', {});
  const argsFile = path.join(w.ctx.feature.dir, 'deep', 'review.args.json');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(argsFile, 'utf8')), args);
  const inline = '  args: ' + JSON.stringify(args);
  assert.deepStrictEqual(w.lines, [
    'Call the Workflow tool once:',
    '  name: forge:deep-review',
    inline.length <= 240 ? inline : `  args: the JSON object in the file "${argsFile}" (read it and pass it unchanged)`,
    'It runs in the background. When its result arrives: forgectl deep done review --file <output-file of the notification>',
    'If the tool is missing or the call is refused: forgectl guide deep   (part "Fallback")',
  ]);
  const events = store.events(w.ctx, { type: 'deep.started' });
  assert.strictEqual(events.length, 1);
  assert.deepStrictEqual(events[0].data, { workflow: 'review', mode: null, gate: null, round: 1, argsHash: deep.argsHash(args) });
});

test('deep start: short args are printed in the line', () => {
  const lines = command.startLines('prep', { args: { gate: 'spec' }, argsFile: '/x/prep.args.json', scriptPath: null }, []);
  assert.strictEqual(lines[1], '  name: forge:prep');
  assert.strictEqual(lines[2], '  args: {"gate":"spec"}');
});

test('deep start attack --copy: the tool name and the copied file are deep-attack, the command name stays attack', async (t) => {
  const w = world(t);
  assert.deepStrictEqual(await run(w, ['start', 'attack', '--mode', 'spec', '--copy']), { code: 0, message: null });
  const copy = path.join(w.ctx.feature.dir, 'wf', 'deep-attack.js');
  assert.strictEqual(w.lines[1], '  scriptPath: ' + copy);
  assert.strictEqual(fs.readFileSync(copy, 'utf8'), fs.readFileSync(path.join(__dirname, '..', 'workflows', 'deep-attack.js'), 'utf8'));
  assert.ok(w.lines.some((line) => line.includes('forgectl deep done attack --file')));
  assert.strictEqual(store.lastEvent(w.ctx, 'deep.started').data.workflow, 'attack');
  w.lines.length = 0;
  assert.deepStrictEqual(await run(w, ['start', 'attack', '--mode', 'spec']), { code: 0, message: null });
  assert.strictEqual(w.lines[1], '  name: forge:deep-attack');
});

test('deep start --copy: the script goes into the control folder and the call names scriptPath', async (t) => {
  const w = world(t);
  propose(w, 'spec', ['docs/feat/spec.md']);
  const out = await run(w, ['start', 'prep', '--gate', 'spec', '--copy']);
  assert.strictEqual(out.code, 0);
  const copy = path.join(w.ctx.feature.dir, 'wf', 'prep.js');
  assert.strictEqual(w.lines[1], '  scriptPath: ' + copy);
  assert.strictEqual(fs.readFileSync(copy, 'utf8'), fs.readFileSync(path.join(__dirname, '..', 'workflows', 'prep.js'), 'utf8'));
  assert.deepStrictEqual(store.lastEvent(w.ctx, 'deep.started').data.gate, 'spec');
});

test('deep start: attack final and final-verify need local targets and a running stack', async (t) => {
  const w = world(t);
  const noTargets = { guard: () => ({ ok: false, reason: 'targets: not local' }) };
  const down = { stack: () => ({ up: false, baseUrl: null }) };
  for (const argv of [['start', 'attack', '--mode', 'final'], ['start', 'final-verify']]) {
    assert.deepStrictEqual(await run(w, argv, noTargets), { code: 1, message: 'refused: data targets are not confirmed as local: no attack and no walk' });
    assert.deepStrictEqual(await run(w, argv, down), { code: 1, message: 'refused: the stack is not up: run ./dev up' });
  }
  assert.deepStrictEqual(store.events(w.ctx, { type: 'deep.started' }), []);
  assert.strictEqual((await run(w, ['start', 'attack', '--mode', 'spec'], Object.assign({}, noTargets, down))).code, 0);
  assert.strictEqual((await run(w, ['start', 'attack', '--mode', 'final'])).code, 0);
  assert.strictEqual(store.lastEvent(w.ctx, 'deep.started').data.mode, 'final');
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(w.ctx.feature.dir, 'deep', 'attack.args.json'), 'utf8')).baseUrl, 'http://127.0.0.1:5080');
  const unknown = await run(w, ['start', 'final-verify'], { stack: () => ({ up: null, baseUrl: null }) });
  assert.strictEqual(unknown.code, 0);
  assert.ok(w.lines.some((line) => line.startsWith('Not checked: that the stack is up.')));
  assert.strictEqual((await run(w, ['start', 'attack'])).message, 'refused: attack needs --mode spec, --mode design or --mode final');
});

test('deep: the stack state comes from the launcher file and .dev/run.json', (t) => {
  const w = world(t);
  assert.deepStrictEqual(command.stackOf(w.ctx), { up: null, baseUrl: null });
  w.repo.write(process.platform === 'win32' ? 'dev.cmd' : 'dev', 'echo dev\n');
  assert.deepStrictEqual(command.stackOf(w.ctx), { up: false, baseUrl: null });
  w.repo.write('.dev/run.json', JSON.stringify({ schema: 1, baseUrl: 'http://127.0.0.1:5123', services: {} }));
  assert.deepStrictEqual(command.stackOf(w.ctx), { up: true, baseUrl: 'http://127.0.0.1:5123' });
  w.repo.write('.dev/run.json', '{ "schema": ');
  assert.throws(() => command.stackOf(w.ctx), { exit: 1, message: /^refused: \.dev\/run\.json is not valid JSON/ });
});

test('deep: review takes the round and the range of the open branch review round; deep done writes the file that the round names', async (t) => {
  const w = world(t);
  const base = w.ctx.feature.control.base.sha;
  change(w);
  const head = w.repo.git('rev-parse HEAD');
  const dir = fs.mkdtempSync(path.join(w.repo.root, 'review-'));
  store.append(w.ctx, 'review.started', { round: 3, scope: 'branch', milestone: null, fix: null, range: { from: base.slice(0, 12), to: head.slice(0, 12) }, tree: null, lenses: ['deep'], max: 5, dir });
  w.ctx.reload();
  const args = deep.buildArgs(w.ctx, 'review', {});
  assert.deepStrictEqual([args.round, args.range], [3, `${base.slice(0, 12)}..${head.slice(0, 12)}`]);
  assert.strictEqual(deep.buildArgs(w.ctx, 'review', { round: '4' }).round, 4);
  await run(w, ['start', 'review']);
  assert.strictEqual(store.lastEvent(w.ctx, 'deep.started').data.round, 3);
  const result = Object.assign({}, REVIEW, { round: 3 });
  assert.strictEqual((await run(w, ['done', 'review', '--file', resultFile(w, 'review', result)])).code, 0);
  const target = path.join(dir, 'r3', 'deep.json');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(target, 'utf8')), result);
  assert.strictEqual(w.lines[1], 'file: ' + path.join(w.ctx.feature.dir, 'deep', 'review-1.json'));
  assert.strictEqual(w.lines[2], `next: forgectl review-check add "${target}" --source review`);
  store.append(w.ctx, 'review.started', { round: 1, scope: 'milestone', milestone: 1, fix: null, range: { from: head.slice(0, 12), to: head.slice(0, 12) }, tree: null, lenses: ['all'], max: 3, dir });
  w.ctx.reload();
  assert.strictEqual(deep.openRound(w.ctx), null);
  assert.strictEqual(deep.buildArgs(w.ctx, 'review', {}).range, `${base}..${head}`);
});

const MAP = {
  roles: [{ id: 'clerk' }, { id: 'admin' }],
  screens: [
    { id: 'S01', kind: 'screen', name: 'refund-list', cluster: 'refunds', roles: ['clerk'] },
    { id: 'S02', kind: 'screen', name: 'refund-edit', cluster: 'refunds', roles: ['clerk'] },
    { id: 'S03', kind: 'screen', name: 'limits', cluster: 'admin', roles: ['admin'] },
    { id: 'E01', kind: 'email', roles: [] },
  ],
};

function briefText(file) {
  return fs.readFileSync(file, 'utf8');
}

test('deep: buildArgs ui-screens writes one designer brief per cluster of map.json, one for the other kinds and one for the kit requests', (t) => {
  const w = world(t, { ui: true });
  assert.throws(() => deep.buildArgs(w.ctx, 'ui-screens', {}), { code: 'EDEEP_PRECONDITION', message: /no readable UI map \(docs\/feat\/ui\/map\.json\)/ });
  w.repo.write('docs/feat/ui/map.json', JSON.stringify(MAP));
  const args = deep.buildArgs(w.ctx, 'ui-screens', {});
  assert.deepStrictEqual([args.feature, args.round, args.clusters.map((item) => item.id)], ['feat', 1, ['refunds', 'admin']]);
  assert.ok(Number.isInteger(args.maxParallel) && args.maxParallel > 0);
  const files = args.clusters.map((item) => item.brief).concat([args.nonscreen.brief, args.kitAdd.brief]);
  assert.strictEqual(new Set(files).size, 4);
  for (const file of files) assert.ok(!file.includes('\\') && file.length <= 290 && fs.existsSync(file), file);
  assert.ok(briefText(args.clusters[0].brief).includes('Role: designer. Mode: screens.') && briefText(args.clusters[0].brief).includes('cluster "refunds"'));
  assert.ok(briefText(args.nonscreen.brief).includes('Mode: nonscreen.') && briefText(args.kitAdd.brief).includes('Mode: kit-add.'));
  assert.strictEqual(store.events(w.ctx, { type: 'brief.written' }).length, 4);
  assert.ok(!JSON.stringify(args).includes('Design the screens'), 'no brief text in the args');

  const plain = JSON.parse(JSON.stringify(MAP));
  plain.screens = plain.screens.filter((screen) => screen.kind === 'screen').map((screen) => Object.assign({}, screen, { cluster: undefined }));
  w.repo.write('docs/feat/ui/map.json', JSON.stringify(plain));
  const one = deep.buildArgs(w.ctx, 'ui-screens', { round: '3' });
  assert.deepStrictEqual([one.round, one.clusters.map((item) => item.id), one.nonscreen], [3, ['all'], null]);
  plain.screens[0].cluster = 'kit-add';
  w.repo.write('docs/feat/ui/map.json', JSON.stringify(plain));
  assert.throws(() => deep.buildArgs(w.ctx, 'ui-screens', {}), { code: 'EDEEP_PRECONDITION', message: /cluster name "kit-add"/ });
});

test('deep: buildArgs ui-review needs the packets of the round and gives two briefs per packet, one walk per role and one refute brief', (t) => {
  const w = world(t, { ui: true });
  w.repo.write('docs/feat/ui/map.json', JSON.stringify(MAP));
  assert.throws(() => deep.buildArgs(w.ctx, 'ui-review', {}), { code: 'EDEEP_PRECONDITION', message: /no reviewer packet of round 1 .*run forgectl ui shots first/ });
  w.repo.write('docs/feat/ui/review/round-1/packet-2/packet.json', '{}');
  w.repo.write('docs/feat/ui/review/round-1/packet-1/packet.json', '{}');
  w.repo.write('docs/feat/ui/review/round-1/findings.json', '{}');
  const args = deep.buildArgs(w.ctx, 'ui-review', {});
  assert.deepStrictEqual(args.packets.map((item) => item.id), ['packet-1', 'packet-2']);
  for (const item of args.packets) assert.ok(item.second && item.second !== item.brief && fs.existsSync(item.second));
  assert.ok(briefText(args.packets[0].brief).includes('findings-review-1.txt') && !briefText(args.packets[0].brief).includes('findings-review-1-second.txt'));
  assert.ok(briefText(args.packets[0].second).includes('findings-review-1-second.txt') && briefText(args.packets[1].second).includes('findings-review-2-second.txt'));
  assert.ok(briefText(args.packets[1].brief).includes('round-1/packet-2/'));
  assert.deepStrictEqual(args.walks.map((item) => [item.id, item.role, item.device]), [['walk-clerk', 'clerk', 'desktop'], ['walk-admin', 'admin', 'desktop']]);
  assert.ok(briefText(args.walks[0].brief).includes('Mode: walk.') && briefText(args.refute.brief).includes('Mode: refute.'));
  assert.deepStrictEqual([args.round, args.rtl, args.trace], [1, null, null]);
  assert.strictEqual(new Set(args.walks.map((item) => item.brief)).size, 2);
  assert.ok(briefText(args.walks[0].brief).includes('findings-walk-1-clerk.txt') && briefText(args.walks[1].brief).includes('findings-walk-1-admin.txt'));
  assert.ok(briefText(args.refute.brief).includes('findings-refute-all.txt'));
});

test('deep: buildArgs ui-review with --round writes every ui-reviewer brief for that round, not the stored one', (t) => {
  const w = world(t, { ui: true });
  w.repo.write('docs/feat/ui/map.json', JSON.stringify(MAP));
  w.repo.write('docs/feat/ui/review/round-2/packet-1/packet.json', '{}');
  w.repo.write('docs/feat/ui/review/round-2/findings.json', '{}');
  const args = deep.buildArgs(w.ctx, 'ui-review', { round: '2' });
  assert.strictEqual(args.round, 2);
  const files = [args.packets[0].brief, args.packets[0].second, args.refute.brief].concat(args.walks.map((item) => item.brief));
  for (const file of files) {
    const text = briefText(file);
    assert.ok(text.includes('round-2/') && !text.includes('round-1/'), file);
  }
  assert.ok(briefText(args.packets[0].second).includes('round-2/findings-review-1-second.txt'));
  assert.ok(briefText(args.walks[0].brief).includes('round-2/findings-walk-1-clerk.txt'));
});

test('deep: buildArgs ui-review gives a right-to-left brief only when the UI brief or the map names such a language', (t) => {
  const w = world(t, { ui: true });
  w.repo.write('docs/feat/ui/map.json', JSON.stringify(MAP));
  w.repo.write('docs/feat/ui/review/round-1/packet-1/packet.json', '{}');
  const brief = (others) => ['# UI brief', '', '## Themes', '', '- light, he said', '', '## Languages', '', '- Base language: en-GB', `- Others: ${others}`, '', '## Formats', '', '- ar'].join('\n');
  w.repo.write('docs/feat/ui/brief.md', brief('<none> (not reviewed by the user; he checks by script only)'));
  assert.strictEqual(deep.buildArgs(w.ctx, 'ui-review', {}).rtl, null);
  w.repo.write('docs/feat/ui/brief.md', brief('de-DE, fr'));
  assert.strictEqual(deep.buildArgs(w.ctx, 'ui-review', {}).rtl, null);
  for (const others of ['de-DE, ar-SA', 'he', 'Arabic (not reviewed by the user)']) {
    w.repo.write('docs/feat/ui/brief.md', brief(others));
    const args = deep.buildArgs(w.ctx, 'ui-review', {});
    assert.ok(args.rtl && fs.existsSync(args.rtl.brief), others);
    assert.ok(briefText(args.rtl.brief).includes('Mode: rtl.') && briefText(args.rtl.brief).includes('findings-rtl-1.txt'), others);
  }
  w.repo.write('docs/feat/ui/brief.md', brief('<none>'));
  w.repo.write('docs/feat/ui/map.json', JSON.stringify(Object.assign({}, MAP, { locales: ['en-GB', 'fa-IR'] })));
  assert.ok(deep.buildArgs(w.ctx, 'ui-review', {}).rtl);
});

test('deep: the UI workflows start and end through the command; the result shapes take { id, error } rows', async (t) => {
  const w = world(t, { ui: true });
  w.repo.write('docs/feat/ui/map.json', JSON.stringify(MAP));
  assert.strictEqual((await run(w, ['start', 'ui-screens'])).code, 0);
  assert.strictEqual(w.lines[1], '  name: forge:ui-screens');
  const row = { id: 'refunds', status: 'DONE', files: ['docs/feat/ui/screens/S01-refund-list.html'], requests: 1, note: 'n' };
  const screens = { round: 1, clusters: [row, { id: 'admin', error: 'boom' }], nonscreen: null, kitAdd: { id: 'kit-add', error: 'boom' }, counts: {}, incomplete: true };
  assert.deepStrictEqual(deep.checkResult('ui-screens', screens).errors, []);
  assert.deepStrictEqual(deep.countsOf('ui-screens', screens), { done: 1, notDone: 0, failed: 2 });
  assert.deepStrictEqual(deep.checkResult('ui-screens', Object.assign({}, screens, { clusters: [{ id: 'a', error: 'x', status: 'DONE' }] })).errors.length > 0, true);
  assert.deepStrictEqual(deep.checkResult('ui-screens', Object.assign({}, screens, { kitAdd: 'no' })).errors, ['kitAdd: object expected']);
  assert.strictEqual((await run(w, ['done', 'ui-screens', '--file', resultFile(w, 'ui-screens', screens)])).code, 0);
  assert.deepStrictEqual([w.lines[0], w.lines[2].slice(0, 11), w.lines[3]], [
    'deep ui-screens: stored. 1 done, 0 notDone, 2 failed', 'INCOMPLETE:',
    'next: forgectl ui gen, then forgectl ui check --flows. Run forgectl incident for a failed agent. Go on with forgectl guide ui-flows.',
  ]);
  const review = {
    round: 2, agents: [{ id: 'packet-1', mode: 'review', rows: 1, file: '' }, { id: 'refute', mode: 'refute', error: 'boom' }],
    findings: [{ n: 1, packet: 'packet-1', mode: 'review', severity: 'major', cell: 'S01.default', anchor: 'save', rule: '', claim: 'c', seen: 1, verdict: 'unverified', note: '' }],
    trace: [{ source: 'attacker', error: 'boom' }, { source: 'spec-checker', severity: 'minor', ids: ['AC-001.1'], claim: 'c' }], counts: {}, incomplete: true,
  };
  assert.deepStrictEqual(deep.checkResult('ui-review', review).errors, []);
  assert.deepStrictEqual(deep.countsOf('ui-review', review), { confirmed: 0, refuted: 0, unverified: 1 });
  store.append(w.ctx, 'deep.started', { workflow: 'ui-review', mode: null, gate: null, round: 2, argsHash: 'sha256:00' });
  w.ctx.reload();
  assert.strictEqual((await run(w, ['done', 'ui-review', '--file', resultFile(w, 'ui-review', review)])).code, 0);
  assert.strictEqual(w.lines[w.lines.length - 1], 'next: forgectl ui check --findings 2, then fix the confirmed blocker and major rows (forgectl guide ui-flows)');
});

test('deep done: stores the result, records deep.done, prints the counts and the next command', async (t) => {
  const w = world(t);
  change(w);
  const file = resultFile(w, 'review', REVIEW);
  assert.deepStrictEqual(await run(w, ['done', 'review', '--file', file]), { code: 1, message: 'refused: no deep.start for review in this feature' });
  await run(w, ['start', 'review']);
  assert.deepStrictEqual(await run(w, ['done', 'review', '--file', file]), { code: 0, message: null });
  const stored = path.join(w.ctx.feature.dir, 'deep', 'review-1.json');
  assert.deepStrictEqual(w.lines, [
    'deep review: stored. 1 confirmed, 1 refuted, 1 unverified',
    'file: ' + stored,
    `next: forgectl review-check add "${stored}" --source review`,
  ]);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(stored, 'utf8')), REVIEW);
  assert.deepStrictEqual(store.lastEvent(w.ctx, 'deep.done').data, {
    workflow: 'review', fileRel: 'deep/review-1.json', counts: { confirmed: 1, refuted: 1, unverified: 1 }, incomplete: false,
  });
  assert.deepStrictEqual(await run(w, ['done', 'attack', '--file', file]), { code: 1, message: 'refused: no deep.start for attack in this feature' });
});

test('deep done: refuses a result that does not match, a file that is not JSON and a missing file', async (t) => {
  const w = world(t);
  change(w);
  await run(w, ['start', 'review']);
  const bad = resultFile(w, 'review', { round: 1, findings: 'none', counts: {} });
  assert.deepStrictEqual(await run(w, ['done', 'review', '--file', bad]), { code: 1, message: 'refused: the result of review does not match its shape: findings: list expected' });
  const text = resultFile(w, 'review', 'Workflow finished.');
  assert.deepStrictEqual(await run(w, ['done', 'review', '--file', text]), { code: 1, message: 'refused: the result of review does not match its shape: the file is not JSON' });
  const gone = path.join(os.tmpdir(), 'forge-deep-no-such-file.json');
  assert.deepStrictEqual(await run(w, ['done', 'review', '--file', gone]), { code: 1, message: 'refused: the result file cannot be read: ' + gone });
  assert.deepStrictEqual(await run(w, ['done', 'nope', '--file', bad]), { code: 1, message: 'refused: unknown workflow nope. Known: prep design-options review attack final-verify ui-screens ui-review' });
  assert.deepStrictEqual(store.events(w.ctx, { type: 'deep.done' }), []);
  assert.ok(!fs.existsSync(path.join(w.ctx.feature.dir, 'deep', 'review-1.json')));
});

test('deep done: works at depth standard too (the result of a run that started before a change) and reads a BOM and a { result } wrapper', async (t) => {
  const w = world(t);
  change(w);
  await run(w, ['start', 'review']);
  const file = resultFile(w, 'review', '﻿' + JSON.stringify({ result: REVIEW, runId: 'r1' }));
  assert.strictEqual((await run(w, ['done', 'review', '--file', file])).code, 0);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(w.ctx.feature.dir, 'deep', 'review-1.json'), 'utf8')), REVIEW);
});

test('deep done prep: writes prep/<gate>.json with the input hashes; an incomplete result is said loudly', async (t) => {
  const w = world(t);
  const hashes = propose(w, 'spec', ['docs/feat/spec.md']);
  await run(w, ['start', 'prep', '--gate', 'spec']);
  const json = { gate: 'spec', inputs: hashes, notes: [{ id: 'conventions', summary: 's', refs: [] }, { error: 'no answer for topic external' }], incomplete: true };
  const out = await run(w, ['done', 'prep', '--file', resultFile(w, 'prep', json)]);
  assert.strictEqual(out.code, 0);
  assert.strictEqual(w.lines[0], 'deep prep: stored. 2 notes');
  assert.ok(w.lines[2].startsWith('INCOMPLETE: one or more agents failed.'));
  assert.strictEqual(w.lines[3], 'next: the notes wait for the approval of the gate spec. forgectl next');
  assert.strictEqual(deep.prepState(w.ctx, 'spec'), 'fresh');
  assert.deepStrictEqual(store.lastEvent(w.ctx, 'deep.done').data, { workflow: 'prep', fileRel: 'prep/spec.json', counts: { notes: 2 }, incomplete: true });
});

function forgectl(w, args) {
  const env = {};
  for (const key of Object.keys(process.env)) {
    if (!/^(GIT_|CLAUDE_|FORGE_)/i.test(key)) env[key] = process.env[key];
  }
  const home = path.join(w.repo.root, 'home');
  const tmp = path.join(w.repo.root, 'tmp');
  fs.mkdirSync(tmp, { recursive: true });
  Object.assign(env, envFor(w.repo), {
    HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), TMPDIR: tmp, TEMP: tmp, TMP: tmp,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  });
  touchAlive(w.repo);
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'cli.js'), ...args], { cwd: w.repo.top, env, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  return { code: result.status, lines: result.stdout.split(/\r?\n/).filter((line) => line && !line.startsWith('check: ')), err: result.stderr.trim() };
}

test('deep: the real CLI runs start and done, and a refusal exits 1', (t) => {
  const w = world(t);
  const hashes = propose(w, 'spec', ['docs/feat/spec.md']);
  const start = forgectl(w, ['deep', 'start', 'prep', '--gate', 'spec']);
  assert.strictEqual(start.code, 0, start.err + start.lines.join('|'));
  assert.deepStrictEqual(start.lines.slice(0, 2), ['Call the Workflow tool once:', '  name: forge:prep']);
  assert.ok(start.lines[2].startsWith('  args: '));
  assert.ok(start.lines.every((line) => line.length <= 240));
  const file = resultFile(w, 'prep', { gate: 'spec', inputs: hashes, notes: [] });
  const done = forgectl(w, ['deep', 'done', 'prep', '--file', file]);
  assert.strictEqual(done.code, 0, done.err + done.lines.join('|'));
  assert.strictEqual(done.lines[0], 'deep prep: stored. 0 notes');
  const refused = forgectl(w, ['deep', 'start', 'nope']);
  assert.strictEqual(refused.code, 1);
  assert.ok((refused.err + refused.lines.join('|')).includes('refused: unknown workflow nope. Known: prep design-options review attack final-verify ui-screens ui-review'));
  assert.strictEqual(forgectl(w, ['deep']).code, 2);
  w.ctx.reload();
  assert.deepStrictEqual(store.events(w.ctx, { type: ['deep.started', 'deep.done'] }).map((event) => event.type), ['deep.started', 'deep.done']);
});

test('deep: the command module has the shape the CLI loads', () => {
  assert.strictEqual(command.name, 'deep');
  assert.ok(typeof command.run === 'function' && typeof command.summary === 'string' && command.usage.includes('deep done'));
  assert.strictEqual(command.needs, undefined);
});

// #endregion
