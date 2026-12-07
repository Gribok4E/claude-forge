'use strict';
const test = require('node:test');
const assert = require('node:assert');
const uiRole = require('../scripts/lib/ui-role');

const approved = { gate: 'ui-flows', mode: 'M' };
const open = { gate: 'ui-kit', mode: 'M' };

test('ui-role: reviewer path', () => {
  assert.deepStrictEqual(uiRole.writeCheck({ role: 'ui-reviewer', relPath: 'ui/review/round-2/findings-review-1.txt', ui: open }), { ok: true, reason: null });
  const other = uiRole.writeCheck({ role: 'ui-reviewer', relPath: 'ui/screens/SC-012-invoice-list.html', ui: open });
  assert.strictEqual(other.ok, false);
  assert.strictEqual(other.reason, 'forge: the UI reviewer writes only docs/<feature>/ui/review/round-<N>/findings-*.txt.');
  assert.strictEqual(uiRole.writeCheck({ role: 'ui-reviewer', relPath: 'ui/review/round-2/notes.txt', ui: open }).ok, false);
  assert.strictEqual(uiRole.writeCheck({ role: 'ui-reviewer', relPath: 'ui/review/round-2/../../map.json', ui: open }).ok, true, 'a path with .. is left to the coarse limit');
});

test('ui-role: designer review folder', () => {
  const result = uiRole.writeCheck({ role: 'designer', relPath: 'ui/review/round-1/findings-review-1.txt', ui: open });
  assert.deepStrictEqual(result, { ok: false, reason: 'forge: a designer does not write the review folder.' });
});

test('ui-role: generated file', () => {
  for (const file of ['screens.md', 'flows.md', 'copy.json', 'cells.json', 'kit/tokens.css', 'kit/kit.css', 'kit/index.html', 'handoff/e2e.md', 'kit/runtime/shell.js']) {
    const result = uiRole.writeCheck({ role: 'designer', relPath: 'ui/' + file, ui: open });
    assert.strictEqual(result.reason, `forge: ${file} is generated. Change its source and run: forgectl ui gen`, file);
  }
});

test('ui-role: approved kit', () => {
  const file = 'kit/components/button.css';
  assert.strictEqual(uiRole.writeCheck({ role: 'designer', relPath: 'ui/' + file, ui: open }).ok, true, 'before the approval the kit is open');
  const result = uiRole.writeCheck({ role: 'designer', relPath: 'ui/' + file, ui: approved });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, `forge: ${file} belongs to the approved kit. Put a new part in kit/additions/ and add a line to kit/requests.json. To change an approved part, report NEEDS_KIT_CHANGE.`);
  const byCtx = uiRole.writeCheck({ role: 'designer', relPath: 'ui/kit/kit.json', ui: open, ctx: { feature: { control: { gates: { 'ui-kit': { approved: { seq: 4 } } } } } } });
  assert.strictEqual(byCtx.ok, false, 'the gate record of the ctx counts too');
  const thrower = { role: 'designer', relPath: 'ui/kit/kit.json', ui: open, get ctx() { throw new Error('no ctx'); } };
  assert.strictEqual(uiRole.writeCheck(thrower).ok, true, 'a ctx that throws never breaks the check');
});

test('ui-role: additions ok', () => {
  for (const file of ['kit/additions/timeline.css', 'kit/additions/timeline.html', 'kit/requests.json', 'screens/SC-016-history.html', 'mock/invoice.js', 'emails/SC-020.txt', 'map.json', 'brief.md']) {
    assert.deepStrictEqual(uiRole.writeCheck({ role: 'designer', relPath: 'ui/' + file, ui: approved }), { ok: true, reason: null }, file);
  }
  assert.strictEqual(uiRole.writeCheck({ role: 'designer', relPath: 'spec.md', ui: approved }).ok, true, 'outside ui/ the coarse limit decides');
  assert.strictEqual(uiRole.writeCheck({ role: 'builder', relPath: 'ui/review/x.txt', ui: approved }).ok, true, 'other roles are not judged here');
});

test('ui-role: notes and plan files', () => {
  for (const file of ['notes.md', 'screens/plan.md', 'TODO.txt', 'screens/notes.txt', 'kit/additions/README.md']) {
    const result = uiRole.writeCheck({ role: 'designer', relPath: 'ui/' + file, ui: open });
    assert.strictEqual(result.reason, 'forge: no notes or plan files in the UI folder. Put notes in your answer.', file);
  }
});

test('ui-role: cli', () => {
  const allowed = [['ui', 'check', '--files', 'a.html'], ['ui', 'check', '--kit'], ['ui', 'check', '--map', '--json'], ['ui', 'gen'], ['ui', 'gen', '--check'], ['note', 'ui page'], ['status']];
  for (const argv of allowed) assert.strictEqual(uiRole.cliCheck('designer', argv).ok, true, argv.join(' '));
  const denied = [[['ui', 'page'], 'page'], [['ui', 'check', '--flows'], 'check --flows'], [['ui', 'gen', '--handoff'], 'gen --handoff'], [['ui', 'feedback', 'withdraw', 'FD-001'], 'feedback'], [['ui', 'check'], 'check (no scope)'], [['ui'], '(no sub-command)']];
  for (const [argv, sub] of denied) {
    const result = uiRole.cliCheck('designer', argv);
    assert.strictEqual(result.reason, `forge: a designer runs only "forgectl ui check" and "forgectl ui gen". Not allowed here: ${sub}`, argv.join(' '));
  }
  assert.strictEqual(uiRole.cliCheck('ui-reviewer', ['ui', 'page']).ok, true, 'only the designer has a fine CLI rule');
});

test('ui-role: prompt', () => {
  assert.deepStrictEqual(uiRole.promptCheck('forge:ui-reviewer', 'brief: /tmp/x/briefs/ui-reviewer-1.md'), { ok: true, chars: 37 });
  assert.strictEqual(uiRole.promptCheck('forge:ui-reviewer', 'brief: /tmp/b.md\n').ok, true);
  assert.strictEqual(uiRole.promptCheck('forge:ui-reviewer', 'brief: /tmp/b.md\nThe designer wanted a calm look.').ok, false);
  assert.strictEqual(uiRole.promptCheck('forge:ui-reviewer', 'Review the screens please').ok, false);
  const long = uiRole.promptCheck('forge:ui-reviewer', 'brief: ' + 'a'.repeat(900));
  assert.deepStrictEqual(long, { ok: false, chars: 907 });
  assert.strictEqual(uiRole.promptCheck('forge:designer', 'any text\nmore').ok, true);
  assert.strictEqual(uiRole.promptCheck('forge:ui-reviewer', undefined).ok, false);
});

test('ui-role: sabotage (a check that always passes would fail these cases)', () => {
  const cases = [
    { role: 'ui-reviewer', relPath: 'ui/map.json' },
    { role: 'designer', relPath: 'ui/review/index.html' },
    { role: 'designer', relPath: 'ui/cells.json' },
    { role: 'designer', relPath: 'ui/kit/tokens/base.tokens.json', ui: approved },
    { role: 'designer', relPath: 'ui/notes.md' },
  ];
  assert.strictEqual(cases.filter((item) => uiRole.writeCheck(item).ok).length, 0);
});
