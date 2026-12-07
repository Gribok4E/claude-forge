'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const DIR = path.join(__dirname, '..', 'workflows');
const NAMES = ['ui-screens', 'ui-review'];
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

function source(name) {
  return fs.readFileSync(path.join(DIR, name + '.js'), 'utf8').replace(/\r\n/g, '\n');
}

function metaOf(text) {
  const m = /^export const meta = (\{[\s\S]*?\n\})\n/.exec(text);
  assert.ok(m, 'the file starts with a literal meta');
  return { meta: new Function('return (' + m[1] + ')')(), literal: m[1] };
}

function agentCalls(text) {
  const calls = [];
  const re = /\bagent\(/g;
  let m;
  while ((m = re.exec(text))) {
    let depth = 0;
    let i = m.index + 5;
    for (; i < text.length; i += 1) {
      if (text[i] === '(') depth += 1;
      if (text[i] === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    calls.push(text.slice(m.index, i + 1));
  }
  return calls;
}

function ruleProblems(name, text) {
  const problems = [];
  const { meta, literal } = metaOf(text);
  if (meta.name !== name) problems.push('name is not the file name');
  if (!meta.description) problems.push('no description');
  if (/\$\{|\.\.\.|\(/.test(literal.replace(/'[^']*'/g, "''"))) problems.push('meta is not a pure literal');
  const body = text.replace(/'(?:[^'\\\n]|\\.)*'/g, "''");
  for (const [word, re] of [
    ['require', /\brequire\s*\(/], ['import', /\bimport\b/], ['Date', /\bDate\b/],
    ['Math.random', /Math\.random/], ['process', /\bprocess\b/], ['isolation', /\bisolation\b/],
    ['model', /\bmodel\s*:/],
  ]) {
    if (re.test(body)) problems.push('uses ' + word);
  }
  if (/forgectl/.test(text)) problems.push('names forgectl');
  const calls = agentCalls(text);
  if (calls.length === 0) problems.push('no agent call');
  for (const call of calls) {
    for (const key of ['label:', 'phase:', 'schema:', 'agentType: \'forge:']) {
      if (!call.includes(key)) problems.push('agent call without ' + key);
    }
    if (!call.startsWith("agent('brief: ' + ")) problems.push('prompt is not the brief line');
  }
  const titles = (meta.phases || []).map(p => p.title);
  for (const m of text.matchAll(/phase: '([^']+)'|phase\('([^']+)'\)/g)) {
    if (!titles.includes(m[1] || m[2])) problems.push('phase not in meta: ' + (m[1] || m[2]));
  }
  return problems;
}

function fromSchema(schema) {
  if (schema.enum) return schema.enum[0];
  if (schema.type === 'object') {
    const out = {};
    for (const [key, sub] of Object.entries(schema.properties || {})) out[key] = fromSchema(sub);
    return out;
  }
  if (schema.type === 'array') return [fromSchema(schema.items)];
  if (schema.type === 'integer') return 1;
  return 'x';
}

async function run(name, args, answer, text) {
  const calls = [];
  const logs = [];
  let live = 0;
  let peak = 0;
  const agent = async (prompt, opts) => {
    calls.push({ prompt, opts });
    const n = calls.length;
    live += 1;
    peak = Math.max(peak, live);
    await new Promise(resolve => setImmediate(resolve));
    live -= 1;
    const value = answer ? answer(prompt, opts, n) : undefined;
    if (value instanceof Error) throw value;
    return value === undefined ? fromSchema(opts.schema) : value;
  };
  const parallel = thunks => {
    assert.ok(thunks.length <= 12, 'a parallel list has at most 12 thunks');
    return Promise.all(thunks.map(t => t().catch(() => null)));
  };
  const body = (text || source(name)).replace('export const meta', 'const meta');
  const fn = new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', 'workflow', body);
  const result = await fn(agent, parallel, null, () => {}, line => logs.push(line), args, { total: null }, null);
  return { result, calls, logs, peak: () => peak };
}

function checkLimits(value, where) {
  if (typeof value === 'string') assert.ok(value.length <= 300, where + ' is at most 300 characters');
  else if (Array.isArray(value)) {
    assert.ok(value.length <= 30, where + ' has at most 30 items');
    value.forEach((v, i) => checkLimits(v, where + '[' + i + ']'));
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) checkLimits(v, where + '.' + k);
  }
}

function checkScreens(r) {
  assert.equal(typeof r.round, 'number');
  assert.ok(Array.isArray(r.clusters));
  assert.equal(typeof r.incomplete, 'boolean');
  for (const key of ['done', 'notDone', 'failed', 'files', 'requests']) assert.equal(typeof r.counts[key], 'number', key);
  for (const c of r.clusters.concat([r.nonscreen, r.kitAdd].filter(Boolean))) {
    assert.equal(typeof c.id, 'string');
    if (c.error === undefined) {
      assert.ok(['DONE', 'NEEDS_KIT_CHANGE', 'NOT_DONE'].includes(c.status));
      assert.ok(Array.isArray(c.files));
    }
  }
  checkLimits(r, 'result');
  assert.doesNotThrow(() => JSON.stringify(r));
}

function checkReview(r) {
  assert.equal(typeof r.round, 'number');
  assert.equal(typeof r.incomplete, 'boolean');
  for (const key of ['blocker', 'major', 'minor', 'confirmed', 'refuted', 'unverified', 'dropped', 'failed']) {
    assert.equal(typeof r.counts[key], 'number', key);
  }
  for (const f of r.findings) {
    assert.ok(['blocker', 'major', 'minor'].includes(f.severity));
    assert.ok(['confirmed', 'refuted', 'unverified'].includes(f.verdict));
    assert.equal(typeof f.cell, 'string');
  }
  assert.ok(Array.isArray(r.agents));
  assert.ok(Array.isArray(r.trace));
  checkLimits(r, 'result');
}

function screensArgs(n, extra) {
  const clusters = [];
  for (let i = 1; i <= n; i += 1) clusters.push({ id: 'c' + i, brief: '/tmp/x y/briefs/designer-screens-c' + i + '.md' });
  return Object.assign({ feature: 'PAY-12-refunds', round: 1, maxParallel: 4, clusters }, extra);
}

function reviewArgs(extra) {
  return Object.assign({
    feature: 'PAY-12-refunds', round: 2, maxParallel: 4,
    packets: [{ id: 'p1', brief: '/b/review-p1.md' }, { id: 'p2', brief: '/b/review-p2.md' }],
  }, extra);
}

function row(severity, cell, anchor, rule, claim) {
  return { severity, cell, anchor, rule, claim: claim || 'the label is cut' };
}

test('ui workflows: each file starts with a literal meta; name = file name; no require, import, Date, Math.random, process, isolation; every agent() has label, phase, schema', () => {
  for (const name of NAMES) assert.deepEqual(ruleProblems(name, source(name)), [], name);
});

test('ui workflows: sabotage: a script with Date.now(), a model option or a long prompt breaks the rules', () => {
  const text = source('ui-screens');
  assert.ok(ruleProblems('ui-screens', text + '\nconst t = Date.now()\n').includes('uses Date'));
  assert.ok(ruleProblems('ui-screens', text.replace('schema: ANSWER,', 'schema: ANSWER, model: \'x\',')).includes('uses model'));
  assert.ok(ruleProblems('ui-screens', text.replace("agent('brief: ' + job.brief", "agent('Read all. brief: ' + job.brief")).includes('prompt is not the brief line'));
  assert.ok(ruleProblems('ui-review', source('ui-review')).length === 0);
  assert.ok(ruleProblems('ui-screens', source('ui-review')).includes('name is not the file name'));
});

test('ui-screens: one designer per cluster and one nonscreen, prompt is the brief line only', async () => {
  const args = screensArgs(3, { nonscreen: { brief: '/b/nonscreen.md' } });
  const { result, calls } = await run('ui-screens', args, () => ({ status: 'DONE', files: ['screens/SC-001-a.html'], requests: 0, note: 'ok' }));
  assert.equal(calls.length, 4);
  for (const c of calls) {
    assert.match(c.prompt, /^brief: \S.*$/);
    assert.ok(!c.prompt.includes('\n'));
    assert.equal(c.opts.agentType, 'forge:designer');
    assert.equal(c.opts.phase, 'Screens');
    assert.equal(c.opts.model, undefined);
    assert.equal(c.opts.isolation, undefined);
  }
  assert.equal(calls[0].prompt, 'brief: /tmp/x y/briefs/designer-screens-c1.md');
  assert.deepEqual(result.clusters.map(c => c.id), ['c1', 'c2', 'c3']);
  assert.equal(result.nonscreen.id, 'nonscreen');
  assert.equal(result.kitAdd, null);
  assert.deepEqual(result.counts, { done: 4, notDone: 0, failed: 0, files: 4, requests: 0 });
  assert.equal(result.incomplete, false);
  checkScreens(result);
});

test('ui-screens: at most maxParallel designers run at once', async () => {
  const a = await run('ui-screens', screensArgs(9, { maxParallel: 3 }));
  assert.equal(a.calls.length, 9);
  assert.equal(a.peak(), 3);
  const b = await run('ui-screens', screensArgs(30, { maxParallel: 16 }));
  assert.equal(b.peak(), 12);
  assert.equal(b.result.clusters.length, 30);
  checkScreens(b.result);
  const c = await run('ui-screens', screensArgs(6, { maxParallel: 'many' }));
  assert.equal(c.peak(), 4);
});

test('ui-screens: kit-add runs once, after all screens, only when a request exists and a brief was given', async () => {
  const answer = (prompt) => ({ status: 'DONE', files: ['f'], requests: prompt.includes('c2') ? 2 : 0, note: '' });
  const withBrief = await run('ui-screens', screensArgs(3, { kitAdd: { brief: '/b/kit-add.md' } }), answer);
  assert.equal(withBrief.calls.length, 4);
  assert.equal(withBrief.calls[3].prompt, 'brief: /b/kit-add.md');
  assert.equal(withBrief.calls[3].opts.phase, 'Kit additions');
  assert.equal(withBrief.result.kitAdd.status, 'DONE');
  assert.equal(withBrief.result.counts.requests, 2);
  assert.equal(withBrief.result.counts.done, 4);

  const noRequest = await run('ui-screens', screensArgs(3, { kitAdd: { brief: '/b/kit-add.md' } }), () => ({ status: 'DONE', files: [], requests: 0, note: '' }));
  assert.equal(noRequest.calls.length, 3);
  assert.equal(noRequest.result.kitAdd, null);

  const noBrief = await run('ui-screens', screensArgs(3), answer);
  assert.equal(noBrief.calls.length, 3);
  assert.ok(noBrief.logs.some(l => /2 kit requests wait/.test(l)));
});

test('ui-screens: a failed agent becomes { error } in its place, incomplete is true, the next batches are halved', async () => {
  const answer = (prompt, opts, n) => (n === 2 ? new Error('rate limit ' + 'x'.repeat(400)) : undefined);
  const { result, peak, logs } = await run('ui-screens', screensArgs(8, { maxParallel: 4 }), answer);
  assert.equal(result.clusters.length, 8);
  assert.deepEqual(Object.keys(result.clusters[1]), ['id', 'error']);
  assert.equal(result.clusters[1].id, 'c2');
  assert.ok(result.clusters[1].error.length <= 300);
  assert.equal(result.counts.failed, 1);
  assert.equal(result.incomplete, true);
  assert.equal(peak(), 4);
  assert.ok(logs.some(l => /2 at once/.test(l)));
  checkScreens(result);
});

test('ui-screens: an agent that returns null or a wrong shape does not break the result', async () => {
  const answer = (prompt, opts, n) => (n === 1 ? null : n === 2 ? { status: 'GREAT', files: 'no', requests: -3, note: 'n'.repeat(900) } : undefined);
  const { result } = await run('ui-screens', screensArgs(3), answer);
  assert.ok(result.clusters[0].error);
  assert.equal(result.clusters[1].status, 'NOT_DONE');
  assert.deepEqual(result.clusters[1].files, []);
  assert.equal(result.clusters[1].requests, 0);
  assert.equal(result.clusters[1].note.length, 300);
  assert.equal(result.incomplete, true);
  checkScreens(result);
});

test('ui-screens: bad args start no agent and give an incomplete result with the reason', async () => {
  const cases = [
    [undefined, /args must be an object/],
    [{ feature: 'f', clusters: [] }, /clusters is empty/],
    [screensArgs(31), /more than 30/],
    [{ feature: 'f', clusters: [{ id: 'c1', brief: 'a\nb' }] }, /no brief path/],
    [{ feature: 'f', clusters: [{ id: 'c1', brief: '/b' }, { id: 'c1', brief: '/b' }] }, /id twice/],
    [{ feature: 'f', clusters: [{ id: 'nonscreen', brief: '/b' }] }, /reserved/],
    [screensArgs(1, { kitAdd: {} }), /kitAdd has no brief/],
    [screensArgs(1, { nonscreen: { brief: 'x'.repeat(291) } }), /nonscreen has no brief/],
  ];
  for (const [args, re] of cases) {
    const { result, calls } = await run('ui-screens', args);
    assert.equal(calls.length, 0);
    assert.match(result.error, re);
    assert.equal(result.incomplete, true);
    checkScreens(result);
  }
});

test('ui-review: reviewers per packet, second reviewers, walks, right-to-left run and the trace pair all get the brief line only', async () => {
  const args = reviewArgs({
    packets: [{ id: 'p1', brief: '/b/review-p1.md', second: '/b/review-p1-b.md' }, { id: 'p2', brief: '/b/review-p2.md' }],
    walks: [{ id: 'clerk-phone', role: 'clerk', device: 'phone', brief: '/b/walk-clerk-phone.md' }],
    rtl: { brief: '/b/rtl.md' },
    trace: { specChecker: '/b/sc.md', attacker: '/b/at.md' },
    refute: { brief: '/b/refute.md' },
  });
  const { result, calls } = await run('ui-review', args, (prompt, opts) => (opts.phase === 'Trace' ? undefined : { rows: [] }));
  assert.equal(calls.length, 7);
  for (const c of calls) {
    assert.match(c.prompt, /^brief: \/b\/[\w-]+\.md$/);
    assert.ok(c.prompt.length <= 300);
    assert.equal(c.opts.model, undefined);
  }
  const types = calls.map(c => c.opts.agentType).sort();
  assert.deepEqual(types, ['forge:attacker', 'forge:spec-checker', 'forge:ui-reviewer', 'forge:ui-reviewer', 'forge:ui-reviewer', 'forge:ui-reviewer', 'forge:ui-reviewer']);
  assert.deepEqual(result.agents.map(a => a.id), ['p1', 'p1-2', 'p2', 'clerk-phone', 'rtl']);
  assert.equal(result.findings.length, 0);
  assert.deepEqual(result.trace.map(t => t.source), ['spec-checker', 'attacker']);
  assert.equal(result.round, 2);
  assert.equal(result.incomplete, false);
  checkReview(result);
});

test('ui-review: duplicates are merged with the highest severity, the refute verdicts land on the blocker and major rows', async () => {
  const answer = (prompt, opts) => {
    if (prompt.includes('review-p1')) return { file: 'review/round-2/findings-review-1.txt', rows: [row('minor', 'SC-001:default', 'save', 'L16'), row('major', 'SC-002:empty', 'title', 'L09')] };
    if (prompt.includes('review-p2')) return { rows: [row('blocker', 'sc-001:default', 'Save', 'L16'), row('minor', 'SC-003:error', 'hint', 'L12')] };
    if (opts.phase === 'Refute') return { rows: [{ cell: 'SC-001:default', anchor: 'save', verdict: 'confirmed', note: 'two primary actions' }, { cell: 'SC-002:empty', anchor: 'title', rule: 'L09', verdict: 'refuted', note: 'the AC has an element' }, { cell: 'SC-999:x', anchor: 'none', verdict: 'refuted' }] };
    return undefined;
  };
  const { result, calls } = await run('ui-review', reviewArgs({ refute: { brief: '/b/refute.md' } }), answer);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].prompt, 'brief: /b/refute.md');
  assert.equal(result.findings.length, 3);
  assert.deepEqual(result.findings.map(f => f.severity), ['blocker', 'major', 'minor']);
  assert.equal(result.findings[0].seen, 2);
  assert.equal(result.findings[0].verdict, 'confirmed');
  assert.equal(result.findings[0].note, 'two primary actions');
  assert.equal(result.findings[1].verdict, 'refuted');
  assert.equal(result.findings[2].verdict, 'unverified');
  assert.deepEqual(result.counts, { blocker: 1, major: 1, minor: 1, confirmed: 1, refuted: 1, unverified: 1, dropped: 0, failed: 0 });
  assert.equal(result.incomplete, false);
  assert.equal(result.agents[0].file, 'review/round-2/findings-review-1.txt');
  checkReview(result);
});

test('ui-review: no refute agent without blocker or major rows, and none without a refute brief', async () => {
  const minor = await run('ui-review', reviewArgs({ refute: { brief: '/b/refute.md' } }), () => ({ rows: [row('minor', 'SC-001:default', 'a', 'L12')] }));
  assert.equal(minor.calls.length, 2);
  assert.equal(minor.result.findings.length, 1);
  assert.equal(minor.result.incomplete, false);

  const noBrief = await run('ui-review', reviewArgs(), () => ({ rows: [row('major', 'SC-001:default', 'a', 'L12')] }));
  assert.equal(noBrief.calls.length, 2);
  assert.equal(noBrief.result.findings[0].verdict, 'unverified');
  assert.ok(noBrief.logs.some(l => /not refuted/.test(l)));
});

test('ui-review: a failed reviewer, a failed trace agent and a failed refute each give { error } and incomplete: true', async () => {
  const args = reviewArgs({ trace: { specChecker: '/b/sc.md', attacker: '/b/at.md' }, refute: { brief: '/b/refute.md' } });
  const one = await run('ui-review', args, (prompt, opts) => {
    if (prompt.includes('review-p2')) return new Error('boom');
    if (opts.agentType === 'forge:attacker') return new Error('no answer');
    if (opts.phase === 'Review') return { rows: [row('major', 'SC-001:default', 'a', 'L12')] };
    if (opts.phase === 'Refute') return new Error('late');
    return undefined;
  });
  const r = one.result;
  assert.deepEqual(r.agents.find(a => a.id === 'p2'), { id: 'p2', mode: 'review', error: 'boom' });
  assert.deepEqual(r.trace.find(t => t.source === 'attacker'), { source: 'attacker', error: 'no answer' });
  assert.equal(r.agents.find(a => a.id === 'refute').error, 'late');
  assert.equal(r.findings[0].verdict, 'unverified');
  assert.equal(r.counts.failed, 3);
  assert.equal(r.incomplete, true);
  checkReview(r);
});

test('ui-review: the lists stay at 30 items and text at 300 characters, dropped rows are counted and logged', async () => {
  const packets = [];
  for (let i = 1; i <= 20; i += 1) packets.push({ id: 'p' + i, brief: '/b/review-p' + i + '.md', second: '/b/second-p' + i + '.md' });
  let n = 0;
  const answer = (prompt, opts) => {
    if (opts.phase !== 'Review') return undefined;
    const rows = [];
    for (let i = 0; i < 12; i += 1) {
      n += 1;
      rows.push(row(n % 7 === 0 ? 'blocker' : 'minor', 'SC-' + n + ':default', 'a' + n, 'L01', 'w '.repeat(500)));
    }
    return { rows };
  };
  const { result, calls, logs, peak } = await run('ui-review', reviewArgs({ packets, maxParallel: 16 }), answer);
  assert.equal(calls.length, 29);
  assert.equal(peak(), 12);
  assert.equal(result.findings.length, 30);
  assert.equal(result.findings[0].severity, 'blocker');
  assert.equal(result.counts.dropped, 29 * 12 - 30);
  assert.ok(result.findings.every(f => f.claim.length <= 300));
  assert.equal(result.incomplete, true);
  assert.ok(logs.some(l => /are not started/.test(l)));
  assert.ok(logs.some(l => /are dropped/.test(l)));
  checkReview(result);
});

test('ui-review: bad args start no agent and give an incomplete result with the reason', async () => {
  const cases = [
    [null, /args must be an object/],
    [{ feature: 'f', round: 1, packets: [] }, /packets is empty/],
    [reviewArgs({ round: 0 }), /round must be a number/],
    [reviewArgs({ walks: [{ id: 'w', brief: '' }] }), /walks w has no brief/],
    [reviewArgs({ packets: [{ id: 'p1', brief: '/b', second: 'a\r\nb' }] }), /bad second brief/],
    [reviewArgs({ trace: { specChecker: '/b/sc.md' } }), /trace needs/],
    [reviewArgs({ refute: {} }), /refute has no brief/],
  ];
  for (const [args, re] of cases) {
    const { result, calls } = await run('ui-review', args);
    assert.equal(calls.length, 0);
    assert.match(result.error, re);
    assert.equal(result.incomplete, true);
    checkReview(result);
  }
});

test('ui workflows: sabotage: a script that hides a failed agent fails the incomplete check', async () => {
  const broken = source('ui-screens').replace('incomplete: counts.failed > 0', 'incomplete: false');
  assert.notEqual(broken, source('ui-screens'));
  const { result } = await run('ui-screens', screensArgs(2), (p, o, n) => (n === 1 ? new Error('x') : undefined), broken);
  assert.equal(result.incomplete, false);
  const real = await run('ui-screens', screensArgs(2), (p, o, n) => (n === 1 ? new Error('x') : undefined));
  assert.equal(real.result.incomplete, true);
});
