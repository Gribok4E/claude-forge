'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { isolateGit, ctxFor } = require('./helpers/store');
const brief = require('../scripts/commands/brief');
const scout = require('../scripts/briefs/scout');
const { makeWorld, runCommand } = require('./fixtures/03-intake-discover-spec/world');

isolateGit();

const worlds = [];
test.after(() => worlds.forEach((world) => world.repo.cleanup()));

function world(options) {
  const made = makeWorld(options);
  worlds.push(made);
  return made;
}

function sectionsOk(result) {
  for (const name of ['task', 'inputs', 'limits', 'output']) {
    assert.ok(Array.isArray(result.sections[name]) && result.sections[name].length > 0, name);
    assert.ok(result.sections[name].every((line) => typeof line === 'string' && !/[\r\n]/.test(line)), name);
  }
}

test('scout: the module shape and the question of --part', () => {
  const w = world();
  assert.strictEqual(scout.role, 'scout');
  const result = scout.build(ctxFor(w.repo), { part: 'where is the VAT of an invoice line rounded' });
  sectionsOk(result);
  assert.strictEqual(result.mode, 'locate');
  assert.ok(result.sections.task.includes('Question: where is the VAT of an invoice line rounded'));
  assert.strictEqual(result.base, undefined, 'a scout has no worktree');
  const bare = scout.build(ctxFor(w.repo), {});
  assert.ok(bare.sections.task.includes('Question: the one question in your prompt.'));
});

test('scout: the glossary gives every other name of a word; the output contract starts with FACTS', () => {
  const w = world();
  const result = scout.build(ctxFor(w.repo), { part: 'x' });
  assert.ok(result.sections.inputs.includes('- invoice: a bill sent to a customer (code: Invoice, tblInvoice; also: bill)'));
  assert.ok(result.sections.inputs.some((line) => line.includes('also: cancelled, storno')));
  assert.strictEqual(result.sections.output[1], 'FACTS');
  assert.ok(result.sections.output.includes('UNKNOWN'));
  assert.ok(result.sections.limits.some((line) => /^Read only: Read, Grep, Glob\./.test(line)));
  assert.ok(result.sections.limits.some((line) => line.includes('Never guess')));
  assert.ok(!result.sections.output.concat(result.sections.task).some((line) => line.startsWith('/')), 'no line starts with "/"');
});

test('scout: no domain file gives a brief without a glossary; a long glossary is cut', () => {
  const w = world();
  fs.rmSync(path.join(w.repo.top, 'docs', 'domain.md'));
  assert.ok(scout.build(ctxFor(w.repo), {}).sections.inputs.includes('No glossary yet: use the search words of your prompt.'));
  const terms = Array.from({ length: 40 }, (_, i) => `- term${i}: a thing number ${i} ${'x'.repeat(300)}`).join('\n');
  w.repo.write('docs/domain.md', `# Domain\n\n<!-- forge:doc domain v1 -->\n\n## Glossary\n\n${terms}\n\n## Rules\n`);
  const inputs = scout.build(ctxFor(w.repo), {}).sections.inputs;
  assert.strictEqual(inputs.filter((line) => line.startsWith('- term')).length, 25);
  assert.ok(inputs.includes('- (15 more terms are in docs/domain.md)'));
  assert.ok(inputs.every((line) => line.length <= 200));
});

test('scout: an unknown mode is a usage refusal (exit 2)', () => {
  const w = world();
  assert.throws(() => scout.build(ctxFor(w.repo), { mode: 'judge' }), (err) => err.exit === 2 && /scout has no mode "judge"\. Modes: locate$/.test(err.message));
});

test('scout: forgectl brief writes the brief under the line limit, with the agent name and the event', () => {
  const w = world();
  const composed = brief.compose(ctxFor(w.repo), brief.parseArgs(['scout', '--part', 'where', 'is', 'the', 'export', 'built']));
  assert.strictEqual(composed.agent, 'forge:scout');
  assert.ok(composed.lineCount <= 60, `${composed.lineCount} lines`);
  assert.strictEqual(composed.base, null);
  const run = runCommand(w, 'brief', ['scout', '--part', 'where', 'is', 'the', 'export', 'built']);
  assert.strictEqual(run.code, 0, run.err);
  assert.match(run.lines[0], /^brief scout-1 \| \d+ lines \| /);
  assert.strictEqual(run.lines[1], 'agent: forge:scout');
  const text = fs.readFileSync(path.join(run.ctx.feature.dir, 'briefs', 'scout-1.md'), 'utf8');
  assert.match(text, /^# Brief scout-1\n\n## Task\nRole: scout\. Mode: locate\.\n/);
  assert.ok(text.includes('Question: where is the export built'));
});
