'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { isolateGit } = require('./helpers/store');
const parts = require('../scripts/lib/gateparts');
const finish = require('../scripts/gates/finish');
const { makeWorld } = require('./fixtures/04-design-plan-tiers/world');

isolateGit();

const worlds = [];
test.after(() => worlds.forEach((world) => world.repo.cleanup()));

function world(options) {
  const made = makeWorld(options);
  worlds.push(made);
  return made;
}

/** Commit a changed spec.md with skip-worktree set, and put the old text back on disk. */
function hideCommittedSpec(w) {
  const rel = w.rel('spec');
  const approvedText = w.read('spec');
  w.write('spec', approvedText + '\n## Extra\n\nText the user never saw.\n');
  w.repo.git(['add', '--', rel]);
  w.repo.git(['update-index', '--skip-worktree', '--', rel]);
  w.write('spec', approvedText);
  w.repo.git(['commit', '-q', '-m', 'docs: spec']);
  assert.strictEqual(w.repo.git(['status', '--porcelain']), '');
  return rel;
}

test('BK-007: the lint committed is red for a doc that skip-worktree hides from git status', () => {
  const w = world();
  const rel = hideCommittedSpec(w);
  const result = parts.committedLint(w.ctx, [rel]).run();
  assert.strictEqual(result.ok, false);
  assert.match(result.lines[0], /spec\.md is hidden from git status/);
});

test('BK-007: assume-unchanged code with an uncommitted edit makes the finish lint committed red', () => {
  const w = world();
  const code = 'src/Orders/OrderHandler.cs';
  w.repo.git(['update-index', '--assume-unchanged', '--', code]);
  w.repo.write(code, 'public class OrderHandler\n{\n  int x;\n}\n');
  assert.strictEqual(w.repo.git(['status', '--porcelain']), '');
  const lint = finish.lints(w.ctx).find((item) => item.name === 'committed');
  const result = lint.run();
  assert.strictEqual(result.ok, false);
  assert.match(result.lines.join('\n'), /OrderHandler\.cs is hidden from git status/);
});

test('BK-007: a skip-worktree file of a sparse checkout (no file on disk) is not flagged', () => {
  const w = world();
  const code = 'src/Orders/OrderHandler.cs';
  w.repo.git(['update-index', '--skip-worktree', '--', code]);
  fs.rmSync(path.join(w.repo.top, ...code.split('/')));
  assert.deepStrictEqual(parts.hiddenChanges(w.repo.top, []).names, []);
  const same = 'dev';
  w.repo.git(['update-index', '--assume-unchanged', '--', same]);
  assert.deepStrictEqual(parts.hiddenChanges(w.repo.top, []).names, []);
});

const PROFILE = [
  '## DS-07 Quality profile',
  '',
  '| check | tool | command | report | source | mode | threshold | exclude |',
  '|---|---|---|---|---|---|---|---|',
  '| coverage | c8 | npx c8 | **/lcov.info | repo | gate | 90 | src/** |',
  '| mutation | stryker | npx stryker | - | repo | none (later) | - | - |',
  '',
].join('\n');

test('BK-063: lintProfile refuses a column that is not in the template', () => {
  const quality = require('../scripts/lib/quality');
  const found = quality.lintProfile(PROFILE, { tier: 'M' });
  assert.ok(found.some((item) => /unknown column "exclude"/.test(item.msg)), JSON.stringify(found));
});

test('BK-063: the design gate Weakened list shows a coverage exclusion', () => {
  const w = world();
  w.edit('design', '## DS-07 Quality profile\n\nn/a: the profile of the repo stays\n', PROFILE);
  const lines = parts.qualityOff(w.ctx);
  assert.ok(lines.includes('coverage exclusion: src/**'), lines.join('\n'));
  assert.ok(lines.some((line) => /mutation is off/.test(line)), lines.join('\n'));
});
