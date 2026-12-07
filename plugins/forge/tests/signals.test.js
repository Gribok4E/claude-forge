'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, approveFixture, isolateGit } = require('./helpers/store');
const { makeFakeDocker, makeNoDocker } = require('./fixtures/09a/fake-docker');
const store = require('../scripts/lib/store');
const signals = require('../scripts/lib/signals');
const command = require('../scripts/commands/signals');

isolateGit();

const DOCS = path.join(__dirname, 'fixtures', '09a', 'docs');
const TRACE = '0af7651916cd43dd8448eb211c80319c';
const INSTANCE = 'shop-1a2b3c4d';
const PII = 'PIICANARY-' + 't1' + '-7';
const cleanups = [];
test.after(() => cleanups.forEach((fn) => fn()));
const noDocker = makeNoDocker();
cleanups.push(() => noDocker.cleanup());

function doc(name) {
  return fs.readFileSync(path.join(DOCS, name), 'utf8');
}

function setup(options) {
  const opts = Object.assign({ tier: 'M', spec: 'spec-good.md', design: 'design-good.md', plan: 'plan-good.md', approve: true }, options);
  const repo = makeRepo({ files: { 'README.md': 'shop\n', '.gitignore': '.dev/\n' } });
  cleanups.push(() => repo.cleanup());
  const ctx = armFixture(repo, { tier: opts.tier });
  if (opts.productKind) store.append(ctx, 'feature.updated', { extra: { productKind: opts.productKind } });
  for (const name of ['spec', 'design', 'plan']) {
    if (!opts[name]) continue;
    const text = opts[name].endsWith('.md') ? doc(opts[name]) : opts[name];
    repo.write(`docs/feat/${name}.md`, text);
    if (!opts.approve) continue;
    approveFixture(ctx, name, {});
    const file = path.join(ctx.feature.paths.approved, name, 'docs', 'feat', `${name}.md`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  ctx.reload();
  const lines = [];
  ctx.out = { line: (text) => lines.push(text), lines: (list) => lines.push(...list), finish() {} };
  return { repo, ctx, lines };
}

function ns(ms) {
  return String(BigInt(ms) * 1000000n);
}

function resource(service) {
  return { attributes: [{ key: 'service.name', value: { stringValue: service } }] };
}

function span(service, name, ms, extra) {
  const item = Object.assign({ traceId: TRACE, spanId: 'b7ad6b7169203331', name, startTimeUnixNano: ns(ms), endTimeUnixNano: ns(ms + 12) }, extra);
  return JSON.stringify({ resourceSpans: [{ resource: resource(service), scopeSpans: [{ scope: { name: 'Shop' }, spans: [item] }] }] });
}

function metric(service, name, attrs, ms, scope) {
  const attributes = Object.keys(attrs).map((key) => ({ key, value: typeof attrs[key] === 'boolean' ? { boolValue: attrs[key] } : { stringValue: attrs[key] } }));
  const point = { asInt: '1', timeUnixNano: ns(ms), attributes };
  return JSON.stringify({ resourceMetrics: [{ resource: resource(service), scopeMetrics: [{ scope: { name: scope || 'Shop' }, metrics: [{ name, sum: { dataPoints: [point] } }] }] }] });
}

function log(service, eventName, ms, extra) {
  const item = Object.assign({ timeUnixNano: ns(ms), severityNumber: 9, body: { stringValue: 'done' }, attributes: [{ key: 'event.name', value: { stringValue: eventName } }] }, extra);
  return JSON.stringify({ resourceLogs: [{ resource: resource(service), scopeLogs: [{ logRecords: [item] }] }] });
}

function goodTap(ms) {
  return [
    span('shop-api', 'POST /orders', ms),
    metric('shop-api', 'shop.orders.placed', { channel: 'web' }, ms),
    span('shop-worker', 'orders.process', ms, { spanId: 'c7ad6b7169203332', parentSpanId: 'b7ad6b7169203331' }),
    log('shop-worker', 'payment.refused', ms, { severityNumber: 17, traceId: TRACE, body: { stringValue: 'payment fake returned 503' } }),
  ];
}

function stack(w, options) {
  const opts = Object.assign({ startedAt: Date.now(), probe: TRACE, base: 'http://127.0.0.1:1' }, options);
  const run = Object.assign({
    schema: 1, instance: INSTANCE, runner: 'compose', isolated: false, startedAt: new Date(opts.startedAt).toISOString(), baseUrl: opts.base,
    services: {
      'shop-api': { role: 'app', url: opts.base, live: '/health/live', ready: '/health/ready' },
      'shop-worker': { role: 'app', url: opts.base, live: '/health/live', ready: '/health/ready' },
      db: { role: 'dependency', url: 'tcp://127.0.0.1:2' },
      otelcol: { role: 'telemetry' },
      dashboard: { role: 'monitor-ui', url: opts.base + '/ui' },
    },
    pids: [], tap: '.dev/tap/otlp.jsonl', results: '.dev/results', logs: '.dev/logs',
  }, opts.run);
  w.repo.write('.dev/run.json', JSON.stringify(run));
  if (opts.tap !== null) w.repo.write('.dev/tap/otlp.jsonl', (opts.tap || goodTap(opts.startedAt + 1000)).join('\n') + (opts.tapEnd === undefined ? '\n' : opts.tapEnd));
  if (opts.probe) w.repo.write('.dev/results/e2e/trace-probe.txt', opts.probe + '\n');
  w.repo.write('.dev/logs/app.log', 'started\n');
  return opts.startedAt;
}

function observe(w, options) {
  return signals.observe(w.ctx, Object.assign({ waitMs: 0, env: noDocker.env }, options));
}

function texts(result) {
  return result.problems.map((item) => item.text);
}

// #region Parse

test('signals: parseSpecSignals reads both forms, counts lines and marks withdrawn requirements', () => {
  const rows = signals.parseSpecSignals(doc('spec-good.md'));
  assert.deepStrictEqual(rows.map((row) => [row.id, row.valid, row.none, row.withdrawn]), [
    ['R-001', true, false, false], ['R-002', true, false, false], ['R-003', true, true, false], ['R-004', false, false, true],
  ]);
  assert.strictEqual(rows[0].ok, 'order placed');
  assert.strictEqual(rows[0].fail, 'order refused');
  assert.strictEqual(rows[2].reason, 'static page');
  const bad = signals.parseSpecSignals(doc('spec-bad.md').replace(/\n/g, '\r\n'));
  assert.deepStrictEqual(bad.map((row) => [row.id, row.count, row.valid]), [['R-001', 0, false], ['R-002', 2, true], ['R-003', 1, false]]);
});

test('signals: parseSignalTable reads mode, rows with closed lists, health and alerts', () => {
  const parsed = signals.parseSignalTable(doc('design-good.md'));
  assert.deepStrictEqual(parsed.problems, []);
  assert.strictEqual(parsed.mode, 'build');
  assert.deepStrictEqual(parsed.rows.map((row) => row.id), ['S-001', 'S-002', 'S-003', 'S-004', 'S-005']);
  assert.deepStrictEqual(parsed.rows[1].attributes, { channel: ['web', 'api'] });
  assert.deepStrictEqual(parsed.rows[1].for, ['R-001']);
  assert.strictEqual(parsed.rows[3].alert, 'orders-failing');
  assert.deepStrictEqual([parsed.rows[4].e2e, parsed.rows[4].reason], ['no', 'nightly job']);
  assert.deepStrictEqual(parsed.health.map((row) => [row.service, row.live, row.ready, row.dependencies]), [
    ['shop-api', '/health/live', '/health/ready', ['db']], ['shop-worker', '/health/live', '/health/ready', ['db']],
  ]);
  assert.deepStrictEqual(parsed.alerts, [{ name: 'orders-failing', path: 'ops/alerts/orders.yaml' }]);
  assert.deepStrictEqual(signals.parseSignalTable('# Design\n\ntext\n').problems.map((item) => item.text), ['section "Observability" is missing']);
});

// #endregion

// #region Lint

test('signals lint: spec, design, plan fixtures are green', () => {
  const w = setup({ approve: false });
  for (const gate of ['spec', 'design', 'plan']) {
    const result = signals.lint(w.ctx, gate);
    assert.deepStrictEqual(texts(result), [], gate);
    assert.strictEqual(result.ok, true);
  }
});

test('signals lint spec: a missing line, two lines and a wrong form are red with ID and line', () => {
  const w = setup({ approve: false, spec: 'spec-bad.md' });
  const result = signals.lint(w.ctx, 'spec');
  assert.strictEqual(result.ok, false);
  assert.deepStrictEqual(result.problems.map((item) => [item.id, item.line, item.file]), [
    ['R-001', 5, 'docs/feat/spec.md'], ['R-002', 11, 'docs/feat/spec.md'], ['R-003', 15, 'docs/feat/spec.md'],
  ]);
  assert.match(result.problems[0].text, /R-001 has no "Signals:" line/);
  assert.match(result.problems[1].text, /2 "Signals:" lines/);
  assert.match(result.problems[2].text, /ok=<words>; fail=<words>/);
});

test('signals lint spec: tier S checks only the requirements that the change adds or edits', () => {
  const before = doc('spec-good.md').replace('Signals: ok=order placed; fail=order refused\n', '');
  const w = setup({ tier: 'S', spec: before, design: null, plan: null });
  assert.deepStrictEqual(texts(signals.lint(w.ctx, 'spec')), []);
  w.repo.write('docs/feat/spec.md', before.replace('### R-003 Static help page', '### R-003 Static help page, new title').replace('Signals: none (static page)\n', ''));
  assert.deepStrictEqual(signals.lint(w.ctx, 'spec').problems.map((item) => item.id), ['R-003']);
});

test('signals lint design: each check of the bad fixture is red', () => {
  const w = setup({ approve: false, design: 'design-bad.md' });
  const result = signals.lint(w.ctx, 'design');
  assert.strictEqual(result.ok, false);
  const all = texts(result).join('\n');
  for (const want of [
    /Mode "build \| adopt" is not "build" or "adopt"/,
    /metric name "OrdersPlaced" must be lower case with dots/,
    /attribute "channel" has no closed list/,
    /Kind "counter" is not metric, log or span/,
    /e2e "maybe" is not "yes" or "no \(<reason>\)"/,
    /e2e "no" needs a reason/,
    /name "POST \/orders" is also the name of S-001/,
    /"S-9" is not a signal ID/,
    /R-002 has signals in spec\.md but no row names it in "For"/,
    /service shop-worker has no signal row with "For: service:shop-worker"/,
    /hard dependency "redis" of shop-api is not a component of "Local stack"/,
  ]) assert.match(all, want);
  assert.ok(result.problems.every((item) => item.file === 'docs/feat/design.md' && item.level === 'error' && typeof item.msg === 'string'));
  assert.deepStrictEqual(result.warnings.map((item) => item.text), ['R-001 has 4 signal rows, more than 2']);
});

test('signals lint design: wrong columns, a missing health table and a long section are red', () => {
  const good = doc('design-good.md');
  const w = setup({ approve: false, design: good.replace('| ID | Kind | Name | Attributes | For | Alert | e2e |', '| ID | Kind | Name | Attributes | For | e2e | Alert |') });
  assert.match(texts(signals.lint(w.ctx, 'design')).join('\n'), /the Signals table must have the columns ID \| Kind \| Name \| Attributes \| For \| Alert \| e2e/);
  const noHealth = good.replace(/### Health[\s\S]*?### Signals/, '### Signals');
  w.repo.write('docs/feat/design.md', noHealth);
  assert.deepStrictEqual(texts(signals.lint(w.ctx, 'design')), ['the health table is missing (columns: Service | Live | Ready | Hard dependencies)']);
  w.repo.write('docs/feat/design.md', good.replace('### Not verified\n', '### Not verified\n' + '- one more line\n'.repeat(40)));
  assert.match(texts(signals.lint(w.ctx, 'design')).join('\n'), /section "Observability" has \d+ lines, at most 40/);
});

test('signals lint design: a cli product needs no health table', () => {
  const noHealth = doc('design-good.md').replace(/### Health[\s\S]*?### Signals/, '### Signals').replace(/## DS-05 Local stack[\s\S]*?## DS-06/, '## DS-06');
  const w = setup({ approve: false, design: noHealth, productKind: 'cli' });
  assert.deepStrictEqual(texts(signals.lint(w.ctx, 'design')), []);
});

test('signals lint design: a section with "n/a: <reason>" or "inherits: architecture" is not red', () => {
  const good = doc('design-good.md');
  const na = good.replace(/(## DS-06 Observability\n)[\s\S]*?(## DS-07)/, '$1\nn/a: no signal changes in this feature\n\n$2');
  const w = setup({ approve: false, design: na });
  assert.deepStrictEqual(texts(signals.lint(w.ctx, 'design')), []);
  assert.strictEqual(signals.parseSignalTable(na).na, true);
  const inherits = good.replace(/(## DS-05 Local stack\n)[\s\S]*?(## DS-06 Observability\n)[\s\S]*?(## DS-07)/, '$1\ninherits: architecture\n\n$2\ninherits: architecture\n\n$3');
  w.repo.write('docs/feat/design.md', inherits);
  assert.deepStrictEqual(texts(signals.lint(w.ctx, 'design')), []);
  assert.deepStrictEqual([signals.designSignals(w.ctx, inherits).inherits, signals.designSignals(w.ctx, inherits).merged], [true, false]);
  w.repo.write('docs/feat/design.md', good.replace('Mode: build', 'n/a: later\nMode: build'));
  assert.deepStrictEqual(texts(signals.lint(w.ctx, 'design')), []);
  w.repo.write('docs/feat/design.md', good.replace('Mode: build\n', ''));
  assert.deepStrictEqual(texts(signals.lint(w.ctx, 'design')), ['the line "Mode: build" or "Mode: adopt" is missing']);
});

test('signals lint design: "inherits: architecture" reads the tables of the program and checks the rows of the feature against them', (t) => {
  const good = doc('design-good.md');
  const inherits = good.replace(/(## DS-05 Local stack\n)[\s\S]*?(## DS-06 Observability\n)[\s\S]*?(## DS-07)/, '$1\ninherits: architecture\n\n$2\ninherits: architecture\n\n$3');
  const w = setup({ approve: false, design: inherits });
  w.repo.write('docs/prog/architecture.md', good);
  const program = require('../scripts/lib/program');
  const real = program.programOf;
  program.programOf = () => ({ name: 'prog', dir: path.join(w.repo.top, 'no-control'), docsRel: 'docs/prog', own: false });
  t.after(() => { program.programOf = real; });
  const merged = signals.designSignals(w.ctx, inherits);
  assert.strictEqual(merged.merged, true);
  assert.strictEqual(merged.mode, 'build');
  assert.deepStrictEqual(merged.rows.map((row) => row.id), ['S-001', 'S-002', 'S-003', 'S-004', 'S-005']);
  assert.deepStrictEqual(merged.health.map((row) => row.service), ['shop-api', 'shop-worker']);
  assert.deepStrictEqual(texts(signals.lint(w.ctx, 'design')), []);
  const own = inherits.replace('## DS-07', '### Health\n\n| Service | Live | Ready | Hard dependencies |\n|---|---|---|---|\n| shop-api | /health/live | /health/ready | db, redis |\n\n## DS-07');
  w.repo.write('docs/feat/design.md', own);
  assert.deepStrictEqual(texts(signals.lint(w.ctx, 'design')), ['hard dependency "redis" of shop-api is not a component of "Local stack"']);
  assert.deepStrictEqual(signals.designSignals(w.ctx, own).health.map((row) => [row.service, row.dependencies]), [['shop-worker', ['db']], ['shop-api', ['db', 'redis']]]);
  w.repo.write('docs/prog/architecture.md', good.replace(/\| S-003 [^\n]*\n/, ''));
  w.repo.write('docs/feat/design.md', inherits);
  assert.notDeepStrictEqual(texts(signals.lint(w.ctx, 'design')), []);
});

test('signals lint plan: a signal without a milestone, missing tap lines and a late alert task are red', () => {
  const w = setup({ approve: false, plan: 'plan-bad.md' });
  const result = signals.lint(w.ctx, 'plan');
  assert.deepStrictEqual(texts(result), [
    'S-003 is not in the coverage map of a milestone',
    'S-004: no task in or before M1 has the rule file ops/alerts/orders.yaml in "files"',
    'the verify block has no "tap:" line',
    'the verify block has no "monitor-ui:" line',
  ]);
  const cli = setup({ approve: false, plan: 'plan-bad.md', productKind: 'library' });
  assert.ok(!texts(signals.lint(cli.ctx, 'plan')).join('\n').includes('tap'));
});

test('signals lint plan: an alert without a rule file under ops/alerts/ is red', () => {
  const w = setup({ approve: false, design: doc('design-good.md').replace('- orders-failing: ops/alerts/orders.yaml', 'none') });
  assert.deepStrictEqual(texts(signals.lint(w.ctx, 'plan')), ['S-004: alert "orders-failing" has no rule file under ops/alerts/ in the "Alerts" list of design.md']);
});

test('signals lint: a missing document is red with the exact refusal text and does not throw', () => {
  const w = setup({ approve: false, design: null });
  const result = signals.lint(w.ctx, 'design');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.refused, 'signals lint: docs/feat/design.md not found for gate design.');
  assert.deepStrictEqual(texts(result), [result.refused]);
  assert.strictEqual(signals.lint(w.ctx, 'plan').refused, 'signals lint: docs/feat/design.md not found for gate plan.');
  assert.throws(() => signals.lint(w.ctx, 'm1'), { code: 'EGATE' });
});

test('signals lint command: prints the head line and the problems, appends signals.linted', async () => {
  const w = setup({ approve: false, spec: 'spec-bad.md' });
  assert.strictEqual(await command.run(w.ctx, ['lint']), 1);
  assert.strictEqual(w.lines[0], 'signals lint spec: red, 3 problems');
  assert.strictEqual(w.lines[1], ' red docs/feat/spec.md:5 R-001 has no "Signals:" line');
  assert.strictEqual(w.lines.length, 4);
  assert.deepStrictEqual(store.lastEvent(w.ctx, 'signals.linted').data, { ok: false, tree: w.ctx.live.tree(), gate: 'spec', result: 'red', problems: 3, warnings: 0 });
  const good = setup({ approve: false });
  assert.strictEqual(await command.run(good.ctx, ['lint', '--gate', 'design']), 0);
  assert.deepStrictEqual(good.lines, ['signals lint design: green, 0 problems']);
  const none = setup({ approve: false, plan: null });
  assert.strictEqual(await command.run(none.ctx, ['lint', '--gate=plan']), 1);
  assert.deepStrictEqual(none.lines, ['signals lint: docs/feat/plan.md not found for gate plan.']);
  await assert.rejects(() => command.run(good.ctx, ['lint', '--gate', 'finish']), { exit: 2 });
  await assert.rejects(() => command.run(good.ctx, ['look']), { exit: 2 });
});

test('signals lint: the default gate is the first document gate that is not approved', () => {
  const w = setup({ approve: false });
  assert.strictEqual(signals.defaultGate(w.ctx), 'spec');
  approveFixture(w.ctx, 'spec', {});
  w.ctx.reload();
  assert.strictEqual(signals.defaultGate(w.ctx), 'design');
});

// #endregion

// #region Observe

test('signals observe: a full tap is green; record and event are written', async () => {
  const w = setup();
  stack(w);
  const record = await observe(w);
  assert.deepStrictEqual(record.problems, []);
  assert.strictEqual(record.result, 'green');
  assert.strictEqual(record.kind, 'signals-observe');
  assert.deepStrictEqual(record.signals.map((item) => [item.id, item.seen, item.e2e]), [
    ['S-001', true, undefined], ['S-002', true, undefined], ['S-003', true, undefined], ['S-004', true, undefined], ['S-005', undefined, 'no'],
  ]);
  assert.deepStrictEqual(record.traceProbe, { id: TRACE, services: ['shop-api', 'shop-worker'], errorLog: true });
  assert.deepStrictEqual(record.tap, { lines: 4, cutLastLine: false });
  assert.deepStrictEqual(record.notVerified, ['R-003']);
  const stored = JSON.parse(fs.readFileSync(path.join(w.ctx.feature.dir, ...record.record.split('/')), 'utf8'));
  assert.strictEqual(stored.result, 'green');
  assert.match(record.record, /^evidence\/signals-observe-[0-9a-f]{1,12}\.json$/);
  const event = store.lastEvent(w.ctx, 'signals.observed');
  assert.deepStrictEqual(event.data, { ok: true, result: 'green', tree: record.tree, milestone: null, seen: 4, skipped: 1, markerHits: 0, leaks: 0, record: record.record });
  const lines = signals.observeLines(record);
  assert.match(lines[0], /^signals observe green {2}- {2}5 signals: 4 seen, 1 "e2e: no" {2}waited 0 s$/);
  assert.ok(lines.includes(` trace probe: ${TRACE} in shop-api, shop-worker; error log found`));
  assert.ok(lines.includes(' not verified: R-003 has no executed e2e path'));
  assert.ok(lines.length <= 40);
});

test('signals observe: missing signal, value outside the list, marker hit, empty tap are red', async () => {
  const at = Date.now() + 600000;
  const missing = setup();
  stack(missing, { tap: goodTap(at).filter((line) => !line.includes('shop.orders.placed')) });
  let record = await observe(missing);
  assert.strictEqual(record.result, 'red');
  assert.deepStrictEqual(record.problems, ['S-002 metric "shop.orders.placed" was not seen in the tap']);
  assert.strictEqual(store.lastEvent(missing.ctx, 'signals.observed').data.ok, false);

  const outside = setup();
  stack(outside, { tap: goodTap(at).concat([metric('shop-api', 'shop.orders.placed', { channel: 'fax' }, at)]) });
  record = await observe(outside);
  assert.strictEqual(record.result, 'red');
  assert.deepStrictEqual(record.outsideLists, ['shop.orders.placed channel=fax']);

  const marker = setup();
  stack(marker, { tap: goodTap(at).concat([log('shop-api', 'user.login', at, { body: { stringValue: `user ${PII}` } })]) });
  marker.repo.write('.dev/logs/app.log', `line\nmail of ${PII}\n`);
  record = await observe(marker);
  assert.strictEqual(record.result, 'red');
  assert.deepStrictEqual(record.markers, [
    { file: '.dev/tap/otlp.jsonl', line: 5, class: 'PIICANARY' }, { file: '.dev/logs/app.log', line: 2, class: 'PIICANARY' },
  ]);
  assert.ok(!JSON.stringify(record).includes(PII) && !signals.observeLines(record).join('\n').includes(PII));
  assert.strictEqual(store.lastEvent(marker.ctx, 'signals.observed').data.markerHits, 2);
  assert.strictEqual(store.lastEvent(marker.ctx, 'signals.observed').data.leaks, 2);

  const empty = setup();
  stack(empty, { tap: [] });
  record = await observe(empty);
  assert.strictEqual(record.result, 'red');
  assert.strictEqual(record.problems[0], 'no telemetry in the tap');

  const gone = setup();
  stack(gone, { tap: null });
  record = await observe(gone);
  assert.strictEqual(record.result, 'red');
  assert.strictEqual(record.problems[0], 'no telemetry in the tap');
});

test('signals observe: an overflow point and a broken line are red; a cut last line is ignored', async () => {
  const at = Date.now() + 600000;
  const w = setup();
  stack(w, { tap: goodTap(at).concat([metric('shop-api', 'shop.orders.placed', { 'otel.metric.overflow': true }, at)]) });
  let record = await observe(w);
  assert.strictEqual(record.overflow, 1);
  assert.strictEqual(record.result, 'red');

  const broken = setup();
  const lines = goodTap(at);
  stack(broken, { tap: [lines[0], '{"resourceSpans":[', ...lines.slice(1)] });
  record = await observe(broken);
  assert.deepStrictEqual(record.problems, ['tap is corrupt at line 2']);

  const cut = setup();
  stack(cut, { tap: goodTap(at).concat(['{"resourceLogs":[{"scopeLogs":[{"logRecords":[{"body":{"stringVal']), tapEnd: '' });
  record = await observe(cut);
  assert.strictEqual(record.result, 'green');
  assert.deepStrictEqual(record.tap, { lines: 4, cutLastLine: true });
});

test('signals observe: old records do not count; a stack older than HEAD is refused', async () => {
  const w = setup();
  const started = stack(w, { tap: goodTap(Date.now() - 3600000) });
  let record = await observe(w);
  assert.strictEqual(record.result, 'red');
  assert.strictEqual(record.problems[0], 'no telemetry in the tap');
  record = await observe(w, { since: new Date(started - 7200000).toISOString() });
  assert.strictEqual(record.result, 'green');
  const mixed = goodTap(started - 3600000).slice(0, 2).concat(goodTap(started + 500).slice(2));
  w.repo.write('.dev/tap/otlp.jsonl', mixed.join('\n') + '\n');
  record = await observe(w);
  assert.deepStrictEqual(record.signals.filter((item) => item.seen === false).map((item) => item.id), ['S-001', 'S-002']);

  const old = setup();
  stack(old, { startedAt: Date.parse('2020-01-01T00:00:00.000Z') });
  await assert.rejects(() => observe(old), {
    code: 'EOBSREFUSED', exit: 1,
    message: 'signals observe: the stack was started before the last commit (2020-01-01T00:00:00.000Z). Run ./dev down, ./dev up and ./dev e2e again.',
  });
});

test('signals observe: refusals for no run file, no tap and no approved design; tier S without a tap is skipped', async () => {
  const w = setup();
  await assert.rejects(() => observe(w), { code: 'EOBSREFUSED', message: 'signals observe: the stack is not up (.dev/run.json is missing). Run ./dev up and ./dev e2e first.' });
  stack(w, { run: { tap: undefined } });
  await assert.rejects(() => observe(w), { code: 'EOBSREFUSED', message: 'signals observe: no tap in .dev/run.json. Not verified.' });
  stack(w, { run: { tap: '../outside.jsonl' } });
  await assert.rejects(() => observe(w), { code: 'EOBSREFUSED' });
  assert.strictEqual(await command.run(w.ctx, ['observe', '--wait', '0']), 1);
  assert.deepStrictEqual(w.lines, ['signals observe: no tap in .dev/run.json. Not verified.']);

  const draft = setup({ approve: false });
  stack(draft);
  await assert.rejects(() => observe(draft), { code: 'EOBSREFUSED', message: 'signals observe: no approved design.md. Approve the design gate first.' });

  const small = setup({ tier: 'S', design: null, plan: null });
  stack(small, { run: { tap: undefined }, probe: null });
  const record = await observe(small);
  assert.strictEqual(record.result, 'skipped');
  assert.strictEqual(record.reason, 'signals observe: no tap in .dev/run.json. Not verified.');
  assert.deepStrictEqual(store.lastEvent(small.ctx, 'signals.observed').data.result, 'skipped');
  assert.strictEqual(await command.run(small.ctx, ['observe']), 0);
});

test('signals observe: trace probe needs every service and an error log', async () => {
  const at = Date.now() + 600000;
  const w = setup();
  const other = 'ffffffffffffffffffffffffffffffff';
  stack(w, { tap: goodTap(at).map((line) => (line.includes('orders.process') ? line.replace(TRACE, other) : line)) });
  let record = await observe(w);
  assert.strictEqual(record.result, 'red');
  assert.deepStrictEqual(record.problems, ['trace probe: no span of shop-worker has the trace id']);

  const quiet = setup();
  stack(quiet, { tap: goodTap(at).map((line) => line.replace('"severityNumber":17', '"severityNumber":9')) });
  record = await observe(quiet);
  assert.deepStrictEqual(record.problems, ['trace probe: no error log (severity 17 or higher) has the trace id']);

  const none = setup();
  stack(none, { probe: null });
  record = await observe(none);
  assert.deepStrictEqual(record.problems, ['trace probe: .dev/results/e2e/trace-probe.txt is missing']);
  record = await observe(none, { milestone: 'M0' });
  assert.strictEqual(record.result, 'green');

  const bad = setup();
  stack(bad, { probe: 'not-an-id' });
  record = await observe(bad);
  assert.deepStrictEqual(record.problems, ['trace probe: trace-probe.txt does not hold a 32-hex trace id']);
});

test('signals observe: only signals of the milestones up to Mn are needed; unlisted product metrics are listed, not red', async () => {
  const at = Date.now() + 600000;
  const w = setup();
  const tap = goodTap(at).filter((line) => !line.includes('"event.name"')).concat([
    log('shop-worker', 'other.event', at, { severityNumber: 17, traceId: TRACE }),
    metric('shop-api', 'shop.cart.size', {}, at),
    metric('shop-api', 'http.server.request.duration', { 'http.route': '/orders/1001' }, at, 'OpenTelemetry.Instrumentation.AspNetCore'),
  ]);
  stack(w, { tap });
  let record = await observe(w, { milestone: 'M1' });
  assert.strictEqual(record.result, 'green');
  assert.strictEqual(record.milestone, 'M1');
  assert.deepStrictEqual(record.signals.map((item) => item.id), ['S-001', 'S-002', 'S-003']);
  assert.deepStrictEqual(record.unlisted, ['shop.cart.size']);
  assert.deepStrictEqual(record.report.rawRoutes, ['/orders/1001']);
  assert.strictEqual(record.report.series, 3);
  assert.strictEqual(store.lastEvent(w.ctx, 'signals.observed').data.milestone, 1);
  record = await observe(w, { milestone: 'M2' });
  assert.deepStrictEqual(record.problems, ['S-004 log "payment.refused" was not seen in the tap']);
});

test('signals observe: it polls until the signal arrives', async () => {
  const at = Date.now() + 600000;
  const w = setup();
  const all = goodTap(at);
  stack(w, { tap: all.slice(0, 3) });
  setTimeout(() => fs.appendFileSync(path.join(w.repo.top, '.dev', 'tap', 'otlp.jsonl'), all[3] + '\n'), 1500);
  const record = await observe(w, { waitMs: 20000, pollMs: 50 });
  assert.strictEqual(record.result, 'green');
  assert.ok(record.waitedMs >= 100 && record.waitedMs < 15000);
});

test('signals observe: a cli product needs no stack; only the captured output is scanned', async () => {
  const w = setup({ productKind: 'cli' });
  let record = await observe(w);
  assert.strictEqual(record.result, 'green');
  w.repo.write('.dev/logs/run.log', `name ${PII}\n`);
  record = await observe(w);
  assert.strictEqual(record.result, 'red');
  assert.deepStrictEqual(record.markers, [{ file: '.dev/logs/run.log', line: 1, class: 'PIICANARY' }]);
});

test('signals observe: a marker in the client bundle folder is a hit', async () => {
  const w = setup();
  stack(w);
  w.repo.write('web/dist/app.js', `const x = "${PII}";\n`);
  w.repo.write('web/dist/logo.png', PII);
  const record = await observe(w, { bundleDir: 'web/dist' });
  assert.deepStrictEqual(record.markers, [{ file: 'web/dist/app.js', line: 1, class: 'PIICANARY' }]);
});

// #endregion

// #region Drill

function healthServer(fake, mode) {
  const stopped = () => {
    const out = new Set();
    for (const call of fake.calls()) {
      if (call[3] === 'stop') out.add(call[4]);
      if (call[3] === 'start') out.delete(call[4]);
    }
    return out;
  };
  const server = http.createServer((req, res) => {
    const down = stopped();
    let code = 200;
    if (req.url === '/health/ready' && mode !== 'always-ready' && down.has('db')) code = 503;
    if (req.url === '/ui' && down.has('dashboard')) code = 502;
    res.writeHead(code, { connection: 'close' });
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      cleanups.push(() => server.close());
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

async function drillWorld(mode, rules, setupOptions) {
  const fake = makeFakeDocker(rules || [{ args: 'compose', code: 0 }]);
  cleanups.push(() => fake.cleanup());
  const { server, base } = await healthServer(fake, mode);
  const w = setup(setupOptions);
  stack(w, { base });
  const options = { env: fake.env, pollMs: 20, downMs: 400, upMs: 3000, httpMs: 500 };
  return { w, fake, server, options };
}

function composeCalls(fake) {
  return fake.calls().map((call) => call.slice(3).join(' '));
}

test('signals drill: green run stops and starts each dependency and the monitoring', async () => {
  const d = await drillWorld('real');
  const record = await signals.drill(d.w.ctx, d.options);
  d.server.close();
  assert.strictEqual(record.result, 'green');
  assert.deepStrictEqual(record.dependencies.map((item) => [item.service, item.ok, item.liveStayed200]), [['db', true, true]]);
  assert.deepStrictEqual(record.monitoringStopped.stopped, ['otelcol', 'dashboard']);
  assert.strictEqual(record.monitoringStopped.ok, true);
  assert.strictEqual(record.monitoringStopped.uiBack, true);
  assert.deepStrictEqual(composeCalls(d.fake), ['stop db', 'start db', 'stop otelcol', 'stop dashboard', 'start otelcol', 'start dashboard']);
  assert.ok(d.fake.calls().every((call) => call[0] === 'compose' && call[1] === '-p' && call[2] === INSTANCE && call.length === 5));
  assert.deepStrictEqual(store.lastEvent(d.w.ctx, 'signals.drilled').data, { ok: true, result: 'green', tree: record.tree, record: record.record });
  assert.match(record.record, /^evidence\/signals-drill-/);
  const lines = signals.drillLines(record);
  assert.strictEqual(lines[0], 'signals drill green');
  assert.match(lines[1], /^ ok db: ready 503 after \d+ s, live 200, back after \d+ s$/);
  assert.match(lines[2], /^ ok monitoring stopped \(otelcol, dashboard\): .* passed, dashboard back$/);
});

test('signals drill: restores services after a failure', async () => {
  const d = await drillWorld('always-ready');
  const record = await signals.drill(d.w.ctx, d.options);
  assert.strictEqual(record.result, 'red');
  assert.deepStrictEqual(record.dependencies.map((item) => [item.service, item.ok, item.ready503AfterMs]), [['db', false, null]]);
  assert.deepStrictEqual(composeCalls(d.fake).filter((text) => text.startsWith('start')).sort(), ['start dashboard', 'start db', 'start otelcol']);
  assert.deepStrictEqual(record.notRestored, []);
  assert.strictEqual(store.lastEvent(d.w.ctx, 'signals.drilled').data.ok, false);

  const failing = await drillWorld('real', [{ args: `compose -p ${INSTANCE} start db`, code: 1 }, { args: 'compose', code: 0 }]);
  const second = await signals.drill(failing.w.ctx, failing.options);
  failing.server.close();
  d.server.close();
  assert.strictEqual(second.result, 'red');
  assert.deepStrictEqual(second.notRestored, ['db']);
  assert.strictEqual(composeCalls(failing.fake).filter((text) => text === 'start db').length, 2);
  assert.ok(signals.drillLines(second).includes(' red: could not start again: db. Run ./dev up.'));

  const crash = await drillWorld('real');
  crash.server.close();
  const third = await signals.drill(crash.w.ctx, Object.assign({}, crash.options, { downMs: 100, upMs: 100 }));
  assert.strictEqual(third.result, 'red');
  assert.deepStrictEqual(composeCalls(crash.fake).filter((text) => text.startsWith('start')).sort(), ['start dashboard', 'start db', 'start otelcol']);
});

test('signals drill: the smoke path of the plan runs through the launcher with the given environment', { skip: process.platform === 'win32' }, async () => {
  const plan = doc('plan-good.md').replace('final: ./dev verify\n', 'final: ./dev verify\nsmoke: e2e/smoke.spec.ts\n');
  assert.notStrictEqual(plan, doc('plan-good.md'));
  const d = await drillWorld('real', null, { plan });
  const dev = path.join(d.w.repo.top, 'dev');
  fs.writeFileSync(dev, '#!/bin/sh\necho "$@ marker=$SMOKE_MARKER" >> "${0%/*}/.dev/smoke.txt"\nexit "${SMOKE_EXIT:-0}"\n');
  fs.chmodSync(dev, 0o755);
  const env = Object.assign({}, d.fake.env, { SMOKE_MARKER: 'given' });
  const record = await signals.drill(d.w.ctx, Object.assign({}, d.options, { env }));
  assert.strictEqual(record.result, 'green');
  assert.strictEqual(record.monitoringStopped.smoke, 'e2e/smoke.spec.ts');
  assert.strictEqual(record.monitoringStopped.smokeBy, 'e2e');
  assert.strictEqual(fs.readFileSync(path.join(d.w.repo.top, '.dev', 'smoke.txt'), 'utf8'), 'e2e --only e2e/smoke.spec.ts marker=given\n');

  const red = await signals.drill(d.w.ctx, Object.assign({}, d.options, { env: Object.assign({}, env, { SMOKE_EXIT: '1' }) }));
  d.server.close();
  assert.strictEqual(red.result, 'red');
  assert.strictEqual(red.monitoringStopped.ok, false);
  assert.ok(composeCalls(d.fake).slice(-2).every((text) => text.startsWith('start')));
});

test('signals drill: refusals and skipped runs', async () => {
  const cli = setup({ productKind: 'cli' });
  await assert.rejects(() => signals.drill(cli.ctx), { code: 'EDRILLREFUSED', skipped: true, exit: 0, message: 'signals drill: not for a cli or library product.' });
  assert.strictEqual(store.lastEvent(cli.ctx, 'signals.drilled').data.result, 'skipped');
  assert.strictEqual(await command.run(cli.ctx, ['drill']), 0);
  assert.deepStrictEqual(cli.lines, ['signals drill: not for a cli or library product.']);

  const w = setup();
  await assert.rejects(() => signals.drill(w.ctx), { code: 'EDRILLREFUSED', skipped: false, exit: 1, message: 'signals drill: the stack is not up.' });
  assert.strictEqual(await command.run(w.ctx, ['drill']), 1);
  stack(w, { run: { runner: 'aspire' } });
  await assert.rejects(() => signals.drill(w.ctx), { skipped: true, message: 'signals drill: runner "aspire" is not supported (compose only). Not verified.' });
  stack(w, { base: 'http://shop.example.com' });
  await assert.rejects(() => signals.drill(w.ctx), { skipped: false, message: 'signals drill: a service URL is not local. Refused.' });
  stack(w, { run: { instance: 'shop; rm' } });
  await assert.rejects(() => signals.drill(w.ctx), { code: 'EDRILLREFUSED', skipped: false });
  assert.strictEqual(store.events(w.ctx, { type: 'signals.drilled' }).length, 1);
});

// #endregion

// #region Trace

function traceTap(w, lines) {
  return w.repo.write('.dev/tap/otlp.jsonl', lines.join('\n') + '\n');
}

test('signals trace: at most 40 lines, markers masked', async () => {
  const w = setup({ approve: false });
  const lines = [];
  for (let i = 0; i < 500; i += 1) {
    const id = String(i + 1).padStart(16, '0');
    const parent = i === 0 ? '' : String(i).padStart(16, '0');
    lines.push(span(i % 2 === 0 ? 'shop-api' : 'shop-worker', `step ${i}`, 1000 + i, { spanId: id, parentSpanId: parent, status: { code: i === 0 ? 2 : 0 } }));
  }
  lines.push(span('shop-api', 'other trace', 5, { traceId: 'ffffffffffffffffffffffffffffffff' }));
  lines.push(log('shop-worker', 'payment.refused', 2000, { traceId: TRACE, severityNumber: 17, body: { stringValue: `refused for ${PII} ` + 'x'.repeat(300) } }));
  const file = traceTap(w, lines);
  const result = await signals.trace(file, TRACE.toUpperCase(), { expect: ['shop-api', 'billing'] });
  assert.strictEqual(result.found, true);
  assert.strictEqual(result.spans.length, 500);
  assert.strictEqual(result.logs.length, 1);
  assert.deepStrictEqual(result.missingServices, ['billing']);
  const out = signals.traceLines(result);
  assert.strictEqual(out.length, 40);
  assert.strictEqual(out[0], 'shop-api  step 0  12 ms  error');
  assert.strictEqual(out[1], ' shop-worker  step 1  12 ms  unset');
  assert.match(out[39], /^\.\.\. and 462 more lines \(500 spans, 1 logs\)$/);

  const short = await signals.trace(traceTap(w, [lines[0], lines[501]]), TRACE);
  const text = signals.traceLines(short);
  assert.strictEqual(text.length, 2);
  assert.match(text[1], /^log sev=17 shop-worker payment\.refused: refused for <PIICANARY> x+$/);
  assert.ok(text[1].length <= 'log sev=17 shop-worker payment.refused: '.length + 120);
  assert.ok(!text.join('\n').includes(PII));
});

test('signals trace command: exit codes, texts and the signals.traced event', async () => {
  const w = setup({ approve: false });
  stack(w);
  assert.strictEqual(await command.run(w.ctx, ['trace', TRACE]), 0);
  assert.deepStrictEqual(w.lines.slice(0, 2), ['shop-api  POST /orders  12 ms  unset', ' shop-worker  orders.process  12 ms  unset']);
  assert.deepStrictEqual(store.lastEvent(w.ctx, 'signals.traced').data, { ok: true, tree: w.ctx.live.tree(), spans: 2, logs: 1, missing: [] });
  w.lines.length = 0;
  assert.strictEqual(await command.run(w.ctx, ['trace', 'f'.repeat(32), '--tap', '.dev/tap/otlp.jsonl']), 1);
  assert.deepStrictEqual(w.lines, ['signals trace: no span with this id in .dev/tap/otlp.jsonl.']);
  w.lines.length = 0;
  assert.strictEqual(await command.run(w.ctx, ['trace', TRACE, '--expect', 'shop-api,billing']), 1);
  assert.strictEqual(w.lines[w.lines.length - 1], 'signals trace: no span from billing.');
  assert.strictEqual(store.lastEvent(w.ctx, 'signals.traced').data.ok, false);
  await assert.rejects(() => command.run(w.ctx, ['trace', 'abc']), { exit: 2, message: 'signals trace: the trace id must be 32 hex characters.' });
  await assert.rejects(() => command.run(w.ctx, ['trace']), { exit: 2 });
  await assert.rejects(() => command.run(w.ctx, ['trace', TRACE, '--tap', 'no/such.jsonl']), { exit: 1, message: 'signals trace: the tap file no/such.jsonl does not exist.' });
  fs.rmSync(path.join(w.repo.top, '.dev', 'run.json'));
  await assert.rejects(() => command.run(w.ctx, ['trace', TRACE]), { exit: 1 });
  await assert.rejects(() => signals.trace('x', 'zz'), { code: 'ETRACEID' });
});

// #endregion

// #region Not verified

test('signals: notVerifiedEntries holds the fixed lines and the lines of the last records', async () => {
  const w = setup();
  const fixed = signals.notVerifiedEntries(w.ctx);
  for (const want of ['clean machine (tool caches are reused)', 'other operating systems', 'performance and load', 'git submodules and LFS files in the clean clone', 'alert rule tests']) {
    assert.ok(fixed.includes(want), want);
  }
  stack(w);
  await observe(w);
  assert.ok(signals.notVerifiedEntries(w.ctx).includes('requirements without an executed e2e path: R-003'));
  const cli = setup({ productKind: 'cli' });
  await assert.rejects(() => signals.drill(cli.ctx), { skipped: true });
  assert.ok(signals.notVerifiedEntries(cli.ctx).includes('health drill (signals drill was skipped)'));
  assert.strictEqual(signals.notVerifiedEntries(null).length, 7);
});

// #endregion

test('signals events: the done list of rules/done.json reads signals.linted and signals.traced as proven for the same tree', async () => {
  const donelist = require('../scripts/lib/donelist');
  const items = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'rules', 'done.json'), 'utf8')).items;
  const item = (key) => items.find((row) => row.key === key);
  const w = setup({ approve: false });
  stack(w);
  assert.strictEqual(await command.run(w.ctx, ['lint', '--gate', 'design']), 0);
  assert.strictEqual(await command.run(w.ctx, ['trace', TRACE]), 0);
  const tree = w.ctx.live.tree();
  assert.match(tree, /^[0-9a-f]{12,}$/);
  const events = store.events(w.ctx);
  assert.strictEqual(donelist.proofState(item('alerts'), events, { tree }), 'proven');
  assert.strictEqual(donelist.proofState(item('trace-id'), events, { tree }), 'proven');
  assert.strictEqual(donelist.proofState(item('trace-id'), events, { tree: 'f'.repeat(40) }), 'stale');
});

test('signals: the verify steps of area 05 run the real observe and drill and read their results', async () => {
  const steps = require('../scripts/lib/steps');
  const w = setup();
  const startedAt = stack(w);
  w.ctx.env = Object.assign({}, w.ctx.env, noDocker.env);
  const seen = steps.mapResult('observe', await steps.ADAPTERS.observe.call(signals, w.ctx, { milestone: 1, startedMs: startedAt }));
  assert.strictEqual(seen.status, 'green', JSON.stringify(seen));
  assert.strictEqual(store.lastEvent(w.ctx, 'signals.observed').data.milestone, 1);
  const late = steps.mapResult('observe', await signals.observe(w.ctx, { milestone: null, since: startedAt + 60000, waitMs: 0 }));
  assert.strictEqual(late.status, 'red');
  assert.ok(late.reasons.includes('no telemetry in the tap'), late.reasons.join(' | '));
  assert.strictEqual(store.lastEvent(w.ctx, 'signals.observed').data.milestone, null);

  const small = setup({ tier: 'S', design: null, plan: null });
  const none = steps.mapResult('observe', await steps.ADAPTERS.observe.call(signals, small.ctx, { milestone: null, startedMs: Date.now() }));
  assert.strictEqual(none.status, 'skipped');
  assert.ok(none.notVerified.some((text) => text.includes('the stack is not up')), none.notVerified.join(' | '));
  assert.deepStrictEqual(store.lastEvent(small.ctx, 'signals.observed').data.result, 'skipped');

  const d = await drillWorld('real');
  d.w.ctx.env = Object.assign({}, d.w.ctx.env, d.fake.env);
  const drilled = steps.mapResult('drill', await steps.ADAPTERS.drill.call(signals, d.w.ctx, {}));
  d.server.close();
  assert.strictEqual(drilled.status, 'green', JSON.stringify(drilled));
  assert.strictEqual(store.lastEvent(d.w.ctx, 'signals.drilled').data.ok, true);

  const bad = await drillWorld('always-ready');
  const red = steps.mapResult('drill', await signals.drill(bad.w.ctx, bad.options));
  bad.server.close();
  assert.strictEqual(red.status, 'red');
  assert.match(red.reasons[0], /^red db: ready did not turn 503 with live 200/);
});
