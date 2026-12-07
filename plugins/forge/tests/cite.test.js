'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { isolateGit } = require('./helpers/store');
const store = require('../scripts/lib/store');
const { makeWorld, runCommand, forgectl } = require('./fixtures/03-intake-discover-spec/world');

isolateGit();

const worlds = [];
test.after(() => worlds.forEach((world) => world.repo.cleanup()));

function world(options) {
  const made = makeWorld(options);
  worlds.push(made);
  return made;
}

const CODE = 'src/Reports/ReportBuilder.cs';

test('cite on the sample: exit 0, the state lines, one cites.checked event', () => {
  const w = world();
  const run = runCommand(w, 'cite', []);
  assert.strictEqual(run.code, 0);
  assert.deepStrictEqual(run.lines, [
    'cite: OK  4 rules: 2 verified, 2 unverified, 0 conflict',
    'D-005 unverified  no checked entry for domain, code, ticket',
    'D-006 unverified  no checked entry for domain, code, ticket',
    'Sources not checked: domain (2 rules), code (2 rules), ticket (2 rules)',
    'Read by Claude, not checked by a script: FIN-1234 description 2026-12-01',
  ]);
  const events = store.events(run.ctx, { type: 'cites.checked' });
  assert.strictEqual(events.length, 1);
  assert.deepStrictEqual(events[0].data, { rules: 4, verified: 2, unverified: 2, conflict: 0, stale: 0, notChecked: ['domain', 'code', 'ticket'] });
});

test('cite: a conflict and a wrong check text are red (exit 1)', () => {
  const w = world();
  w.edit('decisions', '  resolved: user 2026-12-05 (over: code src/Reports/ReportBuilder.cs:3)\n', '');
  w.edit('decisions', 'domain none (voided, storno); code', 'domain none (voided, storno); external:billing-db unavailable (outside-repo); code');
  const run = runCommand(w, 'cite', []);
  assert.strictEqual(run.code, 1);
  assert.strictEqual(run.lines[0], 'cite: FAIL  4 rules: 1 verified, 2 unverified, 1 conflict');
  assert.ok(run.lines.includes(`D-002 conflict    code ${CODE}:3 says something else. Ask the user; then add "resolved:" to D-002.`));
  assert.ok(run.lines.includes('C03 D-002: decisions.md says "check: verified", computed "conflict". Change the text.'));
  assert.strictEqual(store.lastEvent(run.ctx, 'cites.checked').data.conflict, 1);
  w.edit('decisions', 'basis: src/Reports/ReportBuilder.cs:3; check: verified', 'basis: src/Reports/ReportBuilder.cs:3; check: conflict');
  const honest = runCommand(w, 'cite', []);
  assert.strictEqual(honest.code, 1, 'an open conflict is red even when the text says "conflict"');
  assert.ok(!honest.lines.some((line) => line.startsWith('C03 D-002')));
});

test('cite: a stale quote is red and names the way out; --renew takes a new quote', () => {
  const w = world();
  assert.strictEqual(runCommand(w, 'cite', []).code, 0);
  w.repo.write(CODE, w.repo.read(CODE).replace('MidpointRounding.AwayFromZero', 'MidpointRounding.ToEven'));
  const stale = runCommand(w, 'cite', []);
  assert.strictEqual(stale.code, 1);
  assert.ok(stale.lines.some((line) => /^L26 D-004: code cite .*:5 is stale .* forgectl cite --renew D-004\.$/.test(line)), stale.lines.join('\n'));
  assert.strictEqual(store.lastEvent(stale.ctx, 'cites.checked').data.stale, 1);
  assert.strictEqual(runCommand(w, 'cite', ['--renew', 'D-004']).code, 0);
});

test('cite show: the stored quotes, cut at 120 characters, at most 40 lines', () => {
  const w = world();
  assert.match(runCommand(w, 'cite', ['show', '--all']).lines[0], /^cite show: no stored quote\. Run forgectl cite first\.$/);
  w.repo.write(CODE, w.repo.read(CODE).replace('vat += Math.Round(', 'vat += Math.Round(' + 'x'.repeat(200)));
  runCommand(w, 'cite', []);
  const all = runCommand(w, 'cite', ['show', '--all']);
  assert.strictEqual(all.code, 0);
  assert.strictEqual(all.lines[0], 'cite show: 5 quotes');
  assert.ok(all.lines.includes(`D-002 code ${CODE}:3 conflicts: if (invoice.Status == InvoiceStatus.Voided) continue;`));
  assert.ok(all.lines.includes('D-004 ticket FIN-1234 description 2026-12-01 agrees: (read by Claude, not checked by a script)'));
  const long = all.lines.find((line) => line.startsWith(`D-004 code ${CODE}:5 agrees: `));
  assert.strictEqual(long.length, `D-004 code ${CODE}:5 agrees: `.length + 120);
  assert.ok(long.endsWith('...'));
  const one = runCommand(w, 'cite', ['show', 'D-002']);
  assert.deepStrictEqual([one.code, one.lines.length], [0, 3]);
  assert.strictEqual(runCommand(w, 'cite', ['show', 'D-008']).code, 1);
  w.edit('decisions', `code ${CODE}:3 conflicts; `, '');
  assert.strictEqual(runCommand(w, 'cite', ['show', 'D-002']).lines.length, 2, 'a quote that is no longer cited is not shown');
});

test('cite: usage errors are exit 2 and write nothing', () => {
  const w = world();
  for (const argv of [['--renew'], ['--renew', 'D-4'], ['--all'], ['show'], ['show', 'x; rm'], ['show', 'D-001', 'D-002'], ['D-001']]) {
    const run = runCommand(w, 'cite', argv);
    assert.strictEqual(run.code, 2, argv.join(' '));
    assert.match(run.err, /^forgectl cite: usage: /);
  }
  assert.ok(!fs.existsSync(path.join(w.ctx.feature.dir, 'cites.jsonl')));
  assert.strictEqual(store.events(w.ctx, { type: 'cites.checked' }).length, 0);
});

test('cite: no decisions document is a refusal with the next step', () => {
  const w = world();
  fs.rmSync(path.join(w.repo.top, 'docs', 'fin-1234-invoice-export', 'decisions.md'));
  const run = runCommand(w, 'cite', []);
  assert.strictEqual(run.code, 1);
  assert.strictEqual(run.err, 'docs/fin-1234-invoice-export/decisions.md does not exist. Create it from templates/decisions.md (forgectl guide discover).');
  const s = world({ tier: 'S' });
  s.edit('spec', '## Decisions', '## Choices');
  assert.match(runCommand(s, 'cite', []).err, /spec\.md has no "## Decisions" part/);
});

test('cite at tier S reads the decisions inside spec.md', () => {
  const s = world({ tier: 'S', ticket: null });
  const run = runCommand(s, 'cite', []);
  assert.deepStrictEqual([run.code, run.lines], [0, ['cite: OK  1 rules: 1 verified, 0 unverified, 0 conflict']]);
});

test('the real CLI: forgectl cite runs, prints at most 40 lines and names the log for a long list', () => {
  const w = world();
  const ok = forgectl(w, ['cite']);
  assert.strictEqual(ok.code, 0, ok.err);
  assert.strictEqual(ok.lines[0], 'cite: OK  4 rules: 2 verified, 2 unverified, 0 conflict');
  const log = Array.from({ length: 60 }, (_, i) => {
    const id = `D-${String(100 + i).padStart(3, '0')}`;
    return `- ${id} rule decided 2026-12-06 round-4\n  Q: q? A: a.\n  picked: free; basis: none; check: verified; carrier: R-001\n  checked: nonsense ${i}\n`;
  }).join('');
  fs.appendFileSync(path.join(w.repo.top, 'docs', 'fin-1234-invoice-export', 'decisions.md'), log);
  const red = forgectl(w, ['cite']);
  assert.strictEqual(red.code, 1);
  assert.strictEqual(red.lines.length, 40);
  assert.match(red.lines[39], /^\.\.\. \d+ more lines: .+\.log$/);
  assert.strictEqual(forgectl(w, ['cite', 'show']).code, 2);
  assert.ok(forgectl(w, ['help']).out.includes('cite '));
});
