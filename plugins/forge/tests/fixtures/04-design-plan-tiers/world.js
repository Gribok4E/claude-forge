'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('../../helpers/repo');
const { ctxFor, touchAlive, approveFixture } = require('../../helpers/store');
const store = require('../../../scripts/lib/store');
const live = require('../../../scripts/lib/live');
const docs = require('./docs');

const CODE = { 'src/Orders/OrderHandler.cs': 'public class OrderHandler\n{\n}\n', dev: '#!/bin/sh\n', 'dev.cmd': '@echo off\r\n' };

function docFiles(tier, texts) {
  const dir = `docs/${docs.FEATURE}/`;
  if (tier === 'S') return { 'docs/domain.md': texts.domain, [dir + 'spec.md']: texts.spec || docs.SPEC_S };
  return {
    'docs/domain.md': texts.domain,
    [dir + 'spec.md']: texts.spec,
    [dir + 'decisions.md']: texts.decisions,
    [dir + 'design.md']: texts.design,
    [dir + 'plan.md']: texts.plan,
  };
}

/**
 * A temp repo with the good documents and an armed feature: { repo, ctx, rel(name), write(name, text), read(name), approve(gate, key) }.
 * options: { tier, repoType, texts, files, extra, program }. A document with the text null is not written.
 */
function makeWorld(options) {
  const opts = Object.assign({ tier: 'M', repoType: 'existing', extra: {}, program: null }, options);
  const texts = Object.assign(opts.tier === 'S' ? { domain: docs.DOMAIN, spec: docs.SPEC_S } : docs.good(), opts.texts);
  const files = Object.assign({}, CODE, docFiles(opts.tier, texts), opts.files);
  for (const name of Object.keys(files)) if (files[name] === null || files[name] === undefined) delete files[name];
  const repo = makeRepo({ files });
  const ctx = ctxFor(repo);
  store.arm(ctx, {
    feature: docs.FEATURE, branch: ctx.branch, kind: 'feature', program: opts.program, tier: opts.tier, depth: 'standard',
    repoType: opts.repoType, docsPath: 'docs/' + docs.FEATURE, domainPath: 'docs/domain.md', base: { ref: null, sha: live.head(ctx.repo) },
    dirtyAtIntake: [], idea: 'fixture feature', ticket: null, extra: opts.extra,
  });
  touchAlive(repo);
  ctx.reload();
  const rel = (name) => (name === 'domain' ? 'docs/domain.md' : `docs/${docs.FEATURE}/${name}.md`);
  return {
    repo,
    ctx,
    rel,
    write: (name, text) => repo.write(rel(name), text),
    read: (name) => repo.read(rel(name)),
    edit: (name, from, to) => repo.write(rel(name), docs.swap(repo.read(rel(name)), from, to)),
    approve(gate, name, key) {
      const file = rel(name);
      const target = path.join(ctx.feature.paths.approved, gate, ...file.split('/'));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(repo.top, ...file.split('/')), target);
      approveFixture(ctx, gate, [key || file]);
      ctx.reload();
    },
  };
}

module.exports = { makeWorld, CODE };
