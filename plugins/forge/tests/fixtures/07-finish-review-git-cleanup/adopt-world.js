'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('../../helpers/repo');
const { ctxFor, touchAlive } = require('../../helpers/store');
const live = require('../../../scripts/lib/live');

const SPEC = '# Spec: refunds\n\n## Goals\n- R-001 A captured payment can be refunded.\n';
const DESIGN = '# Design: refunds\n\n## DS-01 Shape\nOne service.\n';

function verifyText(top, docsRel, options) {
  const o = Object.assign({ facts: true, gates: ['spec', 'design'], full: true }, options);
  const lines = [`# Verification: ${path.posix.basename(docsRel)}`, ''];
  if (o.facts) lines.push('## Run facts', '', '| Fact | Value |', '|---|---|', '| tier | M |', '| depth | standard |', '| base | main |', '| forge version | 0.9.0 |', '');
  lines.push('## Approvals', '', '| Gate | Hashes | Date |', '|---|---|---|');
  for (const gate of o.gates) {
    const key = `${docsRel}/${gate}.md`;
    const hash = live.hashKey(top, key);
    lines.push(`| ${gate} | \`${key}\`=${o.full ? hash : hash.slice(0, 15) + '..'} | 2026-12-01 |`);
  }
  return lines.join('\n') + '\n';
}

/** A clone-like repo: branch feature/pay with committed documents and a verify.md, and no forge record. */
function makeAdoptWorld(options) {
  const o = Object.assign({ features: ['pay'], branch: 'feature/pay', verify: {} }, options);
  const repo = makeRepo({ files: { 'README.md': '# shop\n', 'src/app.js': 'module.exports = 1;\n' } });
  repo.git(['checkout', '-q', '-b', o.branch]);
  for (const name of o.features) {
    repo.write(`docs/${name}/spec.md`, SPEC);
    repo.write(`docs/${name}/design.md`, DESIGN);
    if (o.verify !== null) repo.write(`docs/${name}/verify.md`, verifyText(repo.top, `docs/${name}`, o.verify));
  }
  repo.commit('docs: forge documents');
  touchAlive(repo);
  const out = [];
  const stream = { write(text) { out.push(String(text)); return true; } };
  return {
    repo,
    out,
    ctx: (extra) => ctxFor(repo, Object.assign({ stream }, extra)),
    proposalFile: (ctx, name) => path.join(ctx.controlRoot, 'adopt', name, 'proposal.json'),
    exists: (file) => fs.existsSync(file),
  };
}

module.exports = { makeAdoptWorld, verifyText, SPEC, DESIGN };
