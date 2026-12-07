import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const run = JSON.parse(fs.readFileSync(process.env.DEV_RUN_FILE, 'utf8'));
const base = run.baseUrl;

test('AC-001.1 readiness is green', async () => {
  assert.equal((await fetch(`${base}/health/ready`)).status, 200);
});

test('AC-002.1 a created item is stored', async () => {
  const name = `e2e-${Math.random().toString(16).slice(2, 10)}`;
  assert.equal((await fetch(`${base}/items`, { method: 'POST', body: JSON.stringify({ name }) })).status, 201);
  assert.ok((await (await fetch(`${base}/items`)).json()).some((item) => item.name === name));
});

test('AC-002.2 a duplicate name is refused', async () => {
  assert.equal((await fetch(`${base}/items`, { method: 'POST', body: JSON.stringify({ name: 'seed-alpha' }) })).status, 409);
});
