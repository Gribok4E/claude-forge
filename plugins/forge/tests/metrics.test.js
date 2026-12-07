'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, isolateGit } = require('./helpers/store');
const store = require('../scripts/lib/store');
const M = require('../scripts/lib/metrics');

isolateGit();

const FIXTURES = path.join(__dirname, 'fixtures', '08-learn');
const LIB = path.resolve(__dirname, '..', 'scripts', 'lib', 'metrics.js');
const m1 = fs.readFileSync(path.join(FIXTURES, 'ledger-m1.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge metrics test ')));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

function home(text) {
  const dir = fs.mkdtempSync(path.join(root, 'home '));
  if (text !== undefined) fs.writeFileSync(path.join(dir, 'metrics.jsonl'), text);
  return dir;
}
const seven = () => home(fs.readFileSync(path.join(FIXTURES, 'metrics-7.jsonl')));
const feature = (n, extra) => Object.assign({
  v: 1, rec: 'feature', t: '2026-12-01T10:00:00.000Z', repo: 'a1b2c3d4', feature: String(n).padStart(8, '0'), tier: 'M', tasks: 10, milestones: 2,
  gates: { proposed: 6, first_pass: 4, rejected: 2 }, rework: 1, verify_red: 1, findings: { review: 2, attack: 0, human: 0, escape: 0 }, agents: 10,
  corrections: 1, incidents: { total: 4, unexplained: 0, repeat: 1 }, idle: [], minutes: { build: 100 },
}, extra);
const lines = (list) => list.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join('\n') + '\n';

test('feature-record-from-ledger: every number comes from ledger events', () => {
  const info = { t: '2026-12-06T16:40:00.000Z', repo: 'a1b2c3d4', feature: '9f8e7d6c', tier: 'M', depth: 'standard', stack: ['dotnet', 'sqlserver'], forge: '1.0.0', gates: ['spec', 'design', 'plan'], milestones: 2, lessonCauses: ['test.shared-state'] };
  const rec = M.recordOf(m1, info);
  assert.deepStrictEqual(rec, {
    v: 1, rec: 'feature', t: info.t, repo: 'a1b2c3d4', feature: '9f8e7d6c', tier: 'M', depth: 'standard', stack: ['dotnet', 'sqlserver'], forge: '1.0.0', origin: 'idea',
    tasks: 1, milestones: 2, gates: { proposed: 3, first_pass: 3, rejected: 0 }, rework: 0, verify_red: 1, denies: 3, reopened: 1,
    findings: { review: 1, attack: 0, human: 0, escape: 0 }, survivors: 0, agents: 1, corrections: 1,
    incidents: { total: 6, unexplained: 4, repeat: 1 }, lessons: { loaded: 2, recurred: 0, queued: 0 },
    idle: ['agent:attacker@spec'], minutes: { discover: 21, spec: 2, design: 2, plan: 2, build: 46 },
  });
  assert.strictEqual(JSON.stringify(rec).includes('database'), false, 'no incident text in a metric record');
});

test('feature record: rejected gates, survivors and a pause of more than 30 minutes', () => {
  const at = (min) => new Date(Date.parse('2026-12-06T10:00:00Z') + min * 60000).toISOString();
  const events = [
    { seq: 1, t: at(0), type: 'gate.proposed', data: { gate: 'spec' } },
    { seq: 2, t: at(10), type: 'gate.proposed', data: { gate: 'spec' } },
    { seq: 3, t: at(20), type: 'gate.proposed', data: { gate: 'spec' } },
    { seq: 4, t: at(25), type: 'gate.approved', data: { gate: 'spec' } },
    { seq: 5, t: at(200), type: 'gate.proposed', data: { gate: 'finish' } },
    { seq: 6, t: at(201), type: 'sabotage.run', data: { survived: 2, milestone: 1 } },
    { seq: 7, t: at(202), type: 'gate.proposed', data: { gate: 'finish' } },
  ];
  const rec = M.recordOf(events, { tier: 'S', gates: ['spec'] });
  assert.deepStrictEqual(rec.gates, { proposed: 5, first_pass: 0, rejected: 3 });
  assert.strictEqual(rec.survivors, 2);
  assert.deepStrictEqual(rec.minutes, { discover: 25, build: 2 }, 'the gap of 175 minutes is a pause');
  assert.strictEqual(rec.corrections, 3, 'three machine rejections: spec round 2 and 3, finish round 2');
});

test('feature record of a ctx: hashes instead of names', () => {
  const repo = makeRepo({ files: { 'src/app.js': 'x\n' } });
  try {
    const ctx = armFixture(repo, { feature: 'secret-name' });
    store.append(ctx, 'gate.denied', { tool: 'Edit', path: 'src/app.js', rule: 'G-LOCKED' });
    const rec = M.featureRecord(ctx);
    assert.match(rec.repo, /^[0-9a-f]{8}$/);
    assert.strictEqual(rec.feature, M.featureHash(rec.repo, 'secret-name'));
    assert.strictEqual(rec.denies, 1);
    assert.strictEqual(JSON.stringify(rec).includes('secret-name'), false);
    assert.strictEqual(M.repoHash(ctx), rec.repo, 'the repo hash is stable');
    assert.strictEqual(M.repoHash({ repo: null }), null);
  } finally {
    repo.cleanup();
  }
});

test('append and read: one line per record; append never throws', () => {
  const dir = path.join(home(), 'not yet');
  assert.strictEqual(M.append({ personal: dir }, feature(1)), null);
  assert.strictEqual(M.append({ personal: dir }, { v: 1, rec: 'slot', cause: 'other', count: 1 }), null);
  const data = M.read(dir);
  assert.deepStrictEqual([data.features.length, data.slots.length, data.bad, data.missing], [1, 1, 0, false]);
  const file = path.join(home(), 'a file');
  fs.writeFileSync(file, 'x');
  assert.match(M.append({ personal: file }, feature(1)), /^forge: the metrics record was not saved/);
  assert.deepStrictEqual(M.read(path.join(root, 'nothing here')), { features: [], slots: [], lessonEvents: [], bad: 0, missing: true });
});

test('trend-needs-5: no trend word below 5 values; more than 15% is up or down', () => {
  assert.strictEqual(M.trendWord([1, 2, 3, 4]), '');
  assert.strictEqual(M.trendWord([1, 1, 1, 2, 2]), 'up');
  assert.strictEqual(M.trendWord([2, 2, 5, 1, 1]), 'down');
  assert.strictEqual(M.trendWord([10, 10, 10, 11, 11]), 'flat');
  assert.strictEqual(M.trendWord([0, 0, 0, 0, 0]), 'flat');
  assert.strictEqual(M.trendWord([1, 1, null, 'x', 3, 3]), '');
});

test('tier-split: the view of 7 features', () => {
  const view = M.view(M.read(seven()), { ids: ['L-b2e631'] });
  assert.strictEqual(view[0], 'forge metrics: 7 features (tier M: 6, tier S: 1). Numbers come from scripts, not from the model.');
  assert.match(view[1], /^tier M, n=6 +last 3 +all 6 +trend$/);
  assert.match(view[2], /^gates approved at first try +83% +69% +up$/);
  assert.match(view[3], /^user corrections per task +0\.09 +0\.21 +down$/);
  assert.match(view[5], /^repeat rate \(cause had a lesson\) +10% +15% +down$/);
  assert.match(view[6], /^escaped defects per feature +0\.0 +0\.3 +down$/);
  assert.match(view[9], /^minutes per task \(clock\) +21 +28 +down$/);
  assert.strictEqual(view[10], 'tier S, n=1: 1 gate rejection, 0 rework, 0 escapes (no trend below 5 features)');
  assert.strictEqual(view[11], 'steps with no result most often: agent:attacker@spec 5 of 7, check:coldstart 2 of 7');
  assert.strictEqual(view.length, 12, 'a lesson that was loaded is not listed');
  const never = M.view(M.read(seven()), { ids: ['L-b2e631', 'L-11aa22'] });
  assert.strictEqual(never[12], 'lessons: 1 never loaded in 7 features (L-11aa22): narrow the tags or retire');
  assert.ok(view.length <= 40);

  const small = M.view(M.read(seven()), { tier: 'S' });
  assert.deepStrictEqual(small, ['forge metrics: 1 feature (tier S: 1). Numbers come from scripts, not from the model.', view[10]]);
  const last = M.view(M.read(seven()), { tier: 'M', last: 4 });
  assert.match(last[1], /^tier M, n=4: /, 'four features give no trend');
});

test('later-record-wins: a second record of the same repo and feature replaces the first', () => {
  const dir = home(lines([feature(1, { rework: 1 }), feature(2), feature(1, { rework: 7, t: '2026-12-02T10:00:00.000Z' })]));
  const data = M.read(dir);
  assert.deepStrictEqual(data.features.map((f) => [f.feature, f.rework]), [['00000002', 1], ['00000001', 7]]);
});

test('bad-lines-skipped: bad lines are counted, not read', () => {
  const dir = home(lines([feature(1), '{"v":1,"rec":"feature"', 'not json', { v: 1, rec: 'unknown' }, { v: 2, rec: 'feature' }, '']));
  const data = M.read(dir);
  assert.deepStrictEqual([data.features.length, data.bad], [1, 4]);
  assert.deepStrictEqual(M.view(data).slice(-1), ['skipped 4 bad lines']);
  assert.deepStrictEqual(M.view(M.read(home(''))), ['forge metrics: no finished feature yet']);
  assert.deepStrictEqual(M.view(M.read(path.join(root, 'none'))), ['forge metrics: no finished feature yet']);
});

test('tombstones: a dropped cause is silent until 2 later slot records have it', () => {
  const drop = { v: 1, rec: 'lesson', ev: 'dropped', cause: 'env.config', key: '5d6e7f80' };
  const slot = (cause) => ({ v: 1, rec: 'slot', cause, count: 1, sort: 'held' });
  assert.deepStrictEqual(M.tombstones(seven()), ['env.config']);
  assert.deepStrictEqual(M.tombstones(home(lines([slot('env.config'), slot('env.config'), drop]))), ['env.config'], 'slot records before the drop do not count');
  assert.deepStrictEqual(M.tombstones(home(lines([drop, slot('env.config'), slot('other')]))), ['env.config']);
  assert.deepStrictEqual(M.tombstones(home(lines([drop, slot('env.config'), 'junk', slot('env.config')]))), []);
  assert.deepStrictEqual(M.tombstones(home(lines([drop, slot('env.config'), slot('env.config'), drop]))), ['env.config'], 'a new drop starts the count again');
  assert.deepStrictEqual(M.tombstones(path.join(root, 'none')), []);
});

test('append-8-writers: 8 processes x 2,000 lines, every line parses', async () => {
  const dir = home();
  const code = `const m = require(process.argv[1]); const ctx = { personal: process.argv[2] };
    const pad = 'x'.repeat(300);
    for (let i = 0; i < 2000; i += 1) m.append(ctx, { v: 1, rec: 'slot', cause: 'other', writer: process.argv[3], i, pad });`;
  const codes = await Promise.all(Array.from({ length: 8 }, (unused, n) => new Promise((resolve) => {
    spawn(process.execPath, ['-e', code, LIB, dir, String(n)], { stdio: 'ignore' }).on('close', resolve);
  })));
  assert.deepStrictEqual(codes, Array(8).fill(0));
  const data = M.read(dir);
  assert.strictEqual(data.bad, 0);
  assert.strictEqual(data.slots.length, 16000);
  const seen = new Set(data.slots.map((rec) => rec.writer + ':' + rec.i));
  assert.strictEqual(seen.size, 16000);
});

test('findings: a human or escaped finding that was closed with missedBy and no verdict counts once', () => {
  let n = 0;
  const ev = (type, data) => ({ v: 1, seq: n += 1, t: '2026-12-06T10:00:00.000Z', type, by: 'cli', data });
  const events = [
    ev('finding.added', { id: 'FD-1', source: 'human', severity: 'major' }),
    ev('finding.closed', { id: 'FD-1', end: 'fixed', missedBy: 'review', cause: 'test.missing' }),
    ev('finding.added', { id: 'FD-2', source: 'ci', severity: 'major' }),
    ev('finding.judged', { id: 'FD-2', verdict: 'confirmed' }),
    ev('finding.closed', { id: 'FD-2', end: 'fixed', missedBy: 'verify', cause: 'test.missing' }),
    ev('finding.added', { id: 'FD-3', source: 'review', severity: 'major' }),
    ev('finding.closed', { id: 'FD-3', end: 'fixed', missedBy: 'review', cause: 'test.missing' }),
    ev('finding.added', { id: 'FD-4', source: 'bug', severity: 'major' }),
    ev('finding.closed', { id: 'FD-4', end: 'refuted', reason: 'not a defect' }),
  ];
  assert.deepStrictEqual(M.recordOf(events, { tier: 'S', gates: ['spec'] }).findings, { review: 0, attack: 0, human: 1, escape: 1 });
});
