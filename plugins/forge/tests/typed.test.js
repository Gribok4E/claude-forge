'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const typed = require('../scripts/typed');
const propose = require('../scripts/commands/propose');
const tickets = require('../scripts/lib/tickets');
const store = require('../scripts/lib/store');
const gitdir = require('../scripts/lib/gitdir');
const hash = require('../scripts/lib/hash');
const live = require('../scripts/lib/live');
const helper = require('./helpers/store');
const { makeRepo } = require('./helpers/repo');
const FORGE_VERSION = require('../.claude-plugin/plugin.json').version;
const harness = require('./fixtures/02/harness');
const samples = require('./fixtures/02/typed/inputs');
const world = require('./fixtures/02/typed/world');

const SESSION = helper.SESSION;
const NO_TICKET = 'FORGE REFUSED T01: this command counts only when the user types it alone on one line. Nothing changed.';
const ALL = 'spec, ui-kit, ui-flows, design, plan, m<N>, finish, product, adopt';
const USAGE = 'usage: /forge:approve <gate> <id>, or /forge:approve <D-nnn> <id> for a decision. Gates: ';
const made = [];
const TEMP = fs.realpathSync(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'forge 02c tmp ')));
for (const key of ['TMPDIR', 'TEMP', 'TMP']) process.env[key] = TEMP;
let promptNo = 0;
test.after(() => {
  for (const item of made) item.cleanup();
  fs.rmSync(TEMP, { recursive: true, force: true, maxRetries: 5 });
});

function build(options) {
  const w = world.build(options);
  made.push(w);
  return w;
}

function envOf(repo, more) {
  return helper.envFor(repo, more);
}

/** A result ticket written by hand, as a script of the model would: no action ran. */
function ticketFor(repo, argv, more) {
  const env = envOf(repo);
  const dir = tickets.dir(gitdir.findRepo(repo.top), env.FORGE_HOME);
  promptNo += 1;
  return tickets.write(dir, Object.assign({
    v: 1, session_id: SESSION, prompt_id: 'p-' + promptNo, command_name: 'forge:' + argv[0], argv, command: 'x', cwd: repo.top, time: Date.now(),
    text: 'FORGE OK written by hand\n',
  }, more));
}

/** The words of the full line that propose printed: "approve <gate>" gets the id of the open proposal. */
function fullLine(w, words) {
  if (!w.typed || words.length !== 2 || words[0] !== 'approve') return words;
  w.typed.reload();
  const record = w.typed.feature && w.typed.feature.control.gates[words[1]];
  return record && record.proposed ? words.concat(propose.lib.proposalId(record.proposed.hashes, [])) : words;
}

/**
 * The user types the command: the hook runs the action (typed.act), then the injection prints the result (typed.main).
 * opts: { ticket: false (no hook) | { prompt_id }, mods, libs, env, now (clock of the action), cwd, asIs: true (add no id) }.
 */
async function call(w, given, opts) {
  const o = opts || {};
  const words = o.asIs ? given : fullLine(w, given);
  const repo = w.repo || w;
  const argv = [words[0], '--session', SESSION, ...words.slice(1)];
  const env = o.env || envOf(repo);
  const cwd = o.cwd || repo.top;
  const mods = o.mods || world.modules();
  if (o.ticket !== false) {
    promptNo += 1;
    const ticket = Object.assign({ session_id: SESSION, prompt_id: 'p-' + promptNo, command_name: 'forge:' + words[0] }, o.ticket);
    await typed.act(argv, {
      env: Object.assign({}, envOf(repo), { CLAUDE_CODE_SESSION_ID: SESSION }), cwd: repo.top, now: o.now, ticket, personal: envOf(repo).FORGE_HOME,
      load: (kind) => mods[kind] || null, loadLib: (name) => (o.libs && o.libs[name]) || null,
    });
  }
  const box = world.collector();
  const code = await typed.main(argv, { env, cwd, stream: box.stream });
  return { code, lines: box.lines };
}

async function proposeGate(w, gate, mods) {
  const { ctx, lines } = w.cli();
  const all = mods || world.modules();
  const code = await propose.runWith(ctx, [gate], { load: (kind) => all[kind] || null });
  assert.strictEqual(code, 0, lines.join('\n'));
}

async function pass(w, gate, mods) {
  await proposeGate(w, gate, mods);
  const r = await call(w, ['approve', gate], { mods });
  assert.match(r.lines[0], /^FORGE OK approve /, r.lines.join('\n'));
  return r;
}

function refused(r, code, text) {
  assert.deepStrictEqual([r.code, r.lines], [0, [`FORGE REFUSED ${code}: ${text}`]]);
}

function approvals(w) {
  return w.events('gate.approved');
}

test('T00: usage errors are refused before anything is read, with exit 0', async () => {
  const w = build();
  const run = async (argv) => {
    const box = world.collector();
    const code = await typed.main(argv, { env: envOf(w.repo), cwd: w.top, stream: box.stream });
    return { code, lines: box.lines };
  };
  const usage = 'usage: /forge:approve <gate> <id>, /forge:pause or /forge:lessons [list | accept <ids> | retire <ids>]';
  refused(await run([]), 'T00', usage);
  refused(await run(['adopt', '--session', SESSION]), 'T00', usage);
  refused(await run(['approve', 'spec']), 'T00', USAGE + ALL);
  refused(await run(['approve', '--session', 'bad id!', 'spec']), 'T00', USAGE + ALL);
  refused(await run(['pause', '--session']), 'T00', 'usage: /forge:pause');
  refused(await call(w, ['approve']), 'T00', USAGE + ALL);
  refused(await call(w, ['approve', 'desing']), 'T00', USAGE + ALL);
  assert.deepStrictEqual(approvals(w), []);
});

test('T00: a gate that this feature does not have names the gates of the feature', async () => {
  const w = build({ tier: 'S' });
  refused(await call(w, ['approve', 'design']), 'T00', USAGE + 'spec, finish');
  refused(await call(w, ['approve', 'm1']), 'T00', USAGE + 'spec, finish');
});

test('T17 (BK-075): a gate without the id is refused and the full line with the current id is printed; that line approves', async () => {
  const w = build({ tier: 'S' });
  await proposeGate(w, 'spec');
  const key = 'docs/feat/spec.md';
  const idNow = () => propose.lib.proposalId({ [key]: live.hashKey(w.top, key) }, []);
  const first = idNow();
  refused(await call(w, ['approve', 'spec'], { asIs: true }), 'T17',
    `the id of the proposal is missing. Nothing was approved. Read the proposal first. Type alone on one line: /forge:approve spec ${first}`);
  w.repo.write(key, world.FILES[key] + 'A line the user never saw.\r\n');
  await proposeGate(w, 'spec');
  refused(await call(w, ['approve', 'spec', first], { asIs: true }), 'T04',
    `proposal ${first} is not the latest proposal of gate spec: the documents changed after it was shown to you. Nothing was approved. Claude runs: forgectl propose spec again.`);
  const r = await call(w, ['approve', 'spec'], { asIs: true });
  refused(r, 'T17', `the id of the proposal is missing. Nothing was approved. This is proposal 2. It replaced proposal 1: read it first. Type alone on one line: /forge:approve spec ${idNow()}`);
  assert.deepStrictEqual(approvals(w), []);
  const words = / \/forge:(approve spec [0-9a-f]{6})$/.exec(r.lines[0])[1].split(' ');
  assert.match((await call(w, words, { asIs: true })).lines[0], /^FORGE OK approve spec/);
});

const DECISIONS = `<!-- forge:decisions -->
# Decisions

## Log

- D-004 rule decided 2026-12-06 round-1
  Q: Does the old code already store the value?
  options: yes / no; picked: yes; by: user
- D-005 rule decided 2026-12-06 round-1
  Q: Which color?
  options: red / blue; picked: default; by: forge
- D-006 rule open 2026-12-06 round-1
  Q: Which size?
`;

test('BK-025: the user records a decision: the id is bound to its text, the record is sealed, a row of Claude alone is no proof', async () => {
  const decisions = require('../scripts/lib/decisions');
  const w = build({ files: { 'docs/feat/decisions.md': DECISIONS } });
  const typedId = () => decisions.shortId(decisions.find(w.typed, 'D-004'));
  const line = () => `/forge:approve D-004 ${typedId()}`;
  assert.strictEqual(decisions.problem(w.typed, 'D-004'),
    `D-004 is not recorded by the user. Show the user its text and stop. The user types alone on one line: ${line()}`);
  assert.throws(() => store.append(w.cli().ctx, 'decision.recorded', { id: 'D-004', hash: decisions.hashOf(decisions.find(w.typed, 'D-004')) }), { code: 'ETYPED' });
  refused(await call(w, ['approve', 'D-004']), 'T17',
    `the id of the decision is missing. Nothing was recorded. Read D-004 in decisions.md first. Type alone on one line: ${line()}`);
  refused(await call(w, ['approve', 'D-005', 'abcdef']), 'T18', 'D-005 is not an answered decision in decisions.md. Nothing was recorded. Claude writes your answer there first.');
  refused(await call(w, ['approve', 'D-006', 'abcdef']), 'T18', 'D-006 is not an answered decision in decisions.md. Nothing was recorded. Claude writes your answer there first.');
  const old = typedId();
  w.repo.write('docs/feat/decisions.md', DECISIONS.replace('picked: yes', 'picked: no'));
  refused(await call(w, ['approve', 'D-004', old]), 'T04',
    `the text of D-004 changed after it was shown to you. Nothing was recorded. Read it again in decisions.md, then type alone on one line: ${line()}`);
  const ok = await call(w, ['approve', 'd-004', typedId().toUpperCase()]);
  assert.deepStrictEqual(ok.lines, [
    'FORGE OK approve D-004  feature feat',
    '- D-004 rule decided 2026-12-06 round-1',
    '  Q: Does the old code already store the value?',
    '  options: yes / no; picked: no; by: user',
    'Recorded as your answer. Claude now runs the command again that asked for it.',
  ]);
  const event = w.events('decision.recorded')[0];
  assert.deepStrictEqual([event.by, event.data.id], ['typed', 'D-004']);
  const sealed = fs.readFileSync(path.join(w.top, '.git', 'forge', 'approvals', 'feat.jsonl'), 'utf8').trim().split('\n').map((text) => JSON.parse(text));
  assert.deepStrictEqual(sealed.map((row) => row.type), ['decision.recorded']);
  assert.strictEqual(decisions.problem(w.typed, 'D-004'), null);
  refused(await call(w, ['approve', 'D-004', typedId()]), 'T09', 'decision D-004 is already recorded for this text.');
  w.repo.write('docs/feat/decisions.md', DECISIONS);
  assert.match(decisions.problem(w.typed, 'D-004'), /is not recorded by the user/, 'a changed text needs a new record');
  store.setState(w.typed, 'paused');
  refused(await call(w, ['approve', 'D-004', old]), 'T08', 'the feature is paused. Type /forge:start to resume, then approve.');
});

test('BK-025: a decision.recorded line written into the ledger by hand counts for nothing', async () => {
  const decisions = require('../scripts/lib/decisions');
  const w = build({ tier: 'M', files: { 'docs/feat/decisions.md': DECISIONS } });
  const file = path.join(w.top, '.git', 'forge', 'feat', 'ledger.jsonl');
  const last = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').pop());
  const data = { id: 'D-004', hash: decisions.hashOf(decisions.find(w.typed, 'D-004')) };
  fs.appendFileSync(file, JSON.stringify(Object.assign({}, last, { seq: last.seq + 1, type: 'decision.recorded', by: 'typed', data })) + '\n');
  w.typed.reload();
  assert.match(decisions.problem(w.typed, 'D-004'), /is not recorded by the user/);
});

test('T10: more than one gate or a bad token', async () => {
  const w = build();
  const text = 'takes only names and IDs. Example: /forge:approve <gate> <id>';
  refused(await call(w, ['approve', ...samples.data.typedTokens.twoGates]), 'T10', text);
  for (const token of samples.data.typedTokens.bad) refused(await call(w, ['approve', token]), 'T10', text);
  refused(await call(w, ['pause', 'now']), 'T10', 'pause takes no argument. Type: /forge:pause');
  refused(await call(w, ['pause', 'a;b']), 'T10', 'takes only names and IDs. Example: /forge:pause');
  refused(await call(w, ['lessons', 'accept', 'a;b']), 'T10', 'takes only names and IDs. Example: /forge:lessons accept 14');
});

test('T01: no result, a result of another session, an old one, a used one, another session in the environment; typed.js alone writes nothing', async () => {
  const w = build({ tier: 'S' });
  await proposeGate(w, 'spec');
  const argv = ['approve', '--session', SESSION, ...fullLine(w, ['approve', 'spec']).slice(1)];
  const handMade = async (more, env) => {
    ticketFor(w.repo, argv, more);
    return (await call(w, ['approve', 'spec'], { ticket: false, env })).lines;
  };
  assert.deepStrictEqual((await call(w, ['approve', 'spec'], { ticket: false })).lines, [NO_TICKET]);
  const dir = tickets.dir(gitdir.findRepo(w.top), envOf(w.repo).FORGE_HOME);
  for (const more of [{ session_id: 'other-session' }, { time: Date.now() - 31000 }, { argv: ['approve', '--session', SESSION, 'design'] }, { cwd: os.tmpdir() }]) {
    assert.deepStrictEqual(await handMade(more), [NO_TICKET], JSON.stringify(more));
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.deepStrictEqual(await handMade({}, envOf(w.repo, { CLAUDE_CODE_SESSION_ID: 'not-this-one' })), [NO_TICKET]);
  const noEnv = envOf(w.repo);
  delete noEnv.CLAUDE_CODE_SESSION_ID;
  assert.deepStrictEqual((await call(w, ['approve', 'spec'], { ticket: false, env: noEnv })).lines, [NO_TICKET]);
  fs.rmSync(dir, { recursive: true, force: true });
  assert.deepStrictEqual(approvals(w), []);
  assert.strictEqual(w.typed.state().lock.code, 'locked');
  assert.deepStrictEqual(w.events('typed.refused'), [], 'typed.js without the hook writes nothing');
  assert.match((await call(w, ['approve', 'spec'])).lines[0], /^FORGE OK approve spec/);
  assert.deepStrictEqual((await call(w, argv.filter((word, at) => at === 0 || at > 2), { ticket: false, asIs: true })).lines, [NO_TICKET], 'the ticket was used');
});

test('a result ticket made by hand only prints: it approves nothing', async () => {
  const w = build({ tier: 'S' });
  await proposeGate(w, 'spec');
  ticketFor(w.repo, ['approve', '--session', SESSION, ...fullLine(w, ['approve', 'spec']).slice(1)], { text: 'FORGE OK approve spec  feature feat\n' });
  assert.deepStrictEqual((await call(w, ['approve', 'spec'], { ticket: false })).lines, ['FORGE OK approve spec  feature feat']);
  assert.deepStrictEqual(approvals(w), []);
  assert.strictEqual(store.gateView(w.top).lock.code, 'locked');
});

test('approve OK: the printed minute is the minute of the ledger event, also when the clock moves on', async () => {
  const w = build({ tier: 'S' });
  await proposeGate(w, 'spec');
  let tick = new Date('2026-12-06T15:37:59.000Z').getTime();
  const clock = () => {
    const at = new Date(tick);
    tick += 61000;
    return at;
  };
  const r = await call(w, ['approve', 'spec'], { now: clock });
  assert.strictEqual(r.code, 0, r.lines.join('\n'));
  const event = approvals(w).pop();
  const line = r.lines.find((item) => item.startsWith('Approved by a typed command at '));
  assert.strictEqual(line.slice(31, 51), event.t.slice(0, 16).replace('T', ' ') + ' UTC');
});

test('approve OK: ledger event by a typed command, approved copy, presented copy removed, the lock opens', async () => {
  const w = build({ tier: 'S' });
  await proposeGate(w, 'spec');
  const key = 'docs/feat/spec.md';
  const full = live.hashKey(w.top, key);
  const now = new Date('2026-12-06T14:02:11.000Z');
  const r = await call(w, ['approve', 'spec'], { ticket: { prompt_id: '737d47d8' }, now: () => now });
  assert.strictEqual(r.code, 0);
  assert.deepStrictEqual(r.lines, [
    'FORGE OK approve spec  feature feat',
    `docs/feat/spec.md  sha256:${full.slice(7, 11)}..${full.slice(-2)}`,
    `Approved by a typed command at 2026-12-06 14:02 UTC. forge ${FORGE_VERSION}.`,
    'Code is open. Next: forgectl next',
  ]);
  const events = approvals(w);
  assert.strictEqual(events.length, 1);
  assert.deepStrictEqual([events[0].by, events[0].cmd, events[0].session], ['typed', 'approve', SESSION]);
  assert.deepStrictEqual(Object.keys(events[0].data).sort(), ['extras', 'gate', 'hashes', 'lintSet', 'prompt', 'tree', 'ui']);
  assert.deepStrictEqual([events[0].data.gate, events[0].data.hashes, events[0].data.lintSet, events[0].data.prompt, events[0].data.ui],
    ['spec', { [key]: full }, ['trace'], '737d47d8', false]);
  const dir = path.join(w.top, '.git', 'forge', 'feat');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'approved', 'spec', 'docs', 'feat', 'spec.md'), 'utf8'), hash.normalize(world.FILES[key]));
  assert.strictEqual(fs.existsSync(path.join(dir, 'presented', 'spec')), false);
  assert.strictEqual(w.typed.state().lock.code, 'open');
  assert.strictEqual(w.typed.feature.control.ui, false);
  assert.deepStrictEqual(fs.readdirSync(path.join(w.top, '.git', 'forge', 'approvals', 'results')), []);
  const sealed = fs.readFileSync(path.join(w.top, '.git', 'forge', 'approvals', 'feat.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepStrictEqual(sealed.map((row) => [row.seq, row.type]), [[events[0].seq, 'gate.approved']]);
});

test('T02, T08, T14: no feature, a paused feature, a damaged record', async () => {
  const plain = makeRepo({ files: { 'a.txt': 'a\n' } });
  made.push(plain);
  refused(await call(plain, ['approve', 'spec']), 'T02', 'no forge feature on this branch (main). Start one with /forge:start, or adopt with /forge:approve adopt.');
  refused(await call(plain, ['pause']), 'T02', 'no forge feature on this branch (main). Start one with /forge:start, or adopt with /forge:approve adopt.');
  const paused = build();
  await proposeGate(paused, 'spec');
  store.setState(paused.typed, 'paused');
  refused(await call(paused, ['approve', 'spec']), 'T08', 'the feature is paused. Type /forge:start to resume, then approve.');
  const damaged = build();
  fs.rmSync(path.join(damaged.top, '.git', 'forge', 'feat', 'ledger.jsonl'));
  fs.rmSync(path.join(damaged.top, '.git', 'forge', 'feat', 'control.json'), { force: true });
  const text = 'the forge record of feature feat is damaged. Nothing changed. Claude runs: forgectl propose adopt feat, then you type /forge:approve adopt.';
  refused(await call(damaged, ['approve', 'spec']), 'T14', text);
  refused(await call(damaged, ['pause']), 'T14', text);
  const broken = build();
  fs.writeFileSync(path.join(broken.top, '.git', 'forge', 'registry.json'), '{ not json');
  const repair = 'the forge registry of this repository is damaged. Nothing changed. Claude runs: forgectl doctor --repair';
  refused(await call(broken, ['approve', 'spec']), 'T14', repair);
  refused(await call(broken, ['pause']), 'T14', repair);
});

test('T03 and T09: nothing proposed; already approved for this text', async () => {
  const w = build();
  refused(await call(w, ['approve', 'spec']), 'T03', 'nothing was proposed for gate spec. Claude runs: forgectl propose spec');
  await pass(w, 'spec');
  refused(await call(w, ['approve', 'spec']), 'T09', 'gate spec is already approved for this text.');
  await assert.rejects(proposeGate(w, 'spec'), /REFUSED P09: gate spec is already approved for this text/, 'no new proposal of the same text');
  refused(await call(w, ['approve', 'spec']), 'T09', 'gate spec is already approved for this text.');
  assert.strictEqual(approvals(w).length, 1);
  assert.deepStrictEqual(w.events('typed.refused').map((e) => e.data), [
    { command: 'approve', code: 'T03', gate: 'spec' }, { command: 'approve', code: 'T09', gate: 'spec' }, { command: 'approve', code: 'T09', gate: 'spec' },
  ]);
});

test('T04: a document changed after it was shown', async () => {
  const w = build();
  await proposeGate(w, 'spec');
  w.repo.write('docs/feat/spec.md', world.FILES['docs/feat/spec.md'] + 'One more line.\n');
  refused(await call(w, ['approve', 'spec']), 'T04', 'docs/feat/spec.md changed after it was shown to you. Nothing was approved. Claude runs: forgectl propose spec again.');
  assert.deepStrictEqual(approvals(w), []);
  assert.strictEqual(fs.existsSync(path.join(w.top, '.git', 'forge', 'feat', 'approved', 'spec')), false);
  w.repo.write('docs/feat/spec.md', world.FILES['docs/feat/spec.md'].replace(/\r\n/g, '\n'));
  assert.match((await call(w, ['approve', 'spec'])).lines[0], /^FORGE OK approve spec/, 'other line ends are the same text');
});

test('T05 and T06: an earlier gate changed or is not approved', async () => {
  const w = build();
  await pass(w, 'spec');
  await proposeGate(w, 'design');
  w.repo.write('docs/feat/spec.md', '# Spec\n\nchanged\n');
  refused(await call(w, ['approve', 'design']), 'T05', 'docs/feat/spec.md changed after you approved gate spec. Approve spec again first: forgectl propose spec');
  const early = build();
  store.append(early.typed, 'gate.proposed', { gate: 'design', hashes: { 'docs/feat/design.md': live.hashKey(early.top, 'docs/feat/design.md') }, tree: null });
  refused(await call(early, ['approve', 'design']), 'T06', 'gate spec is not approved yet.');
  assert.deepStrictEqual(approvals(early), []);
});

test('T07: the reason of the gate module; a milestone needs green evidence for the code as it is now', async () => {
  const w = build();
  const mods = world.modules();
  await proposeGate(w, 'spec');
  mods.spec.canApprove = () => ({ ok: false, reason: 'D-014 is still open' });
  refused(await call(w, ['approve', 'spec'], { mods }), 'T07', 'D-014 is still open');
  for (const gate of ['spec', 'design', 'plan']) await pass(w, gate);
  await proposeGate(w, 'm1');
  const noGreen = 'no green verify record for the current code. Claude runs: forgectl verify --milestone';
  refused(await call(w, ['approve', 'm1']), 'T07', noGreen);
  w.green({ scope: 'milestone', milestone: 1 });
  w.repo.write('src/app.cs', 'class App { int changed; }\n');
  refused(await call(w, ['approve', 'm1']), 'T04', 'the code changed after it was shown to you. Nothing was approved. Claude runs: forgectl propose m1 again.');
  await proposeGate(w, 'm1');
  refused(await call(w, ['approve', 'm1']), 'T07', noGreen);
  w.green({ scope: 'milestone', milestone: 1 });
  const ok = await call(w, ['approve', 'm1']);
  assert.strictEqual(ok.lines[0], 'FORGE OK approve m1  feature feat');
  assert.match(approvals(w).pop().data.tree, /^[0-9a-f]{40}$/);
  refused(await call(w, ['approve', 'm1']), 'T09', 'gate m1 is already approved for this text.');
  store.append(w.typed, 'gate.proposed', { gate: 'finish', hashes: {}, tree: null });
  refused(await call(w, ['approve', 'finish']), 'T06', 'gate m2 is not approved yet.');
});

test('T16: the gate module is not built yet', async () => {
  const w = build();
  await proposeGate(w, 'spec');
  refused(await call(w, ['approve', 'spec'], { mods: {} }), 'T16', 'the gate module "spec" is missing in this plugin version. Nothing changed.');
});

test('plan: extras of the gate module are stored and folded; verify.md is rewritten; onApproved runs', async () => {
  const w = build();
  const mods = world.modules();
  const seen = [];
  mods.plan.canApprove = () => ({ ok: true, reason: '', extras: { milestones: 2, weakenedKeys: ['T-1'], look: 'calm' } });
  mods.plan.onApproved = (ctx, approval) => seen.push(['onApproved', ctx.gate.name, approval.gate, approval.feature, typeof approval.seq]);
  const libs = { verifymd: { write: (ctx) => seen.push(['verifymd', ctx.feature.control.gates.plan.approved !== null]) } };
  for (const gate of ['spec', 'design']) await pass(w, gate);
  await proposeGate(w, 'plan', mods);
  const r = await call(w, ['approve', 'plan'], { mods, libs });
  assert.strictEqual(r.lines[0], 'FORGE OK approve plan  feature feat');
  assert.strictEqual(r.lines[1].split('  ')[0], 'docs/feat/plan.md');
  assert.deepStrictEqual(seen, [['verifymd', true], ['onApproved', 'plan', 'plan', 'feat', 'number']]);
  const data = approvals(w).pop().data;
  assert.deepStrictEqual([data.milestones, data.weakenedKeys, data.extras], [2, ['T-1'], { milestones: 2, weakenedKeys: ['T-1'], look: 'calm' }]);
  assert.strictEqual(w.typed.feature.control.milestones, 2);
  const spec = await call(build(), ['approve', 'spec'], { ticket: false });
  assert.deepStrictEqual(spec.lines, [NO_TICKET]);
});

test('the real verify.md library of area 05 runs after the approval: the file names the approval, no check line', async () => {
  const w = build({ tier: 'S' });
  await proposeGate(w, 'spec');
  const r = await call(w, ['approve', 'spec'], { libs: { verifymd: require('../scripts/lib/verifymd') } });
  assert.strictEqual(r.lines[0], 'FORGE OK approve spec  feature feat');
  assert.deepStrictEqual(r.lines.filter((line) => line.startsWith('check:')), []);
  const text = fs.readFileSync(path.join(w.repo.top, 'docs', 'feat', 'verify.md'), 'utf8');
  assert.match(text, /^- spec: approved by the user \(ledger \d+, /m);
  assert.match(text, /^- finish: not approved$/m);
  const view = store.gateView(w.repo.top);
  assert.strictEqual(view.lock.code, 'open', 'the generated verify.md does not lock the code again');
});

test('a step after the approval that fails does not undo it: one check line', async () => {
  const w = build();
  const mods = world.modules();
  mods.spec.onApproved = () => { throw new Error('the folder is busy'); };
  const libs = { verifymd: { write: () => { throw new Error('disk full'); } } };
  await proposeGate(w, 'spec', mods);
  const r = await call(w, ['approve', 'spec'], { mods, libs });
  assert.strictEqual(r.lines[0], 'FORGE OK approve spec  feature feat');
  assert.strictEqual(r.lines[3], 'Still locked: design, plan. Next: forgectl next');
  assert.deepStrictEqual(r.lines.slice(4), [
    'check: the update of verify.md failed (disk full). The approval is saved.',
    'check: the step after the approval failed (the folder is busy). The approval is saved.',
  ]);
  assert.strictEqual(approvals(w).length, 1);
});

test('finish: the feature is done; the output is never longer than 12 lines', async () => {
  const w = build({ tier: 'S' });
  const mods = world.modules();
  const names = ['spec', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l'];
  for (const name of names.slice(1)) w.repo.write(`docs/feat/${name}.md`, `# ${name}\n`);
  mods.spec.documents = () => names.map((name) => ({ path: `docs/feat/${name}.md` }));
  await proposeGate(w, 'spec', mods);
  const spec = await call(w, ['approve', 'spec'], { mods });
  assert.ok(spec.lines.length <= 12);
  assert.strictEqual(spec.lines[6], 'and 8 more documents');
  w.green({ scope: 'final' });
  await proposeGate(w, 'finish', mods);
  const r = await call(w, ['approve', 'finish'], { mods });
  assert.deepStrictEqual([r.lines[0], r.lines[r.lines.length - 1]], ['FORGE OK approve finish  feature feat', 'The feature is done. Next: forgectl next']);
  w.typed.reload();
  assert.strictEqual(w.typed.state().state, 'done');
});

test('pause: registry flag and ledger event; T11 the second time', async () => {
  const w = build();
  const r = await call(w, ['pause']);
  assert.deepStrictEqual([r.code, r.lines], [0, ['FORGE OK pause  feature feat. The gate is off on branch main. /forge:start resumes it.']]);
  const registry = JSON.parse(fs.readFileSync(path.join(w.top, '.git', 'forge', 'registry.json'), 'utf8'));
  assert.strictEqual(registry.branches.main.state, 'paused');
  const events = w.events('feature.paused');
  assert.deepStrictEqual([events.length, events[0].by, events[0].cmd], [1, 'typed', 'pause']);
  refused(await call(w, ['pause']), 'T11', 'already paused.');
  assert.deepStrictEqual((await call(build(), ['pause'], { ticket: false })).lines, [NO_TICKET]);
  const done = build({ kind: 'quick' });
  refused(await call(done, ['pause']), 'T14', 'the feature is "quick". Only an active feature can be paused.');
});

test('lessons: every sub-command goes to the typed entry of area 08 with its words', async () => {
  const w = build();
  const lib = require('./fixtures/02/typed/lessons-typed');
  const calls = [];
  const libs = { 'lessons-typed': { run: (ctx, argv) => {
    calls.push([ctx.origin, argv]);
    return lib.run(ctx, argv);
  } } };
  const accept = await call(w, ['lessons', 'accept', '14', '16'], { libs });
  assert.deepStrictEqual(accept.lines, ['FORGE OK lessons accept', 'accept 14: ok', 'accept 16: ok']);
  const retire = await call(w, ['lessons', 'retire', 'L-3fa2c1', 'S-13'], { libs });
  assert.deepStrictEqual(retire.lines, ['FORGE OK lessons retire', 'retire L-3fa2c1: ok', 'retire S-13: ok']);
  assert.deepStrictEqual(calls, [['typed', ['accept', '14', '16']], ['typed', ['retire', 'L-3fa2c1', 'S-13']]]);
  refused(await call(w, ['lessons', 'accept', '99'], { libs }), 'T12', 'unknown id 99');
  refused(await call(w, ['lessons', 'bogus'], { libs }), 'T00', 'lessons: unknown sub-command bogus');
  const list = await call(w, ['lessons'], { libs });
  assert.strictEqual(list.lines.length, 12);
  assert.deepStrictEqual([list.lines[0], list.lines[1], list.lines[10]], ['FORGE OK lessons list', 'lesson line 1', 'lesson line 10']);
  assert.match(list.lines[11], /^\.\.\. 10 more lines: /);
  assert.deepStrictEqual((await call(w, ['lessons', 'accept', '14'], { libs, ticket: false })).lines, [NO_TICKET]);
  assert.strictEqual(calls.length, 5, 'without a ticket area 08 is not called');
});

test('lessons: "add" is never typed (T13); a missing library is a refusal (T16)', async () => {
  const w = build();
  const text = '"add" is not typed here. Tell Claude the lesson in chat; Claude records a candidate with forgectl lessons queue --kind lesson --text "<text>"; then type /forge:lessons accept <id>.';
  refused(await call(w, ['lessons', 'add', 'build', 'when', 'X'], { ticket: false }), 'T13', text);
  refused(await call(w, ['lessons', 'list']), 'T16', 'lessons are not part of this plugin version yet. Nothing changed.');
});

test('lessons: the older library shape (report, accept, retire) works, also outside a repo', async () => {
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge typed out ')));
  made.push({ cleanup: () => fs.rmSync(outside, { recursive: true, force: true }) });
  const personal = path.join(outside, 'home', 'forge');
  const env = { FORGE_HOME: personal, CLAUDE_CODE_SESSION_ID: SESSION };
  const seen = [];
  const libs = { lessons: {
    report: (dir) => { seen.push(['report', dir]); return ['2 lessons, 1 waiting']; },
    accept: (dir, ids) => { seen.push(['accept', dir, ids]); return ids.map((id) => ({ id, ok: id !== '99', line: `${id}: saved` })); },
    retire: (dir, ids) => { seen.push(['retire', dir, ids]); return ids.map((id) => ({ id, ok: true, line: `${id}: retired` })); },
  } };
  const run = async (words) => {
    const argv = ['lessons', '--session', SESSION, ...words];
    const ticket = { session_id: SESSION, prompt_id: 'p-out-' + words.join('-'), command_name: 'forge:lessons' };
    await typed.act(argv, { env, cwd: outside, personal, ticket, loadLib: (name) => libs[name] || null });
    const box = world.collector();
    const code = await typed.main(argv, { env, cwd: outside, stream: box.stream });
    return { code, lines: box.lines };
  };
  assert.deepStrictEqual((await run([])).lines, ['FORGE OK lessons list', '2 lessons, 1 waiting']);
  assert.deepStrictEqual((await run(['accept', '14', '16'])).lines, ['FORGE OK lessons accept', '14: saved', '16: saved']);
  assert.deepStrictEqual((await run(['retire', 'L-1'])).lines, ['FORGE OK lessons retire', 'L-1: retired']);
  assert.deepStrictEqual((await run(['accept', '99'])).lines, ['FORGE REFUSED T12: unknown id 99', '99: saved']);
  refused(await run(['accept']), 'T00', 'usage: /forge:lessons [list | accept <ids> | retire <ids>]');
  assert.deepStrictEqual(seen.slice(0, 2), [['report', personal], ['accept', personal, ['14', '16']]]);
  assert.deepStrictEqual(fs.readdirSync(path.join(personal, 'approved', 'results')), []);
  const decisions = require('../scripts/lib/protected').lessonDecisions(personal);
  assert.deepStrictEqual(decisions.map((row) => [row.sub, row.ids, row.session]), [['accept', ['14', '16'], SESSION], ['retire', ['L-1'], SESSION]]);
});

function adoptModule(seen) {
  return world.gateModule([{ path: 'docs/feat/spec.md' }, { path: 'docs/feat/design.md' }], {
    onApproved(ctx, approval) {
      seen.push([ctx.origin, ctx.gate.feature, approval.gate, approval.feature, ctx.gateArgs]);
      store.adopt(ctx, {
        feature: approval.feature, kind: 'feature', program: null, tier: 'M', depth: 'standard', repoType: 'existing', docsPath: 'docs/feat',
        domainPath: 'docs/domain.md', base: { ref: null, sha: null }, dirtyAtIntake: [], idea: null, ticket: null, extra: {},
        approvals: [{ gate: 'spec', hashes: { 'docs/feat/spec.md': approval.hashes['docs/feat/spec.md'] }, ui: false }],
      });
    },
  });
}

test('adopt: T03 without a proposal, T04 after a change, then the record is made and the approval is taken over', async () => {
  const repo = makeRepo({ files: world.FILES });
  made.push(repo);
  const seen = [];
  const mods = { adopt: adoptModule(seen) };
  const proposeAdopt = async () => {
    const box = world.collector();
    const ctx = helper.ctxFor(repo, { origin: 'cli', command: 'propose', stream: box.stream });
    assert.strictEqual(await propose.runWith(ctx, ['adopt', 'feat'], { load: (kind) => mods[kind] || null }), 0, box.lines.join('\n'));
  };
  refused(await call(repo, ['approve', 'adopt'], { mods }), 'T03', 'nothing was proposed for gate adopt. Claude runs: forgectl propose adopt');
  await proposeAdopt();
  repo.write('docs/feat/design.md', '# Design\n\nchanged after the proposal\n');
  refused(await call(repo, ['approve', 'adopt'], { mods }), 'T04', 'docs/feat/design.md changed after it was shown to you. Nothing was approved. Claude runs: forgectl propose adopt again.');
  await proposeAdopt();
  assert.deepStrictEqual((await call(repo, ['approve', 'adopt'], { mods, ticket: false })).lines, [NO_TICKET]);
  refused(await call(repo, ['approve', 'adopt'], { mods: { adopt: world.gateModule([], { canApprove: () => ({ ok: false, reason: 'proposal.json is gone' }), onApproved() {} }) } }), 'T07', 'proposal.json is gone');
  refused(await call(repo, ['approve', 'adopt'], { mods: {} }), 'T16', 'the gate module "adopt" is missing in this plugin version. Nothing changed.');
  assert.strictEqual(fs.existsSync(path.join(repo.top, '.git', 'forge', 'registry.json')), false);

  const r = await call(repo, ['approve', 'adopt'], { mods });
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.lines[0], 'FORGE OK approve adopt  feature feat');
  assert.strictEqual(r.lines[1], 'Approvals taken over: spec');
  assert.match(r.lines[2], /^Approved by a typed command at \d{4}-\d\d-\d\d \d\d:\d\d UTC\. forge /);
  assert.strictEqual(r.lines[3], 'Still locked: design, plan. Next: forgectl next');
  assert.deepStrictEqual(seen, [['typed', 'feat', 'adopt', 'feat', ['feat']]]);
  const control = path.join(repo.top, '.git', 'forge');
  assert.strictEqual(fs.readFileSync(path.join(control, 'feat', 'approved', 'spec', 'docs', 'feat', 'spec.md'), 'utf8'), hash.normalize(world.FILES['docs/feat/spec.md']));
  assert.strictEqual(fs.existsSync(path.join(control, 'feat', 'approved', 'design')), false);
  assert.strictEqual(fs.existsSync(path.join(control, 'adopt')), false, 'the presented copy is removed');
  const ctx = helper.ctxFor(repo);
  assert.deepStrictEqual([ctx.feature.name, ctx.feature.control.state, ctx.feature.control.gates.spec.approved !== null], ['feat', 'armed', true]);
  assert.deepStrictEqual(store.events(ctx, { type: 'feature.adopted' }).map((e) => e.by), ['typed']);
  refused(await call(repo, ['approve', 'adopt'], { mods }), 'T03', 'nothing was proposed for gate adopt. Claude runs: forgectl propose adopt');
});

function copyWithGates() {
  const copy = harness.pluginCopy({});
  made.push(copy);
  fs.mkdirSync(path.join(copy.root, 'scripts', 'gates'), { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'fixtures', '02', 'typed', 'gates', 'spec.js'), path.join(copy.root, 'scripts', 'gates', 'spec.js'));
  return copy;
}

function processes(w, copy) {
  const env = harness.hookEnv(w.typed.personal, { CLAUDE_CODE_SESSION_ID: SESSION });
  const node = (script, args) => spawnSync(process.execPath, [path.join(copy.root, 'scripts', script), ...args], { cwd: w.top, env, encoding: 'utf8', timeout: 60000 });
  return {
    env,
    forgectl: (args) => node('cli.js', args),
    typedJs: (args) => node('typed.js', args),
    approveArgs: () => ['approve', '--session', SESSION, ...fullLine(w, ['approve', 'spec']).slice(1)],
    userTypes: (args, more) => harness.runHook('pre-skill-shell', samples.input('approve', { root: copy.root, cwd: w.top, session: SESSION }, Object.assign({
      tool_input: { command: samples.command(copy.root, 'approve', SESSION, args.slice(3).join(' ')) },
    }, more)), { env, entry: copy.entry }),
    skillHook: (name, more) => harness.runHook('pre-skill-shell', samples.input(name, { root: copy.root, cwd: w.top, session: SESSION }, more), { env, entry: copy.entry }),
    write: (rel) => harness.runHook('pre-write', {
      session_id: SESSION, prompt_id: 'p-w', cwd: w.top, hook_event_name: 'PreToolUse', permission_mode: 'default', tool_name: 'Write',
      tool_input: { file_path: path.join(w.top, ...rel.split('/')), content: 'x' },
    }, { env, entry: copy.entry }),
  };
}

test('typed.js as a process: the hook ticket is the proof; without it nothing changes; exit 0 both times', () => {
  const w = build({ tier: 'S' });
  const p = processes(w, copyWithGates());
  assert.strictEqual(p.forgectl(['propose', 'spec']).status, 0);
  const args = p.approveArgs();
  const bare = p.typedJs(args);
  assert.deepStrictEqual([bare.status, bare.stdout, bare.stderr], [0, NO_TICKET + '\n', '']);
  const byModel = p.skillHook('byClaude');
  assert.strictEqual(byModel.status, 2);
  assert.deepStrictEqual([p.typedJs(args).stdout], [NO_TICKET + '\n'], 'a denied injection leaves no ticket');
  assert.deepStrictEqual(approvals(w), []);
  assert.deepStrictEqual([p.userTypes(args).status], [0]);
  const other = p.typedJs(['approve', '--session', SESSION, 'finish']);
  assert.strictEqual(other.stdout, NO_TICKET + '\n', 'the ticket is for these arguments only');
  const ok = p.typedJs(args);
  assert.deepStrictEqual([ok.status, ok.stderr], [0, '']);
  const lines = ok.stdout.trim().split('\n');
  assert.strictEqual(lines[0], 'FORGE OK approve spec  feature feat');
  assert.strictEqual(lines[lines.length - 1], 'Code is open. Next: forgectl next');
  assert.ok(lines.length <= 12);
  assert.strictEqual(p.typedJs(args).stdout, NO_TICKET + '\n', 'one use');
  assert.strictEqual(approvals(w).length, 1);
  const cli = p.forgectl(['approve', 'spec']);
  assert.deepStrictEqual([cli.status, cli.stderr], [2, 'forgectl: "approve" is not a CLI command. The user types /forge:approve\n']);
});

test('typed.js as a process: a crash is exit 1 and writes nothing', () => {
  const w = build({ tier: 'S' });
  const p = processes(w, copyWithGates());
  assert.strictEqual(p.forgectl(['propose', 'spec']).status, 0);
  w.repo.write('gate-knobs.json', '{ "crash": true }\n');
  assert.strictEqual(p.skillHook('approve').status, 0);
  const r = p.typedJs(['approve', '--session', SESSION, 'spec']);
  assert.deepStrictEqual([r.status, r.stdout], [1, '']);
  assert.strictEqual(r.stderr, 'forge typed command: internal error: fixture crash in canApprove. Run /forge:doctor\n');
  assert.deepStrictEqual(approvals(w), []);
  assert.strictEqual(fs.existsSync(path.join(w.top, '.git', 'forge', 'feat', 'approved')), false);
  assert.strictEqual(w.typed.state().lock.code, 'locked');
});

test('walk: locked -> deny -> propose -> typed approve -> code passes -> edit the approved document -> locked again -> approve -> passes', () => {
  const w = build({ tier: 'S' });
  const p = processes(w, copyWithGates());
  const locked = p.write('src/app.cs');
  assert.strictEqual(locked.status, 2);
  assert.match(locked.stderr, /^forge: code is locked\. Feature feat still needs the user's approval of: spec\./);
  assert.strictEqual(p.forgectl(['propose', 'spec']).status, 0);
  assert.strictEqual(p.write('src/app.cs').status, 2, 'a proposal alone opens nothing');
  const args = p.approveArgs();
  assert.strictEqual(p.userTypes(args).status, 0);
  assert.match(p.typedJs(args).stdout, /^FORGE OK approve spec {2}feature feat\n/);
  assert.deepStrictEqual([p.write('src/app.cs').status, p.write('src/app.cs').stderr], [0, '']);
  w.repo.write('docs/feat/spec.md', world.FILES['docs/feat/spec.md'] + '\r\n## R-003 third rule\r\nNew.\r\n');
  const again = p.write('src/app.cs');
  assert.strictEqual(again.status, 2);
  assert.match(again.stderr, /^forge: code is locked again\. docs\/feat\/spec\.md changed after the user approved gate spec\./);
  assert.strictEqual(p.userTypes(args, { prompt_id: 'p-approve-2' }).status, 0);
  assert.match(p.typedJs(args).stdout, /^FORGE REFUSED T03: nothing was proposed for gate spec\./);
  const delta = p.forgectl(['propose', 'spec']);
  assert.strictEqual(delta.status, 0);
  assert.match(delta.stdout, /\nChanged since last approval: \+3 -0 lines in R-003 \(full diff: /);
  const newArgs = p.approveArgs();
  assert.notDeepStrictEqual(newArgs, args, 'another text has another id');
  assert.strictEqual(p.userTypes(newArgs, { prompt_id: 'p-approve-3' }).status, 0);
  assert.match(p.typedJs(newArgs).stdout, /^FORGE OK approve spec {2}feature feat\n/);
  assert.strictEqual(p.write('src/app.cs').status, 0);
  assert.strictEqual(approvals(w).length, 2);
});

test('typed.perform refuses a ticket whose command_name is not the forge command of argv', async () => {
  const argv = ['pause', '--session', SESSION];
  for (const ticket of [{}, { command_name: 'hello' }, { command_name: 'forge:approve' }]) {
    const r = await typed.perform(argv, { ticket, env: {}, cwd: os.tmpdir() });
    assert.strictEqual(r.text, 'FORGE REFUSED T01: this command counts only when the user types it alone on one line. Nothing changed.\n');
  }
});
