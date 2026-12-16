'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const propose = require('../scripts/commands/propose');
const approve = require('../scripts/typed/approve');
const store = require('../scripts/lib/store');
const live = require('../scripts/lib/live');
const hash = require('../scripts/lib/hash');
const helper = require('./helpers/store');
const { makeRepo } = require('./helpers/repo');
const harness = require('./fixtures/02/harness');
const world = require('./fixtures/02/typed/world');

const made = [];
const TEMP = fs.realpathSync(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'forge 02c tmp ')));
for (const key of ['TMPDIR', 'TEMP', 'TMP']) process.env[key] = TEMP;
test.after(() => {
  for (const item of made) item.cleanup();
  fs.rmSync(TEMP, { recursive: true, force: true, maxRetries: 5 });
});

function build(options) {
  const w = world.build(options);
  made.push(w);
  return w;
}

async function run(w, argv, mods) {
  const { ctx, lines } = w.cli();
  const all = mods || world.modules();
  let code;
  try {
    code = await propose.runWith(ctx, argv, { load: (kind) => all[kind] || null });
  } catch (err) {
    if (!Number.isInteger(err.exit)) throw err;
    code = err.exit;
    lines.push(err.message);
  }
  ctx.out.finish();
  return { code, lines, ctx };
}

async function approveGate(w, gate, mods) {
  w.typed.reload();
  const all = mods || world.modules();
  const result = await approve.run(w.typed, [gate, propose.lib.proposalId(w.typed.feature.control.gates[gate].proposed.hashes, [])], { ticket: { prompt_id: 'p-test' }, load: (kind) => all[kind] || null, loadLib: () => null });
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  return result;
}

async function pass(w, gate, mods) {
  const r = await run(w, [gate], mods);
  assert.strictEqual(r.code, 0, r.lines.join('\n'));
  await approveGate(w, gate, mods);
}

function toApprove(gate, hashes, args) {
  return `To approve, the user types alone on one line:  /forge:approve ${gate} ${propose.lib.proposalId(hashes, args || [])}`;
}

function refused(r, code, text) {
  assert.strictEqual(r.code, 1, r.lines.join('\n'));
  assert.strictEqual(r.lines[0], `REFUSED ${code}: ${text}`);
  assert.strictEqual(r.lines.length, 1);
}

test('the command module: name, usage, and it needs no feature record (adopt)', () => {
  assert.strictEqual(propose.name, 'propose');
  assert.match(propose.usage, /^forgectl propose <gate>/);
  assert.deepStrictEqual(propose.needs, { repo: true, feature: false, alive: 'armed' });
  assert.strictEqual(typeof propose.run, 'function');
});

test('parseGate: the nine gate names, M1 is m1, nothing else', () => {
  const { parseGate } = propose.lib;
  for (const name of ['spec', 'ui-kit', 'ui-flows', 'design', 'plan', 'finish', 'product', 'adopt']) {
    assert.deepStrictEqual(parseGate(name), { name, kind: name, n: null });
  }
  assert.deepStrictEqual(parseGate('M1'), { name: 'm1', kind: 'milestone', n: 1 });
  assert.deepStrictEqual(parseGate('m12'), { name: 'm12', kind: 'milestone', n: 12 });
  for (const bad of ['m0', 'm', 'm100', 'specs', '', 'spec design', undefined, null, 7]) assert.strictEqual(parseGate(bad), null);
});

test('usage errors exit 2; no feature and a paused feature exit 3', async () => {
  const w = build();
  assert.deepStrictEqual([(await run(w, [])).code, (await run(w, ['spec', 'design'])).code], [2, 2]);
  store.setState(w.typed, 'paused');
  const paused = await run(w, ['spec']);
  assert.deepStrictEqual([paused.code, paused.lines], [3, ['forgectl: feature "feat" is paused. The user resumes it with /forge:start']]);
  const repo = makeRepo({ files: { 'a.txt': 'a\n' } });
  made.push(repo);
  const none = await run({ cli: () => {
    const box = world.collector();
    return { ctx: helper.ctxFor(repo, { origin: 'cli', command: 'propose', stream: box.stream }), lines: box.lines };
  } }, ['spec']);
  assert.strictEqual(none.code, 3);
  assert.match(none.lines[0], /^forgectl: no forge feature on branch "main"\./);
});

test('P01: an unknown gate word and a milestone the plan does not have', async () => {
  const w = build();
  refused(await run(w, ['desing']), 'P01', 'unknown gate "desing". Gates of this feature: spec, design, plan, m<N>, finish');
  for (const gate of ['spec', 'design', 'plan']) await pass(w, gate);
  refused(await run(w, ['m3']), 'P01', 'unknown gate "m3". Gates of this feature: spec, design, plan, m1, m2, finish');
});

test('P02: a gate that is not part of the tier or of the kind', async () => {
  const small = build({ tier: 'S' });
  refused(await run(small, ['design']), 'P02', 'gate design is not part of tier S');
  refused(await run(small, ['m1']), 'P02', 'gate m1 is not part of tier S');
  refused(await run(small, ['product']), 'P02', 'gate product is not part of tier S');
  const noUi = build();
  refused(await run(noUi, ['ui-kit']), 'P02', 'gate ui-kit is not part of tier M');
  const program = build({ kind: 'program', tier: 'L' });
  refused(await run(program, ['spec']), 'P02', 'gate spec is not part of a program record');
  refused(await run(program, ['finish']), 'P02', 'gate finish is not part of a program record');
});

test('P03 and P08: gates come in order', async () => {
  const w = build();
  refused(await run(w, ['design']), 'P03', 'gate spec is not approved yet. Propose spec first.');
  refused(await run(w, ['m1']), 'P03', 'gate spec is not approved yet. Propose spec first.');
  assert.strictEqual((await run(w, ['spec'])).code, 0);
  refused(await run(w, ['design']), 'P03', 'gate spec is not approved yet. Propose spec first.');
  await approveGate(w, 'spec');
  for (const gate of ['design', 'plan']) await pass(w, gate);
  refused(await run(w, ['m2']), 'P08', 'milestone m1 is not approved');
  refused(await run(w, ['finish']), 'P08', 'milestone m1 is not approved');
});

test('a saved proposal: summary in the fixed order, presented copy, ledger event', async () => {
  const w = build();
  const r = await run(w, ['spec']);
  const key = 'docs/feat/spec.md';
  const full = live.hashKey(w.top, key);
  assert.strictEqual(r.code, 0);
  assert.deepStrictEqual(r.lines, [
    'PROPOSAL spec  feature feat  tier M  (proposal 1 for this gate)',
    `Documents: docs/feat/spec.md  sha256:${full.slice(7, 11)}..${full.slice(-2)}  7 lines`,
    'What it is: One line about the gate.',
    'Changed since last approval: first proposal',
    'Sources not checked: none',
    'Weakened: none',
    'Not verified: none',
    'Veto list (O3): none',
    toApprove('spec', { [key]: full }),
  ]);
  const copy = fs.readFileSync(path.join(w.top, '.git', 'forge', 'feat', 'presented', 'spec', 'docs', 'feat', 'spec.md'), 'utf8');
  assert.strictEqual(copy, hash.normalize(world.FILES[key]));
  assert.ok(!copy.includes('\r') && world.FILES[key].includes('\r'));
  const events = w.events('gate.proposed');
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].by, 'cli');
  assert.deepStrictEqual(Object.keys(events[0].data).sort(), ['gate', 'hashes', 'lintSet', 'tree']);
  assert.deepStrictEqual([events[0].data.gate, events[0].data.hashes, events[0].data.lintSet], ['spec', { [key]: full }, ['trace']]);
  assert.match(events[0].data.tree, /^[0-9a-f]{40}$/);
  assert.strictEqual(w.typed.state().awaited, 'spec');
  assert.deepStrictEqual([r.ctx.gate, r.ctx.gateArgs], [{ name: 'spec', kind: 'spec', n: null, args: [] }, []]);
});

test('M1 is read as m1; the plan is hashed by its contract part', async () => {
  const w = build();
  for (const gate of ['spec', 'design']) await pass(w, gate);
  assert.strictEqual((await run(w, ['plan'])).code, 0);
  const data = w.events('gate.proposed').pop().data;
  assert.deepStrictEqual(Object.keys(data.hashes), ['docs/feat/plan.md#contract']);
  fs.appendFileSync(path.join(w.top, 'docs', 'feat', 'plan.md'), 'T-002 a new task card\n');
  await approveGate(w, 'plan');
  w.typed.reload();
  assert.strictEqual(w.typed.feature.control.milestones, 2);
  w.green({ scope: 'milestone', milestone: 1 });
  const r = await run(w, ['M1']);
  assert.strictEqual(r.code, 0, r.lines.join('\n'));
  assert.strictEqual(r.lines[0], 'PROPOSAL m1  feature feat  tier M  (proposal 1 for this gate)');
  assert.strictEqual(r.lines[1], 'Documents: none');
  assert.strictEqual(r.lines[r.lines.length - 1], toApprove('m1', {}));
  assert.deepStrictEqual(r.ctx.gate, { name: 'm1', kind: 'milestone', n: 1, args: [] });
});

test('P04: an approved document of an earlier gate changed', async () => {
  const w = build();
  await pass(w, 'spec');
  w.repo.write('docs/feat/spec.md', '# Spec\n\nchanged after the approval\n');
  refused(await run(w, ['design']), 'P04', 'docs/feat/spec.md changed after the user approved gate spec. Run: forgectl propose spec');
  assert.strictEqual((await run(w, ['spec'])).code, 0, 'the way back is a new proposal of the changed gate');
});

test('P05: a document of the gate is missing', async () => {
  const w = build();
  fs.rmSync(path.join(w.top, 'docs', 'feat', 'spec.md'));
  refused(await run(w, ['spec']), 'P05', 'missing document: docs/feat/spec.md');
  assert.deepStrictEqual(w.events('gate.proposed'), []);
});

test('P05: a missing part key names the part, not only the file', async () => {
  const w = build();
  const mods = world.modules();
  mods.spec = world.gateModule([{ path: 'docs/feat/spec.md' }, { path: 'docs/feat/spec.md', key: 'docs/feat/spec.md#nohasher:BR-012' }]);
  refused(await run(w, ['spec'], mods), 'P05', 'missing document: docs/feat/spec.md (part nohasher:BR-012)');
  assert.deepStrictEqual(w.events('gate.proposed'), []);
});

test('P06: a red lint means no proposal; the screen and the log hold the lines', async () => {
  const w = build();
  const mods = world.modules();
  mods.spec.lints = () => [
    { name: 'trace', run: () => ({ ok: false, lines: ['R-002 has no acceptance test'] }) },
    { name: 'budget', run: async () => ({ ok: false, lines: ['spec.md has 900 lines'] }) },
    { name: 'cite', run: () => ({ ok: true, lines: [] }) },
  ];
  const r = await run(w, ['spec'], mods);
  assert.strictEqual(r.code, 1);
  const found = /^REFUSED P06: lint failed: trace, budget\. Fix and propose again\. Log: (.+)$/.exec(r.lines[0]);
  assert.ok(found, r.lines[0]);
  const log = fs.readFileSync(found[1], 'utf8');
  assert.match(log, /trace: FAILED\n {2}R-002 has no acceptance test\nbudget: FAILED\n {2}spec\.md has 900 lines\ncite: ok\n/);
  assert.deepStrictEqual(r.lines.slice(1), ['  R-002 has no acceptance test', '  spec.md has 900 lines'], 'Claude may not open the log, so the lines are on the screen');
  assert.deepStrictEqual(w.events('gate.proposed'), []);
  assert.strictEqual(fs.existsSync(path.join(w.top, '.git', 'forge', 'feat', 'presented')), false);
});

test('P06 for adopt: no feature folder holds the log, the first 20 lint lines are printed', async () => {
  const repo = makeRepo({ files: world.FILES });
  made.push(repo);
  const box = world.collector();
  const ctx = helper.ctxFor(repo, { origin: 'cli', command: 'propose', stream: box.stream });
  const adopt = world.gateModule([{ path: 'docs/feat/spec.md' }], {
    lints: () => [
      { name: 'adopt', run: () => ({ ok: false, lines: ['adopt: verify.md has no tier.', 'Give  --tier S|M|L.', ...Array.from({ length: 30 }, (_, i) => `n${i}`)] }) },
      { name: 'late', run: () => ({ ok: false, warn: true, lines: ['a warning is not printed'] }) },
    ],
  });
  const code = await propose.runWith(ctx, ['adopt', 'feat'], { load: (kind) => (kind === 'adopt' ? adopt : null) });
  ctx.out.finish();
  assert.strictEqual(code, 1);
  assert.match(box.lines[0], /^REFUSED P06: lint failed: adopt\. Fix and propose again\. Log: /);
  assert.deepStrictEqual(box.lines.slice(1), ['  adopt: verify.md has no tier.', '  Give --tier S|M|L.', ...Array.from({ length: 18 }, (_, i) => `  n${i}`), '  ... 12 more: fix these, then propose again']);
  assert.deepStrictEqual(propose.lib.adoptProposals(ctx), []);
});

test('P06 for adopt on a branch that has a feature record: the lint lines are printed too, not only the log path', async () => {
  const w = build();
  const mods = world.modules();
  mods.adopt = world.gateModule([{ path: 'docs/feat/spec.md' }], {
    lints: () => [{ name: 'adopt', run: () => ({ ok: false, lines: ['adopt: verify.md has no tier.', 'Give --tier S|M|L.'] }) }],
  });
  const r = await run(w, ['adopt', 'feat'], mods);
  assert.strictEqual(r.code, 1, r.lines.join('\n'));
  assert.match(r.lines[0], /^REFUSED P06: lint failed: adopt\. Fix and propose again\. Log: /);
  assert.deepStrictEqual(r.lines.slice(1), ['  adopt: verify.md has no tier.', '  Give --tier S|M|L.']);
});

test('open weakened items of diffcheck are printed under "Weakened", stored with the proposal and taken over by the approval', async () => {
  const w = build();
  const { ctx } = w.cli();
  store.append(ctx, 'diffcheck.run', { scope: 'task', ok: true, tree: 't1', red: 0, weakened: 2, warn: 0, weakenedKeys: ['w:abc123', 'w:def456'], file: 'evidence/none.json' });
  const mods = world.modules();
  const own = mods.spec.summary;
  mods.spec.summary = (c) => Object.assign(own(c), { weakened: ['skipped test a.cs:4 [w:def456] flaky on CI'] });
  mods.spec.canApprove = () => ({ ok: true, reason: '', extras: { weakenedKeys: ['w:000001'] } });
  const r = await run(w, ['spec'], mods);
  assert.strictEqual(r.code, 0, r.lines.join('\n'));
  assert.ok(r.lines.includes('Weakened: skipped test a.cs:4 [w:def456] flaky on CI; unknown (run the diffcheck again) (w:abc123; no reason given)'), r.lines.join('\n'));
  assert.deepStrictEqual(w.events('gate.proposed').pop().data.weakenedKeys, ['w:abc123', 'w:def456']);
  await approveGate(w, 'spec', mods);
  assert.deepStrictEqual(w.events('gate.approved').pop().data.weakenedKeys, ['w:000001', 'w:abc123', 'w:def456']);

  const clean = build();
  assert.strictEqual((await run(clean, ['spec'])).code, 0);
  assert.ok(!('weakenedKeys' in clean.events('gate.proposed').pop().data));
  await approveGate(clean, 'spec');
  assert.ok(!('weakenedKeys' in clean.events('gate.approved').pop().data));
});

test('a lint with warn: true does not stop the proposal; its line is under "Not verified"', async () => {
  const w = build();
  const mods = world.modules();
  mods.spec.lints = () => [{ name: 'newrule', run: () => ({ ok: false, warn: true, lines: ['R-001 has no owner'] }) }];
  mods.spec.summary = () => ({ what: ['a', 'b', 'c', 'd'], sourcesNotChecked: ['Confluence (connector missing)'], weakened: [], notVerified: ['load test'], veto: ['D-021 retry count 3', 'D-022 table name ExportJob'] });
  const r = await run(w, ['spec'], mods);
  assert.strictEqual(r.code, 0);
  assert.deepStrictEqual(r.lines.slice(2, 5), ['What it is: a', '  b', '  c']);
  assert.ok(r.lines.includes('Sources not checked: Confluence (connector missing)'));
  assert.ok(r.lines.includes('Not verified: load test; newrule: R-001 has no owner (warning, newer than the approval)'));
  assert.ok(r.lines.includes('Veto list (O3): D-021 retry count 3; D-022 table name ExportJob'));
  assert.deepStrictEqual(w.events('gate.proposed')[0].data.lintSet, ['newrule']);
});

test('P07: a milestone without green evidence, by the reason of the gate module', async () => {
  const w = build();
  for (const gate of ['spec', 'design', 'plan']) await pass(w, gate);
  const mods = world.modules();
  mods.milestone.canApprove = () => ({ ok: false, reason: 'no green verify record for the current code. Claude runs: forgectl verify --milestone' });
  refused(await run(w, ['m1'], mods), 'P07', 'no green verify record for the current code. Claude runs: forgectl verify --milestone');
  mods.finish.canApprove = () => ({ ok: false, reason: 'open findings: FD-003' });
  const small = build({ tier: 'S' });
  await pass(small, 'spec');
  refused(await run(small, ['finish'], mods), 'P07', 'open findings: FD-003');
});

test('P07: a gate module that gives lines: every reason gets its own line under the code', async () => {
  const w = build({ tier: 'S' });
  await pass(w, 'spec');
  const mods = world.modules();
  const long = 'open finding FD-004 ' + 'x'.repeat(200) + ' end';
  mods.finish.canApprove = () => ({ ok: false, reason: 'short reason', lines: ['open findings: FD-003', long, ''] });
  const r = await run(w, ['finish'], mods);
  assert.strictEqual(r.code, 1, r.lines.join('\n'));
  assert.deepStrictEqual(r.lines, ['REFUSED P07:', '  open findings: FD-003', '  ' + long]);
  mods.finish.canApprove = () => ({ ok: false, reason: 'short reason', lines: [] });
  refused(await run(w, ['finish'], mods), 'P07', 'short reason');
});

test('P00: the gate module is not built yet', async () => {
  const w = build();
  refused(await run(w, ['spec'], {}), 'P00', 'the gate module "spec" is missing in this plugin version');
});

test('the 4th proposal of one gate without an approval adds the note; an approval resets the count', async () => {
  const w = build();
  const note = 'This gate was rejected 3 times. Stop patching. Ask the user what is wrong at the root.';
  for (let n = 1; n <= 3; n += 1) {
    const r = await run(w, ['spec']);
    assert.strictEqual(r.lines[0], `PROPOSAL spec  feature feat  tier M  (proposal ${n} for this gate${n >= 2 ? `, replaces proposal ${n - 1}` : ''})`);
    assert.ok(!r.lines.includes(note));
  }
  const fourth = await run(w, ['spec']);
  assert.strictEqual(fourth.lines[0], 'PROPOSAL spec  feature feat  tier M  (proposal 4 for this gate, replaces proposal 3)');
  assert.strictEqual(fourth.lines[fourth.lines.length - 1], note);
  await approveGate(w, 'spec');
  w.repo.write('docs/feat/spec.md', '# Spec\n\nnew text\n');
  assert.strictEqual((await run(w, ['spec'])).lines[0], 'PROPOSAL spec  feature feat  tier M  (proposal 1 for this gate since its last approval)');
});

test('the summary starts with "No automated tests in this repo." when the baseline has level none and every AC is manual', async () => {
  const NO_TESTS = 'What it is: No automated tests in this repo.';
  const plan = (level) => `# Plan\n\n## Milestones\n\n### M1 One\n\n| covers | level | note |\n|---|---|---|\n| AC-001.1 | ${level} | no tests |\n\n<!-- forge:tasks -->\n## Tasks\n`;
  for (const [base, level, wanted] of [['none', 'manual', true], ['none', 'unit', false], ['full', 'manual', false]]) {
    const w = build();
    require('../scripts/lib/baseline').write(w.typed, { kind: 'run', status: 'ok', level: base, failed: [], skipped: [], flaky: [], total: 0 });
    w.repo.write('docs/feat/plan.md', plan(level));
    const r = await run(w, ['spec']);
    assert.strictEqual(r.code, 0, r.lines.join('\n'));
    assert.strictEqual(r.lines.includes(NO_TESTS), wanted, `${base} ${level}\n${r.lines.join('\n')}`);
  }
});

test('a re-proposal says which proposal it replaces; the first proposal after an approval does not', async () => {
  const w = build();
  const first = await run(w, ['spec']);
  assert.strictEqual(first.lines[0], 'PROPOSAL spec  feature feat  tier M  (proposal 1 for this gate)');
  const second = await run(w, ['spec']);
  assert.strictEqual(second.lines[0], 'PROPOSAL spec  feature feat  tier M  (proposal 2 for this gate, replaces proposal 1)');
  await approveGate(w, 'spec');
  w.repo.write('docs/feat/spec.md', '# Spec\n\nnew text\n');
  assert.doesNotMatch((await run(w, ['spec'])).lines[0], /replaces/);
});

test('a re-proposed design: "Full lists" names the lists log, the full diff names the diff log, both exist with one stamp', async () => {
  const w = build();
  await pass(w, 'spec');
  const mods = world.modules();
  const many = Array.from({ length: 40 }, (_, i) => `D-${100 + i} a decision with a long text that nobody reads`);
  const own = mods.design.summary;
  mods.design.summary = (c) => Object.assign({}, own(c), { veto: many });
  await pass(w, 'design', mods);
  w.repo.write('docs/feat/design.md', '# Design\n\nchanged D-001\n');
  const r = await run(w, ['design'], mods);
  assert.strictEqual(r.code, 0, r.lines.join('\n'));
  const lists = /^Full lists: (.+)$/.exec(r.lines.find((line) => line.startsWith('Full lists: ')) || '');
  const diff = /\(full diff: (.+)\)$/.exec(r.lines.find((line) => line.startsWith('Changed since last approval: ')) || '');
  assert.ok(lists && diff, r.lines.join('\n'));
  assert.match(path.basename(lists[1]), /^\d{8}T\d{6}Z-propose-design-lists\.log$/);
  assert.match(path.basename(diff[1]), /^\d{8}T\d{6}Z-propose-design-diff\.log$/);
  assert.ok(fs.readFileSync(lists[1], 'utf8').includes('D-139 a decision'));
  assert.ok(r.lines.some((line) => line.startsWith('  Veto list (O3): D-103 a decision')), r.lines.join('\n'));
  assert.match(r.lines.find((line) => line.includes('only the user can open the file')), /^ {2}\.\.\. \d+ more/);
  assert.ok(r.lines.length <= 36 && /\/forge:approve design /.test(r.lines[r.lines.length - 1]), 'the line to type is the last line');
  assert.ok(fs.readFileSync(diff[1], 'utf8').includes('+ changed D-001'));
  assert.strictEqual(path.basename(lists[1]).slice(0, 16), path.basename(diff[1]).slice(0, 16));
});

test('changed since the last approval: counts, IDs and the full diff in a log', async () => {
  const w = build({ tier: 'S' });
  await pass(w, 'spec');
  const before = w.events('gate.proposed').length;
  const same = await run(w, ['spec']);
  assert.strictEqual(same.code, 1);
  assert.deepStrictEqual(same.lines, ['REFUSED P09: gate spec is already approved for this text: there is nothing to approve. Next: forgectl next'], 'no approval line that /forge:approve refuses');
  assert.strictEqual(w.events('gate.proposed').length, before);
  const text = world.FILES['docs/feat/spec.md'].replace('The export is a CSV file.', 'The export is a CSV file with a BOM.\r\nIt has one row per order.') + '\r\n## R-003 third rule\r\nNew.\r\n';
  w.repo.write('docs/feat/spec.md', text);
  w.repo.write('src/new.cs', 'class New {}\n');
  const r = await run(w, ['spec']);
  const line = r.lines.find((item) => item.startsWith('Changed since last approval: '));
  const found = /^Changed since last approval: \+5 -1 lines in R-002, R-003 \(full diff: (.+)\)$/.exec(line);
  assert.ok(found, line);
  const log = fs.readFileSync(found[1], 'utf8');
  assert.match(log, /^--- docs\/feat\/spec\.md\n/);
  assert.ok(log.includes('- The export is a CSV file.\n+ The export is a CSV file with a BOM.\n+ It has one row per order.\n'));
  assert.ok(r.lines.includes('Changed outside docs: src/new.cs'), r.lines.join('\n'));
  assert.strictEqual(w.events('gate.proposed').pop().data.summary, 'logs/' + path.basename(found[1]));
});

test('"Changed outside docs" is printed only for the gate that unlocks code', async () => {
  const w = build();
  const spec = await run(w, ['spec']);
  assert.ok(!spec.lines.some((line) => line.startsWith('Changed outside docs')));
  await approveGate(w, 'spec');
  await pass(w, 'design');
  const plan = await run(w, ['plan']);
  assert.ok(plan.lines.includes('Changed outside docs: none'), plan.lines.join('\n'));
});

test('"Changed outside docs" leaves out agent worktrees and says once where they are', async () => {
  const w = build();
  await run(w, ['spec']);
  await approveGate(w, 'spec');
  await pass(w, 'design');
  w.repo.write('.claude/worktrees/agent-a1/src/held.test.js', 'test\n');
  const only = await run(w, ['plan']);
  assert.ok(only.lines.includes('Changed outside docs: none (agent worktrees in .claude/worktrees/ are left out)'), only.lines.join('\n'));
  w.repo.write('src/new.cs', 'class New {}\n');
  const both = await run(w, ['plan']);
  assert.ok(both.lines.includes('Changed outside docs: src/new.cs (agent worktrees in .claude/worktrees/ are left out)'), both.lines.join('\n'));
});

test('the summary stays inside 40 lines and always ends with the line to type', async () => {
  const w = build();
  const mods = world.modules();
  const many = Array.from({ length: 40 }, (_, i) => `D-${100 + i} a decision with a long text that nobody reads to the end`);
  mods.spec.summary = () => ({
    what: ['a', 'b', 'c'], sourcesNotChecked: many, weakened: many, notVerified: many, veto: many,
    extra: Array.from({ length: 30 }, (_, i) => `extra line ${i + 1}`),
  });
  mods.spec.documents = () => ['spec.md', 'a.md', 'b.md', 'c.md', 'd.md', 'e.md'].map((name) => ({ path: 'docs/feat/' + name }));
  for (const name of ['a', 'b', 'c', 'd', 'e']) w.repo.write(`docs/feat/${name}.md`, `# ${name}\n`);
  for (let n = 0; n < 3; n += 1) await run(w, ['spec'], mods);
  const r = await run(w, ['spec'], mods);
  assert.strictEqual(r.code, 0);
  assert.ok(r.lines.length <= 40, 'lines: ' + r.lines.length);
  assert.ok(r.lines.includes('extra line 20') && !r.lines.includes('extra line 21'));
  assert.strictEqual(r.lines[r.lines.length - 2], toApprove('spec', w.events('gate.proposed').pop().data.hashes));
  const veto = r.lines.find((line) => line.startsWith('Veto list (O3): '));
  assert.match(veto, /; and 37 more \(see the full lists\)$/);
  assert.ok(veto.length <= 240, veto);
  const found = /^Full lists: (.+)$/.exec(r.lines.find((line) => line.startsWith('Full lists: ')));
  assert.ok(fs.readFileSync(found[1], 'utf8').includes('D-139 a decision'));
  assert.match(r.lines[4], /^ {11}docs\/feat\/c\.md .*\(and 2 more\)$/);
});

test('adopt: no record is needed; the copy and the hashes go to <control root>/adopt/<feature>/presented', async () => {
  const repo = makeRepo({ files: world.FILES });
  made.push(repo);
  const box = world.collector();
  const ctx = helper.ctxFor(repo, { origin: 'cli', command: 'propose', stream: box.stream });
  const seen = {};
  const adopt = world.gateModule([{ path: 'docs/feat/spec.md' }, { path: 'docs/feat/plan.md', part: 'contract' }], {
    summary: (c) => {
      seen.args = c.gateArgs;
      return { what: ['Adopt the feature feat: spec is taken over.'], sourcesNotChecked: [], weakened: [], notVerified: [], veto: [] };
    },
  });
  const code = await propose.runWith(ctx, ['adopt', 'feat', '--tier', 'M'], { load: (kind) => (kind === 'adopt' ? adopt : null) });
  ctx.out.finish();
  assert.strictEqual(code, 0, box.lines.join('\n'));
  assert.deepStrictEqual(seen.args, ['feat', '--tier', 'M']);
  assert.strictEqual(box.lines[0], 'PROPOSAL adopt  feature feat  (proposal 1 for this gate)');
  const shownManifest = JSON.parse(fs.readFileSync(path.join(repo.top, '.git', 'forge', 'adopt', 'feat', 'presented', propose.lib.MANIFEST), 'utf8'));
  assert.strictEqual(box.lines[box.lines.length - 1], toApprove('adopt', shownManifest.hashes, ['feat', '--tier', 'M']));
  const dir = path.join(repo.top, '.git', 'forge', 'adopt', 'feat', 'presented');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'docs', 'feat', 'spec.md'), 'utf8'), hash.normalize(world.FILES['docs/feat/spec.md']));
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, propose.lib.MANIFEST), 'utf8'));
  assert.deepStrictEqual([manifest.v, manifest.gate, manifest.feature, manifest.branch, manifest.n, manifest.args], [1, 'adopt', 'feat', 'main', 1, ['feat', '--tier', 'M']]);
  assert.deepStrictEqual(Object.keys(manifest.hashes), ['docs/feat/spec.md', 'docs/feat/plan.md#contract']);
  assert.strictEqual(fs.existsSync(path.join(repo.top, '.git', 'forge', 'registry.json')), false, 'no record is made by a proposal');
  assert.deepStrictEqual(propose.lib.adoptProposals(ctx).map((item) => item.feature), ['feat']);
});

test('copyInto: a path outside the repo is not copied; a folder is copied with its files', () => {
  const w = build();
  w.repo.write('docs/feat/ui/kit.html', '<p>kit</p>\r\n');
  fs.writeFileSync(path.join(w.top, 'docs', 'feat', 'ui', 'logo.png'), Buffer.from([0x89, 0x50, 0x0d, 0x0a]));
  const dest = path.join(w.repo.root, 'copy dest');
  const done = propose.lib.copyInto(w.top, ['docs/feat/ui/', '../outside.md', 'docs/feat/missing.md', 'docs/feat/spec.md'], dest);
  assert.deepStrictEqual(done.sort(), ['docs/feat/spec.md', 'docs/feat/ui/kit.html', 'docs/feat/ui/logo.png']);
  assert.strictEqual(fs.readFileSync(path.join(dest, 'docs', 'feat', 'ui', 'kit.html'), 'utf8'), '<p>kit</p>\n');
  assert.deepStrictEqual([...fs.readFileSync(path.join(dest, 'docs', 'feat', 'ui', 'logo.png'))], [0x89, 0x50, 0x0d, 0x0a]);
});

test('diffLines: added, removed and moved lines; CRLF is no change', () => {
  const { diffLines } = propose.lib;
  assert.deepStrictEqual(diffLines('a\nb\nc\n', 'a\r\nb\r\nc\r\n'), []);
  assert.deepStrictEqual(diffLines('a\nb\nc\n', 'a\nx\nc\nd\n').map((c) => c.sign + c.line), ['-b', '+x', '+d']);
  assert.deepStrictEqual(diffLines('', 'a\n').map((c) => c.sign + c.line), ['+a']);
  assert.deepStrictEqual(diffLines('a\nb\n', '').map((c) => c.sign + c.line), ['-a', '-b']);
});

test('through forgectl: exit 0 with the summary, exit 1 with REFUSED in the first line', () => {
  const w = build({ tier: 'S' });
  const copy = harness.pluginCopy({});
  made.push(copy);
  fs.mkdirSync(path.join(copy.root, 'scripts', 'gates'), { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'fixtures', '02', 'typed', 'gates', 'spec.js'), path.join(copy.root, 'scripts', 'gates', 'spec.js'));
  const env = harness.hookEnv(w.typed.personal, { CLAUDE_CODE_SESSION_ID: helper.SESSION });
  const call = (args) => spawnSync(process.execPath, [path.join(copy.root, 'scripts', 'cli.js'), 'propose', ...args], { cwd: w.top, env, encoding: 'utf8', timeout: 60000 });
  const ok = call(['spec']);
  assert.deepStrictEqual([ok.status, ok.stderr], [0, '']);
  const lines = ok.stdout.trim().split('\n');
  assert.strictEqual(lines[0], 'PROPOSAL spec  feature feat  tier S  (proposal 1 for this gate)');
  assert.ok(lines.includes('Veto list (O3): D-001 retry count 3'));
  assert.strictEqual(lines[lines.length - 1], toApprove('spec', w.events('gate.proposed').pop().data.hashes));
  w.repo.write('gate-knobs.json', '{ "lintFail": true }\n');
  const red = call(['spec']);
  assert.strictEqual(red.status, 1);
  assert.match(red.stdout.split('\n')[0], /^REFUSED P06: lint failed: trace\. Fix and propose again\. Log: /);
  const unknown = call(['nothing']);
  assert.strictEqual(unknown.status, 1);
  assert.match(unknown.stdout, /^REFUSED P01: unknown gate "nothing"\. Gates of this feature: spec, finish\n/);
  assert.strictEqual(call([]).status, 2);
  assert.strictEqual(w.events('gate.proposed').length, 1);
});

test('sandbox off: every gate proposal lists "sandbox off" first under Weakened; with the sandbox on it does not', async () => {
  const w = build();
  const off = fs.mkdtempSync(path.join(TEMP, 'claude-off-'));
  const box = world.collector();
  const ctx = helper.ctxFor(w.repo, { origin: 'cli', command: 'propose', stream: box.stream, env: helper.envFor(w.repo, { CLAUDE_CONFIG_DIR: off }) });
  const code = await propose.runWith(ctx, ['spec'], { load: (kind) => world.modules()[kind] || null });
  ctx.out.finish();
  assert.strictEqual(code, 0, box.lines.join('\n'));
  assert.ok(box.lines.includes('Weakened: sandbox off, approvals are not protected against a model'), box.lines.join('\n'));
  assert.ok((await run(w, ['spec'])).lines.includes('Weakened: none'));
});
