'use strict';
const fs = require('node:fs');
const path = require('node:path');
const loop = require('../05b-task-loop/loop');
const { ctxFor, approveFixture } = require('../../helpers/store');
const baselineLib = require('../../../scripts/lib/baseline');
const live = require('../../../scripts/lib/live');

const DEV = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const root = __dirname;
const verb = process.argv.slice(2).find((word) => !word.startsWith('-'));
const out = process.env.FORGE_RESULTS_DIR || path.join(root, 'out');
const mode = process.env.TOY_MODE || '';

function walk(dir) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    return [];
  }
  const found = [];
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walk(full));
    else if (entry.name.endsWith('.cases')) found.push(full);
  }
  return found;
}

function read(rel) {
  try {
    return fs.readFileSync(path.join(root, rel), 'utf8').trim();
  } catch (err) {
    return null;
  }
}

if (verb === 'down') {
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'down.txt'), 'down\\n');
  console.log('toy: down');
  process.exit(0);
}
if (verb === 'quiet' || mode === 'noresults') {
  console.log('toy: nothing written');
  process.exit(mode === 'noresults' ? 1 : 0);
}
const cases = [];
for (const file of walk(path.join(root, 'tests'))) {
  for (const line of fs.readFileSync(file, 'utf8').split(/\\r?\\n/)) {
    const parts = line.split('|').map((part) => part.trim());
    if (parts.length === 3) cases.push({ name: parts[0], ok: read(parts[1]) === parts[2] });
  }
}
if (mode === 'mutate') fs.appendFileSync(path.join(root, 'src', 'gen.txt'), 'x');
if (mode === 'failfirst' && cases.length > 0) cases[0].ok = false;
const rows = cases.map((c) => '<testcase classname="toy" name="' + c.name + '">' + (c.ok ? '' : '<failure message="wrong value"/>') + '</testcase>').join('');
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'toy.xml'), '<testsuites><testsuite name="toy" tests="' + cases.length + '">' + rows + '</testsuite></testsuites>');
const failed = cases.filter((c) => !c.ok).length;
console.log('toy: ' + cases.length + ' tests, ' + failed + ' failed');
process.exit(failed > 0 ? 1 : 0);
`;

const M1_CASES = [
  'AC-001.1 stores the value | src/value.txt | ok',
  'AC_001_2 refuses an empty text | src/value.txt | ok',
  'AC-001.3 reads the value | src/value.txt | ok',
  '',
].join('\n');
const M2_CASES = 'AC-003.1 exports the value | src/export.txt | yes\n';

const GUIDE = `# Manual test guide: toy

## M1: The value is stored

### Build and run

In the repo root: \`./dev check\`.

### Setup

Delete the folder \`out\`.

### Steps

1. Run \`./dev show\`.
   Expected: the line \`ok\`.

### Check the data

\`cat src/value.txt\` prints \`ok\`.

### Negative cases

- Store an empty text. Expected: the store refuses it with \`empty text\`.

### Request file

No request file: this product has no HTTP API.

### Clean up

\`./dev down\`
`;

function withLines(text, milestoneLines, finalLines) {
  const block = (key, lines) => lines.map((line) => `${key}: ${line}`).join('\n') + '\n';
  return text
    .replace('milestone: ./dev check\n', block('milestone', milestoneLines || ['./dev check', './dev down']))
    .replace('final: ./dev check\n', block('final', finalLines || ['./dev check', './dev down']));
}

function docRel(ctx, name) {
  return `${ctx.feature.docsRel}/${name}`;
}

/**
 * A toy repo in phase build: spec, design and plan approved (2 milestones), an empty baseline, the launcher of this fixture.
 * makeWalk({ milestoneLines, finalLines, files, tier, cards }) -> the toy of makeLoop plus { fresh() }.
 */
function makeWalk(options) {
  const opts = options || {};
  const plan = withLines(loop.planText(undefined, opts.cards), opts.milestoneLines, opts.finalLines);
  const files = Object.assign({ dev: DEV, 'tests/m1.cases': M1_CASES, 'tests/m2.cases': M2_CASES, 'src/export.txt': 'yes\n' }, opts.files);
  const toy = loop.makeLoop({ plan, tier: opts.tier, files });
  const ctx = toy.ctx;
  const spec = path.join(toy.top, ...docRel(ctx, 'spec.md').split('/'));
  fs.writeFileSync(spec, opts.spec || loop.SPEC.split('## Rules by example')[0]);
  approveFixture(ctx, 'spec', [docRel(ctx, 'spec.md')]);
  approveFixture(ctx, 'design', [docRel(ctx, 'design.md')]);
  for (const gate of ['spec', 'design']) {
    const rel = docRel(ctx, gate + '.md');
    const copy = path.join(ctx.feature.paths.approved, gate, ...rel.split('/'));
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.copyFileSync(path.join(toy.top, ...rel.split('/')), copy);
  }
  approveFixture(ctx, 'plan', [docRel(ctx, 'plan.md')], { milestones: 2 });
  ctx.reload();
  baselineLib.write(ctx, baselineLib.emptyRecord(ctx.feature.control.base.sha));
  return toy;
}

/** Record tasks as done for the current code, as the task loop does after a green run and its commit. */
function tasksDone(toy, ids, milestone) {
  const ctx = ctxFor(toy.repo);
  const tree = live.tree(ctx.repo, ctx.feature.docsRel);
  for (const id of ids) {
    ctx.append('task.started', { task: id, milestone, enabling: false, checkout: '.' });
    ctx.append('task.red', { task: id, milestone, tests: {}, run: 'r-0000', failed: [], acs: [] });
    ctx.append('task.green', { task: id, verdict: 'pass', ok: true, tree, run: 'r-0000', redRun: 'r-0000', attempt: 1, flaky: [], protectedChanged: [] });
    ctx.append('task.committed', { task: id, commit: 'fixture', tree });
  }
}

/** Approve a milestone gate as the typed command does. */
function approveGate(toy, gate) {
  const ctx = ctxFor(toy.repo);
  approveFixture(ctx, gate, { tree: 'fixture' });
}

/** Write the test guide of M1 and commit the docs folder. */
function writeGuide(toy, text) {
  toy.write(`${toy.ctx.feature.docsRel}/test-guide.md`, text === undefined ? GUIDE : text);
  toy.commit('docs: test guide');
}

/** Run a command module in this process: { code, lines, error }. run: (ctx) => code. */
async function runCommand(toy, name, run) {
  const out = loop.sink();
  const ctx = ctxFor(toy.repo, { stream: out, command: name });
  try {
    const code = await run(ctx);
    ctx.out.finish();
    return { code, lines: out.lines(), error: null, ctx };
  } catch (err) {
    if (!Number.isInteger(err.exit)) throw err;
    return { code: err.exit, lines: out.lines(), error: err.message, ctx };
  }
}

/** Every module of another area as "not installed". */
const NO_MODULES = {
  'lesson-checks': null, diffcheck: null, stacklint: null, signals: null, rules: null, 'ui-compare': null, httpfile: null, coverage: null,
  canary: null, coldstart: null, launcher: null,
};

module.exports = { makeWalk, tasksDone, approveGate, writeGuide, runCommand, withLines, DEV, GUIDE, M1_CASES, M2_CASES, NO_MODULES };
