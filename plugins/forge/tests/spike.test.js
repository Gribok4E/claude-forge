'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, ctxFor, envFor, isolateGit, touchAlive } = require('./helpers/store');
const created = require('../scripts/lib/created');
const store = require('../scripts/lib/store');
const spike = require('../scripts/commands/spike');

isolateGit();
const CLI = path.join(__dirname, '..', 'scripts', 'cli.js');
const USAGE_START = 'spike: usage: forgectl spike start <name> --question "<text>"';
const USAGE_END = 'spike: usage: forgectl spike end <name> --result "<text>" [--keep-note D-nnn]';

function setup(t, options) {
  const opts = Object.assign({ arm: true, tier: 'M', feature: 'billing-export' }, options);
  const repo = makeRepo({ files: { 'a.txt': 'a\n' } });
  const lines = [];
  const stream = { write(text) { lines.push(...String(text).split(/\r?\n/).filter(Boolean)); return true; } };
  const env = envFor(repo, { HOME: path.join(repo.root, 'home'), USERPROFILE: path.join(repo.root, 'home') });
  const how = { env, stream, origin: 'cli', command: 'spike' };
  const ctx = opts.arm ? armFixture(repo, { tier: opts.tier, feature: opts.feature, kind: opts.kind || 'feature', ctx: how }) : ctxFor(repo, how);
  t.after(() => {
    fs.rmSync(ctx.tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    repo.cleanup();
  });
  return { repo, ctx, env, lines };
}

async function exitOf(ctx, argv) {
  try {
    return { code: await spike.run(ctx, argv), message: null };
  } catch (err) {
    if (!Number.isInteger(err.exit)) throw err;
    return { code: err.exit, message: err.message };
  }
}

function folder(ctx, name) {
  return path.join(ctx.tempRoot, 'spikes', `${ctx.feature.name}-${name}`);
}

function spikesOf(ctx) {
  return created.list(ctx, { feature: ctx.feature.name }).filter((entry) => entry.meta.purpose === 'spike');
}

test('spike: the module has the command shape and needs no feature', () => {
  assert.strictEqual(spike.name, 'spike');
  assert.deepStrictEqual(spike.needs, { feature: false });
  assert.ok(spike.summary.length > 10 && spike.usage.startsWith('forgectl spike start'));
});

test('start: creates the folder under the temp root, a created.jsonl entry and a ledger event', async (t) => {
  const { repo, ctx, lines } = setup(t);
  const r = await exitOf(ctx, ['start', 'sse-proxy', '--question', 'Does the proxy keep SSE streams open?']);
  assert.deepStrictEqual(r, { code: 0, message: null });
  const dir = folder(ctx, 'sse-proxy');
  assert.ok(fs.statSync(dir).isDirectory());
  assert.deepStrictEqual(fs.readdirSync(dir), [], 'the folder is empty');
  assert.ok(dir.startsWith(path.join(os.tmpdir(), 'forge-')), 'under the temp root of the OS');
  assert.ok(path.relative(repo.top, dir).startsWith('..'), 'outside the repo');
  const entries = spikesOf(ctx);
  assert.strictEqual(entries.length, 1);
  assert.strictEqual(entries[0].kind, 'dir');
  assert.strictEqual(entries[0].ref, dir);
  assert.strictEqual(entries[0].scope, 'feature');
  assert.strictEqual(entries[0].feature, 'billing-export');
  assert.deepStrictEqual(entries[0].meta, { name: 'sse-proxy', purpose: 'spike' });
  const event = store.lastEvent(ctx, 'spike.started');
  assert.deepStrictEqual(event.data, { name: 'sse-proxy', question: 'Does the proxy keep SSE streams open?', path: '<temp root>/spikes/billing-export-sse-proxy' });
  assert.deepStrictEqual(lines, [
    `spike sse-proxy: ${dir}`,
    'rules: work only in this folder. No installs without the user\'s OK. End with: forgectl spike end sse-proxy --result "<answer>"',
  ]);
});

test('start: the ledger event holds no machine path', async (t) => {
  const { ctx } = setup(t);
  await exitOf(ctx, ['start', 'a', '--question', 'q?']);
  const text = JSON.stringify(store.lastEvent(ctx, 'spike.started').data);
  assert.ok(!text.includes(os.tmpdir()) && !text.includes(os.homedir()));
});

test('start: a bad name or a missing text is a usage error, nothing is created', async (t) => {
  const { ctx } = setup(t);
  const bad = [
    ['start'], ['start', 'Bad_Name', '--question', 'q'], ['start', '-x', '--question', 'q'], ['start', 'a'.repeat(32), '--question', 'q'],
    ['start', 'ok'], ['start', 'ok', '--question'], ['start', 'ok', '--question', '   '], ['start', 'ok', '--result', 'x'],
    ['start', 'ok', '--question', 'q', '--question', 'q2'], ['start', 'ok', 'free text'], ['start', '../x', '--question', 'q'],
  ];
  for (const argv of bad) assert.deepStrictEqual(await exitOf(ctx, argv), { code: 2, message: USAGE_START }, argv.join(' '));
  const long = await exitOf(ctx, ['start', 'ok', '--question', 'q'.repeat(301)]);
  assert.strictEqual(long.code, 2);
  assert.strictEqual(long.message, 'spike: the question has 301 characters, the limit is 300. Put long text into a document.');
  assert.strictEqual((await exitOf(ctx, ['start', 'a'.repeat(31), '--question', 'q'.repeat(300)])).code, 0, '31 and 300 characters are allowed');
  assert.strictEqual(spikesOf(ctx).length, 1);
  assert.strictEqual((await exitOf(ctx, [])).code, 2);
  assert.strictEqual((await exitOf(ctx, ['open', 'x'])).code, 2);
  assert.strictEqual(store.events(ctx, { type: 'spike.started' }).length, 1);
});

test('start: a name that is open is refused with its path', async (t) => {
  const { ctx } = setup(t);
  await exitOf(ctx, ['start', 'ef-bulk', '--question', 'q?']);
  const again = await exitOf(ctx, ['start', 'ef-bulk', '--question', 'q2?']);
  assert.deepStrictEqual(again, { code: 1, message: `spike: "ef-bulk" is already open at ${folder(ctx, 'ef-bulk')}.` });
  assert.strictEqual(spikesOf(ctx).length, 1);
});

test('start: the limit is 1 open spike in tier S and 3 in tier M and L', async (t) => {
  const small = setup(t, { tier: 'S' });
  assert.strictEqual((await exitOf(small.ctx, ['start', 'one', '--question', 'q?'])).code, 0);
  assert.deepStrictEqual(await exitOf(small.ctx, ['start', 'two', '--question', 'q?']), {
    code: 1, message: 'spike: 1 spikes are open (limit 1). End one first: forgectl spike list.',
  });
  assert.ok(!fs.existsSync(folder(small.ctx, 'two')));
  assert.strictEqual((await exitOf(small.ctx, ['end', 'one', '--result', 'done'])).code, 0);
  assert.strictEqual((await exitOf(small.ctx, ['start', 'two', '--question', 'q?'])).code, 0, 'an ended spike frees its place');

  for (const tier of ['M', 'L']) {
    const big = setup(t, { tier });
    for (const name of ['a', 'b', 'c']) assert.strictEqual((await exitOf(big.ctx, ['start', name, '--question', 'q?'])).code, 0, `${tier} ${name}`);
    assert.deepStrictEqual(await exitOf(big.ctx, ['start', 'd', '--question', 'q?']), {
      code: 1, message: 'spike: 3 spikes are open (limit 3). End one first: forgectl spike list.',
    });
  }
});

test('start and end need a feature; quick mode has no spikes; a paused feature is refused', async (t) => {
  const plain = setup(t, { arm: false });
  const none = await exitOf(plain.ctx, ['start', 'a', '--question', 'q?']);
  assert.strictEqual(none.code, 3);
  assert.match(none.message, /^forgectl: no forge feature on branch "main"\. The user starts one with \/forge:start <idea>$/);
  assert.strictEqual((await exitOf(plain.ctx, ['end', 'a', '--result', 'r'])).code, 3);

  const quick = setup(t, { kind: 'quick' });
  assert.deepStrictEqual(await exitOf(quick.ctx, ['start', 'a', '--question', 'q?']), { code: 1, message: 'spike: quick mode has no spikes.' });

  const paused = setup(t);
  store.setState(ctxFor(paused.repo, { env: paused.env }), 'paused');
  paused.ctx.reload();
  const p = await exitOf(paused.ctx, ['start', 'a', '--question', 'q?']);
  assert.strictEqual(p.code, 3);
  assert.match(p.message, /is paused/);
});

test('end: writes the result to the ledger, deletes the folder and closes the created.jsonl entry', async (t) => {
  const { ctx, lines } = setup(t);
  await exitOf(ctx, ['start', 'sse-proxy', '--question', 'q?']);
  const dir = folder(ctx, 'sse-proxy');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'probe.js'), 'x'.repeat(2048));
  lines.length = 0;
  const r = await exitOf(ctx, ['end', 'sse-proxy', '--result', 'Yes, with buffering off.']);
  assert.deepStrictEqual(r, { code: 0, message: null });
  assert.ok(!fs.existsSync(dir));
  assert.ok(!fs.existsSync(path.dirname(dir)), 'the empty spike root is removed, so that forgectl clean finds no leftover');
  assert.deepStrictEqual(spikesOf(ctx), []);
  const closed = created.list(ctx, { live: false }).find((entry) => entry.ref === dir);
  assert.strictEqual(closed.removed, true);
  assert.strictEqual(closed.how, 'spike end');
  const event = store.lastEvent(ctx, 'spike.ended');
  assert.strictEqual(event.data.name, 'sse-proxy');
  assert.strictEqual(event.data.result, 'Yes, with buffering off.');
  assert.ok(event.data.bytesFreed >= 2048);
  assert.deepStrictEqual(Object.keys(event.data), ['name', 'result', 'bytesFreed']);
  assert.deepStrictEqual(lines, ['spike sse-proxy: ended, folder deleted (2 KB freed).']);
  assert.deepStrictEqual(await exitOf(ctx, ['end', 'sse-proxy', '--result', 'again']), {
    code: 1, message: 'spike: "sse-proxy" is not open. Open spikes: forgectl spike list.',
  });
});

test('end: usage errors exit 2 and delete nothing', async (t) => {
  const { ctx } = setup(t);
  await exitOf(ctx, ['start', 'a', '--question', 'q?']);
  const bad = [['end'], ['end', 'a'], ['end', 'a', '--result'], ['end', 'a', '--result', ' '], ['end', 'A', '--result', 'r'],
    ['end', 'a', '--result', 'r', '--keep-note', 'D7'], ['end', 'a', '--result', 'r', '--keep-note'], ['end', 'a', '--question', 'q']];
  for (const argv of bad) assert.deepStrictEqual(await exitOf(ctx, argv), { code: 2, message: USAGE_END }, argv.join(' '));
  assert.strictEqual((await exitOf(ctx, ['end', 'a', '--result', 'r'.repeat(301)])).message, 'spike: the result has 301 characters, the limit is 300. Put long text into a document.');
  assert.ok(fs.existsSync(folder(ctx, 'a')));
  assert.strictEqual(spikesOf(ctx).length, 1);
});

test('end: a folder that the user deleted is closed with 0 bytes', async (t) => {
  const { ctx } = setup(t);
  await exitOf(ctx, ['start', 'a', '--question', 'q?']);
  fs.rmSync(folder(ctx, 'a'), { recursive: true, force: true });
  assert.strictEqual((await exitOf(ctx, ['end', 'a', '--result', 'r'])).code, 0);
  assert.strictEqual(store.lastEvent(ctx, 'spike.ended').data.bytesFreed, 0);
  assert.deepStrictEqual(spikesOf(ctx), []);
});

test('end: deletes only inside the spike root: a symlink is refused and its target stays', async (t) => {
  const { repo, ctx } = setup(t);
  await exitOf(ctx, ['start', 'a', '--question', 'q?']);
  const dir = folder(ctx, 'a');
  const outside = path.join(repo.root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep\n');
  fs.rmSync(dir, { recursive: true, force: true });
  try {
    fs.symlinkSync(outside, dir, 'dir');
  } catch (err) {
    t.skip('this machine cannot make a symlink: ' + err.code);
    return;
  }
  const r = await exitOf(ctx, ['end', 'a', '--result', 'r']);
  assert.deepStrictEqual(r, { code: 1, message: `spike: ${dir} is not a forge spike folder. Nothing was deleted.` });
  assert.strictEqual(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'keep\n');
  assert.ok(fs.lstatSync(dir).isSymbolicLink(), 'the link itself stays too');
  assert.strictEqual(spikesOf(ctx).length, 1);
  assert.strictEqual(store.events(ctx, { type: 'spike.ended' }).length, 0);
});

test('end: a spike root that is a symlink to another place is refused; start refuses it too', async (t) => {
  const { repo, ctx } = setup(t);
  await exitOf(ctx, ['start', 'a', '--question', 'q?']);
  const root = path.join(ctx.tempRoot, 'spikes');
  const outside = path.join(repo.root, 'elsewhere');
  fs.mkdirSync(path.join(outside, `${ctx.feature.name}-a`), { recursive: true });
  fs.writeFileSync(path.join(outside, `${ctx.feature.name}-a`, 'keep.txt'), 'keep\n');
  fs.rmSync(root, { recursive: true, force: true });
  try {
    fs.symlinkSync(outside, root, 'dir');
  } catch (err) {
    t.skip('this machine cannot make a symlink: ' + err.code);
    return;
  }
  const r = await exitOf(ctx, ['end', 'a', '--result', 'r']);
  assert.strictEqual(r.code, 1);
  assert.match(r.message, /is not a forge spike folder\. Nothing was deleted\.$/);
  assert.ok(fs.existsSync(path.join(outside, `${ctx.feature.name}-a`, 'keep.txt')));
  const s = await exitOf(ctx, ['start', 'b', '--question', 'q?']);
  assert.deepStrictEqual(s, { code: 1, message: `spike: ${root} is not a forge spike folder. Nothing was created.` });
  assert.ok(!fs.existsSync(path.join(outside, `${ctx.feature.name}-b`)));
});

test('end --keep-note: the decision row must exist; the event keeps the id', async (t) => {
  const { repo, ctx, lines } = setup(t);
  await exitOf(ctx, ['start', 'a', '--question', 'q?']);
  const missing = await exitOf(ctx, ['end', 'a', '--result', 'r', '--keep-note', 'D-012']);
  assert.deepStrictEqual(missing, { code: 1, message: 'spike: D-012 is not in decisions.md. Write the answer of the spike there first. Nothing was deleted.' });
  assert.ok(fs.existsSync(folder(ctx, 'a')));
  repo.write('docs/billing-export/decisions.md', '# Decisions\r\n\r\n- D-011 [x] decided other\r\n- D-012 [x] decided Use buffering off\r\n  picked: free\r\n');
  lines.length = 0;
  assert.strictEqual((await exitOf(ctx, ['end', 'a', '--result', 'r', '--keep-note', 'D-012'])).code, 0);
  assert.deepStrictEqual(store.lastEvent(ctx, 'spike.ended').data, { name: 'a', result: 'r', bytesFreed: 0, note: 'D-012' });
  assert.deepStrictEqual(lines, ['spike a: ended, folder deleted (0 B freed). Note: D-012.']);
});

test('list: open spikes with age, size and path; without a feature every spike of the repo', async (t) => {
  const { repo, ctx, env, lines } = setup(t);
  assert.strictEqual((await exitOf(ctx, ['list'])).code, 0);
  assert.deepStrictEqual(lines, ['spike: no open spikes.']);
  await exitOf(ctx, ['start', 'one', '--question', 'q?']);
  await exitOf(ctx, ['start', 'two', '--question', 'q?']);
  fs.writeFileSync(path.join(folder(ctx, 'two'), 'big.bin'), Buffer.alloc(3 * 1024 * 1024));
  await exitOf(ctx, ['end', 'one', '--result', 'r']);
  await exitOf(ctx, ['start', 'three', '--question', 'q?']);
  fs.rmSync(folder(ctx, 'three'), { recursive: true, force: true });
  lines.length = 0;
  const later = [];
  const stream = { write(text) { later.push(...String(text).split(/\r?\n/).filter(Boolean)); return true; } };
  const future = ctxFor(repo, { env, stream, origin: 'cli', command: 'spike', now: new Date(Date.now() + 3 * 60 * 60 * 1000 + 5000) });
  assert.strictEqual((await exitOf(future, ['list'])).code, 0);
  assert.deepStrictEqual(later, [
    `spike two: 3 h, 3 MB, ${folder(ctx, 'two')}`,
    `spike three: 3 h, folder is missing, ${folder(ctx, 'three')}`,
  ]);
  assert.strictEqual((await exitOf(ctx, ['list', 'x'])).code, 2);
  assert.strictEqual(store.events(ctx, { type: ['spike.started', 'spike.ended'] }).length, 4, 'list appends no event');
});

test('list: on a branch with no feature the folder names of all open spikes are shown', async (t) => {
  const { repo, ctx, env } = setup(t);
  await exitOf(ctx, ['start', 'one', '--question', 'q?']);
  repo.git(['checkout', '-q', '-b', 'other']);
  const seen = [];
  const stream = { write(text) { seen.push(...String(text).split(/\r?\n/).filter(Boolean)); return true; } };
  const plain = ctxFor(repo, { env, stream, origin: 'cli', command: 'spike' });
  assert.strictEqual(plain.feature, null);
  assert.strictEqual((await exitOf(plain, ['list'])).code, 0);
  assert.strictEqual(seen.length, 1);
  assert.match(seen[0], /^spike billing-export-one: 0 min, 0 B, /);
});

test('forgectl clean sees an open spike as a thing forge created', async (t) => {
  const { ctx } = setup(t);
  await exitOf(ctx, ['start', 'a', '--question', 'q?']);
  const entry = created.list(ctx).find((item) => item.ref === folder(ctx, 'a'));
  assert.ok(entry);
  assert.deepStrictEqual(created.remove(ctx, entry.id, { force: true }).removed, true);
  assert.ok(!fs.existsSync(folder(ctx, 'a')));
});

test('CLI: forgectl spike runs through the frame: start, list, end; bad use exits 2; outside a repo exits 3', (t) => {
  const { repo, ctx, env } = setup(t);
  const run = (cwd, args) => spawnSync(process.execPath, [CLI, 'spike', ...args], { cwd, env: Object.assign({}, process.env, env), encoding: 'utf8' });
  touchAlive(repo);
  const started = run(repo.top, ['start', 'cli-one', '--question', 'Does it work with spaces?']);
  assert.strictEqual(started.status, 0, started.stderr);
  assert.strictEqual(started.stdout.split(/\r?\n/)[0], `spike cli-one: ${folder(ctx, 'cli-one')}`);
  assert.match(run(repo.top, ['list']).stdout, /^spike cli-one: 0 min, 0 B, /);
  const bad = run(repo.top, ['start', 'Bad']);
  assert.strictEqual(bad.status, 2);
  assert.strictEqual(bad.stderr.trim(), USAGE_START);
  const ended = run(repo.top, ['end', 'cli-one', '--result', 'Yes.']);
  assert.strictEqual(ended.status, 0, ended.stderr);
  assert.ok(!fs.existsSync(folder(ctx, 'cli-one')));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-spike-plain-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const none = run(outside, ['list']);
  assert.strictEqual(none.status, 3);
  assert.match(none.stderr, /not inside a git repository/);
});
