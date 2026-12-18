'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('../../helpers/repo');
const { armFixture, approveFixture, isolateGit } = require('../../helpers/store');

const RESULTS = path.join(__dirname, 'results');
const FEATURE = 'toy';
const FENCE = '```';

const DEV = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const verb = process.argv.slice(2).find((word) => !word.startsWith('-'));
const out = process.env.FORGE_RESULTS_DIR || path.join(__dirname, 'out');

function junit(cases) {
  const rows = cases.map((c) => '<testcase classname="toy" name="' + c.name + '">' + (c.ok ? '' : '<failure message="wrong value"/>') + '</testcase>').join('');
  return '<testsuites><testsuite name="toy" tests="' + cases.length + '">' + rows + '</testsuite></testsuites>';
}

function value() {
  try {
    return fs.readFileSync(path.join(__dirname, 'src', 'value.txt'), 'utf8').trim();
  } catch (err) {
    return '';
  }
}

if (verb === 'env') {
  let bytes = 0;
  try {
    bytes = fs.readFileSync(0).length;
  } catch (err) {
    bytes = -1;
  }
  for (const name of ['FORGE', 'FORGE_SCOPE', 'FORGE_TASK', 'FORGE_RESULTS_DIR', 'TOY_EXTRA']) console.log(name + '=' + (process.env[name] || ''));
  console.log('STDIN_BYTES=' + bytes);
  console.log('CWD=' + process.cwd());
} else if (verb === 'check') {
  const ok = value() === 'ok';
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'toy.xml'), junit([{ name: 'AC-001.1 the value is stored', ok }, { name: 'AC_001_2 the value is read', ok: true }]));
  console.log(ok ? 'toy: 2 passed' : 'toy: 1 failed');
  process.exit(ok ? 0 : 1);
} else if (verb === 'hang') {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' });
  console.log('GRANDCHILD=' + child.pid);
  setTimeout(() => process.exit(0), 20000);
} else if (verb === 'down') {
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'down.txt'), 'down\\n');
} else if (verb === 'quiet') {
  console.log('toy: nothing written');
} else {
  console.error('toy: unknown verb ' + verb);
  process.exit(2);
}
`;

const DEV_CMD = '@echo off\r\nnode "%~dp0dev" %*\r\n';

const PLAN = `# Plan: Toy

<!-- forge:doc plan v1 -->

## Verify

${FENCE}forge-verify
task: ./dev check
milestone: ./dev check
milestone: ./dev down
final: ./dev check
results: out/**/*.xml junit
timeout: 60
${FENCE}

## Milestones

### M1 The value is stored

- demo: via cli: run ./dev show and read the value

| covers | level | note |
|---|---|---|
| AC-001.1, AC-001.2 | unit | |
| AC-002.1 | manual | needs a real printer |

### M2 The value is exported

- demo: via cli: run ./dev export and open the file

| covers | level | note |
|---|---|---|
| AC-003.1 | e2e | |
| AC-004.1 | nv | no second machine here |

<!-- forge:tasks -->

### T-001 Store the value

- milestone: M1
- covers: AC-001.1, AC-001.2
- files: src/**
- tests: tests/**
`;

const FILES = {
  dev: DEV,
  'dev.cmd': DEV_CMD,
  'src/value.txt': 'ok\n',
  '.gitignore': 'out/\n.dev/\n',
};

/** Result files of one fixture folder: [{ path, format }]. */
function resultFiles(name) {
  const dir = path.join(RESULTS, name);
  return fs.readdirSync(dir).sort().map((file) => ({ path: path.join(dir, file), format: file.endsWith('.trx') ? 'trx' : 'junit' }));
}

/** Store the plan as the approved copy of gate "plan", as typed.js approve does. */
function approvePlan(ctx, text) {
  const rel = `${ctx.feature.docsRel}/plan.md`;
  const working = path.join(ctx.repo.top, ...rel.split('/'));
  fs.mkdirSync(path.dirname(working), { recursive: true });
  fs.writeFileSync(working, text);
  const copy = path.join(ctx.feature.paths.approved, 'plan', ...rel.split('/'));
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.writeFileSync(copy, text);
  approveFixture(ctx, 'plan', [rel]);
  ctx.reload();
}

/**
 * A temp repo with the toy launcher, an armed feature and (by default) an approved plan:
 * makeToy({ plan, tier, files }) -> { repo, ctx, top, cleanup }. plan: false leaves the plan out.
 */
function makeToy(options) {
  const opts = options || {};
  isolateGit();
  const repo = makeRepo({ files: Object.assign({}, FILES, opts.files) });
  try {
    fs.chmodSync(path.join(repo.top, 'dev'), 0o755);
    repo.commit('launcher');
    const ctx = armFixture(repo, { feature: FEATURE, tier: opts.tier || 'M' });
    if (opts.plan !== false) approvePlan(ctx, typeof opts.plan === 'string' ? opts.plan : PLAN);
    return { repo, ctx, top: repo.top, cleanup: repo.cleanup };
  } catch (err) {
    repo.cleanup();
    throw err;
  }
}

/** The command words that start the toy launcher on this OS. */
function devArgv(...words) {
  return ['./dev', ...words];
}

module.exports = { makeToy, approvePlan, resultFiles, devArgv, RESULTS, FEATURE, PLAN, DEV, DEV_CMD };
