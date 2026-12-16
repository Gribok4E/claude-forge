'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { isolateGit, ctxFor } = require('./helpers/store');
const store = require('../scripts/lib/store');
const changeimpact = require('../scripts/lib/changeimpact');
const parts = require('../scripts/lib/gateparts');
const propose = require('../scripts/commands/propose');
const gate = require('../scripts/gates/design');
const { makeWorld } = require('./fixtures/04-design-plan-tiers/world');

isolateGit();

const worlds = [];
test.after(() => worlds.forEach((world) => world.repo.cleanup()));

const ROW = '- D-014 scope decided 2026-12-07 change\n  Q: What changes? A: The export is stored in a blob.\n  picked: free; basis: none; check: n/a; carrier: R-001\n';
const asWritten = { check: (rows) => rows.map((row) => ({ here: row.here })) };

function world(options) {
  const made = makeWorld(options);
  worlds.push(made);
  return made;
}

async function runLints(ctx, options) {
  const out = {};
  for (const lint of gate.lints(ctx, options || asWritten)) out[lint.name] = await lint.run();
  return out;
}

test('gate design: the module has the gate shape and names design.md as a whole', () => {
  const w = world();
  for (const key of ['documents', 'lints', 'summary', 'canApprove']) assert.strictEqual(typeof gate[key], 'function', key);
  assert.deepStrictEqual(gate.documents(w.ctx), [{ path: 'docs/inv-export/design.md' }]);
  assert.deepStrictEqual(gate.lints(w.ctx).map((lint) => lint.name), ['change', 'committed', 'design', 'signals', 'rules', 'quality']);
});

test('gate design: the good documents pass every lint', async () => {
  const w = world();
  const ok = { ok: true, lines: [] };
  assert.deepStrictEqual(await runLints(w.ctx), { change: ok, committed: ok, design: ok, signals: ok, rules: ok, quality: ok });
});

test('gate design: a costly decision that forge picked is red, with the rule ID in the line', async () => {
  const w = world();
  w.edit('design', '| D-006 | storage of an export |', '| D-008 | storage of an export |');
  const result = (await runLints(w.ctx)).design;
  assert.strictEqual(result.ok, false);
  assert.match(result.lines[0], /^design lint D3: DS-02: D-008 is not answered by the user/);
});

test('gate design: a warning does not close the gate; a missing design.md does', async () => {
  const w = world();
  w.edit('design', '## DS-13 Risks', '## DS-13 Risk list');
  const warned = (await runLints(w.ctx)).design;
  assert.deepStrictEqual([warned.ok, warned.lines.length], [true, 1]);
  assert.match(warned.lines[0], /^design lint D1 \(warning\): DS-13 has the title/);
  fs.rmSync(path.join(w.repo.top, ...w.rel('design').split('/')));
  const missing = (await runLints(w.ctx)).design;
  assert.strictEqual(missing.ok, false);
  assert.match(missing.lines[0], /^design lint D1: design\.md does not exist/);
});

test('gate design: the tools rows are checked against the machine', async () => {
  const w = world();
  const result = (await runLints(w.ctx, { check: (rows) => rows.map(() => ({ here: false, found: 'not found' })) })).design;
  assert.strictEqual(result.ok, false);
  assert.match(result.lines[0], /^design lint D6: DS-11 node: the cell "here" says yes, this machine says no/);
});

test('gate design: the lint committed is red for a document that differs from HEAD (tier M)', async () => {
  const w = world();
  w.edit('design', 'Deploy order: schema first, then the app.', 'Deploy order: the app first.');
  assert.deepStrictEqual((await runLints(w.ctx)).committed, {
    ok: false, lines: ['docs/inv-export/design.md is not committed. Make one docs commit with explicit paths, then propose again.'],
  });
  w.repo.commit('docs: design');
  assert.deepStrictEqual((await runLints(w.ctx)).committed, { ok: true, lines: [] });
  w.repo.write('src/Orders/OrderHandler.cs', 'changed\n');
  assert.strictEqual((await runLints(w.ctx)).committed.ok, true, 'only the documents of the gate count');
});

test('gateparts: the lint committed passes in tier S and is red for a new file that git does not know', async () => {
  const small = world({ tier: 'S' });
  small.edit('spec', 'The report rounds VAT per line.', 'The report rounds VAT for each line.');
  assert.deepStrictEqual(await parts.committedLint(small.ctx, [small.rel('spec')]).run(), { ok: true, lines: [] });
  const w = world();
  w.repo.write('docs/inv-export/extra.md', 'new\n');
  assert.strictEqual((await parts.committedLint(w.ctx, ['docs/inv-export/extra.md']).run()).ok, false);
});

test('gate design: the lint change is red while an open change has no fresh impact run', async () => {
  const w = world();
  w.approve('spec', 'spec');
  w.approve('design', 'design');
  w.write('decisions', w.read('decisions') + ROW);
  changeimpact.open(w.ctx, 'D-014');
  assert.deepStrictEqual((await runLints(w.ctx)).change, { ok: false, lines: ['Change D-014 is open and has no impact run. Run forgectl change impact.'] });
  w.edit('design', 'Deploy order: schema first, then the app.', 'Deploy order: the app first.');
  changeimpact.assess(w.ctx);
  assert.deepStrictEqual((await runLints(w.ctx)).change, { ok: true, lines: [] });
  w.edit('design', 'Deploy order: the app first.', 'Deploy order: the app first, then the schema.');
  assert.deepStrictEqual((await runLints(w.ctx)).change, {
    ok: false, lines: ['Change D-014 is open and documents changed after the last impact run. Run forgectl change impact.'],
  });
});

test('lint design, quality and plan run the lints of the gate by the name that propose prints', async () => {
  const lint = require('../scripts/commands/lint');
  const w = world();
  const run = async (...argv) => {
    const lines = [];
    w.ctx.out = { line: (text) => lines.push(text), lines: (list) => lines.push(...list) };
    try {
      return { code: await lint.run(w.ctx, argv), lines };
    } catch (err) {
      return { code: err.exit, lines };
    }
  };
  assert.deepStrictEqual(await run('quality'), { code: 0, lines: ['quality: OK', 'lint quality: OK'] });
  const file = path.join(w.ctx.feature.docsAbs, 'design.md');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('n/a: the profile of the repo stays', PROFILE_HEAD + LINT_ROW + '\n' + LINT_ROW));
  const bad = await run('quality');
  assert.strictEqual(bad.code, 1, bad.lines.join('\n'));
  assert.ok(bad.lines.includes('quality: FAIL') && bad.lines.includes('lint quality: FAIL'));
  const all = await run('design');
  assert.ok(all.code === 1 && all.lines.includes('quality: FAIL') && all.lines.includes('committed: FAIL'), all.lines.join('\n'));
  assert.ok((await run('plan')).lines.some((line) => /^plan: (?:OK|FAIL)$/.test(line)));
  assert.strictEqual((await run('quality', 'x')).code, 2);
});

test('gate design: a costly decision that follows a source is not shown as an answer of the user', () => {
  const w = world();
  const file = path.join(w.ctx.feature.docsAbs, 'decisions.md');
  const text = fs.readFileSync(file, 'utf8');
  const now = text.replace(/(- D-006 [\s\S]*?picked: )\w+/, '$1source');
  assert.notStrictEqual(now, text);
  fs.writeFileSync(file, now);
  assert.strictEqual(gate.summary(w.ctx).extra[0], 'costly decisions (your answers): none. Not asked, they follow a source: D-006 storage of an export = SQL table');
});

test('gate design: the summary names the answers of the user, the veto list, the tools and the data changes', () => {
  const w = world();
  store.append(w.ctx, 'cites.checked', { rules: 2, verified: 1, unverified: 1, conflict: 0, stale: 0, notChecked: ['Confluence page "Export rules"'] });
  assert.deepStrictEqual(gate.summary(w.ctx), {
    what: ['design.md: prose 34/200, 14 sections, 4 n/a'],
    extra: [
      'costly decisions (your answers): D-006 storage of an export = SQL table',
      'tools and downloads: 2 rows, 1 missing here: playwright chromium -> npx playwright install chromium',
      'data changes: 1 additive, 0 destructive. Old app on new schema: yes (D-010)',
    ],
    sourcesNotChecked: ['Confluence page "Export rules"'],
    weakened: [],
    notVerified: ['playwright chromium is not on this machine (optional)'],
    veto: ['D-008 file name pattern = export-<date>.csv (undo: 1 line)'],
  });
});

test('gate design: a part that cannot run locally is listed under not verified', () => {
  const w = world();
  w.edit('design', 'n/a: no new component', 'The stack is one container.\ncannot run locally: the tax office gateway (no sandbox)');
  assert.deepStrictEqual(gate.summary(w.ctx).notVerified.slice(1), ['cannot run locally: the tax office gateway (no sandbox)']);
});

test('gate design: the heading form "Cannot run locally" of the local stack fragment is read too', () => {
  const w = world();
  w.edit('design', 'n/a: no new component', 'The stack is one container.\n\n### Cannot run locally\n\n<!-- one line per part -->\n- the tax office gateway (no sandbox)\n\n### Exceptions\n\nnone');
  assert.deepStrictEqual(gate.summary(w.ctx).notVerified.slice(1), ['cannot run locally: the tax office gateway (no sandbox)']);
  w.edit('design', '- the tax office gateway (no sandbox)', 'none');
  assert.deepStrictEqual(gate.summary(w.ctx).notVerified.length, 1);
});

const PROFILE_HEAD = '| check | tool | command | report | source | mode | threshold |\n|---|---|---|---|---|---|---|\n';
const LINT_ROW = '| lint | eslint | npx eslint . | - | repo | gate | - |';
const SECRETS_ROW = '| secrets | forgectl diffcheck | forgectl diffcheck | - | recipe | gate | - |';

test('gate design: the lint quality checks the table of DS-07 and skips a section that is n/a', async () => {
  const w = world();
  assert.deepStrictEqual((await runLints(w.ctx)).quality, { ok: true, lines: [] });
  w.edit('design', 'n/a: the profile of the repo stays', PROFILE_HEAD + LINT_ROW + '\n' + SECRETS_ROW);
  assert.deepStrictEqual((await runLints(w.ctx)).quality, { ok: true, lines: [] });
  w.edit('design', LINT_ROW, LINT_ROW + '\n| lint | eslint | npx eslint src | - | repo | gate | - |');
  const twice = (await runLints(w.ctx)).quality;
  assert.strictEqual(twice.ok, false);
  assert.match(twice.lines[0], /^quality lint: the check "lint" has two rows \(line \d+\)$/);
  w.write('design', w.read('design').replace(PROFILE_HEAD, '| Check | Tool | Source | Mode | Threshold |\n|---|---|---|---|---|\n'));
  const old = (await runLints(w.ctx)).quality;
  assert.strictEqual(old.ok, false);
  assert.match(old.lines[0], /^quality lint: the table "Quality profile" has no column "command" \(line \d+\)$/);
});

test('gate design: the lint quality asks for every check of the recipe of the feature', async () => {
  const cases = [
    [{ recipe: 'generic' }, 'secrets'],
    [{}, 'secrets'],
    [{ stack: ['docker'] }, 'secrets'],
    [{ stack: ['docker', 'typescript'] }, 'format'],
    [{ stack: 'ts-node-react' }, 'format'],
    [{ recipe: 'generic', stack: ['typescript'] }, 'secrets'],
  ];
  for (const [extra, check] of cases) {
    const w = world({ extra });
    w.edit('design', 'n/a: the profile of the repo stays', PROFILE_HEAD + LINT_ROW);
    const result = (await runLints(w.ctx)).quality;
    assert.strictEqual(result.ok, false, JSON.stringify(extra));
    assert.match(result.lines[0], new RegExp(`^quality lint: the check "${check}" of the recipe has no row\\.`), JSON.stringify(extra));
  }
});

test('gate design: with UI the lint ui runs the data needs check of the handoff', async () => {
  const w = world();
  assert.strictEqual(gate.lints(w.ctx).some((lint) => lint.name === 'ui'), false);
  w.approve('spec', 'spec');
  store.append(w.ctx, 'gate.approved', { gate: 'spec', hashes: w.ctx.feature.control.gates.spec.approved.hashes, tree: null, ui: true });
  w.ctx.reload();
  const lint = gate.lints(w.ctx, asWritten).find((item) => item.name === 'ui');
  assert.ok(lint, 'the lint ui is in the list');
  const result = await lint.run();
  assert.strictEqual(result.ok, false, 'no ui map: the check is red, it does not throw');
  assert.match(result.lines[0], /^ui lint: /);
});

test('templates: the tables of design.md and architecture.md have the columns that the lints of the other areas read', () => {
  const signals = require('../scripts/lib/signals');
  const quality = require('../scripts/lib/quality');
  const stacklint = require('../scripts/lib/stacklint');
  for (const name of ['design.md', 'architecture.md']) {
    const text = fs.readFileSync(path.join(__dirname, '..', 'templates', name), 'utf8');
    const table = signals.parseSignalTable(text);
    assert.deepStrictEqual(table.problems.filter((item) => /must have the columns|is missing/.test(item.text)), [], name);
    assert.deepStrictEqual([table.hasHealth, table.rows.length], [true, 1], name);
    assert.deepStrictEqual(signals.localStack(text).map((row) => row.name), ['<component>'], name);
    assert.deepStrictEqual(quality.parseProfile(text).errors, [], name);
    assert.strictEqual(stacklint.readTools(text)[0].name, '<name or image:tag>', name);
  }
  const plan = fs.readFileSync(path.join(__dirname, '..', 'templates', 'plan.md'), 'utf8');
  assert.match(plan, /^tap: /m);
  assert.match(plan, /^monitor-ui: /m);
});

test('gateparts: a provider that throws gives a red lint, and a problem without an ID has no empty ID', () => {
  const thrown = parts.guardedLint('signals', () => { throw new Error('signals lint: docs/x/design.md\nnot found'); }).run();
  assert.deepStrictEqual(thrown, { ok: false, lines: ['signals lint: signals lint: docs/x/design.md not found'] });
  assert.deepStrictEqual(parts.fromProblems('signals lint', [{ id: '', level: 'error', msg: 'no table' }, { id: 'R-001', level: 'warn', msg: 'two rows' }]),
    { ok: false, lines: ['signals lint: no table', 'signals lint R-001 (warning): two rows'] });
});

test('gate design: canApprove needs the approved gate spec, and a spec that still holds its approved text', () => {
  const w = world();
  assert.deepStrictEqual(gate.canApprove(w.ctx, asWritten), { ok: false, reason: 'Gate design needs the approved gate spec first.' });
  w.approve('spec', 'spec');
  assert.deepStrictEqual(gate.canApprove(w.ctx, asWritten), { ok: true, reason: '' });
  w.edit('spec', 'An accountant can export', 'An accountant may export');
  w.ctx.reload();
  assert.strictEqual(gate.canApprove(w.ctx, asWritten).ok, false);
});

test('note 45: canApprove runs the lints of the gate again; a red lint after the proposal refuses', () => {
  const w = world();
  w.approve('spec', 'spec');
  assert.deepStrictEqual(gate.canApprove(w.ctx, asWritten), { ok: true, reason: '' });
  w.edit('design', '| D-006 | storage of an export |', '| D-008 | storage of an export |');
  const can = gate.canApprove(w.ctx, asWritten);
  assert.strictEqual(can.ok, false);
  assert.match(can.reason, /design lint D3: DS-02: D-008 is not answered by the user/);
});

test('gate design: with UI it needs the gates ui-kit and ui-flows too', () => {
  const w = world();
  w.approve('spec', 'spec');
  store.append(w.ctx, 'gate.approved', { gate: 'spec', hashes: w.ctx.feature.control.gates.spec.approved.hashes, tree: null, ui: true });
  w.ctx.reload();
  assert.strictEqual(w.ctx.feature.control.ui, true);
  assert.deepStrictEqual(gate.canApprove(w.ctx), { ok: false, reason: 'Gate design needs the approved gates spec, ui-kit and ui-flows first.' });
});

test('gate design: forgectl propose design prints the proposal with the lines of the gate', async () => {
  const w = world();
  w.approve('spec', 'spec');
  const lines = [];
  const stream = { write(text) { lines.push(...String(text).split(/\r?\n/).filter(Boolean)); return true; } };
  const ctx = ctxFor(w.repo, { stream, origin: 'cli', command: 'propose' });
  const load = () => Object.assign({}, gate, { lints: (c) => gate.lints(c, asWritten) });
  assert.strictEqual(await propose.runWith(ctx, ['design'], { load }), 0);
  ctx.out.finish();
  assert.match(lines[0], /^PROPOSAL design {2}feature inv-export {2}tier M/);
  for (const wanted of [
    'What it is: design.md: prose 34/200, 14 sections, 4 n/a',
    'costly decisions (your answers): D-006 storage of an export = SQL table',
    'Changed since last approval: first proposal',
    'Not verified: playwright chromium is not on this machine (optional)',
    'Veto list (O3): D-008 file name pattern = export-<date>.csv (undo: 1 line)',
    lines.find((line) => /^To approve, the user types alone on one line: {2}\/forge:approve design [0-9a-f]{6}$/.test(line)),
  ]) assert.ok(lines.includes(wanted), wanted + '\n' + lines.join('\n'));
  assert.ok(lines.length <= 40);
  assert.deepStrictEqual(store.lastEvent(ctx, 'gate.proposed').data.lintSet, ['change', 'committed', 'design', 'signals', 'rules', 'quality']);
  w.edit('design', '| D-006 | storage of an export |', '| D-008 | storage of an export |');
  w.repo.commit('docs: design');
  lines.length = 0;
  ctx.reload();
  assert.strictEqual(await propose.runWith(ctx, ['design'], { load }), 1);
  ctx.out.finish();
  assert.match(lines.join('\n'), /REFUSED P06: lint failed: design\./);
});

test('fixture: the good documents are green in the document lints of the real gate spec (tier M and S)', async (t) => {
  let spec = null;
  try {
    spec = require('../scripts/gates/spec');
  } catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND') throw err;
  }
  if (!spec) return t.skip('scripts/gates/spec.js is not in this copy');
  const state = ['L03', 'L04', 'baseline'];
  for (const tier of ['M', 'S']) {
    const w = world({ tier });
    const red = [];
    for (const lint of spec.lints(w.ctx)) {
      const result = await lint.run();
      if (!result.ok && !state.includes(lint.name)) red.push(`${lint.name}: ${result.lines.join(' / ')}`);
    }
    assert.deepStrictEqual(red, [], `tier ${tier}`);
  }
});

test('rules by example: a spec that is green in the rules lint of gate spec is green in gate design; a bad abuse row is red in both', async (t) => {
  let spec = null;
  try {
    spec = require('../scripts/gates/spec');
  } catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND') throw err;
  }
  if (!spec) return t.skip('scripts/gates/spec.js is not in this copy');
  const rulesOf = async (lints) => {
    const lint = lints.find((item) => item.name === 'rules');
    assert.ok(lint, 'the gate has no lint "rules"');
    return lint.run();
  };
  const w = world();
  assert.deepStrictEqual(await rulesOf(spec.lints(w.ctx)), { ok: true, lines: [] });
  assert.deepStrictEqual(await rulesOf(gate.lints(w.ctx, asWritten)), { ok: true, lines: [] });
  w.edit('spec', '| AB-001 | value-tamper |', '| AB-001 | nonsense |');
  const inSpec = [];
  for (const lint of spec.lints(w.ctx)) {
    const result = await lint.run();
    if (!result.ok) inSpec.push(...result.lines);
  }
  const inDesign = await rulesOf(gate.lints(w.ctx, asWritten));
  assert.strictEqual(inDesign.ok, false);
  assert.match(inDesign.lines.join('\n'), /AB-001.*unknown category "nonsense"/);
  assert.strictEqual(inSpec.filter((line) => /AB-001.*unknown category "nonsense"/.test(line)).length, 1, inSpec.join('\n'));
});

test('gate design: a quality profile step with mode none is listed under Weakened at the design gate', () => {
  const w = world();
  w.edit('design', 'n/a: the profile of the repo stays', PROFILE_HEAD + '| lint | eslint | npx eslint . | - | repo | none (D-012 no linter yet) | - |\n' + SECRETS_ROW + '\n| format | prettier | npx prettier --check . | - | repo | none (D-013) | - |');
  assert.deepStrictEqual(gate.summary(w.ctx).weakened, ['quality check lint is off: mode none (D-012 no linter yet)', 'quality check format is off: mode none (D-013)']);
  assert.deepStrictEqual(require('../scripts/lib/gateparts').qualityOff(w.ctx), gate.summary(w.ctx).weakened);
});
