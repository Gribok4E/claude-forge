'use strict';
const fs = require('node:fs');
const readline = require('node:readline');

const HEX32 = /^[0-9a-f]{32}$/i;
const HEX16 = /^[0-9a-f]{16}$/i;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const POINT_KINDS = ['sum', 'gauge', 'histogram', 'exponentialHistogram', 'summary'];

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function fromBase64(value, bytes) {
  if (!BASE64.test(value)) return null;
  const buffer = Buffer.from(value, 'base64');
  return buffer.length === bytes ? buffer.toString('hex') : null;
}

/** A trace id as 32 lower-case hex characters. A base64 id is converted. Anything else is returned as lower-case text. */
function normTraceId(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (HEX32.test(text)) return text.toLowerCase();
  return fromBase64(text, 16) || text.toLowerCase();
}

function normSpanId(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === '') return '';
  if (HEX16.test(text)) return text.toLowerCase();
  return fromBase64(text, 8) || text;
}

function valueOf(value) {
  if (value === null || typeof value !== 'object') return value === undefined ? null : value;
  for (const key of ['stringValue', 'boolValue', 'intValue', 'doubleValue']) {
    if (value[key] !== undefined) return key === 'intValue' ? String(value[key]) : value[key];
  }
  return JSON.stringify(value);
}

function attrsOf(list) {
  const out = {};
  for (const item of Array.isArray(list) ? list : []) {
    if (item && typeof item.key === 'string') out[item.key] = valueOf(item.value);
  }
  return out;
}

function nanos(value) {
  const text = value === undefined || value === null ? '' : String(value);
  return /^\d+$/.test(text) && !/^0+$/.test(text) ? text : null;
}

function msOf(ns) {
  return ns === null ? null : Number(BigInt(ns) / 1000000n);
}

function serviceOf(resource) {
  const name = attrsOf(resource && resource.attributes)['service.name'];
  return typeof name === 'string' ? name : null;
}

function spanRecords(root, emit) {
  for (const rs of root.resourceSpans || []) {
    const service = serviceOf(rs.resource);
    for (const ss of rs.scopeSpans || []) {
      for (const span of ss.spans || []) {
        const startNs = nanos(span.startTimeUnixNano);
        emit({
          type: 'span', service, scope: (ss.scope && ss.scope.name) || null, name: span.name || '',
          traceId: normTraceId(span.traceId), spanId: normSpanId(span.spanId), parentSpanId: normSpanId(span.parentSpanId),
          startNs, endNs: nanos(span.endTimeUnixNano), timeMs: msOf(startNs),
          status: span.status && span.status.code !== undefined ? span.status.code : 0,
        });
      }
    }
  }
}

function pointsOf(metric) {
  for (const kind of POINT_KINDS) {
    if (metric[kind] && Array.isArray(metric[kind].dataPoints)) return metric[kind].dataPoints;
  }
  return [];
}

function metricRecords(root, emit) {
  for (const rm of root.resourceMetrics || []) {
    const service = serviceOf(rm.resource);
    for (const sm of rm.scopeMetrics || []) {
      for (const metric of sm.metrics || []) {
        const points = pointsOf(metric).map((point) => {
          const attributes = attrsOf(point.attributes);
          return { attributes, timeMs: msOf(nanos(point.timeUnixNano)), overflow: attributes['otel.metric.overflow'] === true || attributes['otel.metric.overflow'] === 'true' };
        });
        emit({ type: 'metric', service, scope: (sm.scope && sm.scope.name) || null, name: metric.name || '', points });
      }
    }
  }
}

function logRecords(root, emit) {
  for (const rl of root.resourceLogs || []) {
    const service = serviceOf(rl.resource);
    for (const sl of rl.scopeLogs || []) {
      for (const log of sl.logRecords || []) {
        const attributes = attrsOf(log.attributes);
        const body = valueOf(log.body);
        emit({
          type: 'log', service, eventName: log.eventName || attributes['event.name'] || null,
          severity: Number(log.severityNumber) || 0, body: body === null ? '' : String(body),
          traceId: log.traceId ? normTraceId(log.traceId) : '', attributes,
          timeMs: msOf(nanos(log.timeUnixNano) || nanos(log.observedTimeUnixNano)),
        });
      }
    }
  }
}

function emitAll(root, emit) {
  spanRecords(root, emit);
  metricRecords(root, emit);
  logRecords(root, emit);
}

/**
 * Read a tap file (OTLP JSON lines) as a stream: Promise of { lines, cutLastLine, brokenLines }.
 * @remarks `lines` counts the full lines. A broken last line is a cut line and is not in `brokenLines`. Every record has `timeMs` (null when the record has no time). A missing file throws `ENOTAP`.
 */
async function readTap(file, onRecord) {
  if (!fs.existsSync(file)) throw fail('ENOTAP', `tap file ${file} does not exist`);
  const emit = typeof onRecord === 'function' ? onRecord : () => {};
  const input = fs.createReadStream(file, { encoding: 'utf8' });
  const reader = readline.createInterface({ input, crlfDelay: Infinity });
  const broken = [];
  let lines = 0;
  let number = 0;
  let lastFull = 0;
  for await (const raw of reader) {
    number += 1;
    const text = raw.replace(/^﻿/, '').trim();
    if (text === '') continue;
    let root = null;
    try {
      root = JSON.parse(text);
    } catch (err) {
      broken.push(number);
      continue;
    }
    if (root === null || typeof root !== 'object') {
      broken.push(number);
      continue;
    }
    lines += 1;
    lastFull = number;
    emitAll(root, emit);
  }
  const cutLastLine = broken.length > 0 && broken[broken.length - 1] > lastFull;
  return { lines, cutLastLine, brokenLines: cutLastLine ? broken.slice(0, -1) : broken };
}

module.exports = { readTap, normTraceId, normSpanId, attrsOf };
