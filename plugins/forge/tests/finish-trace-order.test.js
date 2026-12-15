'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { isolateGit, ctxFor } = require('./helpers/store');
const { makeWorld } = require('./fixtures/03-intake-discover-spec/world');
const evidence = require('../scripts/lib/evidence');
const guides = require('../scripts/lib/guides');
const trace = require('../scripts/commands/trace');

isolateGit();

const NOTE = /^trace tests: no milestone or final verify ran on this code yet, so no test counts\. Run forgectl verify --final/;

function guide(tier) {
  return guides.read({ pluginRoot: path.join(__dirname, '..') }, 'finish', { tier, depth: 'standard', repo: 'existing', ui: 'no' }).lines;
}

function runTrace(t, runs, state) {
  const w = makeWorld({});
  t.after(() => w.repo.cleanup());
  t.mock.method(evidence, 'acStatus', () => [{ ac: 'AC-001.1', milestone: 'M1', level: 'unit', mark: null, tests: [], state }]);
  t.mock.method(evidence, 'list', () => runs);
  const chunks = [];
  const ctx = ctxFor(w.repo, { command: 'trace', origin: 'cli', stream: { write(text) { chunks.push(String(text)); return true; } } });
  const code = trace.run(ctx, ['--tests', '--all']);
  ctx.out.finish();
  return { code, lines: chunks.join('').split('\n') };
}

test('guide finish, tier S: the test trace waits for the final verify of step 4', () => {
  const line = guide('S').find((item) => item.startsWith('2. Gaps.'));
  assert.match(line, /Run `forgectl trace` now\. Run `forgectl trace --tests --all` once, but only when the final verify of step 4 ended/);
  assert.match(line, /An ID without a test is a `major` finding/);
});

test('trace --tests before any verify of this code says so first, and is still exit 1', (t) => {
  for (const runs of [[], [{ scope: 'task' }]]) {
    const result = runTrace(t, runs, 'no-test');
    t.mock.restoreAll();
    assert.strictEqual(result.code, 1);
    assert.match(result.lines[0], NOTE);
    assert.ok(result.lines.some((item) => item.startsWith('AC-001.1')));
  }
});

test('trace --tests after a verify: an ID without a test is a real gap, without the note', (t) => {
  const result = runTrace(t, [{ scope: 'final' }], 'no-test');
  assert.strictEqual(result.code, 1);
  assert.ok(!result.lines.some((item) => NOTE.test(item)));
  assert.ok(result.lines.some((item) => item.startsWith('AC-001.1')));
});
