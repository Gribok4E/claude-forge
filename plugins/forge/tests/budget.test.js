'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { isolateGit } = require('./helpers/store');
const budget = require('../scripts/lib/budget');
const specdoc = require('../scripts/lib/specdoc');
const mutations = require('./fixtures/03-intake-discover-spec/mutations');
const { makeWorld, runCommand, forgectl } = require('./fixtures/03-intake-discover-spec/world');

isolateGit();

const worlds = [];
test.after(() => worlds.forEach((world) => world.repo.cleanup()));

function world(options) {
  const made = makeWorld(options);
  worlds.push(made);
  return made;
}

const base = mutations.base();
const PROSE = specdoc.proseLines(base.spec);

function withProse(text, total) {
  const now = specdoc.proseLines(text);
  return text.replace('## Goals\n', '## Goals\n' + Array.from({ length: total - now }, (_, i) => `- filler goal ${i}`).join('\n') + '\n');
}

function docFile(w, name) {
  return path.join(w.repo.top, 'docs', mutations.FEATURE, name);
}

test('count: prose lines and tables; table rows, fences, comments and empty lines are not prose', () => {
  const text = ['# Title', '', 'one', '<!-- note -->', '| a | b |', '|---|---|', '| 1 | 2 |', '| 3 | 4 |', '', '```', '| not | a table |', 'code', '```',
    '| x |', '|:--|', '- two'].join('\n');
  assert.deepStrictEqual(budget.count(text), { prose: 3, tables: [{ line: 5, rows: 2 }, { line: 14, rows: 0 }] });
  assert.deepStrictEqual(budget.count(''), { prose: 0, tables: [] });
  assert.deepStrictEqual(budget.count('a\n<!-- forge:tasks -->\nb\n| t |\n', { untilMarker: '<!-- forge:tasks -->' }), { prose: 1, tables: [] });
  assert.deepStrictEqual(budget.count(base.spec.replace(/\n/g, '\r\n')), budget.count(base.spec));
  assert.strictEqual(budget.count(base.spec).tables.length, 6);
});

test('limitFor and checkDoc: the budgets per tier; plan.md counts only its contract part', () => {
  assert.deepStrictEqual(['S', 'M', 'L'].map((tier) => budget.limitFor(tier, 'spec.md')), [120, 150, 150]);
  assert.deepStrictEqual([budget.limitFor('M', 'design.md'), budget.limitFor('M', 'plan.md'), budget.limitFor('S', 'design.md'), budget.limitFor('M', 'decisions.md')], [200, 200, null, null]);
  assert.strictEqual(budget.checkDoc('spec.md', withProse(base.spec, 150), 'M').problem, null);
  const over = budget.checkDoc('spec.md', withProse(base.spec, 151), 'M');
  assert.deepStrictEqual(over.problem, { code: 'B01', id: 'spec.md', level: 'error', msg: 'spec.md has 151 prose lines, budget 150. Split the feature or raise the tier. Do not shorten to fit.' });
  assert.strictEqual(budget.checkDoc('spec.md', withProse(base.spec, 120), 'S').problem, null);
  assert.strictEqual(budget.checkDoc('spec.md', withProse(base.spec, 121), 'S').problem.code, 'B01');
  const plan = Array.from({ length: 200 }, (_, i) => `- contract ${i}`).join('\n') + '\n<!-- forge:tasks -->\n' + Array.from({ length: 300 }, (_, i) => `- card ${i}`).join('\n');
  assert.deepStrictEqual([budget.checkDoc('plan.md', plan, 'M').prose, budget.checkDoc('plan.md', plan, 'M').problem], [200, null]);
  assert.strictEqual(budget.checkDoc('plan.md', '- one more\n' + plan, 'M').problem.code, 'B01');
  assert.strictEqual(budget.checkDoc('spec.md', base.spec, 'M').largest, 5);
});

test('tier S: the entries of the decisions log do not count, any other text under that heading counts', () => {
  const entry = (n) => `- D-${String(n).padStart(3, '0')} scope withdrawn 2026-12-06 round-1\n  Q: Which part? A: none.\n  picked: recommended; basis: none; check: n/a; carrier: R-001\n`;
  const doc = (lines, log, heading) => `${'line\n'.repeat(lines)}## Decisions\n\n### ${heading || 'Log'}\n\n${log}\n## Plan\n\n- T-001: last line\n`;
  const entries = Array.from({ length: 40 }, (_, i) => entry(i + 1)).join('');
  const prose = (text, tier) => budget.checkDoc('spec.md', text, tier || 'S').prose;
  const base0 = prose(doc(0, ''));
  const full = budget.checkDoc('spec.md', doc(120 - base0, entries), 'S');
  assert.deepStrictEqual([full.prose, full.problem], [120, null]);
  assert.strictEqual(budget.checkDoc('spec.md', doc(121 - base0, entries), 'S').problem.code, 'B01');
  assert.strictEqual(prose(doc(0, entries + 'free text\n  more free text\n')), base0 + 2);
  assert.strictEqual(prose(doc(0, entries, 'Notes')), base0 + 120, 'entries under another heading count');
  assert.strictEqual(prose(doc(0, entries), 'M'), base0 + 120, 'tier M has its log in decisions.md');
});

test('budget on the sample: exit 0 and the report lines', () => {
  const w = world();
  const run = runCommand(w, 'budget', []);
  assert.strictEqual(run.code, 0);
  assert.deepStrictEqual(run.lines.slice(0, 5), [
    'budget: OK',
    `spec.md     ${PROSE} prose lines, budget 150`,
    'design.md   (not written)',
    'plan.md     (not written)',
    'tables      6, largest 5 rows (limit 16)',
  ]);
  assert.match(run.lines[5], /^ratio       document lines \d+ : changed code lines 0 \(report only\)$/);
  assert.strictEqual(run.lines.length, 6);
});

test('budget: 151 prose lines at tier M is B01 (exit 1); 150 is green', () => {
  const w = world();
  fs.writeFileSync(docFile(w, 'spec.md'), withProse(base.spec, 150));
  assert.strictEqual(runCommand(w, 'budget', []).code, 0);
  fs.writeFileSync(docFile(w, 'spec.md'), withProse(base.spec, 151));
  const run = runCommand(w, 'budget', []);
  assert.strictEqual(run.code, 1);
  assert.strictEqual(run.lines[0], 'budget: FAIL');
  assert.strictEqual(run.lines[1], 'spec.md     151 prose lines, budget 150   B01');
  assert.strictEqual(run.lines[run.lines.length - 1], 'B01 spec.md has 151 prose lines, budget 150. Split the feature or raise the tier. Do not shorten to fit.');
});

test('budget: design.md and plan.md are counted; the ratio counts changed code lines without the docs folder', () => {
  const w = world();
  fs.writeFileSync(docFile(w, 'design.md'), Array.from({ length: 201 }, (_, i) => `- design ${i}`).join('\n') + '\n');
  fs.writeFileSync(docFile(w, 'plan.md'), '- contract\n<!-- forge:tasks -->\n' + Array.from({ length: 300 }, (_, i) => `- card ${i}`).join('\n') + '\n');
  w.repo.write('src/New.cs', 'class New {\n}\n');
  w.repo.write('src/Reports/ReportBuilder.cs', w.repo.read('src/Reports/ReportBuilder.cs').replace('rate, 2,', 'rate, 3,'));
  w.repo.commit('code and documents');
  const run = runCommand(w, 'budget', []);
  assert.strictEqual(run.code, 1);
  assert.ok(run.lines.includes('design.md   201 prose lines, budget 200   B01'));
  assert.ok(run.lines.includes('plan.md     1 prose lines, budget 200'));
  assert.ok(run.lines.some((line) => /changed code lines 4 \(report only\)$/.test(line)), run.lines.join('\n'));
  assert.strictEqual(run.lines.filter((line) => line.startsWith('B01 ')).length, 1);
});

test('budget at tier S: 121 lines is red; the tier rule on the numbers of the spec is B02', () => {
  const s = world({ tier: 'S', ticket: null });
  const first = runCommand(s, 'budget', []);
  assert.strictEqual(first.code, 0, first.lines.join('\n'));
  assert.strictEqual(first.lines.filter((line) => /^(design|plan)\.md/.test(line)).length, 0, 'tier S has one document');
  const text = s.repo.read(s.docPath('spec'));
  const pad = (total) => text.replace('## Non-goals\n', '## Non-goals\n' + Array.from({ length: total - specdoc.proseLines(text, { skipLog: true }) }, (_, i) => `- not ${i}`).join('\n') + '\n');
  fs.writeFileSync(docFile(s, 'spec.md'), pad(120));
  assert.strictEqual(runCommand(s, 'budget', []).code, 0);
  fs.writeFileSync(docFile(s, 'spec.md'), pad(121));
  assert.ok(runCommand(s, 'budget', []).lines.includes('spec.md     121 prose lines, budget 120   B01'));
  const more = [2, 3, 4].map((n) => `### R-00${n} More\nsource: D-001\nuser-visible: no\nSignals: none (x)\n- AC-00${n}.1: Given a, when b, then c.\n`).join('\n');
  fs.writeFileSync(docFile(s, 'spec.md'), text.replace('## Rule changes', more + '\n## Rule changes'));
  const run = runCommand(s, 'budget', []);
  assert.strictEqual(run.code, 1);
  assert.strictEqual(run.lines[run.lines.length - 1],
    'B02 The spec has 4 requirements; tier S allows 3. Run forgectl intake retier --shape features=1,req=4,areas=1,data=none,contract=none,component=no,ui=none,routes=no,tags=money and tell the user.');
  fs.writeFileSync(docFile(s, 'spec.md'), text.replace('data=none', 'data=migrate'));
  assert.match(runCommand(s, 'budget', []).lines.pop(), /^B02 The numbers of the spec give size M \(data change: migrate\); the record says S\. Run forgectl intake retier --shape /);
  fs.writeFileSync(docFile(s, 'spec.md'), text.replace(/^Shape: .*$/m, 'Shape: features=1'));
  const open = runCommand(s, 'budget', []);
  assert.strictEqual(open.code, 0);
  assert.ok(open.lines.some((line) => /^size        not checked: the "Shape:" line of spec\.md is not complete/.test(line)));
});

test('budget: the sample at tier M is not above its tier (no B02)', () => {
  const w = world();
  assert.ok(!runCommand(w, 'budget', []).lines.some((line) => line.startsWith('B02')));
});

test('budget: more than 60 decisions is a warning only (B03); a table above 16 rows is named', () => {
  const w = world();
  const log = Array.from({ length: 53 }, (_, i) => `- D-${String(100 + i)} default decided 2026-12-06 round-4\n  Q: q? A: a.\n  picked: default; basis: none; check: n/a; carrier: no effect (x)\n`).join('');
  fs.appendFileSync(docFile(w, 'decisions.md'), log);
  const rows = Array.from({ length: 17 }, (_, i) => `| ${i} | x |`).join('\n');
  w.edit('spec', '## Users\n', `## Users\n\n| n | text |\n|---|---|\n${rows}\n`);
  const run = runCommand(w, 'budget', []);
  assert.strictEqual(run.code, 0);
  assert.ok(run.lines.includes('B03 (warning) the decisions log has 61 entries (more than 60). The feature may be too large.'));
  assert.ok(run.lines.includes('tables      7, largest 17 rows (limit 16)   over the limit: split the table'));
});

test('budget: refusals', () => {
  const w = world();
  const usage = runCommand(w, 'budget', ['--all']);
  assert.deepStrictEqual([usage.code, usage.err], [2, 'forgectl budget: usage: forgectl budget']);
  fs.rmSync(docFile(w, 'spec.md'));
  const none = runCommand(w, 'budget', []);
  assert.deepStrictEqual([none.code, none.err], [1, 'docs/fin-1234-invoice-export/spec.md does not exist. Create it from templates/spec.md (forgectl guide spec).']);
  const s = world({ tier: 'S' });
  fs.rmSync(docFile(s, 'spec.md'));
  assert.match(runCommand(s, 'budget', []).err, /Create it from templates\/spec-s\.md/);
});

test('the real CLI: forgectl budget; exit 3 on a branch without a feature', () => {
  const w = world();
  const ok = forgectl(w, ['budget']);
  assert.strictEqual(ok.code, 0, ok.err);
  assert.strictEqual(ok.lines[0], 'budget: OK');
  assert.ok(ok.lines.length <= 40);
  w.repo.git(['switch', '-q', '-c', 'other']);
  const off = forgectl(w, ['budget']);
  assert.strictEqual(off.code, 3);
  assert.match(off.err, /no forge feature on branch "other"/);
});
