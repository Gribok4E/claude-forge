'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tickets = require('../scripts/lib/tickets');
const { makeRepo } = require('./helpers/repo');
const samples = require('./fixtures/02/typed/inputs');

const SESSION = '8c1ccdfe-1f4b-454e-a990-249a5f43c159';
const ROOT = path.join(os.tmpdir(), 'forge plugin root');
const NOW = 1796496065994;

let box;
let dir;
let n = 0;
test.before(() => { box = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge tickets '))); });
test.after(() => { fs.rmSync(box, { recursive: true, force: true }); });
test.beforeEach(() => { n += 1; dir = path.join(box, 'case' + n, 'tickets'); });

function ticket(more) {
  return Object.assign({
    v: 1, session_id: SESSION, prompt_id: 'p-' + n, command_name: 'forge:approve',
    argv: ['approve', '--session', SESSION, 'design'], command: 'x', cwd: box, time: NOW,
  }, more);
}

function want(more) {
  return Object.assign({ sessionId: SESSION, argv: ['approve', '--session', SESSION, 'design'], cwd: box, now: NOW + 1000 }, more);
}

test('write: one file <prompt_id>.json, no temp file left; consume returns the ticket and leaves no file', () => {
  const file = tickets.write(dir, ticket());
  assert.strictEqual(path.basename(file), `p-${n}.json`);
  assert.deepStrictEqual(fs.readdirSync(dir), [`p-${n}.json`]);
  const got = tickets.consume(dir, want());
  assert.strictEqual(got.prompt_id, 'p-' + n);
  assert.deepStrictEqual(got.argv, ['approve', '--session', SESSION, 'design']);
  assert.deepStrictEqual(fs.readdirSync(dir), [], 'the ticket and its .used copy are gone');
});

test('consume: the second use fails', () => {
  tickets.write(dir, ticket());
  assert.ok(tickets.consume(dir, want()));
  assert.strictEqual(tickets.consume(dir, want()), null);
});

test('consume: 30 s old passes, 31 s old fails, a ticket from the future fails', () => {
  tickets.write(dir, ticket({ prompt_id: 'old' }));
  assert.strictEqual(tickets.consume(dir, want({ now: NOW + 31000 })), null);
  assert.strictEqual(tickets.consume(dir, want({ now: NOW - 10000 })), null);
  assert.ok(tickets.consume(dir, want({ now: NOW + 30000 })));
});

test('consume: another session, other arguments or another folder fail and keep the ticket', () => {
  tickets.write(dir, ticket());
  const other = fs.mkdtempSync(path.join(box, 'other '));
  assert.strictEqual(tickets.consume(dir, want({ sessionId: 'another-session' })), null);
  assert.strictEqual(tickets.consume(dir, want({ argv: ['approve', '--session', SESSION, 'plan'] })), null);
  assert.strictEqual(tickets.consume(dir, want({ argv: ['approve', '--session', SESSION, 'design', 'plan'] })), null);
  assert.strictEqual(tickets.consume(dir, want({ cwd: other })), null);
  assert.strictEqual(tickets.consume(dir, want({ sessionId: '' })), null);
  assert.strictEqual(fs.readdirSync(dir).length, 1);
  assert.ok(tickets.consume(dir, want()));
});

test('consume: the folder is compared by its real path', (t) => {
  const link = path.join(box, 'link' + n);
  try {
    fs.symlinkSync(box, link, 'dir');
  } catch (err) {
    return t.skip('no symlink on this machine');
  }
  tickets.write(dir, ticket({ cwd: link }));
  assert.ok(tickets.consume(dir, want()));
  return undefined;
});

test('consume: of two fitting tickets the newest wins; a broken file and a missing folder are no ticket', () => {
  assert.strictEqual(tickets.consume(dir, want()), null);
  tickets.write(dir, ticket({ prompt_id: 'a', time: NOW + 500 }));
  tickets.write(dir, ticket({ prompt_id: 'b', time: NOW }));
  fs.writeFileSync(path.join(dir, 'broken.json'), '{ "v": 1, ');
  assert.strictEqual(tickets.consume(dir, want()).prompt_id, 'a');
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['b.json', 'broken.json']);
  assert.strictEqual(tickets.consume([path.join(box, 'nowhere'), dir], want()).prompt_id, 'b', 'a list of folders');
});

test('consume: a ticket that cannot be deleted (the sandbox) is still read; drop deletes the fitting ones', () => {
  const file = tickets.write(dir, ticket());
  const real = fs.renameSync;
  fs.renameSync = () => { throw Object.assign(new Error('not permitted'), { code: 'EPERM' }); };
  try {
    assert.strictEqual(tickets.consume(dir, want()).prompt_id, 'p-' + n);
  } finally {
    fs.renameSync = real;
  }
  assert.ok(fs.existsSync(file));
  tickets.write(dir, ticket({ prompt_id: 'other', argv: ['pause', '--session', SESSION] }));
  assert.strictEqual(tickets.drop(dir, want()), 1);
  assert.deepStrictEqual(fs.readdirSync(dir), ['other.json']);
});

test('sweep: removes tickets older than 30 s, also used and broken ones, keeps fresh ones', () => {
  tickets.write(dir, ticket({ prompt_id: 'fresh', time: NOW }));
  tickets.write(dir, ticket({ prompt_id: 'old', time: NOW - 31000 }));
  fs.writeFileSync(path.join(dir, 'left.json.used'), JSON.stringify(ticket({ time: NOW - 60000 })));
  fs.writeFileSync(path.join(dir, 'broken.json'), 'no json');
  fs.utimesSync(path.join(dir, 'broken.json'), new Date(NOW - 90000), new Date(NOW - 90000));
  assert.strictEqual(tickets.sweep(dir, NOW), 3);
  assert.deepStrictEqual(fs.readdirSync(dir), ['fresh.json']);
  assert.strictEqual(tickets.sweep(path.join(box, 'nowhere'), NOW), 0);
});

test('write: a prompt id that is no file name is hashed; a missing one gets a random name', () => {
  const odd = tickets.write(dir, ticket({ prompt_id: '../../evil id' }));
  assert.strictEqual(path.dirname(odd), dir);
  assert.match(path.basename(odd), /^[0-9a-f]{40}\.json$/);
  const none = tickets.write(dir, ticket({ prompt_id: '' }));
  assert.match(path.basename(none), /^[0-9a-f]{24}\.json$/);
});

test('dir: the protected folder of the control folder of a repo that has a registry, else the protected personal folder', () => {
  const repo = makeRepo({ files: { 'a.txt': 'a\n' } });
  try {
    const found = require('../scripts/lib/gitdir').findRepo(repo.top);
    const personal = path.join(repo.root, 'forge-home');
    const own = path.join(personal, 'approved', 'results');
    assert.strictEqual(tickets.dir(null, personal), own);
    assert.strictEqual(tickets.dir(found, personal), own);
    fs.mkdirSync(path.join(found.commonDir, 'forge'));
    fs.writeFileSync(path.join(found.commonDir, 'forge', 'alive'), '{}\n');
    assert.strictEqual(tickets.dir(found, personal), own, 'a liveness file alone does not move the tickets');
    fs.writeFileSync(path.join(found.commonDir, 'forge', 'registry.json'), '{"v":1,"branches":{}}\n');
    const inRepo = path.join(found.commonDir, 'forge', 'approvals', 'results');
    assert.strictEqual(tickets.dir(found, personal), inRepo);
    assert.deepStrictEqual(tickets.dirs(found, personal), [inRepo, own]);
    assert.deepStrictEqual(tickets.dirs(null, personal), [own]);
    assert.throws(() => tickets.dir(null, ''), { code: 'ETICKET' });
  } finally {
    repo.cleanup();
  }
});

test('parseInjection: the exact form is typed; argv is what the shell gives to typed.js', () => {
  const parsed = tickets.parseInjection(samples.command(ROOT, 'approve', SESSION, 'design'), ROOT);
  assert.deepStrictEqual(parsed, { isTyped: true, argv: ['approve', '--session', SESSION, 'design'], bad: false });
  const pause = tickets.parseInjection(samples.command(ROOT, 'pause', SESSION, ''), ROOT);
  assert.deepStrictEqual(pause, { isTyped: true, argv: ['pause', '--session', SESSION], bad: false });
  for (const tail of samples.data.goodTails) {
    const got = tickets.parseInjection(samples.command(ROOT, 'lessons', SESSION, tail), ROOT);
    assert.deepStrictEqual([tail, got.isTyped, got.bad], [tail, true, false]);
    assert.deepStrictEqual(got.argv.slice(3), tail.split(' ').filter(Boolean));
  }
});

test('parseInjection: a Windows plugin root with backslashes is the same root', () => {
  const winRoot = 'C:\\Users\\dev\\plugins\\forge';
  const command = `node "${winRoot}/scripts/typed.js" approve --session "${SESSION}" spec`;
  assert.deepStrictEqual(tickets.parseInjection(command, winRoot).argv, ['approve', '--session', SESSION, 'spec']);
});

test('parseInjection: free text, shell signs, a long word or more than 12 words are bad', () => {
  for (const tail of samples.data.badTails) {
    const got = tickets.parseInjection(samples.command(ROOT, 'approve', SESSION, tail), ROOT);
    assert.deepStrictEqual([tail, got.isTyped, got.bad], [tail, true, true]);
  }
  const noSession = tickets.parseInjection(`node "${ROOT.replace(/\\/g, '/')}/scripts/typed.js" approve design`, ROOT);
  assert.deepStrictEqual([noSession.isTyped, noSession.bad], [true, true]);
  const badCommand = tickets.parseInjection(samples.command(ROOT, 'adopt', SESSION, 'x'), ROOT);
  assert.deepStrictEqual([badCommand.isTyped, badCommand.bad], [true, true]);
  const badSession = tickets.parseInjection(samples.command(ROOT, 'approve', 'a$(id)', 'spec'), ROOT);
  assert.strictEqual(badSession.bad, true);
});

test('parseInjection: another start of the command string is not typed', () => {
  const good = samples.command(ROOT, 'approve', SESSION, 'spec');
  for (const text of ['cd /tmp && ' + good, ' ' + good, good.replace('node "', 'node  "'), good.replace('/scripts/typed.js', '/scripts/other.js'),
    samples.command(ROOT + '-copy', 'approve', SESSION, 'spec'), 'forgectl entry start', '', null, undefined]) {
    assert.deepStrictEqual(tickets.parseInjection(text, ROOT), { isTyped: false, argv: [], bad: false }, String(text));
  }
});

test('round 3: consume skips a ticket file that is not private (written by hand, mode 0644) or a symlink', { skip: process.platform === 'win32' }, () => {
  const file = tickets.write(dir, ticket());
  fs.chmodSync(file, 0o644);
  assert.strictEqual(tickets.consume(dir, want()), null);
  fs.chmodSync(file, 0o600);
  const other = path.join(box, 'case' + n, 'elsewhere.json');
  fs.renameSync(file, other);
  fs.symlinkSync(other, file);
  assert.strictEqual(tickets.consume(dir, want()), null);
  fs.rmSync(file);
  fs.renameSync(other, file);
  assert.ok(tickets.consume(dir, want()));
});
