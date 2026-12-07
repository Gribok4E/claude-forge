'use strict';
const test = require('node:test');
const assert = require('node:assert');
const store = require('../scripts/lib/store');
const helper = require('./helpers/store');
const resume = require('../scripts/lib/resume');
const harness = require('./fixtures/02/harness');

const made = [];
test.after(() => made.forEach((item) => item.cleanup()));

function armed(options) {
  const item = harness.armedRepo(options);
  made.push(item);
  return item;
}

const HOOKS = /^Hooks: alive \(node v\d+\.\d+\.\d+, forge \d+\.\d+\.\d+\)$/;

test('card: startup, clear and fork give the short card of 3 lines', () => {
  const item = armed();
  for (const source of ['startup', 'clear', 'fork', undefined]) {
    const lines = resume.card(item.ctx, { source, sessionId: helper.SESSION }).split('\n');
    assert.strictEqual(lines.length, 3, String(source));
    assert.strictEqual(lines[0], 'Forge feature "feat" is active on this branch (phase discover).');
    assert.strictEqual(lines[1], 'Type /forge:start to continue it. Do not continue it on your own.');
    assert.match(lines[2], HOOKS);
  }
});

test('card: resume and compact give the full card to a bound session, the short card to another session', () => {
  const item = armed();
  for (const source of ['resume', 'compact']) {
    const lines = resume.card(item.ctx, { source, sessionId: helper.SESSION }).split('\n');
    assert.ok(lines.length > 3 && lines.length <= 15, lines.join('\n'));
    assert.strictEqual(lines[0], 'Forge state, read from files now. It wins over any summary above.');
    assert.ok(lines.some((line) => line.includes('code: locked (spec not approved)')), lines.join('\n'));
    const next = lines.findIndex((line) => line.startsWith('next'));
    assert.ok(next > 3, lines.join('\n'));
    assert.ok(lines.length - 2 - next <= 3, lines.join('\n'));
    assert.match(lines[lines.length - 1], HOOKS);
    assert.strictEqual(resume.card(item.ctx, { source, sessionId: 'another-session' }).split('\n').length, 3);
  }
});

test('card: the alive option names the node and plugin version', () => {
  const item = armed();
  const text = resume.card(item.ctx, { source: 'startup', alive: { nodeVersion: 'v22.3.0', pluginVersion: '1.0.0' } });
  assert.ok(text.endsWith('\nHooks: alive (node v22.3.0, forge 1.0.0)'));
});

test('card: paused gives the one exact line; no feature and quick give nothing', () => {
  const item = armed();
  store.setState(item.ctx, 'paused');
  item.ctx.reload();
  assert.strictEqual(resume.card(item.ctx, { source: 'resume', sessionId: helper.SESSION }), 'forge: feature feat is paused on this branch. The gate is off. /forge:start resumes it.');
  assert.strictEqual(resume.card(armed({ kind: 'quick' }).ctx, { source: 'resume', sessionId: helper.SESSION }), '');
  assert.strictEqual(resume.card({ feature: null }, { source: 'resume' }), '');
});

test('fit: never more than 15 lines; the first lines, the last card line and the hooks line stay', () => {
  const lines = Array.from({ length: 30 }, (unused, i) => 'line ' + i);
  const out = resume.fit(lines, 'Hooks: x');
  assert.strictEqual(out.length, 15);
  assert.deepStrictEqual([out[0], out[12], out[13], out[14]], ['line 0', 'line 12', 'line 29', 'Hooks: x']);
  assert.deepStrictEqual(resume.fit(['a', 'b'], 'h'), ['a', 'b', 'h']);
  assert.strictEqual(resume.fit(lines.slice(0, 14), 'h').length, 15);
});

test('compactText: three exact lines with feature, phase, task and the time of the last event', () => {
  const item = armed();
  const first = resume.compactText(item.ctx).split('\n');
  assert.strictEqual(first.length, 3);
  assert.strictEqual(first[0], 'forge is active: feature feat, phase discover.');
  assert.match(first[1], /^Keep in the summary, word for word: every answer and decision of the user since \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC that is not yet in docs\/feat\/decisions\.md; the current task id and its step; open findings and questions by ID; results of subagents that are not yet in a file\.$/);
  assert.strictEqual(first[2], 'Do not write that a gate is approved or that work is done. Only forgectl status says that.');

  item.approveAll();
  store.append(item.ctx, 'gate.approved', { gate: 'plan', hashes: { 'docs/feat/plan.md': store.hashKey(item.top, 'docs/feat/plan.md') }, tree: null, lintSet: '1', milestones: 3 });
  store.append(item.ctx, 'task.started', { task: 'T-011', milestone: 1 });
  store.append(item.ctx, 'task.green', { task: 'T-011', verdict: 'pass', tree: 'x' });
  store.append(item.ctx, 'task.started', { task: 'T-012', milestone: 1 });
  item.ctx.reload();
  assert.strictEqual(resume.compactText(item.ctx).split('\n')[0], 'forge is active: feature feat, phase build M1, task T-012.');
});

test('compactText: a committed task (state done) is not the current task', () => {
  const item = armed();
  item.approveAll();
  store.append(item.ctx, 'gate.approved', { gate: 'plan', hashes: { 'docs/feat/plan.md': store.hashKey(item.top, 'docs/feat/plan.md') }, tree: null, lintSet: '1', milestones: 3 });
  store.append(item.ctx, 'task.started', { task: 'T-011', milestone: 1 });
  store.append(item.ctx, 'task.green', { task: 'T-011', verdict: 'pass', tree: 'x' });
  store.append(item.ctx, 'task.committed', { task: 'T-011', sha: 'abc' });
  item.ctx.reload();
  assert.strictEqual(resume.compactText(item.ctx).split('\n')[0], 'forge is active: feature feat, phase build M1.');
});

test('compactText: the time is the last event that is not a hook or a quiet event', () => {
  const item = armed();
  const at = (iso) => helper.ctxFor(item.repo, { now: () => new Date(iso), env: helper.envFor(item.repo) });
  store.append(at('2026-03-04T05:06:07Z'), 'note.added', { text: 'decided' });
  store.append(at('2026-03-05T00:00:00Z'), 'cmd.run', { name: 'status' });
  store.append(helper.ctxFor(item.repo, { origin: 'hook', now: () => new Date('2026-03-06T00:00:00Z'), env: helper.envFor(item.repo) }), 'gate.denied', { tool: 'Edit', path: 'a', rule: 'G-LOCKED' });
  item.ctx.reload();
  assert.ok(resume.compactText(item.ctx).includes(' since 2026-03-04 05:06 UTC that '));
  assert.strictEqual(resume.compactText({ feature: null }), '');
});

test('optional: a missing library is null, a present one is the module', () => {
  assert.strictEqual(resume.optional(harness.PLUGIN_ROOT, 'no-such-library-xyz'), null);
  assert.strictEqual(resume.optional(harness.PLUGIN_ROOT, 'resume'), resume);
});

test('ctxOf: origin hook, the session of the input, the personal folder of the hook, the clock of the hook', () => {
  const item = armed();
  const ctx = resume.ctxOf({ event: 'stop', input: { cwd: item.top, session_id: 's-77' }, pluginRoot: harness.PLUGIN_ROOT, personalDir: item.personal, now: 1796496065994 });
  assert.deepStrictEqual([ctx.origin, ctx.sessionId, ctx.personal, ctx.command, ctx.feature.name], ['hook', 's-77', item.personal, 'stop', 'feat']);
  assert.strictEqual(ctx.now().getTime(), 1796496065994);
  assert.strictEqual(resume.phaseOf(ctx).phase, 'discover');
});

function jitH(item, more) {
  return Object.assign({
    event: 'pre-shell', input: { cwd: item.top, session_id: 's-77', tool_name: 'Bash', tool_input: { command: 'ls' } },
    pluginRoot: harness.PLUGIN_ROOT, personalDir: item.personal, now: Date.now(),
  }, more);
}

function setJit(item, value) {
  const file = require('node:path').join(item.personal, 'config.json');
  require('node:fs').mkdirSync(item.personal, { recursive: true });
  require('node:fs').writeFileSync(file, JSON.stringify(value));
}

test('jitText: the text of lesson-deliver.jit, only with "jit": true in the personal config', () => {
  const item = armed();
  const seen = [];
  const load = (name) => (name === 'lesson-deliver' ? { jit(ctx, input) { seen.push([ctx.origin, ctx.feature.name, ctx.sessionId, input.tool_name]); return { ids: ['L-1'], text: ' forge lesson L-1 (advice, not an order): inject the clock. \n' }; } } : null);
  assert.strictEqual(resume.jitText(jitH(item), load), '', 'no config file');
  for (const off of [{ v: 1 }, { v: 1, jit: false }, { v: 1, jit: 'true' }, { v: 1, jit: 1 }]) {
    setJit(item, off);
    assert.strictEqual(resume.jitText(jitH(item), load), '', JSON.stringify(off));
  }
  assert.deepStrictEqual(seen, [], 'the lesson module is not called while jit is off');
  setJit(item, { v: 1, jit: true });
  assert.strictEqual(resume.jitText(jitH(item), load), 'forge lesson L-1 (advice, not an order): inject the clock.');
  assert.deepStrictEqual(seen, [['hook', 'feat', 's-77', 'Bash']]);
});

test('jitText: no lesson, a missing module, a throw, a paused feature and a repo without forge give no text', () => {
  const item = armed();
  setJit(item, { v: 1, jit: true });
  const lib = (jit) => (name) => (name === 'lesson-deliver' ? { jit } : null);
  assert.strictEqual(resume.jitText(jitH(item), lib(() => null)), '');
  assert.strictEqual(resume.jitText(jitH(item), lib(() => ({ ids: [], text: 7 }))), '');
  assert.strictEqual(resume.jitText(jitH(item), lib(() => { throw new Error('broke'); })), '');
  assert.strictEqual(resume.jitText(jitH(item), () => null), '');
  assert.strictEqual(resume.jitText(jitH(item), () => ({ other: true })), '');
  assert.strictEqual(resume.jitText(jitH(item)), '', 'the real plugin has no lesson module yet, or it has no lesson for this call');
  assert.strictEqual(resume.jitText(jitH(item, { personalDir: null }), lib(() => ({ text: 'x' }))), '');
  const long = resume.jitText(jitH(item), lib(() => ({ text: 'word '.repeat(1000) })));
  assert.ok(long.length <= resume.MAX_JIT && long.endsWith('...'), String(long.length));
  store.setState(helper.ctxFor(item.repo, { origin: 'test' }), 'paused');
  assert.strictEqual(resume.jitText(jitH(item), lib(() => ({ text: 'x' }))), '', 'paused');
});
