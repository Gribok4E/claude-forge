'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const deep = require('../scripts/lib/deep');

const DIR = path.join(__dirname, '..', 'workflows');
const OWN = Object.keys(deep.WORKFLOWS);
const ROLES = ['forge:scout', 'forge:spec-checker', 'forge:reviewer', 'forge:attacker', 'forge:designer', 'forge:ui-reviewer'];
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const LONG = 'x'.repeat(900);

function source(name) {
  return fs.readFileSync(path.join(DIR, deep.toolName(name) + '.js'), 'utf8').replace(/\r\n/g, '\n');
}

function metaText(text) {
  const m = /^export const meta = (\{\n[\s\S]*?\n\})\n/.exec(text);
  assert.ok(m, 'the first statement is "export const meta = { ... }"');
  return m[1];
}

function metaOf(name) {
  return vm.runInNewContext('(' + metaText(source(name)) + ')', Object.create(null));
}

/** Run a workflow script with stubs of the tool globals: { result, calls, logs, widest }. */
async function runScript(name, args, answer) {
  const calls = [];
  const logs = [];
  let widest = 0;
  const agent = async (prompt, opts) => {
    calls.push({ prompt, opts: opts || {} });
    const value = answer(prompt, opts || {}, calls.length - 1);
    if (value instanceof Error) throw value;
    return value;
  };
  const parallel = async (thunks) => {
    widest = Math.max(widest, thunks.length);
    return Promise.all(thunks.map((thunk) => thunk().catch(() => null)));
  };
  const body = source(name).replace(/^export const meta = /, 'const meta = ');
  const fn = new AsyncFunction('args', 'agent', 'parallel', 'phase', 'log', body);
  const result = await fn(JSON.parse(JSON.stringify(args)), agent, parallel, () => {}, (line) => logs.push(line));
  return { result, calls, logs, widest };
}

const ARGS = {
  prep: {
    feature: 'feat', top: '/tmp/r', docsRel: 'docs/feat', gate: 'spec', inputs: { 'docs/feat/spec.md': 'sha256:aa' },
    topics: Array.from({ length: 8 }, (_, i) => ({ id: 't' + i, question: 'Q' + i, paths: ['.'] })),
  },
  'design-options': {
    feature: 'feat', top: '/tmp/r', docsRel: 'docs/feat',
    decisions: Array.from({ length: 4 }, (_, i) => ({ id: 'D-00' + (i + 1), question: 'Which?', options: ['one', 'two', 'three', 'four'], constraints: ['R-001'] })),
  },
  review: {
    feature: 'feat', top: '/tmp/r', docsRel: 'docs/feat', range: 'aaa..bbb', round: 2, ui: false,
    lenses: ['correctness', 'security', 'tests', 'design', 'maintainability'],
    chunks: [{ id: 'c1', paths: ['src/'] }, { id: 'c2', paths: ['tests/'] }, { id: 'c3', paths: ['web/'] }],
    open: [{ id: 'F-1', text: 'old', file: 'src/a.js', line: 3 }],
  },
  attack: {
    feature: 'feat', top: '/tmp/r', docsRel: 'docs/feat', mode: 'final', abuse: ['AB-001'], baseUrl: 'http://127.0.0.1:5000', attackDir: 'tests/attack',
    actors: Array.from({ length: 5 }, (_, i) => ({ id: 'a' + (i + 1), name: 'actor' + i, goal: 'goal' })),
  },
  'final-verify': {
    feature: 'feat', top: '/tmp/r', docsRel: 'docs/feat', head: 'abc123', guide: 'docs/feat/test-guide.md',
    groups: Array.from({ length: 9 }, (_, i) => ({ id: 'g' + (i + 1), acs: [`AC-00${i + 1}.1`, `AC-00${i + 1}.2`], tests: [], paths: [] })),
  },
  'ui-screens': {
    feature: 'feat', top: '/tmp/r', docsRel: 'docs/feat', round: 2, maxParallel: 20,
    clusters: Array.from({ length: 14 }, (_, i) => ({ id: 'c' + (i + 1), brief: `/var/c/briefs/designer-${i + 1}.md` })),
    nonscreen: { brief: '/var/c/briefs/designer-20.md' }, kitAdd: { brief: '/var/c/briefs/designer-21.md' },
  },
  'ui-review': {
    feature: 'feat', top: '/tmp/r', docsRel: 'docs/feat', round: 2, maxParallel: 20,
    packets: Array.from({ length: 13 }, (_, i) => ({ id: 'packet-' + (i + 1), brief: `/var/c/briefs/ui-reviewer-${i + 1}.md`, second: `/var/c/briefs/ui-reviewer-${i + 21}.md` })),
    walks: [{ id: 'walk-clerk', role: 'clerk', device: 'desktop', brief: '/var/c/briefs/ui-reviewer-40.md' }],
    rtl: null, trace: { specChecker: '/var/c/briefs/spec-checker-1.md', attacker: '/var/c/briefs/attacker-1.md' },
    refute: { brief: '/var/c/briefs/ui-reviewer-41.md' },
  },
};

/** A stub answer that fits every schema and is far over every size limit. */
function flood(prompt, opts) {
  const props = opts.schema.properties;
  if (props.status) return { status: 'DONE', files: Array.from({ length: 40 }, () => LONG), requests: 2, note: LONG };
  if (props.rows) {
    const item = props.rows.items.properties;
    if (item.verdict) return { rows: Array.from({ length: 30 }, (_, i) => ({ cell: 'cell ' + i, anchor: 'a', rule: 'L01', verdict: i % 2 ? 'refuted' : 'confirmed', note: LONG })) };
    if (item.ids) return { rows: Array.from({ length: 20 }, () => ({ severity: 'major', ids: Array.from({ length: 20 }, () => LONG), claim: LONG })) };
    return { file: LONG, rows: Array.from({ length: 20 }, (_, i) => ({ severity: i % 2 ? 'major' : 'blocker', cell: `cell ${i} of ${opts.label}`, anchor: 'a', rule: 'L01', claim: LONG })) };
  }
  if (props.summary && props.refs) return { summary: LONG, refs: Array.from({ length: 40 }, (_, i) => `src/a.js:${i}`) };
  if (props.summary) return { summary: LONG, cost: LONG, risks: Array.from({ length: 40 }, () => LONG) };
  if (props.options) return { options: ['one', 'two', 'three'].map((name) => ({ name, violates: ['R-001'] })) };
  if (props.recommend) return { recommend: 'one', why: LONG };
  if (props.verdict) return { verdict: 'confirmed', note: LONG };
  if (props.walk) return { walk: Array.from({ length: 50 }, (_, i) => ({ step: 'step ' + i, result: i === 0 ? 'failed' : 'ok', note: LONG })) };
  if (props.acs) return { acs: (prompt.match(/AC-\d{3}\.\d/g) || []).map((id) => ({ id, verdict: 'proven', note: LONG, ref: 'tests/a.test.js:1' })) };
  const n = Number(/\d+/.exec(opts.label.replace(/\D+/, ''))) || 0;
  return {
    findings: Array.from({ length: 10 }, (_, i) => ({
      severity: i % 2 ? 'major' : 'blocker', file: `src/${opts.label.replace(/\s+/g, '-')}.js`, line: 10 + i * 10, ids: ['R-001'], claim: LONG, evidence: LONG,
      ab: 'AB-001', title: `finding ${n} ${i} of ${opts.label}`, steps: Array.from({ length: 20 }, () => LONG), test: `tests/attack/${opts.label.endsWith('0') ? 'a1' : 'zz'}-x.test.js`,
    })),
  };
}

test('workflows: the folder holds every script of the workflow table', () => {
  const files = fs.readdirSync(DIR).filter((file) => file.endsWith('.js')).map((file) => file.slice(0, -3));
  for (const name of OWN) assert.ok(files.includes(deep.toolName(name)), `workflows/${deep.toolName(name)}.js exists`);
});

test('workflows: no workflow has the name of a skill, in the file name and in meta.name', () => {
  const skills = fs.readdirSync(path.join(DIR, '..', 'skills'));
  assert.ok(skills.includes('review') && skills.includes('attack'));
  const files = fs.readdirSync(DIR).filter((file) => file.endsWith('.js')).map((file) => file.slice(0, -3));
  assert.deepStrictEqual(files.filter((file) => skills.includes(file)), []);
  for (const file of files) {
    const meta = vm.runInNewContext('(' + metaText(fs.readFileSync(path.join(DIR, file + '.js'), 'utf8').replace(/\r\n/g, '\n')) + ')', Object.create(null));
    assert.ok(!skills.includes(meta.name), `meta.name ${meta.name} of workflows/${file}.js is the name of a skill`);
    assert.strictEqual(meta.name, file);
  }
  assert.deepStrictEqual(OWN.map((name) => deep.toolName(name)), ['prep', 'design-options', 'deep-review', 'deep-attack', 'final-verify', 'ui-screens', 'ui-review']);
  assert.throws(() => deep.toolName('wave'), { code: 'EDEEP_UNKNOWN' });
});

for (const name of OWN) {
  test(`workflows: ${name}: meta is a pure literal with the file name, a description and the phases`, () => {
    const meta = metaOf(name);
    assert.strictEqual(meta.name, deep.toolName(name));
    assert.ok(typeof meta.description === 'string' && meta.description.length > 10 && meta.description.length <= 120);
    assert.ok(Array.isArray(meta.phases) && meta.phases.length > 0);
    for (const item of meta.phases) assert.ok(item.title && item.detail);
    assert.ok(!/[`$]|\.\.\./.test(metaText(source(name))), 'no template text and no spread in meta');
  });

  test(`workflows: ${name}: no forbidden word in the script`, () => {
    const text = source(name);
    for (const bad of [/\bDate\b/, /Math\.random/, /\brequire\s*\(/, /\bimport\b/, /\bprocess\b/, /\bisolation\b/, /\bmodel\s*:/, /forgectl/, /\bpipeline\s*\(/, /\bworkflow\s*\(/]) {
      assert.ok(!bad.test(text), `${name}.js must not match ${bad}`);
    }
    for (const bad of [/git (commit|merge|push|add)\b/, /\.\/dev up/]) assert.ok(!bad.test(text), `${name}.js must not match ${bad}`);
  });

  test(`workflows: ${name}: every agent call has a label, a phase of meta and a schema; the result fits the shape under a flood of answers`, async () => {
    const meta = metaOf(name);
    const titles = meta.phases.map((item) => item.title);
    const run = await runScript(name, ARGS[name], flood);
    assert.ok(run.calls.length > 0);
    for (const call of run.calls) {
      assert.ok(typeof call.opts.label === 'string' && call.opts.label !== '', 'label');
      assert.ok(titles.includes(call.opts.phase), `phase "${call.opts.phase}" is in meta.phases`);
      assert.ok(call.opts.schema && call.opts.schema.type === 'object' && call.opts.schema.properties, 'schema');
      for (const key of call.opts.schema.required || []) assert.ok(call.opts.schema.properties[key], `required key ${key} is a property`);
      assert.deepStrictEqual(Object.keys(call.opts).filter((key) => !['label', 'phase', 'schema', 'agentType'].includes(key)), []);
      if (call.opts.agentType !== undefined) assert.ok(ROLES.includes(call.opts.agentType), call.opts.agentType);
      assert.ok(!call.prompt.includes('forgectl'));
    }
    for (const title of titles) assert.ok(run.calls.some((call) => call.opts.phase === title), `phase ${title} starts an agent`);
    assert.ok(run.widest <= 12, `a parallel list has at most 12 thunks, got ${run.widest}`);
    const checked = deep.checkResult(name, run.result);
    assert.deepStrictEqual(checked.errors, []);
    assert.doesNotThrow(() => JSON.stringify(run.result));
  });

  test(`workflows: ${name}: a failed agent becomes { error } and the result is incomplete`, async () => {
    const run = await runScript(name, ARGS[name], (prompt, opts, i) => (i === 0 ? new Error('boom') : flood(prompt, opts)));
    assert.strictEqual(run.result.incomplete, true);
    assert.deepStrictEqual(deep.checkResult(name, run.result).errors, []);
    assert.strictEqual(deep.isIncomplete(run.result), true);
  });

  test(`workflows: ${name}: all agents fail: the script still returns a result of its shape`, async () => {
    const run = await runScript(name, ARGS[name], () => null);
    assert.strictEqual(run.result.incomplete, true);
    assert.deepStrictEqual(deep.checkResult(name, run.result).errors, []);
  });
}

test('workflows: agent starts stay under the limits of the start table', async () => {
  const limits = { prep: 6, 'design-options': 15, review: 28, attack: 16, 'final-verify': 9, 'ui-screens': 32, 'ui-review': 32 };
  for (const name of OWN) {
    const run = await runScript(name, ARGS[name], flood);
    assert.ok(run.calls.length <= limits[name], `${name}: ${run.calls.length} starts, limit ${limits[name]}`);
  }
});

test('workflows: roles per phase', async () => {
  const roles = async (name) => {
    const run = await runScript(name, ARGS[name], flood);
    const out = {};
    for (const call of run.calls) out[call.opts.phase] = call.opts.agentType || null;
    return out;
  };
  assert.deepStrictEqual(await roles('prep'), { Read: 'forge:scout' });
  assert.deepStrictEqual(await roles('design-options'), { Research: null, Challenge: 'forge:spec-checker', Judge: null });
  assert.deepStrictEqual(await roles('review'), { Lenses: 'forge:reviewer', Verify: 'forge:reviewer' });
  assert.deepStrictEqual(await roles('attack'), { Attack: 'forge:attacker', Verify: 'forge:reviewer' });
  assert.deepStrictEqual(await roles('final-verify'), { Proof: 'forge:reviewer', Walk: null });
});

test('workflows: review removes duplicates (same file, lines within 3) and verifies only blocker and major', async () => {
  const args = Object.assign({}, ARGS.review, { lenses: ['correctness', 'tests'], chunks: [{ id: 'c1', paths: ['src/'] }] });
  const run = await runScript('review', args, (prompt, opts) => {
    if (opts.phase === 'Verify') return { verdict: prompt.includes('src/a.js:10') ? 'refuted' : 'confirmed', note: 'checked' };
    if (opts.label.startsWith('correctness')) {
      return { findings: [
        { severity: 'major', file: 'src/a.js', line: 10, claim: 'A', evidence: 'e' },
        { severity: 'minor', file: 'src/b.js', line: 50, claim: 'B', evidence: 'e' },
      ] };
    }
    return { findings: [
      { severity: 'blocker', file: 'src/a.js', line: 12, claim: 'A again, worse', evidence: 'e' },
      { severity: 'major', file: 'src/a.js', line: 30, claim: 'C', evidence: 'e' },
    ] };
  });
  const rows = run.result.findings.map((f) => `${f.severity} ${f.file}:${f.line} ${f.verdict}`);
  assert.deepStrictEqual(rows, ['blocker src/a.js:12 confirmed', 'major src/a.js:30 confirmed', 'minor src/b.js:50 unverified']);
  assert.deepStrictEqual(run.result.counts, { confirmed: 2, refuted: 0, unverified: 1 });
  assert.strictEqual(run.calls.filter((call) => call.opts.phase === 'Verify').length, 2);
  assert.strictEqual(run.result.round, 2);
  assert.strictEqual(run.result.incomplete, false);
  assert.ok(run.calls[0].prompt.includes('git diff aaa..bbb -- "src/"'));
});

test('workflows: review verifies at most 16 findings and says what it dropped', async () => {
  const run = await runScript('review', ARGS.review, flood);
  assert.strictEqual(run.calls.filter((call) => call.opts.phase === 'Lenses').length, 12);
  assert.strictEqual(run.calls.filter((call) => call.opts.phase === 'Verify').length, 16);
  assert.ok(run.result.findings.length <= 30);
  assert.ok(run.logs.some((line) => line.includes('pairs are dropped')));
  assert.ok(run.logs.some((line) => line.includes('stay unverified')));
});

test('workflows: attack: read-only prompt in the modes spec and design; loopback and the attack folder in mode final', async () => {
  const spec = await runScript('attack', Object.assign({}, ARGS.attack, { mode: 'spec', baseUrl: null, attackDir: null }), flood);
  const first = spec.calls[0].prompt;
  assert.ok(first.includes('read only') && first.includes('Send no request'));
  assert.ok(spec.result.findings.every((f) => f.error || f.test === null));
  const final = await runScript('attack', ARGS.attack, flood);
  const prompt = final.calls[0].prompt;
  assert.ok(prompt.includes('http://127.0.0.1:5000') && prompt.includes('"tests/attack"') && prompt.includes('"a1-"'));
  assert.strictEqual(final.calls.filter((call) => call.opts.phase === 'Attack').length, 4);
  assert.strictEqual(final.calls.filter((call) => call.opts.phase === 'Verify').length, 12);
  for (const finding of final.result.findings) {
    if (finding.test) assert.ok(finding.test.startsWith('tests/attack/' + finding.actor + '-'), finding.test);
  }
  assert.strictEqual(final.result.mode, 'final');
});

test('workflows: final-verify: a criterion without a row is "missing"; the walk rows are kept', async () => {
  const args = Object.assign({}, ARGS['final-verify'], { groups: [{ id: 'g1', acs: ['AC-001.1', 'AC-001.2'], tests: ['tests/a.test.js'], paths: ['src/'] }] });
  const run = await runScript('final-verify', args, (prompt, opts) => {
    if (opts.phase === 'Walk') return { walk: [{ step: '1', result: 'ok', note: 'fine' }, { step: '2', result: 'odd', note: 'what' }] };
    return { acs: [{ id: 'AC-001.1', verdict: 'weak', note: 'no assert', ref: 'tests/a.test.js:9' }] };
  });
  assert.deepStrictEqual(run.result.acs, [
    { id: 'AC-001.1', verdict: 'weak', note: 'no assert', ref: 'tests/a.test.js:9' },
    { id: 'AC-001.2', verdict: 'missing', note: 'the reviewer gave no row for this criterion', ref: null },
  ]);
  assert.deepStrictEqual(run.result.walk.map((row) => row.result), ['ok', 'skipped']);
  assert.strictEqual(run.result.head, 'abc123');
  assert.strictEqual(run.result.incomplete, false);
});

test('workflows: design-options: violates of the challenge reach the option; the result names every decision', async () => {
  const args = Object.assign({}, ARGS['design-options'], { decisions: [{ id: 'D-003', question: 'Which?', options: ['queue', 'cron'], constraints: ['NFR-002'] }] });
  const run = await runScript('design-options', args, (prompt, opts) => {
    if (opts.phase === 'Research') return { summary: 's', cost: 'c', risks: ['r'] };
    if (opts.phase === 'Challenge') return { options: [{ name: 'cron', violates: ['NFR-002'] }] };
    return { recommend: 'queue', why: 'breaks nothing' };
  });
  assert.deepStrictEqual(run.result, {
    decisions: [{
      id: 'D-003',
      options: [
        { name: 'queue', summary: 's', cost: 'c', risks: ['r'], violates: [] },
        { name: 'cron', summary: 's', cost: 'c', risks: ['r'], violates: ['NFR-002'] },
      ],
      recommend: 'queue', why: 'breaks nothing',
    }],
    incomplete: false,
  });
});

test('workflows: prep returns the gate and the input hashes of its args', async () => {
  const run = await runScript('prep', ARGS.prep, () => ({ summary: 'ok', refs: ['a.js:1'] }));
  assert.strictEqual(run.result.gate, 'spec');
  assert.deepStrictEqual(run.result.inputs, ARGS.prep.inputs);
  assert.strictEqual(run.result.notes.length, 6);
  assert.strictEqual(run.result.incomplete, false);
  assert.ok(run.logs.some((line) => line.includes('only the first 6 topics')));
});
