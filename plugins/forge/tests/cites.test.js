'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isolateGit } = require('./helpers/store');
const cites = require('../scripts/lib/cites');
const specdoc = require('../scripts/lib/specdoc');
const sabotage = require('./fixtures/03-intake-discover-spec/sabotage');
const { makeWorld } = require('./fixtures/03-intake-discover-spec/world');

isolateGit();

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge cites test ')));
const worlds = [];
test.after(() => {
  worlds.forEach((world) => world.repo.cleanup());
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function world(options) {
  const made = makeWorld(options);
  worlds.push(made);
  return made;
}

const CODE = 'src/Reports/ReportBuilder.cs';
const ALL = ['domain', 'code', 'ticket'];
const rule = (checked, resolved) => ({ id: 'D-010', kind: 'rule', state: 'decided', f: {}, checked: checked || null, resolved: resolved || null });

/** [name, item, required sources, snapshots, state, reason pattern]. The six branches of computeCheck and their edges. */
const STATES = [
  ['not a rule decision', Object.assign(rule('code a.cs:1 conflicts'), { kind: 'scope' }), ALL, [], 'n/a', /not a rule/],
  ['open conflict', rule('domain none (x); code a.cs:1 conflicts; ticket K-1 description 2026-12-01 agrees'), ALL, [], 'conflict', /code a\.cs:1 says something else/],
  ['resolved conflict', rule('domain none (x); code a.cs:1 conflicts; ticket K-1 description 2026-12-01 agrees', 'user 2026-12-05 (over: code a.cs:1)'), ALL, [], 'verified', /every source/],
  ['a resolved line that names another cite', rule('domain none (x); code a.cs:1 conflicts', 'user 2026-12-05 (over: code a.cs:2)'), ['domain', 'code'], [], 'conflict', /a\.cs:1/],
  ['stale snapshot', rule('domain none (x); code a.cs:1 agrees'), ['domain', 'code'], [{ source: 'code', ref: 'a.cs:1', state: 'stale' }], 'unverified', /stale cite a\.cs:1/],
  ['unavailable source', rule('domain none (x); code a.cs:1 agrees; external:billing-db unavailable (outside-repo)'), ['domain', 'code', 'external:billing-db'], [], 'unverified', /external:billing-db unavailable \(outside-repo\)/],
  ['missing entry of a required source', rule('domain none (x); ticket K-1 description 2026-12-01 agrees'), ALL, [], 'unverified', /no checked entry for code/],
  ['no checked line at all', rule(null), ALL, [], 'unverified', /no checked entry for domain, code, ticket/],
  ['user is the only source', rule('domain none (voided)'), ['domain'], [], 'unverified', /user is the only source/],
  ['domain agrees in a new product', rule('domain BR-014 agrees'), ['domain'], [], 'verified', /every source/],
  ['all read, one agrees', rule('domain none (x); code a.cs:1 agrees; ticket K-1 description 2026-12-01 agrees'), ALL, [], 'verified', /every source/],
  ['all read, nothing found', rule('domain none (x); code none (y); ticket none (z)'), ALL, [], 'verified', /every source/],
  ['a cite that the script refused does not count', rule('domain none (x); code a.cs:1 agrees'), ['domain', 'code'], [{ source: 'code', ref: 'a.cs:1', state: 'bad' }], 'unverified', /no checked entry for code/],
];

function stateFails(lib) {
  return STATES.some(([, item, required, snaps, state, reason]) => {
    const got = lib.computeCheck(item, required, snaps);
    return got.state !== state || !reason.test(got.reason);
  });
}

test('parseChecked: every entry form of the grammar', () => {
  const line = 'checked: code src/My Api/Report Builder.cs:12 agrees; domain BR-014 conflicts; ticket FIN-1234 description 2026-12-01 agrees; page 4711 v3 agrees; '
    + 'code none (voided, storno); external:billing-db unavailable (outside-repo); pages unavailable (no-tool)';
  assert.deepStrictEqual(cites.parseChecked(line), {
    entries: [
      { source: 'code', ref: 'src/My Api/Report Builder.cs:12', says: 'agrees', detail: null },
      { source: 'domain', ref: 'BR-014', says: 'conflicts', detail: null },
      { source: 'ticket', ref: 'FIN-1234 description 2026-12-01', says: 'agrees', detail: null },
      { source: 'pages', ref: '4711 v3', says: 'agrees', detail: null },
      { source: 'code', ref: null, says: 'none', detail: 'voided, storno' },
      { source: 'external:billing-db', ref: null, says: 'unavailable', detail: 'outside-repo' },
      { source: 'pages', ref: null, says: 'unavailable', detail: 'no-tool' },
    ],
    bad: [],
  });
  assert.deepStrictEqual(cites.parseChecked('code src\\Api\\a.cs:7 agrees').entries[0].ref, 'src/Api/a.cs:7', 'paths are kept with /');
  const bad = cites.parseChecked('code a.cs agrees; domain BR-14 agrees; ticket FIN-1 agrees; wiki none (x); code unavailable (lazy); code a.cs:3 maybe');
  assert.deepStrictEqual([bad.entries.length, bad.bad.length], [0, 6]);
  assert.deepStrictEqual(cites.parseChecked(''), { entries: [], bad: [] });
});

test('computeCheck: the state table', () => {
  for (const [name, item, required, snaps, state, reason] of STATES) {
    const got = cites.computeCheck(item, required, snaps);
    assert.strictEqual(got.state, state, name);
    assert.match(got.reason, reason, name);
  }
  assert.deepStrictEqual(cites.computeCheck(rule('domain none (x); code a.cs:1 agrees; external:billing-db unavailable (outside-repo)'), ['domain', 'code', 'external:billing-db'], []).notChecked, ['external:billing-db']);
  assert.deepStrictEqual(cites.computeCheck(rule(null), ALL, []).notChecked, ALL);
});

test('syncCites on the sample: states, quotes in cites.jsonl, nothing written twice', () => {
  const w = world();
  const first = cites.syncCites(w.ctx);
  assert.deepStrictEqual(first.computed, { 'D-002': 'verified', 'D-004': 'verified', 'D-005': 'unverified', 'D-006': 'unverified' });
  assert.deepStrictEqual(first.problems, []);
  assert.deepStrictEqual(first.counts, { rules: 4, verified: 2, unverified: 2, conflict: 0, stale: 0 });
  assert.deepStrictEqual(first.notChecked, [{ source: 'domain', count: 2 }, { source: 'code', count: 2 }, { source: 'ticket', count: 2 }]);
  assert.deepStrictEqual(first.modelRead, ['FIN-1234 description 2026-12-01']);
  const file = path.join(w.ctx.feature.dir, 'cites.jsonl');
  const lines = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.strictEqual(lines.length, 5);
  const quote = lines.find((snap) => snap.d === 'D-004' && snap.source === 'code');
  assert.deepStrictEqual(Object.keys(quote), ['d', 'source', 'ref', 'says', 'text', 'textHash', 'commit', 'at', 'state']);
  assert.strictEqual(quote.text, 'vat += Math.Round(line.Net * rate, 2, MidpointRounding.AwayFromZero);');
  assert.match(quote.textHash, /^sha256:[0-9a-f]{64}$/);
  assert.match(quote.commit, /^[0-9a-f]{40}$/);
  assert.deepStrictEqual(lines.find((snap) => snap.source === 'ticket' && snap.d === 'D-002').checkable, false);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(w.repo.root), 'no absolute path in the file');
  cites.syncCites(w.ctx);
  assert.strictEqual(fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).length, 5, 'a second run adds no line');
  assert.strictEqual(cites.readSnapshots(w.ctx).length, 5);
});

test('computeAll writes nothing and gives the same states', () => {
  const w = world();
  const result = cites.computeAll(w.ctx, specdoc.loadDocs(w.ctx));
  assert.deepStrictEqual(result.computed, { 'D-002': 'verified', 'D-004': 'verified', 'D-005': 'unverified', 'D-006': 'unverified' });
  assert.ok(!fs.existsSync(path.join(w.ctx.feature.dir, 'cites.jsonl')));
});

test('C01 and C02: an invented line, a missing file, a path outside the repo, a binary file', () => {
  const cases = [
    [`code ${CODE}:99 agrees`, 'C01', /empty line or a line with fewer than 3 visible characters/],
    [`code ${CODE}:7 agrees`, 'C01', /fewer than 3/],
    ['code src/Reports/Missing.cs:3 agrees', 'C02', /does not exist/],
    ['code ../outside.cs:1 agrees', 'C02', /outside the repository/],
    ['code src/Reports:1 agrees', 'C02', /not a file/],
    ['code bin/app.dll:1 agrees', 'C02', /not a text file/],
  ];
  for (const [entry, code, text] of cases) {
    const w = world({ files: { 'bin/app.dll': Buffer.from([77, 90, 0, 1, 2, 0, 10, 65, 66, 67]) } });
    w.edit('decisions', `code ${CODE}:5 agrees`, entry);
    const result = cites.syncCites(w.ctx);
    const found = result.problems.filter((item) => item.code === code);
    assert.strictEqual(found.length, 1, entry);
    assert.match(found[0].msg, text, entry);
    assert.strictEqual(result.computed['D-004'], 'unverified', entry + ': a refused cite proves nothing');
    assert.ok(result.problems.some((item) => item.code === 'C03' && item.id === 'D-004'), entry + ': the text "verified" is now wrong');
  }
});

test('a moved line within 20 lines stays green; a deleted line is stale (L26) until it is cited again', () => {
  const w = world();
  cites.syncCites(w.ctx);
  const code = w.repo.read(CODE);
  w.repo.write(CODE, '// one\n// two\n// three\n' + code);
  const moved = cites.syncCites(w.ctx);
  assert.deepStrictEqual(moved.problems, []);
  assert.deepStrictEqual(moved.notes, [`D-002 moved: update decisions.md to ${CODE}:6`, `D-004 moved: update decisions.md to ${CODE}:8`]);
  assert.strictEqual(moved.computed['D-004'], 'verified');
  w.edit('decisions', `code ${CODE}:5 agrees`, `code ${CODE}:8 agrees`);
  assert.deepStrictEqual(cites.syncCites(w.ctx).notes, [`D-002 moved: update decisions.md to ${CODE}:6`]);
  w.repo.write(CODE, w.repo.read(CODE).replace('MidpointRounding.AwayFromZero', 'MidpointRounding.ToEven'));
  const stale = cites.syncCites(w.ctx);
  assert.deepStrictEqual(stale.problems.map((item) => [item.code, item.id]), [['L26', 'D-004'], ['C03', 'D-004']]);
  assert.match(stale.problems[0].msg, /is stale \(the quoted line is gone\)/);
  assert.match(stale.problems[1].msg, /not proven yet\. Repair the stale cite .+ first, then run forgectl cite again: the state changes\.$/);
  assert.strictEqual(stale.computed['D-004'], 'unverified');
  assert.strictEqual(stale.counts.stale, 1);
  assert.strictEqual(cites.computeAll(w.ctx).computed['D-004'], 'unverified', 'the read-only path sees the stale state too');
  const renewed = cites.syncCites(w.ctx, null, { renew: ['D-004'] });
  assert.deepStrictEqual([renewed.problems, renewed.computed['D-004']], [[], 'verified']);
  assert.match(cites.readSnapshots(w.ctx).find((snap) => snap.d === 'D-004' && snap.ref === `${CODE}:8`).text, /ToEven/);
});

test('a line that moved more than 20 lines away is stale', () => {
  const w = world();
  cites.syncCites(w.ctx);
  w.repo.write(CODE, Array.from({ length: 21 }, (_, i) => `// filler ${i}`).join('\n') + '\n' + w.repo.read(CODE));
  assert.deepStrictEqual(cites.syncCites(w.ctx).problems.filter((item) => item.code === 'L26').map((item) => item.id), ['D-002', 'D-004']);
});

test('C03, C04, C05 and an open conflict', () => {
  const w = world();
  w.edit('decisions', 'basis: none; check: unverified; carrier: R-004, BR-017', 'basis: none; check: verified; carrier: R-004, BR-017');
  w.edit('decisions', 'domain BR-015 agrees', 'domain BR-099 agrees; somewhere says yes');
  w.edit('decisions', '  resolved: user 2026-12-05 (over: code src/Reports/ReportBuilder.cs:3)\n', '');
  const result = cites.syncCites(w.ctx);
  assert.deepStrictEqual(result.problems.map((item) => [item.code, item.id]), [['C03', 'D-002'], ['C05', 'D-004'], ['C04', 'D-004'], ['C03', 'D-004'], ['C03', 'D-005']]);
  assert.match(result.problems[4].msg, /^D-005: decisions\.md says "check: verified", not proven yet\. Add a readable "checked:" entry for domain, code, ticket, then write "check: verified"\. Else write "check: unverified"\.$/);
  assert.strictEqual(result.problems[1].msg, 'D-004: the checked entry "somewhere says yes" cannot be read. Start with the source: domain, code, ticket, page or external:<name>');
  assert.deepStrictEqual([result.computed['D-002'], result.reasons['D-002']], ['conflict', `code ${CODE}:3 says something else`]);
  assert.strictEqual(result.counts.conflict, 1);
});

test('required sources: the record list wins; the default comes from the repo type and the ticket', () => {
  assert.deepStrictEqual(cites.requiredSources(world().ctx), ['domain', 'code', 'ticket']);
  assert.deepStrictEqual(cites.requiredSources(world({ ticket: null }).ctx), ['domain', 'code']);
  assert.deepStrictEqual(cites.requiredSources(world({ ticket: null, repoType: 'new' }).ctx), ['domain']);
  const w = world({ sources: ['domain', 'code', 'ticket', 'external:billing-db'] });
  assert.deepStrictEqual(cites.requiredSources(w.ctx), ['domain', 'code', 'ticket', 'external:billing-db']);
  const result = cites.syncCites(w.ctx);
  assert.strictEqual(result.computed['D-004'], 'unverified', 'a new required source has no entry yet');
  assert.ok(result.notChecked.some((item) => item.source === 'external:billing-db' && item.count === 4));
});

test('a new product: the best state is "user is the only source"', () => {
  const w = world({ tier: 'S', repoType: 'new', ticket: null });
  w.edit('spec', '  checked: domain BR-015 agrees; code src/Reports/ReportBuilder.cs:5 agrees\n', '  checked: domain none (vat, rounding)\n');
  const result = cites.syncCites(w.ctx);
  assert.deepStrictEqual([result.computed['D-001'], result.reasons['D-001']], ['unverified', 'user is the only source']);
});

test('tier S: C03 names the part "Decisions" of spec.md', () => {
  const w = world({ tier: 'S', ticket: null });
  w.edit('spec', 'check: verified; carrier: R-001', 'check: unverified; carrier: R-001');
  const c03 = cites.syncCites(w.ctx).problems.find((item) => item.code === 'C03');
  assert.match(c03.msg, /^D-001: the part "Decisions" of spec\.md says "check: unverified"/);
});

test('sabotage: every broken copy of cites.js is caught', () => {
  const libDir = sabotage.copyLib(path.join(root, 'copy'));
  const w = world();
  const fails = (dir) => {
    const lib = require(path.join(dir, 'cites.js'));
    if (stateFails(lib)) return true;
    const one = world();
    one.edit('decisions', 'basis: none; check: unverified; carrier: R-004, BR-017', 'basis: none; check: verified; carrier: R-004, BR-017');
    one.edit('decisions', `code ${CODE}:5 agrees`, `code ${CODE}:99 agrees`);
    const codes = lib.computeAll(one.ctx, specdoc.loadDocs(one.ctx)).problems.map((item) => `${item.code} ${item.id}`);
    return !(codes.includes('C03 D-005') && codes.includes('C01 D-004'));
  };
  assert.strictEqual(fails(libDir), false, 'the clean copy passes');
  assert.ok(w.ctx.feature);
  for (const variant of sabotage.CITES) assert.ok(sabotage.caught(libDir, variant, fails), 'not caught: ' + variant[1]);
});

test('C05 shows the form that can be read, for each source', () => {
  const w = world();
  w.edit('decisions', 'domain BR-015 agrees', 'code src/Reports/ReportBuilder.cs:5 differs; domain BR-015 says yes; ticket FIN-1 agrees; page 12 agrees; external:billing-db agrees; code unavailable (lazy)');
  const said = cites.syncCites(w.ctx).problems.filter((item) => item.code === 'C05').map((item) => item.msg.replace(/^.* cannot be read\. /, ''));
  assert.deepStrictEqual(said, [
    'Allowed: code <path>:<line> agrees (or conflicts); code none (<words searched>); code unavailable (no-access)',
    'Allowed: domain BR-nnn agrees (or conflicts); domain none (<words searched>); domain unavailable (no-access)',
    'Allowed: ticket <key> <part> <YYYY-MM-DD> agrees (or conflicts); ticket none (<words searched>); ticket unavailable (no-access)',
    'Allowed: page <id> v<n> agrees (or conflicts); page none (<words searched>); page unavailable (no-access)',
    'Allowed: external:billing-db none (<words searched>); external:billing-db unavailable (no-access)',
    'Allowed: code <path>:<line> agrees (or conflicts); code none (<words searched>); code unavailable (no-tool|no-key|no-access|attachment|outside-repo)',
  ]);
  for (const form of ['code src/a.js:3 agrees', 'code none (x)', 'domain BR-001 conflicts', 'ticket FIN-1 description 2026-12-01 agrees', 'page 12 v3 agrees', 'external:billing-db none (x)', 'external:billing-db unavailable (no-access)']) {
    assert.deepStrictEqual(cites.parseChecked(form).bad, [], form);
  }
});

test('C03 and L22 name the last state at once: no "unverified" first and "verified" after the entry is added', () => {
  const speclint = require('../scripts/lib/speclint');
  const w = world({ tier: 'S', ticket: null });
  w.edit('spec', 'check: verified; carrier: R-001', 'check: n/a; carrier: R-001');
  w.edit('spec', 'checked: domain BR-015 agrees; code', 'checked: code');
  const way = 'the part "Decisions" of spec.md says "check: n/a", not proven yet. Add a readable "checked:" entry for domain, then write "check: verified". Else write "check: unverified".';
  const docs = specdoc.loadDocs(w.ctx);
  const first = cites.computeAll(w.ctx, docs);
  assert.strictEqual(first.computed['D-001'], 'unverified', 'the state itself is not better');
  assert.ok(first.problems.some((item) => item.code === 'C03' && item.msg === 'D-001: ' + way), JSON.stringify(first.problems));
  const lint = (found, text) => speclint.lintDecisions({ docs: text, tier: 'S', computed: found.computed, hints: found.hints }).problems.filter((item) => item.code === 'L22').map((item) => item.msg);
  assert.deepStrictEqual(lint(first, docs), [`D-001: ${way.replace('"check: n/a"', '"n/a"')}`]);
  w.edit('spec', 'check: n/a; carrier: R-001', 'check: verified; carrier: R-001');
  const early = specdoc.loadDocs(w.ctx);
  assert.strictEqual(lint(cites.computeAll(w.ctx, early), early).length, 1, '"verified" without the entry is still red');
  w.edit('spec', 'checked: code', 'checked: domain BR-015 agrees; code');
  const done = specdoc.loadDocs(w.ctx);
  assert.deepStrictEqual([lint(cites.computeAll(w.ctx, done), done), cites.computeAll(w.ctx, done).problems], [[], []]);
});
