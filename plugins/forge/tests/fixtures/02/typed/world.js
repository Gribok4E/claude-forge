'use strict';
const { makeRepo } = require('../../../helpers/repo');
const helper = require('../../../helpers/store');
const live = require('../../../../scripts/lib/live');

const FILES = {
  'src/app.cs': 'class App {}\n',
  'docs/feat/spec.md': '# Spec\r\n\r\n## R-001 first rule\r\nThe export has a header.\r\n\r\n## R-002 second rule\r\nThe export is a CSV file.\r\n',
  'docs/feat/design.md': '# Design\n\nDS-01 one table\n',
  'docs/feat/plan.md': '# Plan\n\nM1 export\nM2 import\n\n<!-- forge:tasks -->\n\nT-001 first task\n',
  'docs/domain.md': '# Domain\n',
};

/** A gate module made of data: docs = [{ path, part }], more overrides single functions. */
function gateModule(docs, more) {
  return Object.assign({
    documents: () => docs,
    lints: () => [{ name: 'trace', run: () => ({ ok: true, lines: [] }) }],
    summary: () => ({ what: ['One line about the gate.'], sourcesNotChecked: [], weakened: [], notVerified: [], veto: [] }),
    canApprove: () => ({ ok: true, reason: '' }),
  }, more);
}

/** The gate modules of the fixture feature "feat". */
function modules(more) {
  return Object.assign({
    spec: gateModule([{ path: 'docs/feat/spec.md' }], { canApprove: () => ({ ok: true, reason: '', extras: { ui: false } }) }),
    design: gateModule([{ path: 'docs/feat/design.md' }]),
    plan: gateModule([{ path: 'docs/feat/plan.md', part: 'contract' }], { canApprove: () => ({ ok: true, reason: '', extras: { milestones: 2 } }) }),
    milestone: gateModule([]),
    finish: gateModule([]),
  }, more);
}

function collector() {
  const lines = [];
  return {
    lines,
    stream: {
      write(text) {
        lines.push(...String(text).replace(/\n$/, '').split('\n'));
        return true;
      },
    },
  };
}

/** An armed temp repo with documents: { repo, top, typed, cli(), events(type), cleanup }. */
function build(options) {
  helper.isolateGit();
  const repo = makeRepo({ files: Object.assign({}, FILES, options && options.files) });
  const typed = helper.armFixture(repo, Object.assign({ feature: 'feat', tier: 'M' }, options));
  function cli(command) {
    const box = collector();
    const ctx = helper.ctxFor(repo, { origin: 'cli', command: command || 'propose', stream: box.stream });
    return { ctx, lines: box.lines };
  }
  function events(type) {
    typed.reload();
    return require('../../../../scripts/lib/store').events(typed, { type });
  }
  function green(scope) {
    typed.reload();
    const data = Object.assign({ verdict: 'green', ok: true, tree: live.tree(typed.repo, 'docs/feat') }, scope);
    require('../../../../scripts/lib/store').append(typed, 'verify.recorded', data);
  }
  return { repo, top: repo.top, typed, cli, events, green, cleanup: repo.cleanup };
}

module.exports = { FILES, gateModule, modules, collector, build };
