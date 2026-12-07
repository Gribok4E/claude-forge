'use strict';
const fs = require('node:fs');
const path = require('node:path');

function knobs(ctx) {
  try {
    return JSON.parse(fs.readFileSync(path.join(ctx.repo.top, 'gate-knobs.json'), 'utf8'));
  } catch (err) {
    return {};
  }
}

/** Fixture gate module for the gate spec. The file gate-knobs.json in the repo top switches a failure on. */
module.exports = {
  documents(ctx) {
    return [{ path: ctx.feature.docsRel + '/spec.md' }];
  },
  lints(ctx) {
    const fail = knobs(ctx).lintFail === true;
    return [{ name: 'trace', run: () => ({ ok: !fail, lines: fail ? ['R-001 has no test'] : [] }) }];
  },
  summary() {
    return { what: ['The spec of the fixture feature.'], sourcesNotChecked: [], weakened: [], notVerified: [], veto: ['D-001 retry count 3'] };
  },
  canApprove(ctx) {
    if (knobs(ctx).crash === true) throw new Error('fixture crash in canApprove');
    return { ok: true, reason: '', extras: { ui: false } };
  },
};
