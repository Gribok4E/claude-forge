'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeWorld, kitGreen, UI } = require('./fixtures/10-frontend-track/flow-world');
const { approveFixture } = require('./helpers/store');
const designer = require('../scripts/briefs/designer');
const reviewer = require('../scripts/briefs/ui-reviewer');

const SECTIONS = ['task', 'inputs', 'limits', 'output'];

function linesOf(brief) {
  return SECTIONS.flatMap((name) => brief.sections[name]);
}

function checkShape(brief, mode) {
  assert.strictEqual(brief.mode, mode);
  for (const name of SECTIONS) {
    assert.ok(Array.isArray(brief.sections[name]) && brief.sections[name].length > 0, `${mode}: section ${name}`);
    for (const line of brief.sections[name]) assert.ok(typeof line === 'string' && line.trim() !== '' && !/[\r\n]/.test(line), `${mode}: ${name} holds one-line strings`);
  }
  assert.ok(linesOf(brief).length + 10 <= 150, `${mode}: at most 150 lines`);
}

test('briefs-ui: every mode of the designer', (t) => {
  const w = makeWorld(t);
  w.repo.write('docs/inv/decisions.md', '| D-001 | ui | accent colour | teal |\n| D-002 | data | keep 7 years |\n');
  w.repo.write(UI + 'brief.md', '# UI brief\n\n## Taste lessons in use\n\n- [density] when a table is shown, prefer the compact row height\n\n## Environment\n\n- Locale: en-GB\n');
  assert.strictEqual(designer.role, 'designer');
  assert.deepStrictEqual(designer.MODES, ['map', 'look', 'kit', 'pilot', 'screens', 'nonscreen', 'kit-add', 'polish', 'fix']);
  for (const mode of designer.MODES) {
    const brief = designer.build(w.ctx, { mode, part: mode === 'look' ? 'b' : null });
    checkShape(brief, mode);
    const text = linesOf(brief).join('\n');
    assert.ok(text.includes('docs/inv/ui/brief.md'), `${mode}: names the UI brief`);
    assert.ok(text.includes('forgectl guide ui-contract'), `${mode}: points to the markup contract`);
    assert.ok(text.includes('D-001') && !text.includes('D-002'), `${mode}: only the decisions tagged ui`);
    assert.ok(text.includes('[density] when a table is shown'), `${mode}: taste lines`);
    assert.ok(!/rubric|scored example/i.test(text), `${mode}: never the rubric examples`);
    assert.ok(text.includes('FILES: <path> | <what it is>'));
  }
});

test('briefs-ui: designer modes carry their own inputs', (t) => {
  const w = makeWorld(t);
  const text = (mode, part) => linesOf(designer.build(w.ctx, { mode, part })).join('\n');
  assert.ok(text('map').includes('docs/inv/spec.md') && text('map').includes('Do not pick top flows'));
  assert.ok(text('look', 'b').includes('docs/inv/ui/kit/looks/b.tokens.json') && text('look', 'b').includes('docs/inv/ui/kit/looks/axes.json (key "b")'));
  assert.ok(text('look', 'b').includes('Polish checklist'), 'look, kit, pilot and polish carry the polish checklist');
  assert.ok(!text('screens').includes('Polish checklist'));
  assert.ok(text('kit', 'forms').includes('group "forms"'));
  assert.ok(text('screens').includes('SC-012 invoice-list, SC-014 invoice-edit'));
  assert.ok(text('screens', 'none-such').includes('see map.json'));
  assert.ok(text('kit-add').includes('docs/inv/ui/kit/requests.json') && text('kit-add').includes('NEEDS_KIT_CHANGE'));
  assert.ok(text('fix', 'screens/SC-014-invoice-edit.html').includes('At most 3 files'));
  assert.ok(text('pilot').includes('The kit is not approved yet.'));
  const round = path.join(w.ui, 'review', 'round-1');
  fs.mkdirSync(round, { recursive: true });
  fs.writeFileSync(path.join(round, 'findings.json'), JSON.stringify({ findings: [
    { severity: 'major', cell: 'SC-014?state=default', anchor: 'save', width: 375, file: 'docs/inv/ui/screens/SC-014-invoice-edit.html', problem: 'Save is below the fold', fix: 'Fix the bar' },
    { severity: 'minor', cell: 'SC-014?state=default', anchor: 'title', file: 'docs/inv/ui/screens/SC-014-invoice-edit.html', problem: 'Long title', fix: '' },
    { severity: 'blocker', cell: 'SC-012?state=default', anchor: 'total', file: 'docs/inv/ui/screens/SC-012-invoice-list.html', problem: 'No currency', fix: '' },
  ] }));
  const fix = text('fix', 'screens/SC-014-invoice-edit.html');
  assert.ok(fix.includes('- major | SC-014?state=default#save @375 | Save is below the fold | Fix the bar'));
  assert.ok(!fix.includes('Long title') && !fix.includes('No currency'), 'only blocker and major rows of the named files');
  kitGreen(w);
  approveFixture(w.ctx, 'ui-kit', [w.KIT_KEY]);
  w.ctx.reload();
  assert.ok(text('screens').includes('The kit is approved: use it, do not edit it.'));
});

test('briefs-ui: unknown mode', (t) => {
  const w = makeWorld(t);
  assert.throws(() => designer.build(w.ctx, { mode: 'paint' }), { code: 'EUIMODE', exit: 2, message: 'forgectl brief: designer has no mode "paint". Modes: map, look, kit, pilot, screens, nonscreen, kit-add, polish, fix' });
  assert.throws(() => reviewer.build(w.ctx, { mode: 'praise' }), { code: 'EUIMODE', exit: 2 });
});

test('briefs-ui: every mode of the reviewer', (t) => {
  const w = makeWorld(t);
  w.repo.write('docs/inv/decisions.md', '| D-001 | ui | the user picked look b because it is calm |\n');
  assert.strictEqual(reviewer.role, 'ui-reviewer');
  assert.deepStrictEqual(reviewer.MODES, ['review', 'rank', 'walk', 'refute', 'compare', 'final', 'rtl']);
  for (const mode of reviewer.MODES.filter((name) => name !== 'final' && name !== 'rtl')) {
    const brief = reviewer.build(w.ctx, { mode, part: '2' });
    checkShape(brief, mode);
    const text = linesOf(brief).join('\n');
    assert.ok(text.includes('docs/inv/ui/review/round-1/packet-2/'), `${mode}: names the packet folder`);
    assert.ok(text.includes(`docs/inv/ui/review/round-1/findings-${mode}-2.txt`), `${mode}: names the output file`);
    assert.ok(text.includes('At most 12 rows'));
    assert.ok(!/designer/i.test(text), `${mode}: holds no designer text`);
    assert.ok(!/\blook [abc]\b|\bD-001\b|calm/i.test(text), `${mode}: holds no look labels and no decision text`);
    assert.ok(!text.includes('docs/inv/ui/map.json') && !text.includes('docs/inv/ui/screens/'), `${mode}: names the packet only`);
  }
  assert.ok(linesOf(reviewer.build(w.ctx, { mode: 'rank' })).join('\n').includes('RANK: <X|Y|Z> > <X|Y|Z> > <X|Y|Z>'));
  const refute = linesOf(reviewer.build(w.ctx, { mode: 'refute', part: '2' })).join('\n');
  assert.ok(refute.includes('REFUTED: or STANDS:'));
  assert.ok(refute.includes('The rows to check: docs/inv/ui/review/round-1/findings.json') && refute.includes('"packet": 2'), 'refute names the rows it checks');
  assert.ok(refute.includes('cell, anchor, rule (the ID of the row, or none), verdict (refuted or confirmed) and note'), 'refute fits the answer form of the ui-review workflow');
  assert.ok(!linesOf(reviewer.build(w.ctx, { mode: 'review' })).join('\n').includes('findings.json'));
  assert.ok(linesOf(reviewer.build(w.ctx, { mode: 'review', part: 'packet-3' })).join('\n').includes('packet-3/'));
  assert.ok(linesOf(reviewer.build(w.ctx, {})).join('\n').includes('findings-review-1.txt'), 'default: mode review, packet 1');
});

test('briefs-ui: walk per role, right-to-left run and refute of the whole round', (t) => {
  const w = makeWorld(t);
  assert.strictEqual(reviewer.DEEP_MODES, undefined);
  assert.ok(reviewer.MODES.includes('rtl'));
  assert.deepStrictEqual(reviewer.partOf('2 role:clerk'), { k: 2, all: false, role: 'clerk', second: false, round: null });
  assert.deepStrictEqual(reviewer.partOf('role:Back.Office packet-3'), { k: 3, all: false, role: 'Back.Office', second: false, round: null });
  assert.deepStrictEqual(reviewer.partOf('all'), { k: 1, all: true, role: null, second: false, round: null });
  assert.deepStrictEqual(reviewer.partOf('2 role:../x'), { k: 2, all: false, role: null, second: false, round: null }, 'a role id with a path part is dropped');
  assert.deepStrictEqual(reviewer.partOf(null), { k: 1, all: false, role: null, second: false, round: null });
  assert.deepStrictEqual(reviewer.partOf('3 second'), { k: 3, all: false, role: null, second: true, round: null });
  assert.deepStrictEqual(reviewer.partOf('second packet-3'), { k: 3, all: false, role: null, second: true, round: null });
  const text = (mode, part) => {
    const brief = reviewer.build(w.ctx, { mode, part });
    checkShape(brief, mode);
    return linesOf(brief).join('\n');
  };
  const clerk = text('walk', '2 role:clerk');
  assert.ok(clerk.includes('Walk only as the role "clerk"'));
  assert.ok(clerk.includes('docs/inv/ui/review/round-1/packet-2/') && clerk.includes('Write only the output file: docs/inv/ui/review/round-1/findings-walk-2-clerk.txt'));
  assert.ok(text('walk', '2 role:Back.Office').includes('findings-walk-2-back-office.txt'), 'the file name fits the write limit of the reviewer');
  assert.ok(!text('walk', '2').includes('Walk only as the role') && text('walk', '2').includes('findings-walk-2.txt'));
  assert.ok(!text('review', '2 role:clerk').includes('clerk'), 'only mode walk takes a role');
  assert.deepStrictEqual(reviewer.partOf('2 second round:3'), { k: 2, all: false, role: null, second: true, round: 3 });
  assert.deepStrictEqual([reviewer.partOf('2 round:0').round, reviewer.partOf('round:x 2').round, reviewer.partOf('round:x 2').k], [null, null, 2], 'a round that is no whole number above 0 is dropped');
  const other = text('review', '2 round:3');
  assert.ok(other.includes('docs/inv/ui/review/round-3/packet-2/') && other.includes('docs/inv/ui/review/round-3/findings-review-2.txt') && !other.includes('round-1/'), 'the word round:<n> wins over the stored round');
  const second = text('review', '2 second');
  assert.ok(second.includes('Write only the output file: docs/inv/ui/review/round-1/findings-review-2-second.txt') && second.includes('packet-2/'), 'the second reviewer of a packet has its own file');
  assert.ok(!second.includes('findings-review-2.txt'));
  assert.ok(require('../scripts/lib/ui-role').writeCheck({ role: 'ui-reviewer', relPath: 'ui/review/round-1/findings-review-2-second.txt', ui: {} }).ok, 'the write limit of the reviewer lets the file pass');
  assert.ok(text('walk', '2 second').includes('findings-walk-2.txt'), 'only mode review takes the word second');
  const rtl = text('rtl', '2');
  assert.ok(rtl.includes('dir="rtl"') && rtl.includes('right-to-left look not judged'));
  assert.ok(rtl.includes('docs/inv/ui/review/round-1/packet-2/') && rtl.includes('findings-rtl-2.txt') && !rtl.includes('findings.json'));
  const all = text('refute', 'all');
  assert.ok(all.includes('Packet folders: docs/inv/ui/review/round-1/packet-<n>/ (every packet of round 1).'));
  assert.ok(all.includes('Take all blocker and major rows.') && !all.includes('of this packet'));
  assert.ok(all.includes('Read only the packet folders of this round and that findings file.'));
  assert.ok(all.includes('Write only the output file: docs/inv/ui/review/round-1/findings-refute-all.txt'));
  assert.ok(!text('review', 'all').includes('findings-review-all'), 'only mode refute takes the whole round');
  const uiRole = require('../scripts/lib/ui-role');
  for (const name of ['findings-walk-2-clerk.txt', 'findings-walk-2-back-office.txt', 'findings-rtl-2.txt', 'findings-refute-all.txt']) {
    assert.strictEqual(uiRole.writeCheck({ role: 'ui-reviewer', relPath: 'ui/review/round-1/' + name, ui: { step: 'U6' } }).ok, true, name);
  }
  assert.throws(() => reviewer.build(w.ctx, { mode: 'ltr' }), { code: 'EUIMODE', message: 'forgectl brief: ui-reviewer has no mode "ltr". Modes: review, rank, walk, refute, compare, final, rtl' });
  const made = require('../scripts/commands/brief').compose(w.ctx, { role: 'ui-reviewer', mode: 'rtl', part: '1', task: null, gate: null, range: null, inline: false });
  assert.match(made.textFor('ui-reviewer-1'), /Role: ui-reviewer\. Mode: rtl\./);
});

test('briefs-ui: the UI lens of a review round answers with a lens file for review-check', (t) => {
  const w = makeWorld(t);
  const plain = reviewer.build(w.ctx, { mode: 'final' });
  checkShape(plain, 'final');
  assert.ok(linesOf(plain).join('\n').includes('forgectl review-check add <file> --source ui'));
  const dir = path.join(w.repo.top, 'tmp-review');
  w.ctx.append('review.started', { round: 2, scope: 'branch', milestone: null, fix: null, range: 'a..b', tree: null, lenses: ['correctness', 'ui'], max: 3, dir });
  const brief = reviewer.build(w.ctx, {});
  checkShape(brief, 'final');
  const text = linesOf(brief).join('\n');
  const file = path.join(dir, 'r2', 'ui.json');
  assert.ok(text.includes('{"lens":"ui","findings":['), 'the lens file carries "lens": "ui"');
  assert.ok(text.includes(`The main thread writes your JSON to: ${file}`));
  assert.ok(text.includes(`forgectl review-check add "${file}" --source ui`));
  assert.ok(text.includes('docs/inv/ui/review/built/') && text.includes('Write no file.'));
  assert.ok(!/designer/i.test(text));
  assert.strictEqual(reviewer.build(w.ctx, { mode: 'walk' }).mode, 'walk', 'a given mode wins');
  w.ctx.append('review.started', { round: 3, scope: 'branch', milestone: null, fix: null, range: 'a..b', tree: null, lenses: ['correctness'], max: 3, dir });
  assert.strictEqual(reviewer.build(w.ctx, {}).mode, 'review', 'a round without the lens ui keeps the default');
});

test('briefs-ui: the brief command builds both roles', (t) => {
  const w = makeWorld(t);
  const brief = require('../scripts/commands/brief');
  const build = brief.compose;
  if (typeof build !== 'function') return t.skip('commands/brief.js exports no build function to call from a test');
  for (const [role, mode] of [['designer', 'pilot'], ['ui-reviewer', 'walk']]) {
    const made = build(w.ctx, { role, mode, part: role === 'designer' ? null : '1', task: null, gate: null, range: null, inline: false });
    assert.ok(made.lineCount <= made.limit, `${role}: ${made.lineCount} lines of ${made.limit}`);
    assert.match(made.textFor(role + '-1'), new RegExp(`Role: ${role}\\. Mode: ${mode}\\.`));
  }
  return undefined;
});
