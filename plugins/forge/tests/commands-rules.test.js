'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const helper = require('./helpers/store');
const approved = require('../scripts/lib/approved');
const store = require('../scripts/lib/store');
const rules = require('../scripts/lib/rules');
const command = require('../scripts/commands/rules');
const brief = require('../scripts/briefs/attacker');

const FIX = path.join(__dirname, 'fixtures', '09b');
const read = (name) => fs.readFileSync(path.join(FIX, name), 'utf8');
const SPEC = read('rules-spec.md');
const DESIGN = read('rules-design.md');
const PLAN = read('rules-plan.md');

helper.isolateGit();

function put(base, rel, text) {
  const file = path.join(base, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function armed(t, options) {
  const repo = makeRepo({ files: { 'README.md': 'x\n', 'docs/domain.md': read('rules-domain.md') } });
  t.after(() => repo.cleanup());
  const chunks = [];
  const stream = { write(text) { chunks.push(String(text)); return true; } };
  const ctx = helper.armFixture(repo, Object.assign({ ctx: { stream } }, options));
  put(ctx.feature.docsAbs, 'spec.md', SPEC);
  put(ctx.feature.docsAbs, 'decisions.md', read('rules-decisions.md'));
  put(ctx.feature.docsAbs, 'design.md', DESIGN);
  if (!options || options.recorded !== false) helper.recordDecision(ctx, 'D-014');
  const run = (argv) => {
    chunks.length = 0;
    let code;
    let error = null;
    try {
      code = command.run(ctx, argv);
    } catch (err) {
      if (!Number.isInteger(err.exit)) throw err;
      code = err.exit;
      error = err.message;
    }
    ctx.out.finish();
    return { code, error, text: chunks.join(''), lines: chunks.join('').split('\n').filter((line) => line !== '') };
  };
  return { repo, ctx, run };
}

function approveAll(ctx, texts) {
  const given = Object.assign({ spec: SPEC, design: DESIGN, plan: PLAN }, texts);
  for (const gate of ['spec', 'design', 'plan']) {
    if (given[gate] !== null) approveCopy(ctx, gate, `${ctx.feature.docsRel}/${gate}.md`, given[gate]);
  }
}

function approveCopy(ctx, gate, rel, text) {
  put(approved.dir(ctx, gate), rel, text);
  require('./helpers/store').approveFixture(ctx, gate, { [rel]: require('../scripts/lib/hash').docHash(text) });
  ctx.reload();
}

test('the command module has the fields the cli needs', () => {
  assert.strictEqual(command.name, 'rules');
  assert.strictEqual(typeof command.run, 'function');
  assert.match(command.usage, /rules lint .*rules export .*rules routes --dump/);
});

test('usage errors exit 2', (t) => {
  const { run } = armed(t);
  for (const argv of [[], ['nope'], ['lint', '--gate', 'plan'], ['lint', '--x'], ['export', '--force'], ['routes'], ['routes', '--dump'], ['routes', '--dump', 'a', '--x']]) {
    const out = run(argv);
    assert.strictEqual(out.code, 2, argv.join(' '));
    assert.match(out.error, /^forgectl rules: usage: /);
  }
});

test('lint: the good spec is green, prints the sample lines and records rules.linted', (t) => {
  const { ctx, run } = armed(t);
  const out = run(['lint']);
  assert.strictEqual(out.code, 0);
  assert.deepStrictEqual(out.lines, [
    'rules lint spec: 2 rules (1 decision, 1 state), 8 rows, 3 generated REJECT rows: GREEN',
    'abuse: 4 rows, 8 n/a, accepted risks: AB-004 -> D-014',
    'tags: money, state. sensitive: yes. categories needed: state-skip, replay, race, limit-bypass, value-tamper, time, reversal, audit-gap',
  ]);
  const event = store.lastEvent(ctx, 'rules.linted');
  assert.deepStrictEqual(
    [event.data.gate, event.data.ok, event.data.draft, event.data.rules, event.data.rows, event.data.generated, event.data.abuseRows, event.data.errors],
    ['spec', true, false, 2, 8, 3, 4, 0],
  );
  assert.deepStrictEqual(event.data.risks, ['AB-004 -> D-014']);
  assert.match(event.data.specHash, /^sha256:[0-9a-f]{64}$/);
});

test('lint: errors are RED with exit 1; --draft prints them as questions with exit 0', (t) => {
  const { ctx, run } = armed(t);
  put(ctx.feature.docsAbs, 'spec.md', SPEC.replace('| BR-001.3 | false | 100 | 0% | edge |\n', '').replace('| BR-002 | R-001 |', '| BR-002 | R-009 |').replace('property BR-001.90:', 'note:'));
  const red = run(['lint']);
  assert.strictEqual(red.code, 1);
  assert.match(red.lines[0], /: RED 2$/);
  assert.ok(red.lines.some((line) => /^ {2}BR-001 line \d+: no row for: member=false, total=100\.\.$/.test(line)));
  assert.ok(red.lines.some((line) => /^ {2}AB-003 line \d+: ends as "R-009": no such requirement/.test(line)));
  assert.ok(red.lines.some((line) => /^ {2}warning BR-001 line \d+: money rule needs a line "property BR-001\.90: <invariant>"$/.test(line)), 'a warning is printed and is not counted as red');
  assert.strictEqual(store.lastEvent(ctx, 'rules.linted').data.ok, false);
  const draft = run(['lint', '--draft']);
  assert.strictEqual(draft.code, 0);
  assert.match(draft.lines[0], /: 2 open$/);
  assert.ok(draft.lines.some((line) => line.endsWith('. Ask the user')));
  assert.strictEqual(store.lastEvent(ctx, 'rules.linted').data.draft, true);
});

test('lint: a decision that the user did not record accepts no risk; the line names what the user types (BK-025)', (t) => {
  const { ctx, run } = armed(t, { recorded: false });
  const wanted = /AB-004 line \d+: accepted risk: D-014 is not recorded by the user\. .*: \/forge:approve D-014 [0-9a-f]{6}(\. Ask the user)?$/;
  const out = run(['lint']);
  assert.strictEqual(out.code, 1);
  assert.ok(out.lines.some((line) => wanted.test(line)), out.text);
  helper.recordDecision(ctx, 'D-014');
  assert.strictEqual(run(['lint']).code, 0);
  put(ctx.feature.docsAbs, 'decisions.md', read('rules-decisions.md').replace(/(- D-014[^\n]*\n)/, '$1  Q: another text\n'));
  assert.strictEqual(run(['lint']).code, 1, 'a changed text needs a new record');
});

test('lint: an unanswered decision does not accept a risk', (t) => {
  const { ctx, run } = armed(t);
  put(ctx.feature.docsAbs, 'spec.md', SPEC.replace('risk D-014', 'risk D-015'));
  const out = run(['lint']);
  assert.strictEqual(out.code, 1);
  assert.ok(out.lines.some((line) => /AB-004 line \d+: accepted risk needs an answered D-015/.test(line)));
});

test('lint --json prints JSON over short lines', (t) => {
  const { run } = armed(t);
  const good = JSON.parse(run(['lint', '--json']).text);
  assert.deepStrictEqual([good.summary.ok, good.summary.rules, good.sensitive, good.errors.length], [true, 2, true, 0]);
  assert.deepStrictEqual(good.risks, ['AB-004 -> D-014']);
  const rows = Array.from({ length: 40 }, (_, i) => `| AB-${String(i + 10).padStart(3, '0')} | replay | nobody | ${'long text '.repeat(30)} | BR-002 | R-001 |`).join('\n');
  const second = armed(t);
  put(second.ctx.feature.docsAbs, 'spec.md', SPEC.replace('n/a: limit-bypass', rows + '\nn/a: limit-bypass'));
  const out = second.run(['lint', '--json']);
  assert.strictEqual(out.code, 1);
  assert.ok(out.lines.length <= 40 && out.lines.every((line) => line.length <= 240));
  const red = JSON.parse(out.text);
  assert.strictEqual(red.summary.errors, 41);
  assert.strictEqual(red.errors.length, 28);
});

test('lint: refusals for a missing spec, a missing domain file and tier S design', (t) => {
  const { ctx, run } = armed(t);
  fs.rmSync(path.join(ctx.repo.top, 'docs', 'domain.md'));
  const noDomain = run(['lint']);
  assert.deepStrictEqual([noDomain.code, noDomain.error], [2, 'rules lint: docs/domain.md is missing. Every BR- needs a line there with its tags.']);
  fs.rmSync(path.join(ctx.feature.docsAbs, 'spec.md'));
  assert.match(run(['lint']).error, /^rules lint: docs\/feat\/spec\.md does not exist/);
  const small = armed(t, { tier: 'S' });
  const out = small.run(['lint', '--gate', 'design']);
  assert.deepStrictEqual([out.code, out.error], [2, 'rules lint: no design.md in tier S. Use --gate spec.']);
});

test('lint --gate design adds the security tables', (t) => {
  const { ctx, run } = armed(t);
  assert.strictEqual(run(['lint', '--gate', 'design']).code, 0);
  put(ctx.feature.docsAbs, 'design.md', DESIGN.replace('| POST /orders | deny | allow | allow |', '| POST /orders | deny | yes | allow |'));
  const out = run(['lint', '--gate', 'design']);
  assert.strictEqual(out.code, 1);
  assert.match(out.lines[0], /^rules lint design: .*: RED 1$/);
  assert.ok(out.lines.some((line) => /Authorization matrix line \d+: POST \/orders x user: the cell must be/.test(line)));
  assert.strictEqual(store.lastEvent(ctx, 'rules.linted').data.gate, 'design');
});

test('gate lint: rules.lint(ctx, gate) gives the gate modules { ok, problems } and appends no event', (t) => {
  const gateparts = require('../scripts/lib/gateparts');
  const { ctx } = armed(t);
  const before = store.events(ctx, {}).length;
  assert.deepStrictEqual(rules.lint(ctx, 'design'), { ok: true, problems: [], errors: [], warnings: [] });
  assert.deepStrictEqual(rules.gateLint(ctx, 'spec'), { ok: true, problems: [], errors: [], warnings: [] });
  put(ctx.feature.docsAbs, 'design.md', DESIGN.replace('| POST /orders | deny | allow | allow |', '| POST /orders | deny | yes | allow |'));
  const red = rules.lint(ctx, 'design');
  assert.strictEqual(red.ok, false);
  assert.strictEqual(red.problems.length, 1);
  assert.match(red.problems[0], /^Authorization matrix line \d+: POST \/orders x user: the cell must be/);
  assert.strictEqual(rules.gateLint(ctx, 'spec').ok, true, 'the spec gate does not read design.md');
  const [lint] = gateparts.optionalLints(ctx, [{ lib: 'rules', fn: 'lint', args: ['design'] }]);
  const shown = lint.run();
  assert.strictEqual(shown.ok, false);
  assert.ok(shown.lines.some((line) => line.includes('Authorization matrix')), shown.lines.join(' | '));
  put(ctx.feature.docsAbs, 'spec.md', SPEC.replace('| BR-001.3 | false | 100 | 0% | edge |\n', ''));
  assert.match(rules.gateLint(ctx, 'spec').problems[0], /^BR-001 line \d+: no row for/);
  fs.rmSync(path.join(ctx.feature.docsAbs, 'design.md'));
  assert.deepStrictEqual(rules.lint(ctx, 'design').problems, ['docs/feat/design.md does not exist']);
  fs.rmSync(path.join(ctx.feature.docsAbs, 'spec.md'));
  assert.deepStrictEqual(rules.lint(ctx, 'design'), { ok: false, problems: ['docs/feat/spec.md does not exist'], errors: [], warnings: [] });
  assert.strictEqual(store.events(ctx, {}).length, before, 'no event');
  const small = armed(t, { tier: 'S' });
  assert.strictEqual(rules.lint(small.ctx, 'design').ok, true, 'tier S has no design');
});

test('export: refused before the spec gate and before the plan gate', (t) => {
  const { ctx, run } = armed(t);
  const noSpec = run(['export']);
  assert.deepStrictEqual([noSpec.code, noSpec.lines], [1, ['rules export: the spec gate is not approved. Export uses the approved text only.']]);
  approveAll(ctx, { plan: null });
  const noPlan = run(['export']);
  assert.deepStrictEqual([noPlan.code, noPlan.lines], [1, ['rules export: the plan gate is not approved. The export writes test data into the code tree.']]);
  assert.strictEqual(store.lastEvent(ctx, 'rules.exported').data.ok, false);
  assert.ok(!fs.existsSync(path.join(ctx.repo.top, 'tests', 'rules')));
});

test('export: writes one file per rule from the approved text, never from the working file', (t) => {
  const { ctx, run } = armed(t);
  approveAll(ctx);
  put(ctx.feature.docsAbs, 'spec.md', '# changed after the approval\n');
  const out = run(['export']);
  assert.strictEqual(out.code, 0);
  assert.deepStrictEqual(out.lines, ['rules export: 2 files, 13 cases -> tests/rules/ (BR-001.json 7, BR-002.json 6)']);
  const folder = path.join(ctx.repo.top, 'tests', 'rules');
  assert.deepStrictEqual(fs.readdirSync(folder).sort(), ['BR-001.json', 'BR-002.json']);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(folder, 'BR-002.json'), 'utf8')).rows.length, 6);
  const event = store.lastEvent(ctx, 'rules.exported');
  assert.deepStrictEqual([event.data.ok, event.data.check, event.data.files, event.data.cases], [true, false, 2, 13]);
  assert.strictEqual(event.data.specHash, require('../scripts/lib/hash').docHash(SPEC));
});

test('export --check: equal is green; a hand edit, a missing and a stale file are red; nothing is written', (t) => {
  const { ctx, run } = armed(t);
  approveAll(ctx);
  run(['export']);
  const folder = path.join(ctx.repo.top, 'tests', 'rules');
  const ok = run(['export', '--check']);
  assert.deepStrictEqual([ok.code, ok.lines], [0, ['rules export --check: 2 files, 13 cases == tests/rules/ (BR-001.json 7, BR-002.json 6)']]);
  assert.strictEqual(rules.exportCheck(ctx).ok, true);
  const file = path.join(folder, 'BR-001.json');
  const good = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, good.replace(/\n/g, '\r\n'));
  assert.strictEqual(run(['export', '--check']).code, 0, 'CRLF from a checkout is equal');
  fs.writeFileSync(file, good.replace('"5%"', '"50%"'));
  fs.rmSync(path.join(folder, 'BR-002.json'));
  fs.writeFileSync(path.join(folder, 'BR-009.json'), '{}\n');
  const red = run(['export', '--check']);
  assert.strictEqual(red.code, 1);
  assert.deepStrictEqual(red.lines, [
    'rules export --check: tests/rules/BR-001.json differs from the approved spec. Run forgectl rules export. Do not edit this file by hand.',
    'rules export --check: tests/rules/BR-002.json is missing. Run forgectl rules export. Do not edit this file by hand.',
    'rules export --check: tests/rules/BR-009.json is for a rule that the approved spec does not hold. Run forgectl rules export.',
  ]);
  assert.strictEqual(fs.readFileSync(file, 'utf8').includes('"50%"'), true);
  const event = store.lastEvent(ctx, 'rules.exported');
  assert.deepStrictEqual([event.data.ok, event.data.check], [false, true]);
  const wrapped = rules.exportCheck(ctx);
  assert.deepStrictEqual([wrapped.ok, wrapped.problems.length], [false, 3]);
  assert.strictEqual(run(['export']).code, 0);
  assert.deepStrictEqual(fs.readdirSync(folder).sort(), ['BR-001.json', 'BR-002.json']);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), good);
});

test('export: lint errors, too many cases and a folder outside the repo are refused', (t) => {
  const { ctx, run } = armed(t);
  approveAll(ctx, { spec: SPEC.replace('| BR-001.3 | false | 100 | 0% | edge |\n', '') });
  assert.deepStrictEqual(run(['export']).lines, ['rules export: the approved spec has lint errors (forgectl rules lint).']);
  approveAll(ctx, { plan: PLAN.replace('rules-export: tests/rules', 'rules-export: ../out') });
  assert.match(run(['export']).lines[0], /must be a folder inside the repo/);
  const conds = ['a', 'b', 'c', 'd'].map((name) => `| ${name} | enum | x, y, z |`).join('\n');
  const big = `## Rules by example\n\n### BR-003 Big\nconditions:\n| condition | type | partitions |\n|---|---|---|\n${conds}\n\nexamples:\n| id | a | b | c | d | result | kind |\n|---|---|---|---|---|---|---|\n| BR-003.1 | * | * | * | * | ok | normal |\n`;
  approveAll(ctx, { spec: big, plan: PLAN });
  assert.deepStrictEqual(run(['export']).lines, ['rules export: BR-003 expands to 81 cases (limit 64). Split the rule or replace "*" by values.']);
});

test('export: the default folder is tests/rules when the plan names none; tier S reads the plan part of the spec', (t) => {
  const { ctx, run } = armed(t, { tier: 'S' });
  const small = SPEC + '\n## Plan\n\n```forge-verify\ntask: npm test\nmilestone: npm test\nfinal: npm test\nresults: results/*.xml junit\n```\n';
  approveCopy(ctx, 'spec', `${ctx.feature.docsRel}/spec.md`, small);
  const out = run(['export']);
  assert.strictEqual(out.code, 0, out.text);
  assert.match(out.lines[0], /-> tests\/rules\/ /);
});

test('routes: a route outside the matrix is RED and the event holds the lists', (t) => {
  const { ctx, repo, run } = armed(t);
  approveAll(ctx);
  ctx.feature.control.repoType = 'new';
  repo.write('.dev/routes.txt', 'GET /orders/:id\nPOST /orders\nGET /internal/debug\n');
  const out = run(['routes', '--dump', '.dev/routes.txt']);
  assert.strictEqual(out.code, 1);
  assert.deepStrictEqual(out.lines.slice(0, 3), [
    'rules routes: 3 running, 3 in the matrix: RED',
    '  not in the matrix: GET /internal/debug',
    '  in the matrix, not running: none',
  ]);
  assert.match(out.lines[3], /^ {2}new since the start: .* -> attacker pass is due for this milestone$/);
  const event = store.lastEvent(ctx, 'rules.routes-checked');
  assert.deepStrictEqual([event.data.ok, event.data.running, event.data.inMatrix, event.data.unknown, event.data.notRunning], [false, 3, 3, ['GET /internal/debug'], []]);
});

test('routes: green when every running route is in the matrix; the wrapper reads the plan line', (t) => {
  const { ctx, repo, run } = armed(t);
  approveAll(ctx);
  ctx.feature.control.repoType = 'new';
  repo.write('.dev/routes.txt', 'GET /orders/{id:int}\nPOST /orders\n');
  const out = run(['routes', '--dump', path.join(ctx.repo.top, '.dev', 'routes.txt')]);
  assert.strictEqual(out.code, 0, out.text);
  assert.match(out.lines[0], /^rules routes: 2 running, 3 in the matrix: GREEN$/);
  const wrapped = rules.routesCheck(ctx);
  assert.deepStrictEqual([wrapped.ok, wrapped.problems], [true, []]);
  assert.strictEqual(rules.sensitive(ctx).newRoutes, 2);
});

test('routes: existing repo: the baseline makes old routes "not verified", a new one RED', (t) => {
  const { ctx, repo, run } = armed(t);
  approveAll(ctx);
  repo.write('.dev/routes.txt', 'GET /old/report\n');
  const base = run(['routes', '--dump', '.dev/routes.txt', '--baseline']);
  assert.deepStrictEqual([base.code, base.lines], [0, ['rules routes: baseline stored, 1 routes of .dev/routes.txt']]);
  assert.strictEqual(fs.readFileSync(path.join(ctx.feature.dir, 'routes.base'), 'utf8'), 'GET /old/report\n');
  repo.write('.dev/routes.txt', 'GET /old/report\nGET /orders/{id}\nPOST /orders\n');
  const ok = run(['routes', '--dump', '.dev/routes.txt']);
  assert.strictEqual(ok.code, 0, ok.text);
  assert.ok(ok.lines.some((line) => /^ {2}not verified: 1 running routes/.test(line)));
  assert.ok(ok.lines.some((line) => /^ {2}new since the baseline: GET \/orders\/\{\} {2}POST \/orders {2}-> attacker/.test(line)));
  repo.write('.dev/routes.txt', 'GET /old/report\nGET /orders/{id}\nPOST /orders\nGET /internal/debug\n');
  assert.strictEqual(run(['routes', '--dump', '.dev/routes.txt']).code, 1);
});

test('routes: refusals and skips', (t) => {
  const { ctx, run } = armed(t);
  const noDesign = run(['routes', '--dump', '.dev/routes.txt']);
  assert.deepStrictEqual([noDesign.code, noDesign.lines], [1, ['rules routes: the design gate is not approved. The matrix comes from the approved design.']]);
  approveAll(ctx);
  const noDump = run(['routes', '--dump', '.dev/routes.txt']);
  assert.deepStrictEqual([noDump.code, noDump.lines], [1, ['rules routes: .dev/routes.txt not found. The attack suite writes it; run the milestone verify first.']]);
  assert.strictEqual(run(['routes', '--dump', '../x.txt']).code, 1);
  approveAll(ctx, { design: '# Design\n\n## DS-07 Security\n\nn/a: Authorization matrix (the feature has no operation)\n' });
  const skipped = run(['routes', '--dump', '.dev/routes.txt']);
  assert.strictEqual(skipped.code, 0);
  assert.match(skipped.lines[0], /no authorization matrix/);
  const small = armed(t, { tier: 'S' });
  assert.strictEqual(small.run(['routes', '--dump', '.dev/routes.txt']).code, 0);
});

test('requiredIds: row, generated and property ids of the approved spec, as strings', (t) => {
  const { ctx } = armed(t);
  const working = rules.requiredIds(ctx);
  assert.strictEqual(working.length, 12);
  approveAll(ctx, { spec: SPEC.replace('| BR-001.5 | true | 900000 | 5% | abuse |\n', '').replace('| BR-001 | BR-001.5 |', '| BR-001 | R-001 |') });
  const ids = rules.requiredIds(ctx);
  assert.strictEqual(ids.length, 11);
  assert.ok(ids.every((id) => typeof id === 'string'));
  assert.ok(ids.includes('BR-002.101') && ids.includes('BR-001.90') && !ids.includes('BR-001.5'));
  assert.deepStrictEqual(rules.requiredRows(ctx).find((row) => row.id === 'BR-002.101'), { id: 'BR-002.101', kind: 'generated', rule: 'BR-002' });
});

test('gateSummary: edge rows, abuse rows and accepted risks in at most 12 lines', (t) => {
  const { ctx } = armed(t);
  const lines = rules.gateSummary(ctx);
  assert.strictEqual(lines.length, 11);
  assert.strictEqual(lines[0], 'BR-001.1 edge: member=*, total=0 -> 0%');
  assert.ok(lines.includes('BR-002.3 abuse: draft + close -> REJECT'));
  assert.ok(lines.includes('AB-003 replay (careless-user): Sends the same order twice -> R-001'));
  assert.strictEqual(lines[lines.length - 1], 'accepted risk: AB-004 -> D-014');
  const more = Array.from({ length: 6 }, (_, i) => `| BR-001.${i + 6} | true | ${200 + i} | 5% | edge |`).join('\n');
  put(ctx.feature.docsAbs, 'spec.md', SPEC.replace('| BR-001.5 | true | 900000 | 5% | abuse |', '| BR-001.5 | true | 900000 | 5% | abuse |\n' + more));
  const capped = rules.gateSummary(ctx);
  assert.strictEqual(capped.length, 12);
  assert.ok(capped.includes('accepted risk: AB-004 -> D-014'));
  assert.match(capped[11], /^\.\.\. 6 more rows \(forgectl rules lint\)$/);
});

test('sensitive: tags of the touched rules decide', (t) => {
  const { ctx, repo } = armed(t);
  assert.deepStrictEqual(rules.sensitive(ctx), { sensitive: true, tags: ['money', 'state'], newRoutes: 0 });
  repo.write('docs/domain.md', '# Domain\n\n- BR-001 A member gets 5%.\n- BR-002 A flow.\n- BR-003 One owner.\n');
  assert.deepStrictEqual(rules.sensitive(ctx), { sensitive: false, tags: [], newRoutes: 0 });
});

test('brief: the spec mode lists the selected categories, the tags and the limits', (t) => {
  const { ctx } = armed(t);
  const out = brief.build(ctx, { gate: 'spec' });
  assert.strictEqual(brief.role, 'attacker');
  assert.strictEqual(out.mode, 'spec');
  const inputs = out.sections.inputs.join('\n');
  assert.match(inputs, /docs\/feat\/spec\.md/);
  assert.match(inputs, /BR-001 \[money\], BR-002 \[state\], BR-003 \[no tag\]/);
  assert.match(inputs, /- replay: The same request is sent twice/);
  assert.ok(!/authz-vertical/.test(inputs));
  assert.match(out.sections.limits.join('\n'), /At most 15 rows per run/);
  assert.match(out.sections.limits[0], /^Read only/);
  assert.match(out.sections.output.join('\n'), /^AB \| <category> \| <actor>/m);
  const all = [].concat(out.sections.task, out.sections.inputs, out.sections.limits, out.sections.output);
  assert.ok(all.length <= 45, String(all.length));
});

test('brief: modes by gate, the attack folder in tests mode, paper without a feature', (t) => {
  const { ctx, repo } = armed(t);
  assert.strictEqual(brief.build(ctx, { gate: 'design' }).mode, 'design');
  assert.strictEqual(brief.build(ctx, { gate: 'm2' }).mode, 'tests');
  const before = brief.build(ctx, { gate: 'finish' });
  assert.match(before.sections.inputs.join('\n'), /Attack test folder: none/);
  approveAll(ctx);
  const tests = brief.build(ctx, { gate: 'finish' });
  assert.match(tests.sections.inputs.join('\n'), /Attack test folder: tests\/attack\/\./);
  assert.match(tests.sections.inputs.join('\n'), /- AB-003 replay \(careless-user\)/);
  assert.ok(!/^Read only/.test(tests.sections.limits[0]));
  assert.ok(!/_kit/.test(tests.sections.inputs.join('\n')), 'no UI: no preview route line');
  ctx.feature.control.ui = true;
  assert.match(brief.build(ctx, { gate: 'finish' }).sections.inputs.join('\n'), /routes \/_kit and \/_cells: one test PROBE-ui-preview .* 404 for both/);
  assert.ok(!/_kit/.test(brief.build(ctx, { gate: 'spec' }).sections.inputs.join('\n')));
  ctx.feature.control.ui = false;
  assert.throws(() => brief.build(ctx, { mode: 'nope' }), { exit: 2 });
  const bare = helper.ctxFor(repo, { cwd: repo.top });
  const noFeature = Object.assign(Object.create(Object.getPrototypeOf(bare)), bare, { feature: null });
  assert.strictEqual(brief.build(noFeature, {}).mode, 'paper');
  assert.throws(() => brief.build(noFeature, { mode: 'tests' }), { exit: 2 });
});

test('brief: the part ui-trace gives a read-only brief for the UI trace file; another part text is one input line', (t) => {
  const { ctx, repo } = armed(t);
  const missing = brief.build(ctx, { part: 'ui-trace' });
  assert.strictEqual(missing.mode, 'spec');
  assert.strictEqual(missing.sections.inputs[0], 'Attack this file: docs/feat/ui/handoff/trace.md (not written yet)');
  put(ctx.feature.docsAbs, 'ui/handoff/trace.md', '# Trace\n');
  const out = brief.build(ctx, { part: ' ui-trace ', gate: 'finish' });
  assert.strictEqual(out.mode, 'spec', 'the part wins over the gate: no file is written');
  assert.strictEqual(out.sections.inputs[0], 'Attack this file: docs/feat/ui/handoff/trace.md');
  assert.match(out.sections.inputs.join('\n'), /docs\/feat\/design\.md/);
  assert.match(out.sections.inputs.join('\n'), /- replay: The same request is sent twice/);
  assert.match(out.sections.task[0], /^Attack the UI flows of the feature "feat"/);
  assert.match(out.sections.limits[0], /^Read only/);
  assert.match(out.sections.output[1], /<screen or flow of the trace file>/);
  const all = [].concat(out.sections.task, out.sections.inputs, out.sections.limits, out.sections.output);
  assert.ok(all.length <= 45, String(all.length));
  assert.deepStrictEqual(brief.PARTS, { 'ui-trace': 'ui/handoff/trace.md' });
  const other = brief.build(ctx, { gate: 'spec', part: 'the refund flow' });
  assert.strictEqual(other.mode, 'spec');
  assert.strictEqual(other.sections.inputs[other.sections.inputs.length - 1], 'Attack only this part: the refund flow');
  assert.ok(!/Attack only this part/.test(brief.build(ctx, { gate: 'spec' }).sections.inputs.join('\n')));
  const bare = helper.ctxFor(repo, { cwd: repo.top });
  const noFeature = Object.assign(Object.create(Object.getPrototypeOf(bare)), bare, { feature: null });
  assert.throws(() => brief.build(noFeature, { part: 'ui-trace' }), { exit: 2 });
});

test('gate lint: a feature of a program may inherit the security tables of architecture.md', (t) => {
  const { ctx } = armed(t);
  const head = DESIGN.slice(0, DESIGN.indexOf('## DS-07 Security'));
  put(ctx.feature.docsAbs, 'design.md', head + '## DS-07 Security\n\ninherits: architecture\n');
  assert.deepStrictEqual(rules.lint(ctx, 'design'), { ok: true, problems: [], errors: [], warnings: [] }, 'no program record: the tables cannot be read');
  assert.strictEqual(rules.architectureText(ctx), null);
  put(ctx.feature.docsAbs, 'design.md', head + '## DS-07 Security\n\nSome text.\n');
  assert.strictEqual(rules.lint(ctx, 'design').problems.length, 7);
  const own = armed(t, { kind: 'program' });
  put(own.ctx.feature.docsAbs, 'design.md', head + '## DS-07 Security\n\ninherits: architecture\n');
  put(own.ctx.feature.docsAbs, 'architecture.md', DESIGN);
  assert.strictEqual(rules.architectureText(own.ctx), DESIGN);
  assert.deepStrictEqual(rules.lint(own.ctx, 'design').problems, []);
  put(own.ctx.feature.docsAbs, 'architecture.md', DESIGN.replace('| POST /orders | deny | allow | allow |', '| POST /orders | deny | yes | allow |'));
  assert.deepStrictEqual(rules.lint(own.ctx, 'design').problems, ['Authorization matrix: architecture.md: POST /orders x user: the cell must be allow, deny, own or tenant']);
  assert.strictEqual(own.run(['lint', '--gate', 'design']).code, 1);
});

test('doneFacts: sensitive and has-matrix for the done list; the gate lint gives warnings that are not red', (t) => {
  const { ctx } = armed(t);
  assert.deepStrictEqual(rules.doneFacts(ctx), { sensitive: true, 'has-matrix': true });
  put(ctx.feature.docsAbs, 'design.md', '# Design\n\n## Security\n\nn/a: no route and no data\n');
  assert.strictEqual(rules.doneFacts(ctx)['has-matrix'], false);
  fs.rmSync(path.join(ctx.feature.docsAbs, 'design.md'));
  assert.ok(!('has-matrix' in rules.doneFacts(ctx)), 'no design text: the fact is left out and the item stays');
  put(ctx.feature.docsAbs, 'spec.md', SPEC.replace('property BR-001.90:', 'note:'));
  const gate = rules.lint(ctx, 'spec');
  assert.deepStrictEqual([gate.ok, gate.problems], [true, []]);
  assert.deepStrictEqual(gate.warnings.map((line) => line.replace(/ line \d+/, '')), ['BR-001: money rule needs a line "property BR-001.90: <invariant>"']);
  const done = require('../scripts/lib/done');
  const donelist = require('../scripts/lib/donelist');
  const facts = Object.assign(done.facts(ctx), rules.doneFacts(ctx));
  const keys = donelist.itemsFor(donelist.load(ctx.pluginRoot), { tier: 'M', facts, gate: 'milestone' }).map((row) => row.item.key);
  assert.ok(keys.length > 0 && keys.every((key) => typeof key === 'string'), 'the real done module of area 05 and the facts of this area build a list');
});

test('doneFacts: tier S has no matrix', (t) => {
  const { ctx } = armed(t, { tier: 'S' });
  assert.strictEqual(rules.doneFacts(ctx)['has-matrix'], false);
});
