'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('../../helpers/repo');

const PRODUCT = path.join(__dirname, 'product');
const SPEC = fs.readFileSync(path.join(__dirname, 'spec.md'), 'utf8');
const SHAPE = 'features=1,req=1,areas=1,data=none,contract=none,component=no,ui=none,routes=no,tags=money';
const TITLE = 'VAT rounding per line';

const CODE = `'use strict';

function vatOf(lines, rate) {
  let vat = 0;
  for (const line of lines) {
    if (line.net < 0) throw new Error(\`invoice \${line.invoice}: line \${line.no} has a negative net amount\`);
    vat += Math.round(line.net * rate * 100) / 100;
  }
  return Math.round(vat * 100) / 100;
}

module.exports = { vatOf };
`;

const TESTS = `'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { vatOf } = require('../src/vat');

test('AC-001.1 VAT is rounded per line', () => {
  assert.strictEqual(vatOf([{ net: 0.03 }, { net: 0.03 }], 0.2), 0.02);
});

test('AC-001.2 a negative line stops the call and names the invoice', () => {
  assert.throws(() => vatOf([{ invoice: 'INV-7', no: 2, net: -1 }], 0.2), /INV-7/);
});

test('BR-015.1 net 0 gives VAT 0.00', () => assert.strictEqual(vatOf([{ net: 0 }], 0.2), 0));
test('BR-015.2 net 0.01 gives VAT 0.00', () => assert.strictEqual(vatOf([{ net: 0.01 }], 0.2), 0));
test('BR-015.3 net 0.03 gives VAT 0.01', () => assert.strictEqual(vatOf([{ net: 0.03 }], 0.2), 0.01));
`;

const FENCE = '```';

const PLAN_M = `# Plan: VAT rounding per line

<!-- forge:doc plan v1 -->

## Verify commands

${FENCE}forge-verify
task: ./dev check
milestone: ./dev check
final: ./dev verify
results: .dev/results/**/*.xml junit
timeout: 120
${FENCE}

## Milestones

### M1 VAT is rounded per line

- demo: via cli: run ./dev check and read the test names

| covers | level | note |
|---|---|---|
| AC-001.1, AC-001.2 | unit | |

## Protected files

- dev
- dev.cmd
- tools/dev.js

<!-- forge:tasks -->
## Tasks

### T-001 Round per line
- milestone: M1
- covers: AC-001.1, AC-001.2
- design: DS-01
- rules: BR-015
- files: src/**, tests/**
- tests: tests/**
- size: S
- risk: low
- parallel-safe: no
`;

const FINISH_CARD = `
### T-002 Name the line of a negative amount
- milestone: finish
- enabling: T-001
- files: src/**, tests/**
- tests: tests/**
- size: S
- risk: low
- parallel-safe: no
`;

const DESIGN_M = `# Design: VAT rounding per line

<!-- forge:doc design v1 -->

## DS-01 Context and components

One function vatOf in src/vat.js, used through index.js. No service, no database.
`;

const DECISIONS_M = `# Decisions: VAT rounding per line

<!-- forge:doc decisions v1 -->

## Idea

Round VAT per line.

## Log

- D-001 rule decided 2026-12-06 round-1
  Q: How is VAT rounded? A: Per line, half up, 2 decimals.
  picked: recommended; rec: yes; basis: src/vat.js:4; check: verified; carrier: R-001, BR-015
`;

/** The documents of tier M: { 'spec.md', 'design.md', 'decisions.md', 'plan.md' }. The spec is the tier S spec without its part "Plan". */
const DOCS_M = { 'spec.md': SPEC.slice(0, SPEC.indexOf('## Plan')), 'design.md': DESIGN_M, 'decisions.md': DECISIONS_M, 'plan.md': PLAN_M };

const GUIDE_M1 = `# Manual test guide: VAT

## M1: VAT is rounded per line

### Build and run

In the repo root: \`./dev check\`.

### Setup

Delete the folder \`.dev\`.

### Steps

1. Run \`node -e "console.log(require('./').vatOf([{ net: 0.03 }, { net: 0.03 }], 0.2))"\`.
   Expected: \`0.02\`.

### Check the data

No data is stored: the library computes the value only.

### Negative cases

- A line with net -1. Expected: an error that names the invoice.

### Request file

No request file: this product has no HTTP API.

### Clean up

\`./dev down\`
`;

/** The part "Final" of the tier S test guide for the code tree id. */
function guideS(tree) {
  return `# Manual test guide: VAT\n\n## Final\n\nTree ${String(tree).slice(0, 7)}.\n\n1. Run \`./dev verify\`.\n   Expected: every test passes.\n2. Negative: a line with net -1. Expected: an error that names the invoice.\n`;
}

function filesOf(dir, prefix) {
  const out = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(out, filesOf(path.join(dir, entry.name), rel));
    else out[rel] = fs.readFileSync(path.join(dir, entry.name), 'utf8');
  }
  return out;
}

/**
 * A temp repo with the toy VAT library: a launcher (dev, dev.cmd, tools/dev.js) with node tests, README, .gitignore and docs/domain.md, all in one commit.
 * The product needs no database and no Docker. makeProduct() -> the repo of helpers/repo.
 */
function makeProduct() {
  const repo = makeRepo({ files: filesOf(PRODUCT, ''), commit: false });
  fs.chmodSync(path.join(repo.top, 'dev'), 0o755);
  repo.commit('launcher');
  return repo;
}

/** Two logic faults of the changed src/vat.js, as forge:saboteur writes them: { faults }. */
const FAULTS = { faults: [
  { id: 'F1', kind: 'logic', file: 'src/vat.js', find: 'if (line.net < 0)', replace: 'if (line.net < -1)', why: 'a negative line passes' },
  { id: 'F2', kind: 'logic', file: 'src/vat.js', find: 'vat += Math.round(line.net * rate * 100) / 100;', replace: 'vat += line.net * rate;', why: 'no rounding per line' },
] };

module.exports = { makeProduct, guideS, PRODUCT, SPEC, SHAPE, TITLE, CODE, TESTS, DOCS_M, FINISH_CARD, GUIDE_M1, FAULTS };
