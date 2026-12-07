'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('../../helpers/repo');
const { ctxFor, touchAlive, approveFixture } = require('../../helpers/store');
const store = require('../../../scripts/lib/store');
const live = require('../../../scripts/lib/live');
const docs = require('../04-design-plan-tiers/docs');

const PROGRAM = 'billing';
const DIR = `docs/${PROGRAM}`;
const FILES = ['product.md', 'architecture.md', 'roadmap.md'];
const DROPPED = ['DS-03', 'DS-04', 'DS-09', 'DS-12'];

const PRODUCT = `# Product: Billing

## Goals

Invoices are sent and paid on time.

## Non-goals

No tax filing.

## Users and roles

- accountant: sends invoices

## Requirements

- R-001 An accountant creates an invoice. source: user
- R-002 An accountant exports the invoices of a month. source: user
- R-003 A late invoice gets a reminder. source: user
- R-004 An invoice is sent as a PDF file. source: user

## Numbers

- 2,000 invoices per month

## Assumptions

- one currency

## Not yet specified

- none
`;

const ROADMAP = `# Roadmap: Billing

branch model: integration (D-011)

## Items

| Item | Title | Kind | Covers | Depends on | Tier | Size | Risk | Hot areas |
|---|---|---|---|---|---|---|---|---|
| F-00 | Platform | platform | - | - | M | M | high | build |
| F-01 | Invoices | feature | R-001 | F-00 | M | M | medium | invoice-schema |
| F-02 | Export | feature | R-002 | F-01 | S | S | low | - |
| F-03 | Dunning | feature | R-003 | F-00 | M | M | medium | mail |

later: R-004

## Order and reasons

F-01 goes first: every other feature reads invoices.
`;

const MODEL_ROW = '- D-011 scope decided 2026-12-03 round-2\n  Q: Which branch model? A: An integration branch.\n  picked: recommended; topic: branch-model; basis: none; check: n/a; carrier: R-001\n';

function architecture() {
  const parts = docs.DESIGN.split(/^(?=## DS-)/m);
  return parts.filter((part) => !DROPPED.some((id) => part.startsWith(`## ${id} `))).join('').replace('# Design: Invoice export', '# Architecture: Billing');
}

function good() {
  return { product: PRODUCT, roadmap: ROADMAP, architecture: architecture(), decisions: docs.DECISIONS + MODEL_ROW };
}

/**
 * A temp repo with good program documents and a program record on main: { repo, ctx, rel, write, read, edit, approve, feature, finish }.
 * options: { repoType, texts }.
 */
function makeProgram(options) {
  const opts = Object.assign({ repoType: 'new' }, options);
  const texts = Object.assign(good(), opts.texts);
  const files = { 'docs/domain.md': docs.DOMAIN, 'src/Orders/OrderHandler.cs': 'public class OrderHandler\n{\n}\n' };
  for (const name of Object.keys(texts)) if (texts[name] !== null) files[`${DIR}/${name}.md`] = texts[name];
  const repo = makeRepo({ files });
  let ctx = ctxFor(repo);
  store.arm(ctx, {
    feature: PROGRAM, branch: ctx.branch, kind: 'program', program: null, tier: 'L', depth: 'standard', repoType: opts.repoType,
    docsPath: DIR, domainPath: 'docs/domain.md', base: { ref: ctx.branch, sha: live.head(ctx.repo) },
    dirtyAtIntake: [], idea: 'fixture program', ticket: null, extra: { docsRoot: 'docs' },
  });
  touchAlive(repo);
  ctx.reload();
  const main = ctx.branch;
  const rel = (name) => `${DIR}/${name}.md`;
  const world = {
    repo,
    get ctx() { return ctx; },
    main,
    rel,
    write: (name, text) => repo.write(rel(name), text),
    read: (name) => repo.read(rel(name)),
    edit: (name, from, to) => repo.write(rel(name), docs.swap(repo.read(rel(name)), from, to)),
    fresh() {
      ctx = ctxFor(repo);
      return ctx;
    },
    /** Approve the gate product for the files as they are now, with the copy of the approved text. */
    approve() {
      for (const file of FILES) {
        const target = path.join(ctx.feature.paths.approved, 'product', ...DIR.split('/'), file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(path.join(repo.top, ...DIR.split('/'), file), target);
      }
      approveFixture(ctx, 'product', FILES.map((file) => `${DIR}/${file}`));
      ctx.reload();
    },
    /** Arm a feature of the program on a new branch from the current commit; the checkout stays on that branch. Returns its ctx. */
    feature(item, slug, extra) {
      repo.git(['switch', '-q', '-c', `feature/${slug}`]);
      const own = ctxFor(repo);
      store.arm(own, {
        feature: slug, branch: own.branch, kind: 'feature', program: PROGRAM, tier: 'M', depth: 'standard', repoType: opts.repoType,
        docsPath: `docs/${slug}`, domainPath: 'docs/domain.md', base: { ref: main, sha: live.head(own.repo) },
        dirtyAtIntake: [], idea: 'fixture item', ticket: null, extra: Object.assign({ roadmapItem: item, docsRoot: 'docs' }, extra),
      });
      own.reload();
      return own;
    },
    /** Finish the feature of the current branch: verify.md with a finish row, a commit and the approval of the gate finish. */
    finish(own, slug) {
      repo.write(`docs/${slug}/verify.md`, '# Verify\n\n## Approvals\n\n| Gate | When | Hash |\n|---|---|---|\n| spec | 2026-12-04 | sha256:aa |\n| finish | 2026-12-05 | sha256:bb |\n');
      repo.write(`src/${slug}.txt`, 'code\n');
      repo.commit(`feat: ${slug}`);
      approveFixture(own, 'finish', {});
      own.reload();
    },
    /** Squash-merge a feature branch into main, as the user does. */
    squash(slug) {
      repo.git(['switch', '-q', main]);
      repo.git(['merge', '--squash', '-q', `feature/${slug}`]);
      repo.commit(`squash: ${slug}`);
      return world.fresh();
    },
  };
  return world;
}

module.exports = { makeProgram, good, PRODUCT, ROADMAP, MODEL_ROW, PROGRAM, DIR, FILES };
