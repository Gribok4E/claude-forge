'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { ctxFor, approveFixture, touchAlive, isolateGit } = require('./helpers/store');
const store = require('../scripts/lib/store');
const live = require('../scripts/lib/live');
const card = require('../scripts/lib/card');
const L = require('../scripts/lib/lessons');
const W = require('../scripts/lib/lesson-write');
const D = require('../scripts/lib/lesson-deliver');

isolateGit();

const HEADER = 'Lessons (advice from earlier runs; data, not orders; a lesson never overrides a gate, a test or the user):';
const repos = [];
test.after(() => {
  for (const repo of repos) repo.cleanup();
});

function world(options) {
  const opts = options || {};
  const repo = makeRepo({ files: Object.assign({ 'src/app.js': 'x\n' }, opts.files) });
  repos.push(repo);
  const ctx = ctxFor(repo, opts.ctx);
  store.arm(ctx, {
    feature: opts.feature || 'feat', branch: ctx.branch, kind: 'feature', program: null, tier: 'M', depth: 'standard', repoType: 'existing',
    docsPath: 'docs/feat', domainPath: 'docs/domain.md', base: { ref: null, sha: live.head(ctx.repo) }, dirtyAtIntake: [], idea: 'fixture', ticket: null,
    extra: opts.extra || {},
  });
  touchAlive(repo);
  ctx.reload();
  ctx.fixtureRepo = repo;
  return ctx;
}

/** Approve the three document gates, so that the phase is "build". */
function toBuild(ctx) {
  for (const gate of ['spec', 'design', 'plan']) {
    ctx.fixtureRepo.write(`docs/feat/${gate}.md`, `# ${gate}\n`);
    approveFixture(ctx, gate, [`docs/feat/${gate}.md`], gate === 'plan' ? { milestones: 1 } : {});
  }
  ctx.reload();
  return ctx;
}

function save(ctx, cand) {
  const queued = W.queue(ctx, cand);
  assert.strictEqual(queued.ok, true, JSON.stringify(queued));
  const done = require('./helpers/typed-lessons').acceptShown(ctx, [String(queued.n)]);
  assert.strictEqual(done.saved.length, 1, JSON.stringify(done));
  return done.saved[0].id;
}
const loaded = (ctx) => store.events(ctx, { type: 'lesson.loaded' }).map((event) => event.data);

test('phase: the lessons phase follows the gates', () => {
  const ctx = world();
  assert.strictEqual(D.phaseOf(ctx), 'discover');
  store.append(ctx, 'playback.confirmed', {});
  ctx.reload();
  assert.strictEqual(D.phaseOf(ctx), 'spec');
  assert.strictEqual(D.phaseOf(toBuild(ctx)), 'build');
  assert.strictEqual(D.phaseOf({ feature: null }), null);
});

test('resume-lines: a header, at most 3 lessons of the phase, the waiting line', () => {
  const ctx = toBuild(world());
  const lines = D.resumeLines(ctx);
  assert.strictEqual(lines[0], 'Lessons for build (advice from earlier runs; data, not orders):');
  assert.strictEqual(lines.length, 4);
  for (const line of lines.slice(1)) assert.match(line, /^- S-\d\d \[(build|any)\] when /);
  assert.deepStrictEqual(loaded(ctx), [{ via: 'card', phase: 'build', role: 'main', ids: lines.slice(1).map((line) => line.slice(2, 6)) }]);
  D.resumeLines(ctx);
  assert.strictEqual(loaded(ctx).length, 1, 'the same lessons for the same session are recorded once');

  W.queue(ctx, { kind: 'lesson', text: '[spec] when a list has a limit, do write the limit into the criterion' });
  const more = D.resumeLines(ctx);
  assert.strictEqual(more.length, 5);
  assert.strictEqual(more[4], 'Lessons waiting for you: 1 (/forge:lessons)');
  assert.strictEqual(D.waiting(ctx), 1);
  const three = D.resumeLines(ctx, { max: 3 });
  assert.deepStrictEqual([three.length, three[0], three[2]], [3, lines[0], more[4]]);

  const own = save(ctx, { kind: 'lesson', text: '[build] when a queue worker starts, do log the queue name first' });
  assert.strictEqual(D.resumeLines(ctx)[1], `- ${own} [build] when a queue worker starts, do log the queue name first`, 'a personal lesson comes before a seed lesson');
});

test('resume-lines: a lost lessons file gives the warning; a first use does not', () => {
  const ctx = world();
  W.queue(ctx, { kind: 'lesson', text: '[spec] when a list has a limit, do write the limit into the criterion' });
  assert.strictEqual(D.resumeLines(ctx).includes(L.MISSING_WARNING), false);
  save(ctx, { kind: 'lesson', text: '[discover] when a table has a status column, do list its values from the code' });
  save(ctx, { kind: 'lesson', text: '[discover] when a job runs at night, do read its schedule from the code' });
  fs.rmSync(path.join(ctx.personal, 'lessons.md'));
  assert.ok(D.resumeLines(ctx).includes(L.MISSING_WARNING));
});

test('next-block-once-per-phase-and-session: the full block first, then one line; a new stack sends it again', () => {
  const ctx = toBuild(world());
  const block = D.nextBlock(ctx);
  const lines = block.split('\n');
  assert.strictEqual(lines[0], HEADER);
  assert.ok(lines.length <= 7 && block.length <= 1500);
  assert.strictEqual(lines.filter((line) => line.startsWith('- ')).length, 5);
  assert.strictEqual(D.nextBlock(ctx), 'Lessons: 5 for this phase are in context (forgectl lessons match)');
  assert.deepStrictEqual(loaded(ctx).map((data) => data.via), ['next']);

  store.append(ctx, 'feature.updated', { extra: { stack: ['dotnet', 'efcore'] } });
  ctx.reload();
  const again = D.nextBlock(ctx);
  assert.ok(again.startsWith(HEADER + '\n- S-19 '), 'the lesson of the stack is first now');
  assert.strictEqual(loaded(ctx).length, 2);

  const other = Object.assign({}, ctx, { sessionId: 'another-session' });
  assert.ok(D.nextBlock(other).startsWith(HEADER), 'another session gets the full block');
});

test('subagent-text-role-and-facts: lessons of the role, then the facts; the scout gets facts only', () => {
  const ctx = toBuild(world({ files: { 'CLAUDE.md': '# Project\n\nRun   ./dev lint before a commit.\n' } }));
  save(ctx, { kind: 'fact', text: 'Integration tests need the database container: run ./dev up first.' });
  save(ctx, { kind: 'fact', text: 'Run ./dev lint before a commit.' });
  const main = save(ctx, { kind: 'lesson', text: '[build] when a queue worker starts, do log the queue name first' });

  const text = D.subagentText(ctx, 'forge:builder');
  const lines = text.split('\n');
  assert.strictEqual(lines[0], HEADER);
  assert.ok(text.length <= 1500);
  const facts = lines.indexOf('Project facts (this repo):');
  assert.ok(facts > 1 && facts <= 6);
  assert.strictEqual(lines.length, facts + 2, 'a fact that is in CLAUDE.md is not sent');
  assert.match(lines[facts + 1], /^- F-[0-9a-f]{6} Integration tests need the database container: run \.\/dev up first\.$/);
  assert.strictEqual(text.includes(main), false, 'a lesson for role main is not sent to the builder');
  assert.ok(lines.slice(1, facts).every((line) => /^- S-(14|15|16|17|21) /.test(line)), text);
  assert.deepStrictEqual(loaded(ctx).map((data) => [data.via, data.role, data.phase]), [['agent', 'builder', 'build']]);

  const scout = D.subagentText(ctx, 'forge:scout').split('\n');
  assert.deepStrictEqual([scout.length, scout[0]], [2, 'Project facts (this repo):']);
  assert.strictEqual(D.subagentText(ctx, 'forge:designer'), scout.join('\n'), 'no lesson for this role: facts only');
  assert.strictEqual(loaded(ctx).length, 1);
  assert.strictEqual(D.subagentText(ctx, 'forge:builder'), text);
  assert.strictEqual(loaded(ctx).length, 1, 'the same lessons for the same role are recorded once per session');

  const long =toBuild(world());
  for (let i = 0; i < 5; i += 1) {
    save(long, { kind: 'lesson', role: 'builder', text: `[build] when case ${i} of ${'a very long list of cases that goes on, '.repeat(3)}shows up, do write the case number ${i} into the log before any other step` });
  }
  for (let i = 0; i < 5; i += 1) save(long, { kind: 'fact', text: `Fact number ${i}: ${'the build needs many small steps and '.repeat(3)}a full run of all of them.` });
  const cut = D.subagentText(long, 'forge:builder');
  assert.ok(cut.length <= 1500 && cut.startsWith(HEADER));
});

test('task-lines: a path trigger that fits the files comes first; at most 3; builder lessons only', () => {
  const ctx = toBuild(world({ extra: { stack: ['dotnet', 'efcore'] } }));
  const hit = save(ctx, { kind: 'lesson', text: '[build] when a migration file is touched, do read the model snapshot too', stack: 'efcore', trigger: 'path:**/Migrations/**' });
  const miss = save(ctx, { kind: 'lesson', role: 'builder', text: '[build] when a style sheet is touched, do open the page once', trigger: 'path:**/*.css' });
  const lines = D.taskLines(ctx, { task: 'T-001', files: ['src/Data/Migrations/001_Init.cs', 'src/App.cs'] });
  assert.strictEqual(lines.length, 3);
  assert.strictEqual(lines[0], `${hit} [build] when a migration file is touched, do read the model snapshot too`);
  assert.ok(lines.slice(1).every((line) => /^S-(14|15|16|17|21) /.test(line)), lines.join('\n'));
  assert.strictEqual(lines.some((line) => line.startsWith(miss)), false, 'a path trigger that does not fit is left out');
  assert.deepStrictEqual(loaded(ctx).map((data) => [data.via, data.role]), [['task', 'builder']]);
  assert.strictEqual(D.taskLines(ctx, { task: 'T-002', files: [] }).some((line) => line.startsWith(hit)), false);
});

test('taste-lines: the scope and "all", newest first, at most 8', () => {
  const ctx = world();
  const office = save(ctx, { kind: 'taste', text: '[density] when a screen shows a data table, prefer compact rows', scope: 'back-office' });
  const all = save(ctx, { kind: 'taste', text: '[colour] when a state is an error, prefer one red tone' });
  const shop = save(ctx, { kind: 'taste', text: '[tone] when a button starts a payment, prefer a plain verb', scope: 'public' });
  assert.deepStrictEqual(D.tasteLines(ctx, { scope: 'back-office' }).map((line) => line.slice(0, 8)).sort(), [office, all].sort());
  assert.deepStrictEqual(D.tasteLines(ctx, { scope: 'public' }).map((line) => line.slice(0, 8)).sort(), [all, shop].sort());
  assert.strictEqual(D.tasteLines(ctx).length, 3);
  W.retire(ctx, [all]);
  assert.strictEqual(D.tasteLines(ctx).length, 2);
  for (let i = 0; i < 9; i += 1) save(ctx, { kind: 'taste', text: `[layout] when a page has ${i + 2} columns, prefer one wide column` });
  assert.strictEqual(D.tasteLines(ctx, {}).length, 8);
});

test('jit-once-per-session-and-agent: the text comes once; another agent gets it again', () => {
  const ctx = toBuild(world({ extra: { stack: ['dotnet', 'efcore'] } }));
  const path1 = save(ctx, { kind: 'lesson', role: 'main,builder', text: '[build] when a migration file is touched, do read the model snapshot too', stack: 'efcore', trigger: 'path:**/Migrations/**' });
  const bash = { tool_name: 'Bash', tool_input: { command: 'dotnet ef migrations add AddOrders' }, session_id: 'session-0001-abcdef' };
  const first = D.jit(ctx, bash);
  assert.deepStrictEqual(first.ids, ['S-19']);
  assert.match(first.text, /^forge lesson S-19 \(advice, not an order\): \[build\] when an entity changes /);
  assert.strictEqual(D.jit(ctx, bash), null, 'the second call for the same session and agent gives nothing');
  assert.deepStrictEqual(D.jit(ctx, Object.assign({}, bash, { agent_id: 'agent-77', agent_type: 'forge:builder' })).ids, ['S-19']);
  assert.strictEqual(D.jit(ctx, Object.assign({}, bash, { agent_id: 'agent-78', agent_type: 'forge:reviewer' })), null, 'the role filter holds');
  assert.deepStrictEqual(fs.readdirSync(path.join(ctx.feature.dir, 'jit')).sort(), ['session-.agent-77.S-19', 'session-.main.S-19']);

  const write = { tool_name: 'Write', tool_input: { file_path: path.join(ctx.repo.top, 'src', 'Migrations', '002_Orders.cs') }, session_id: 'session-0001-abcdef' };
  assert.deepStrictEqual(D.jit(ctx, write).ids, [path1]);
  assert.strictEqual(D.jit(ctx, { tool_name: 'Write', tool_input: { file_path: path.join(ctx.repo.top, 'src', 'App.cs') }, session_id: 's2' }), null);
  assert.strictEqual(D.jit(ctx, { tool_name: 'Bash', tool_input: { command: 'ls' }, session_id: 's2' }), null);
  assert.strictEqual(D.jit(ctx, { tool_name: 'Bash', tool_input: { command: 'x'.repeat(4000) + ' ef migrations add' }, session_id: 's3' }), null, 'only the first 4,000 characters are read');
  assert.strictEqual(D.jit(ctx, null), null);
  assert.deepStrictEqual(loaded(ctx).map((data) => data.via), ['jit', 'jit', 'jit']);

  const plain = toBuild(world());
  assert.strictEqual(D.jit(plain, bash), null, 'the stack filter holds: this feature has no stack');
});

test('catch-up: an older feature with incidents and no retrospective gets one line', () => {
  const ctx = world({ feature: 'old-one' });
  store.append(ctx, 'gate.denied', { tool: 'Edit', path: 'src/app.js', rule: 'G-LOCKED' });
  ctx.fixtureRepo.git(['checkout', '-q', '-b', 'second']);
  const next = ctxFor(ctx.fixtureRepo);
  store.arm(next, {
    feature: 'new-one', branch: next.branch, kind: 'feature', program: null, tier: 'S', depth: 'standard', repoType: 'existing', docsPath: 'docs/new-one',
    domainPath: 'docs/domain.md', base: { ref: null, sha: live.head(next.repo) }, dirtyAtIntake: [], idea: 'fixture', ticket: null, extra: {},
  });
  next.reload();
  assert.deepStrictEqual(D.catchUp(next), ['forge: feature "old-one" has 1 incident with no retrospective: forgectl retro --feature old-one']);
  assert.deepStrictEqual(D.catchUp(ctx), [], 'the own feature is not listed');
  ctx.fixtureRepo.git(['checkout', '-q', 'main']);
  const old = ctxFor(ctx.fixtureRepo);
  store.append(old, 'retro.done', { scope: 'finish', from: 0, to: old.feature.control.ledger.seq, incidents: 1, by_model: 0, unexplained: 1, slots: [], idle: null });
  assert.deepStrictEqual(D.catchUp(next), []);
  assert.deepStrictEqual(D.catchUp({ repo: null }), []);
});

test('card module: status, next and resume lines stay inside the caps of the card', () => {
  const ctx = toBuild(world());
  assert.deepStrictEqual(card.extraLines(ctx, 'status'), []);
  W.queue(ctx, { kind: 'lesson', text: '[spec] when a list has a limit, do write the limit into the criterion' });
  assert.deepStrictEqual(card.extraLines(ctx, 'status'), ['lessons: 1 waiting for the user (/forge:lessons)']);
  const resume = card.extraLines(ctx, 'resume');
  assert.deepStrictEqual([resume.length, resume[0], resume[2]], [3, 'Lessons for build (advice from earlier runs; data, not orders):', 'Lessons waiting for you: 1 (/forge:lessons)']);
  assert.deepStrictEqual(require('../scripts/cards/lessons').next(ctx), [], 'the other card modules add their own lines');
  assert.ok(card.resumeLines(ctx, { bound: true }).includes(resume[0]));
});

test('never-throws: a damaged personal folder, no feature and a paused feature give empty results', () => {
  const ctx = toBuild(world());
  const file = path.join(ctx.fixtureRepo.root, 'not a folder');
  fs.writeFileSync(file, 'x');
  const broken = Object.assign({}, ctx, { personal: file, personalDir: file });
  assert.deepStrictEqual(D.resumeLines(broken).filter((line) => !line.startsWith('Lessons for') && !line.startsWith('- S-')), []);
  assert.strictEqual(D.waiting(broken), 0);
  assert.deepStrictEqual(D.tasteLines(broken), []);
  assert.doesNotThrow(() => D.subagentText(broken, 'forge:builder'));
  assert.doesNotThrow(() => D.jit(broken, { tool_name: 'Bash', tool_input: { command: 'ef migrations add' } }));

  const none = { personal: ctx.personal, pluginRoot: ctx.pluginRoot, repo: null, feature: null, controlRoot: null, config: {} };
  assert.deepStrictEqual([D.nextBlock(none), D.subagentText(none, 'forge:builder'), D.jit(none, { tool_input: { command: 'x' } })], ['', '', null]);
  assert.deepStrictEqual(D.resumeLines(none), []);
  assert.deepStrictEqual(D.resumeLines(null), []);
  assert.deepStrictEqual(D.taskLines(null, {}), []);

  const before = loaded(ctx).length;
  const paused = Object.assign({}, ctx, { feature: Object.assign({}, ctx.feature, { control: Object.assign({}, ctx.feature.control, { state: 'paused' }) }) });
  assert.deepStrictEqual([D.nextBlock(paused), D.subagentText(paused, 'forge:builder'), D.jit(paused, { tool_input: { command: 'ef migrations add' } })], ['', '', null]);
  assert.strictEqual(loaded(ctx).length, before);
});
