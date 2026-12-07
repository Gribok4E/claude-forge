'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const helper = require('./helpers/store');
const store = require('../scripts/lib/store');
const quick = require('../scripts/lib/quick');
const command = require('../scripts/commands/quick');

helper.isolateGit();

const FILES = { 'src/a.txt': 'one\ntwo\nthree\n', 'src/b.txt': 'b\n', 'README.md': 'readme\n' };

function setup(t, files) {
  const repo = makeRepo({ files: files || FILES });
  t.after(() => repo.cleanup());
  process.env.HOME = path.join(repo.root, 'home');
  process.env.USERPROFILE = process.env.HOME;
  process.env.CLAUDE_CONFIG_DIR = path.join(repo.root, 'claude');
  helper.touchAlive(repo);
  repo.git(['checkout', '-q', '-b', 'quick/work']);
  return repo;
}

function capture() {
  const lines = [];
  return { lines, stream: { write(text) { lines.push(String(text)); return true; } } };
}

function run(repo, argv) {
  const cap = capture();
  const ctx = helper.ctxFor(repo, { stream: cap.stream });
  let code;
  let error = null;
  try {
    code = command.run(ctx, argv);
  } catch (err) {
    error = err;
    code = err.exit;
  }
  ctx.out.finish();
  return { code, error, text: cap.lines.join(''), ctx };
}

function lines(n) {
  return Array.from({ length: n }, (unused, i) => `line ${i}`).join('\n') + '\n';
}

test('the command module has the CLI shape of the contracts file', () => {
  assert.strictEqual(command.name, 'quick');
  assert.deepStrictEqual(command.needs, { feature: false, alive: 'always' });
  assert.match(command.usage, /forgectl quick start/);
  assert.match(command.usage, /forgectl quick check/);
  assert.deepStrictEqual(quick.LIMIT, { files: 5, lines: 150 });
});

test('start writes a registry record of kind quick that is never armed', (t) => {
  const repo = setup(t);
  const r = run(repo, ['start']);
  assert.strictEqual(r.code, 0, r.error && r.error.message);
  assert.match(r.text, /^quick: \d{8}-quick-\d{6} started \(round 1\), start commit [0-9a-f]{7}\. Limits: 5 files, 150 changed lines\./);
  const ctx = helper.ctxFor(repo);
  assert.strictEqual(ctx.feature.control.kind, 'quick');
  assert.strictEqual(ctx.feature.control.state, 'quick');
  assert.strictEqual(ctx.lookup.armed, false);
  assert.strictEqual(ctx.state().phase, 'quick');
  const listed = store.listFeatures(ctx.repo);
  assert.strictEqual(listed.length, 1);
  assert.strictEqual(listed[0].kind, 'quick');
  assert.strictEqual(ctx.feature.control.base.sha, repo.git('rev-parse HEAD'));
});

test('start takes the text of the draft as the idea and never from the command line', (t) => {
  const repo = setup(t);
  const first = helper.ctxFor(repo);
  require('../scripts/lib/drafts').save(first.personal, first.sessionId, { skill: 'quick', text: 'rename  Total\nto Sum', cwd: repo.top });
  assert.strictEqual(run(repo, ['start']).code, 0);
  assert.strictEqual(helper.ctxFor(repo).feature.control.idea, 'rename Total to Sum');
  const extra = run(repo, ['start', 'some text']);
  assert.strictEqual(extra.code, 2);
});

test('start is refused on a branch with a feature, and check too', (t) => {
  const repo = setup(t);
  helper.armFixture(repo, { feature: 'feat', tier: 'S' });
  const r = run(repo, ['start']);
  assert.strictEqual(r.code, 1);
  assert.match(r.error.message, /this branch has the feature feat\. A quick change is not allowed here/);
  const c = run(repo, ['check']);
  assert.strictEqual(c.code, 1);
  assert.strictEqual(store.listFeatures(helper.ctxFor(repo).repo).length, 1);
});

test('start is refused on a protected branch; the record keeps no base ref, so a commit on the quick branch passes the commit rule', (t) => {
  const repo = setup(t);
  repo.git(['checkout', '-q', 'main']);
  const r = run(repo, ['start']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.error.message, 'quick: main is a protected branch. A commit there is refused. Switch to a branch first: git switch -c quick/<slug>');
  assert.strictEqual(store.listFeatures(helper.ctxFor(repo).repo).length, 0);
  repo.git(['checkout', '-q', 'quick/work']);
  assert.strictEqual(run(repo, ['start']).code, 0);
  const ctx = helper.ctxFor(repo);
  assert.strictEqual(ctx.feature.control.base.ref, null);
  const gitrules = require('../scripts/lib/gitrules');
  assert.strictEqual(gitrules.checkCommitCommand('git commit -m msg', { branch: ctx.branch, base: ctx.feature.control.base }), null);
});

test('start is refused without a commit and on a detached HEAD', (t) => {
  const empty = setup(t, {});
  assert.strictEqual(run(empty, ['start']).code, 1);
  const repo = setup(t);
  repo.git(['checkout', '-q', '--detach']);
  const r = run(repo, ['start']);
  assert.strictEqual(r.code, 3);
  assert.match(r.error.message, /detached HEAD/);
});

test('check without a quick record exits 3 and unknown sub-commands exit 2', (t) => {
  const repo = setup(t);
  const r = run(repo, ['check']);
  assert.strictEqual(r.code, 3);
  assert.match(r.error.message, /\/forge:quick <text>/);
  assert.strictEqual(run(repo, []).code, 2);
  assert.strictEqual(run(repo, ['stop']).code, 2);
  assert.strictEqual(run(repo, ['check', '--force']).code, 2);
});

test('check counts committed, uncommitted and new files and appends quick.checked', (t) => {
  const repo = setup(t);
  run(repo, ['start']);
  repo.write('src/a.txt', 'one\nTWO\nthree\nfour\n');
  repo.write('src/new.txt', 'x\ny\n');
  const r = run(repo, ['check']);
  assert.strictEqual(r.code, 0, r.error && r.error.message);
  assert.match(r.text, /quick: ok - 2 files, 5 changed lines \(limit 5 files, 150 changed lines\)\./);
  assert.match(r.text, /2 files are not committed/);
  const event = store.lastEvent(helper.ctxFor(repo), 'quick.checked');
  assert.strictEqual(event.data.ok, true);
  assert.strictEqual(event.data.files, 2);
  assert.strictEqual(event.data.lines, 5);
  assert.deepStrictEqual(event.data.limit, { files: 5, lines: 150 });
  assert.ok('tree' in event.data);
  repo.commit('change');
  const done = run(repo, ['check']);
  assert.strictEqual(done.code, 0);
  assert.match(done.text, /quick: ok - 2 files, 5 changed lines/);
  assert.match(done.text, /Review range: [0-9a-f]{12}\.\.HEAD/);
});

test('check stops above 5 files', (t) => {
  const repo = setup(t);
  run(repo, ['start']);
  for (let i = 0; i < 6; i += 1) repo.write(`src/n${i}.txt`, 'x\n');
  const r = run(repo, ['check']);
  assert.strictEqual(r.code, 1);
  assert.match(r.text, /quick: STOP - 6 files are changed, the limit is 5\./);
  assert.match(r.text, /\/forge:start <idea>/);
  const event = store.lastEvent(helper.ctxFor(repo), 'quick.checked');
  assert.strictEqual(event.data.ok, false);
  assert.deepStrictEqual(event.data.stops, ['files']);
});

test('check stops above 150 changed lines, in a new file or in a commit', (t) => {
  const repo = setup(t);
  run(repo, ['start']);
  repo.write('src/big.txt', lines(151));
  const r = run(repo, ['check']);
  assert.strictEqual(r.code, 1);
  assert.match(r.text, /151 lines are changed, the limit is 150/);
  repo.commit('big');
  assert.strictEqual(run(repo, ['check']).code, 1);
  const edge = setup(t);
  run(edge, ['start']);
  edge.write('src/big.txt', lines(150).replace(/\n/g, '\r\n'));
  assert.strictEqual(run(edge, ['check']).code, 0);
});

test('check stops at a manifest, a migration and a contract file', (t) => {
  const cases = [
    ['package.json', 'manifest'], ['src/App/App.csproj', 'manifest'],
    ['db/Migrations/001_init.cs', 'migration'], ['db/change.sql', 'migration'],
    ['api/openapi.yaml', 'contract'], ['proto/order.proto', 'contract'],
  ];
  for (const [file, kind] of cases) {
    const repo = setup(t);
    run(repo, ['start']);
    repo.write(file, 'x\n');
    const r = run(repo, ['check']);
    assert.strictEqual(r.code, 1, file);
    assert.ok(r.text.includes(`a ${kind} file is changed: ${file}`), `${file}: ${r.text}`);
    assert.deepStrictEqual(store.lastEvent(helper.ctxFor(repo), 'quick.checked').data.stops, [kind]);
  }
});

test('a rename away from a protected path is still a stop', (t) => {
  const repo = setup(t, Object.assign({ 'db/change.sql': lines(20) }, FILES));
  run(repo, ['start']);
  repo.git(['mv', 'db/change.sql', 'db/change.txt']);
  const r = run(repo, ['check']);
  assert.strictEqual(r.code, 1);
  assert.match(r.text, /a migration file is changed/);
});

test('files that were changed before the start are not counted', (t) => {
  const repo = setup(t);
  repo.write('package.json', '{}\n');
  repo.write('src/b.txt', lines(300));
  const s = run(repo, ['start']);
  assert.match(s.text, /not counted: 2 files were changed before the start/);
  repo.write('src/a.txt', 'one\n');
  const r = run(repo, ['check']);
  assert.strictEqual(r.code, 0, r.text);
  assert.match(r.text, /quick: ok - 1 files, 2 changed lines/);
  assert.match(r.text, /not counted: 2 files/);
});

test('a path with a space and a binary file are counted as files', (t) => {
  const repo = setup(t);
  run(repo, ['start']);
  repo.write('src/my file.txt', 'a\nb\n');
  fs.writeFileSync(path.join(repo.top, 'src', 'pic.bin'), Buffer.from([0, 1, 2, 0, 255]));
  const r = run(repo, ['check']);
  assert.strictEqual(r.code, 0);
  assert.match(r.text, /quick: ok - 2 files, 2 changed lines/);
});

test('a second start keeps the open round until the change is checked and committed', (t) => {
  const repo = setup(t);
  const first = run(repo, ['start']);
  const name = /quick: (\S+) started/.exec(first.text)[1];
  repo.write('src/a.txt', 'changed\n');
  const again = run(repo, ['start']);
  assert.strictEqual(again.code, 0);
  assert.ok(again.text.includes(`quick: ${name} is open (round 1)`), again.text);
  repo.commit('change');
  assert.ok(run(repo, ['start']).text.includes('is open (round 1)'));
  assert.strictEqual(run(repo, ['check']).code, 0);
  const next = run(repo, ['start']);
  assert.ok(next.text.includes(`quick: ${name} started (round 2)`), next.text);
  const ctx = helper.ctxFor(repo);
  assert.deepStrictEqual(quick.roundOf(ctx.feature.control), { n: 2, base: repo.git('rev-parse HEAD'), dirty: [] });
  assert.strictEqual(store.listFeatures(ctx.repo).length, 1);
  const zero = run(repo, ['check']);
  assert.match(zero.text, /quick: ok - 0 files, 0 changed lines/);
  assert.match(zero.text, /Nothing is changed yet/);
  assert.strictEqual(store.lastEvent(ctx, 'quick.checked').data.round, 2);
  assert.ok(run(repo, ['start']).text.includes('is open (round 2)'));
});

test('a round over the limit stays open and the next round counts only its own change', (t) => {
  const repo = setup(t);
  run(repo, ['start']);
  repo.write('src/big.txt', lines(200));
  repo.commit('big');
  assert.strictEqual(run(repo, ['check']).code, 1);
  assert.ok(run(repo, ['start']).text.includes('is open (round 1)'));
  repo.git(['rm', '-q', 'src/big.txt']);
  repo.commit('undo');
  assert.strictEqual(run(repo, ['check']).code, 0);
  assert.ok(run(repo, ['start']).text.includes('started (round 2)'));
});

test('a start commit that is gone gives exit 1 at check and a new round at start', (t) => {
  const repo = setup(t);
  run(repo, ['start']);
  const ctx = helper.ctxFor(repo);
  store.append(ctx, 'feature.updated', { extra: { quick: { n: 1, base: '0'.repeat(40), dirty: [] } } });
  const r = run(repo, ['check']);
  assert.strictEqual(r.code, 1);
  assert.match(r.error.message, /Run: forgectl quick start/);
  assert.ok(run(repo, ['start']).text.includes('started (round 2)'));
  assert.strictEqual(run(repo, ['check']).code, 0);
});

test('judge and classify are pure', () => {
  const rules = { manifest: ['**/package.json'], migration: ['**/*.sql'], contract: ['**/*.proto'] };
  assert.strictEqual(quick.classify(rules, 'a\\b\\package.json'), 'manifest');
  assert.strictEqual(quick.classify(rules, 'x/y.sql'), 'migration');
  assert.strictEqual(quick.classify(rules, 'x/y.proto'), 'contract');
  assert.strictEqual(quick.classify({}, 'go.mod'), 'manifest');
  assert.strictEqual(quick.classify(rules, 'src/a.cs'), null);
  const v = quick.judge({ files: 6, lines: 151, protectedFiles: [{ path: 'a.sql', kind: 'migration' }] });
  assert.deepStrictEqual(v.stops, ['files', 'lines', 'migration']);
  assert.strictEqual(v.ok, false);
  assert.strictEqual(quick.judge({ files: 5, lines: 150, protectedFiles: [] }).ok, true);
});

test('the guide names the limits, the two commands and follows the guide rules', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'guides', 'quick.md'), 'utf8').replace(/\r\n/g, '\n');
  const rows = text.replace(/\n$/, '').split('\n');
  assert.ok(rows.length <= 150);
  assert.ok(rows[0].startsWith('Used by: '));
  assert.ok(rows[1].startsWith('Reads: '));
  assert.strictEqual(rows[2], 'Exit: forgectl quick check');
  for (const part of ['forgectl quick start', 'forgectl quick check', '5 changed files', '150 changed lines', 'forge:reviewer', '/forge:start', '`git switch -c quick/<slug>`']) {
    assert.ok(text.includes(part), part);
  }
  for (const span of text.match(/`forgectl quick [^`]+`/g) || []) assert.ok(command.usage.includes(span.slice(1, -1)), span);
});

test('step 7 of the guide: the real reviewer brief is made for the review range of a quick record', async (t) => {
  const repo = setup(t);
  run(repo, ['start']);
  const start = repo.git(['rev-parse', 'HEAD']);
  repo.write('src/a.txt', 'one\ntwo\n3\n');
  repo.commit('fix: a');
  const checked = run(repo, ['check']);
  assert.strictEqual(checked.code, 0);
  const range = /Review range: (\S+)\.\.HEAD/.exec(checked.text);
  assert.ok(range && start.startsWith(range[1]), checked.text);
  const guide = fs.readFileSync(path.join(__dirname, '..', 'guides', 'quick.md'), 'utf8');
  assert.ok(guide.includes('`forgectl brief reviewer --range <start>..HEAD`'));
  const cap = capture();
  const ctx = helper.ctxFor(repo, { stream: cap.stream, command: 'brief' });
  assert.strictEqual(ctx.feature.control.kind, 'quick');
  assert.strictEqual(await require('../scripts/commands/brief').run(ctx, ['reviewer', '--range', `${range[1]}..HEAD`]), 0);
  ctx.out.finish();
  const out = cap.lines.join('');
  assert.match(out, /^agent: forge:reviewer$/m);
  const file = /^brief: (.+)$/m.exec(out)[1];
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /git diff [0-9a-f]+\.\.[0-9a-f]+ -- \./);
  assert.ok(text.includes('- src/a.txt (+1 -1)'), text);
  assert.ok(text.includes('this record has no forge documents'));
});

test('check runs the diff check of the work tree: a conflict marker is red and nothing is recorded by the diff check', (t) => {
  const repo = setup(t);
  run(repo, ['start']);
  repo.write('src/a.txt', 'one\ntwo\nthree\nfour\n');
  const clean = quick.check(helper.ctxFor(repo));
  assert.deepStrictEqual([clean.ok, clean.diff.ran, clean.diff.ok, clean.diff.red], [true, true, true, []]);
  repo.write('src/a.txt', 'one\n<<<<<<< HEAD\ntwo\n=======\n2\n>>>>>>> other\nthree\n');
  const r = run(repo, ['check']);
  assert.strictEqual(r.code, 1);
  assert.match(r.text, /^quick: RED - the diff check found \d+ problems?: .*conflict-marker in src\/a\.txt:2/);
  assert.match(r.text, /Fix it, then run the check again: forgectl quick check/);
  assert.doesNotMatch(r.text, /This is not a quick change/);
  const data = store.lastEvent(r.ctx, 'quick.checked').data;
  assert.deepStrictEqual([data.ok, data.stops, data.files], [false, ['diffcheck'], 1]);
  assert.strictEqual(store.lastEvent(r.ctx, 'diffcheck.run'), null);
});

test('check with a stubbed diff check: red items, a size stop that wins, a missing module and a check that throws', (t) => {
  const repo = setup(t);
  run(repo, ['start']);
  repo.write('src/a.txt', 'one\ntwo\n');
  const calls = [];
  const red = { run(ctx, options) { calls.push(options); return { ok: false, red: [{ kind: 'secret', rule: 'aws-key', file: 'src/a.txt', line: 2 }, { kind: 'commit-message', rule: 'conventional', commit: '0123456789' }] }; } };
  const first = quick.check(helper.ctxFor(repo), { diffcheck: red });
  assert.deepStrictEqual(calls, [{ scope: 'worktree', record: false }]);
  assert.deepStrictEqual([first.ok, first.sizeOk, first.stops], [false, true, ['diffcheck']]);
  assert.deepStrictEqual(first.diff.red, ['secret aws-key in src/a.txt:2', 'commit-message conventional in commit 0123456']);
  const none = quick.check(helper.ctxFor(repo), { diffcheck: null });
  assert.deepStrictEqual([none.ok, none.diff], [true, { ran: false, ok: true, red: [] }]);
  const broken = quick.check(helper.ctxFor(repo), { diffcheck: { run() { throw new Error('diffcheck: git\nfailed'); } } });
  assert.deepStrictEqual([broken.ok, broken.diff.ran, broken.diff.error], [true, false, 'diffcheck: git failed']);
  repo.write('big.txt', lines(151));
  const both = quick.check(helper.ctxFor(repo), { diffcheck: red });
  assert.deepStrictEqual([both.ok, both.sizeOk, both.stops], [false, false, ['lines', 'diffcheck']]);
});
