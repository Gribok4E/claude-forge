'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('../../helpers/repo');
const { armFixture, approveFixture, ctxFor, isolateGit } = require('../../helpers/store');

const LIB = process.env.FORGE_09B_LIB || path.join(__dirname, '..', '..', '..', 'scripts', 'lib');

const DESIGN = [
  '# Design',
  '',
  '## DS-07 Quality profile',
  '',
  '| check | tool | command | report | source | mode | threshold |',
  '|---|---|---|---|---|---|---|',
  '| format | dotnet format | dotnet format --verify-no-changes | - | repo | gate | - |',
  '| coverage | coverlet | forgectl coverage | **/coverage.xml, **/lcov.info | recipe | gate | 90 |',
  '| secrets | forgectl diffcheck | - | - | recipe | gate | - |',
  '',
  '## DS-08 Tools and downloads',
  '',
  'Packages: Serilog.',
  '',
].join('\n');

const PLAN = [
  '# Plan',
  '',
  '## Protected files',
  '',
  '- `build/quality.ruleset`',
  '',
  '### T-001 Price rule',
  '- milestone: M1',
  '- covers: AC-001',
  '- files: src/Orders/**, tests/OrderTests.cs',
  '- tests: PriceTests.Price_is_rounded',
  '- size: S',
  '- risk: low',
  '- parallel-safe: yes',
  '',
].join('\n');

/** A module of scripts/lib (or of the copy named by FORGE_09B_LIB, for the sabotaged copies). */
function lib(name) {
  return require(path.join(LIB, name));
}

/** A temp repo with an armed feature in the build phase: { repo, ctx, docs }. options: { files, tier, design, plan, gates }. */
function feature(options) {
  const opts = Object.assign({ files: {}, tier: 'M', design: DESIGN, plan: PLAN, gates: true }, options);
  isolateGit();
  const repo = makeRepo({ files: Object.assign({ 'README.md': 'demo\n' }, opts.files) });
  const ctx = armFixture(repo, { feature: 'feat', tier: opts.tier });
  const docs = 'docs/feat';
  if (opts.tier === 'S') {
    repo.write(`${docs}/spec.md`, '# Spec\n\nPackages: Serilog.\n\n' + opts.plan);
  } else {
    repo.write(`${docs}/spec.md`, '# Spec\n\nAC-001 The price is rounded.\n');
    repo.write(`${docs}/design.md`, opts.design);
    repo.write(`${docs}/plan.md`, opts.plan);
  }
  repo.commit('docs: feature documents');
  if (opts.gates) {
    const gates = opts.tier === 'S' ? ['spec'] : ['spec', 'design', 'plan'];
    for (const gate of gates) {
      const key = `${docs}/${gate}.md` + (gate === 'plan' ? '#contract' : '');
      approveFixture(ctx, gate, [key], gate === 'plan' ? { milestones: 2 } : {});
    }
    for (const gate of gates) {
      const name = gate === 'spec' ? 'spec.md' : gate + '.md';
      const from = path.join(repo.top, 'docs', 'feat', name);
      if (!fs.existsSync(from)) continue;
      const to = path.join(ctx.feature.paths.approved, gate, 'docs', 'feat', name);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
    }
  }
  ctx.reload();
  return { repo, ctx, docs, fresh: () => ctxFor(repo) };
}

module.exports = { lib, feature, DESIGN, PLAN, LIB };
