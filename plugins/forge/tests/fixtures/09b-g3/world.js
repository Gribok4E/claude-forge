'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('../../helpers/repo');
const { armFixture, approveFixture } = require('../../helpers/store');

const REAL_PLUGIN = path.resolve(__dirname, '..', '..', '..');

const CALC_V1 = [
  "'use strict';",
  'function discount(total, tier) {',
  "  if (total >= 100 && tier === 'gold') return 10;",
  '  return 0;',
  '}',
  'function sum(a, b) {',
  '  return a + b;',
  '}',
  'module.exports = { discount, sum };',
  '',
].join('\n');

const AUDIT_V1 = [
  "'use strict';",
  'function sign(x) {',
  "  return x > 0 ? 'plus' : 'minus';",
  '}',
  'module.exports = { sign };',
  '',
].join('\n');

function suiteSource(withAudit) {
  return [
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const calc = require('./src/calc.js');",
    "const audit = require('./src/audit.js');",
    'const cases = [',
    "  ['BR-007.3 gold at 100', () => calc.discount(100, 'gold') === 10],",
    "  ['BR-007.4 silver at 100', () => calc.discount(100, 'silver') === 0],",
    "  ['sum of two', () => calc.sum(1, 2) === 3],",
    withAudit ? "  ['sign of zero', () => audit.sign(0) === 'minus' && audit.sign(1) === 'plus']," : "  ['audit loads', () => typeof audit.sign === 'function'],",
    "  ...(fs.existsSync(path.join(__dirname, 'src', 'broken.txt')) ? [['always red', () => false]] : []),",
    '];',
    'let failed = 0;',
    'const rows = cases.map(([name, fn]) => {',
    '  let ok = false;',
    '  try { ok = fn() === true; } catch (err) { ok = false; }',
    '  if (!ok) failed += 1;',
    "  return ok ? `<testcase classname=\"calc\" name=\"${name}\" time=\"0.001\"/>` : `<testcase classname=\"calc\" name=\"${name}\" time=\"0.001\"><failure message=\"wrong\"/></testcase>`;",
    '});',
    "fs.mkdirSync(path.join(__dirname, 'results'), { recursive: true });",
    "fs.writeFileSync(path.join(__dirname, 'results', 'junit.xml'), `<?xml version=\"1.0\"?><testsuites><testsuite name=\"calc\" tests=\"${cases.length}\" failures=\"${failed}\">${rows.join('')}</testsuite></testsuites>`);",
    'process.exit(failed > 0 ? 1 : 0);',
    '',
  ].join('\n');
}

const CHECK = [
  "'use strict';",
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const skip = (process.env.FIXTURE_SKIP || fs.readFileSync(path.join(__dirname, 'pipeline.cfg'), 'utf8')).trim().split(',');",
  "for (const name of fs.readdirSync(path.join(__dirname, 'src'))) {",
  "  const text = fs.readFileSync(path.join(__dirname, 'src', name), 'utf8');",
  "  if (!skip.includes('lint') && text.includes('LINT-VIOLATION')) { console.log(`lint: ${name}: violation`); process.exit(2); }",
  "  if (!skip.includes('format') && text.includes('FORMAT-VIOLATION')) { console.log('format: one file is not formatted'); process.exit(3); }",
  "  if (!skip.includes('test') && text.includes('TEST-VIOLATION')) { console.error(`test failed in ${name}`); process.exit(1); }",
  '}',
  "if (skip.includes('red')) process.exit(4);",
  '',
].join('\n');

function planText(task) {
  return [
    '# Plan', '', '```forge-verify', `task: ${task}`, `milestone: ${task}`, `final: ${task}`, 'results: results/*.xml junit', '```', '',
    '## Protected files', '', '- `dev`', '- `pipeline.cfg`', '', '<!-- forge:tasks -->', 'cards', '',
  ].join('\n');
}

function makePlugin(recipe, quality) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-plugin-')));
  fs.cpSync(path.join(REAL_PLUGIN, 'rules'), path.join(root, 'rules'), { recursive: true });
  fs.rmSync(path.join(root, 'rules', 'quality.json'), { force: true });
  if (quality) fs.writeFileSync(path.join(root, 'rules', 'quality.json'), JSON.stringify(quality));
  fs.mkdirSync(path.join(root, 'recipes', 'generic'), { recursive: true });
  fs.writeFileSync(path.join(root, 'recipes', 'generic', 'quality.json'), JSON.stringify(recipe || { steps: [], canaries: [], worktreeLinks: [], worktreePrepare: null }));
  fs.mkdirSync(path.join(root, '.claude-plugin'), { recursive: true });
  const manifest = path.join(REAL_PLUGIN, '.claude-plugin', 'plugin.json');
  if (fs.existsSync(manifest)) fs.copyFileSync(manifest, path.join(root, '.claude-plugin', 'plugin.json'));
  return root;
}

/**
 * A temp repo with an armed tier M feature in milestone 1 of 2, an approved plan and one commit of product code after the base.
 * options: { task, recipe, quality, tier, depth, audit }. Returns { repo, ctx, out, plugin, cleanup, approvePlan }.
 */
function makeWorld(options) {
  const opts = Object.assign({ task: 'node run-tests.js', tier: 'M', depth: 'standard', audit: false }, options);
  const plugin = makePlugin(opts.recipe, opts.quality);
  const repo = makeRepo({
    files: {
      '.gitignore': 'results/\n',
      'run-tests.js': suiteSource(opts.audit),
      'check.js': CHECK,
      'pipeline.cfg': 'none\n',
      dev: '#!/bin/sh\nexit 0\n',
      'src/old.js': "'use strict';\nmodule.exports = { old: (x) => x + 1 };\n",
      'src/calc.js': "'use strict';\nmodule.exports = {};\n",
      'src/audit.js': "'use strict';\nmodule.exports = { sign: () => 'minus' };\n",
      'tests/calc.test.js': "'use strict';\nconst one = 1;\nmodule.exports = one;\n",
      'docs/feat/spec.md': 'spec v1\n',
      'docs/feat/design.md': 'design v1\n',
      'docs/feat/plan.md': planText(opts.task),
    },
  });
  const out = [];
  const stream = { write: (text) => { out.push(String(text)); return true; } };
  const ctx = armFixture(repo, { tier: opts.tier, depth: opts.depth, ctx: { pluginRoot: plugin, stream } });
  repo.write('src/calc.js', CALC_V1);
  repo.write('src/audit.js', AUDIT_V1);
  repo.commit('milestone 1 code');
  approveFixture(ctx, 'spec', ['docs/feat/spec.md']);
  if (opts.tier !== 'S') {
    approveFixture(ctx, 'design', ['docs/feat/design.md']);
    approveFixture(ctx, 'plan', ['docs/feat/plan.md#contract'], { milestones: 2 });
  }
  const gate = opts.tier === 'S' ? 'spec' : 'plan';
  const source = opts.tier === 'S' ? 'spec.md' : 'plan.md';
  const copy = path.join(ctx.feature.paths.approved, gate, 'docs', 'feat', source);
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.writeFileSync(copy, opts.tier === 'S' ? planText(opts.task) : repo.read('docs/feat/plan.md'));
  ctx.reload();
  const tempRoot = ctx.tempRoot;
  function cleanup() {
    repo.cleanup();
    fs.rmSync(plugin, { recursive: true, force: true });
    if (tempRoot && path.basename(tempRoot).startsWith('forge-')) fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  return { repo, ctx, out, plugin, cleanup, text: () => out.join('') };
}

module.exports = { makeWorld, suiteSource, planText, CALC_V1, AUDIT_V1 };
