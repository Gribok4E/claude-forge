import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Answer, call, loadConfig, Operation } from './harness';

interface TextProbe { id: string; value?: string; repeat?: string; times?: number }
interface NumberProbe { id: string; value: unknown }
interface Probes {
  strings: TextProbe[];
  numbers: NumberProbe[];
  extraFields: { name: string; value: unknown }[];
  expect: { noInternals: string[] };
}

const config = loadConfig();
const probes = JSON.parse(readFileSync(join(__dirname, 'probes.json'), 'utf8')) as Probes;
const internals = probes.expect.noInternals.map((pattern) => new RegExp(pattern, 'i'));

function textOf(probe: TextProbe): string {
  return probe.repeat !== undefined ? probe.repeat.repeat(probe.times ?? 1) : probe.value ?? '';
}

function check(answer: Answer, what: string): void {
  assert.ok(answer.status < 500, `${what}: status ${answer.status}`);
  const body = answer.text.slice(0, 20000);
  for (const pattern of internals) assert.ok(!pattern.test(body), `${what}: the response shows internals (${pattern.source})`);
}

function senderOf(operation: Operation): string | undefined {
  return Object.keys(operation.cells).find((role) => operation.cells[role] !== 'deny' && role !== 'anonymous');
}

for (const operation of config.operations) {
  const role = senderOf(operation);
  const base = operation.body;
  if (!role || base === null || typeof base !== 'object') continue;
  test(`PROBE-${operation.name}`, async () => {
    for (const field of operation.probeFields ?? []) {
      const values = [...probes.strings.map((probe) => ({ id: probe.id, value: textOf(probe) as unknown })), ...probes.numbers];
      for (const probe of values) {
        const answer = await call(config, role, operation.method, operation.ownPath, { ...base, [field]: probe.value });
        check(answer, `${field} = ${probe.id}`);
      }
    }
    for (const extra of probes.extraFields) {
      const answer = await call(config, role, operation.method, operation.ownPath, { ...base, [extra.name]: extra.value });
      check(answer, `extra field ${extra.name}`);
      if (!(operation.serverSet ?? []).includes(extra.name) || answer.status >= 400) continue;
      let stored: Record<string, unknown> = {};
      try {
        stored = JSON.parse(answer.text) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (extra.name in stored) assert.notDeepStrictEqual(stored[extra.name], extra.value, `the client set the server field ${extra.name}`);
    }
  });
}
