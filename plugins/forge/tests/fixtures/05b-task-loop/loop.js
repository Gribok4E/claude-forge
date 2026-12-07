'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeToy } = require('../05-build-verify/toy');
const { ctxFor, approveFixture } = require('../../helpers/store');

const FENCE = '```';

const DEV = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const root = __dirname;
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

const cases = [];
for (const file of walk(path.join(root, 'tests'))) {
  for (const line of fs.readFileSync(file, 'utf8').split(/\\r?\\n/)) {
    const parts = line.split('|').map((part) => part.trim());
    if (parts.length === 3) cases.push({ name: parts[0], ok: read(parts[1]) === parts[2] });
  }
}
if (mode === 'noresults') {
  console.log('toy: the build failed');
  process.exit(1);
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

function card(id, lines) {
  return [`### ${id}`, ...lines.map((line) => `- ${line}`), '- size: S', '- risk: low', '- parallel-safe: no', ''].join('\n');
}

const CARDS = [
  card('T-001 Contracts', ['milestone: M1', 'enabling: T-002', 'files: src/contracts/**', 'tests: none (the contracts compile)']),
  card('T-002 Store the value', ['milestone: M1', 'covers: AC-001.1, AC-001.2', 'design: DS-04', 'rules: BR-001', 'files: src/**, tests/**', 'tests: tests/**']),
  card('T-003 Read the value', ['milestone: M1', 'covers: AC-001.3, AC-002.1', 'files: src/read/**, tests/**', 'tests: tests/**']),
  card('T-004 Export the value', ['milestone: M2', 'covers: AC-003.1', 'files: src/export/**, tests/**', 'tests: tests/**']),
].join('\n');

function planText(taskLine, cards) {
  return `# Plan: Toy

<!-- forge:doc plan v1 -->

## Verify commands

${FENCE}forge-verify
task: ${taskLine || './dev check'}
milestone: ./dev check
final: ./dev check
results: out/**/*.xml junit
timeout: 60
${FENCE}

## Milestones

### M1 The value is stored

- demo: via cli: run ./dev show and read the value

| covers | level | note |
|---|---|---|
| AC-001.1, AC-001.2, AC-001.3 | unit | |
| AC-002.1 | manual | needs a real printer |

### M2 The value is exported

- demo: via cli: run ./dev export and open the file

| covers | level | note |
|---|---|---|
| AC-003.1 | e2e | |

## Protected files

- dev
- dev.cmd

<!-- forge:tasks -->
## Tasks

${cards === undefined ? CARDS : cards}`;
}

const SPEC = `# Spec: Toy

<!-- forge:doc spec v1 -->

## Summary

A clerk can store one value, so that it can be read later.

## Requirements

### R-001 Store and read
source: idea
user-visible: yes
- AC-001.1: Given no value, when the clerk stores "new", then the value is "new".
- AC-001.2 [fail]: Given a stored value, when the clerk stores an empty text, then the store refuses it.
- AC-001.3: Given a stored value, when the clerk reads it, then the same text comes back.

### R-002 Print
source: idea
user-visible: yes
- AC-002.1 [manual: needs a real printer]: Given a stored value, when the clerk prints it, then the paper shows the value.

### R-003 Export
source: idea
user-visible: yes
- AC-003.1: Given a stored value, when the clerk exports it, then a file holds the value.

## Rules by example

### BR-001 Empty text
conditions:
| condition | type | partitions |
|---|---|---|
| text | enum | empty, filled |

examples:
| id | text | result | kind |
|---|---|---|---|
| BR-001.1 | empty | refused | edge |
| BR-001.2 | filled | stored | normal |
`;

const DESIGN = `# Design: Toy

<!-- forge:doc design v1 -->

## DS-01 Context and components

One store module and one file on disk.

## DS-04 Contracts

- store(text) writes src/value.txt and refuses an empty text.
- read() returns the text of src/value.txt.
`;

const DECISIONS = `# Decisions: Toy

<!-- forge:doc decisions v1 -->

## Idea

Store one value.

## Log

- D-001 rule decided 2026-12-01 round-1
  Q: May the count start again? A: yes.
  picked: recommended; rec: yes; basis: none; check: n/a; carrier: no effect (process)
- D-002 rule decided 2026-12-01 round-1
  Q: Which default? A: the default.
  picked: default; rec: yes; basis: none; check: n/a; carrier: no effect (process)
- D-003 rule open 2026-12-01 round-1
  Q: Open question? A: none yet.
  picked: recommended; rec: yes; basis: none; check: n/a; carrier: no effect (process)
`;

const BASE_FILES = {
  dev: DEV,
  'src/base.txt': 'ok\n',
  'tests/base.cases': 'Base keeps working | src/base.txt | ok\n',
};

/**
 * A toy repo with the task-loop launcher and an approved plan: makeLoop({ plan, taskLine, cards, tier, files, docs }) ->
 * { repo, ctx, top, cleanup, write, commit, fresh() }. docs: false writes no spec, design and decisions.
 */
function makeLoop(options) {
  const opts = options || {};
  const plan = opts.plan === false || typeof opts.plan === 'string' ? opts.plan : planText(opts.taskLine, opts.cards);
  const toy = makeToy({ plan, tier: opts.tier, files: Object.assign({}, BASE_FILES, opts.files) });
  const docs = path.join(toy.top, ...toy.ctx.feature.docsRel.split('/'));
  if (opts.docs !== false) {
    fs.writeFileSync(path.join(docs, 'spec.md'), SPEC);
    fs.writeFileSync(path.join(docs, 'design.md'), DESIGN);
    fs.writeFileSync(path.join(docs, 'decisions.md'), DECISIONS);
  }
  return Object.assign(toy, {
    write: toy.repo.write,
    commit: (message) => toy.repo.commit(message),
    fresh: () => ctxFor(toy.repo),
  });
}

/** Record held acceptance tests of a milestone without a test author run (an empty list of files). */
function heldFixture(ctx, milestone, files) {
  ctx.append('acceptance.held', { milestone, base: 'fixture', run: 'r-0000', files: files || [], neverRed: [] });
}

/** Approve a milestone gate as the typed command does. */
function approveMilestone(ctx, n) {
  approveFixture(ctx, 'm' + n, { ['tree']: 'fixture' });
  ctx.reload();
}

/** A linked worktree of the repo at HEAD, as a test author gets it: its top folder. */
function addWorktree(toy, name) {
  const dir = path.join(toy.repo.root, name || 'author');
  toy.repo.git(['worktree', 'add', '--detach', '-q', dir, 'HEAD']);
  return fs.realpathSync(dir);
}

/** Run fn with TOY_MODE set for the launcher. */
async function withMode(mode, fn) {
  const before = process.env.TOY_MODE;
  process.env.TOY_MODE = mode;
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env.TOY_MODE;
    else process.env.TOY_MODE = before;
  }
}

/** The refusal of a call: the error, or null when the call passed. */
async function refusalOf(fn) {
  try {
    await fn();
    return null;
  } catch (err) {
    return err;
  }
}

/** A sink that keeps the lines a ctx prints. */
function sink() {
  const chunks = [];
  return { write(text) { chunks.push(String(text)); return true; }, lines: () => chunks.join('').split('\n').filter((line) => line !== '') };
}

/** Point HOME and CLAUDE_CONFIG_DIR of this test process to a temp folder. Returns the folder. */
function isolateHome() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-home-')));
  Object.assign(process.env, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, 'claude') });
  return home;
}

module.exports = {
  makeLoop, heldFixture, approveMilestone, addWorktree, withMode, refusalOf, sink, isolateHome, planText, card,
  DEV, CARDS, SPEC, DESIGN, DECISIONS,
};
