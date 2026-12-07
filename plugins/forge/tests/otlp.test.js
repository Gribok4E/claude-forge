'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const otlp = require('../scripts/lib/otlp');

const SAMPLE = path.join(__dirname, 'fixtures', '09a', 'tap', 'e5-mixed.jsonl');
const TRACE = '0af7651916cd43dd8448eb211c80319c';
const dirs = [];
test.after(() => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

function tapWith(lines, end) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge otlp-'));
  dirs.push(dir);
  const file = path.join(dir, 'otlp.jsonl');
  fs.writeFileSync(file, lines.join('\n') + (end === undefined ? '\n' : end));
  return file;
}

async function read(file) {
  const records = [];
  const info = await otlp.readTap(file, (record) => records.push(record));
  return { info, records };
}

test('otlp: hex and base64 ids, cut last line, overflow point', async () => {
  const { info, records } = await read(SAMPLE);
  assert.deepStrictEqual(info, { lines: 4, cutLastLine: true, brokenLines: [] });
  const spans = records.filter((item) => item.type === 'span');
  assert.deepStrictEqual(spans.map((item) => [item.service, item.name, item.traceId]), [
    ['shop-api', 'POST /orders', TRACE],
    ['shop-worker', 'orders.process', TRACE],
  ]);
  assert.strictEqual(spans[0].spanId, 'b7ad6b7169203331');
  assert.strictEqual(spans[0].status, 2);
  assert.strictEqual(spans[0].startNs, '1');
  assert.strictEqual(spans[0].endNs, '182000001');
  const metrics = records.filter((item) => item.type === 'metric');
  assert.deepStrictEqual(metrics.map((item) => [item.name, item.scope, item.points.length]), [['shop.orders.placed', 'Shop', 2], ['http.server.request.duration', 'Shop', 2]]);
  assert.deepStrictEqual(metrics[0].points.map((point) => point.attributes.channel), ['web', 'fax']);
  assert.deepStrictEqual(metrics[1].points.map((point) => point.overflow), [false, true]);
  const logs = records.filter((item) => item.type === 'log');
  assert.strictEqual(logs.length, 1);
  assert.strictEqual(logs[0].eventName, 'payment.refused');
  assert.strictEqual(logs[0].severity, 17);
  assert.strictEqual(logs[0].traceId, TRACE);
  assert.strictEqual(logs[0].service, 'shop-worker');
});

test('otlp: normTraceId keeps hex in lower case and converts base64', () => {
  assert.strictEqual(otlp.normTraceId(TRACE.toUpperCase()), TRACE);
  assert.strictEqual(otlp.normTraceId(Buffer.from(TRACE, 'hex').toString('base64')), TRACE);
  assert.strictEqual(otlp.normTraceId(undefined), '');
});

test('otlp: a broken line that is not the last one is reported with its line number', async () => {
  const good = JSON.stringify({ resourceSpans: [] });
  const { info } = await read(tapWith([good, '{"resourceSpans":[', good, '', good]));
  assert.deepStrictEqual(info, { lines: 3, cutLastLine: false, brokenLines: [2] });
});

test('otlp: CRLF line ends and a missing final newline are read', async () => {
  const line = JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ eventName: 'a.b', timeUnixNano: '1765000000000000000' }] }] }] });
  const { info, records } = await read(tapWith([line, line], ''));
  assert.strictEqual(info.lines, 2);
  const file = tapWith([line + '\r', line + '\r']);
  assert.strictEqual((await read(file)).info.lines, 2);
  assert.strictEqual(records[0].eventName, 'a.b');
  assert.strictEqual(records[0].timeMs, 1765000000000);
  assert.strictEqual(records[0].service, null);
});

test('otlp: a record without a time has timeMs null; a log falls back to the observed time', async () => {
  const line = JSON.stringify({
    resourceSpans: [{ scopeSpans: [{ spans: [{ name: 'x', traceId: TRACE }] }] }],
    resourceLogs: [{ scopeLogs: [{ logRecords: [{ observedTimeUnixNano: '2000000', timeUnixNano: '0' }] }] }],
    resourceMetrics: [{ scopeMetrics: [{ metrics: [{ name: 'm.n', gauge: { dataPoints: [{ timeUnixNano: '5000000' }] } }] }] }],
  });
  const { records } = await read(tapWith([line]));
  assert.deepStrictEqual(records.map((item) => (item.type === 'metric' ? item.points[0].timeMs : item.timeMs)), [null, 5, 2]);
});

test('otlp: a missing tap file throws ENOTAP', async () => {
  await assert.rejects(() => otlp.readTap(path.join(os.tmpdir(), 'forge-no-such-tap.jsonl'), () => {}), { code: 'ENOTAP' });
});
