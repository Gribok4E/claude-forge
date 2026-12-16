'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('../../helpers/repo');
const { armFixture, approveFixture } = require('../../helpers/store');
const packet = require('../../../scripts/lib/ui-packet');
const handoff = require('../../../scripts/lib/ui-handoff');
const uiHash = require('../../../scripts/lib/ui-hash');
const uiInit = require('../../../scripts/lib/ui-init');
const { CLEAN } = require('./helper');

const UI = 'docs/inv/ui/';
const KIT_KEY = UI + '#ui:kit';
const FLOWS_KEY = UI + '#ui:flows';
const BROWSER = 'Chrome 158';

/**
 * A feature "inv" in tier M with an approved spec and the "clean" UI folder. No stub: the lint, token, map and hash modules are the real ones.
 * @remarks Only the browser run is a fixture: `checked()` appends the event that `forgectl ui check` writes after a green run.
 */
function makeWorld(t) {
  const repo = makeRepo();
  t.after(() => repo.cleanup());
  const ctx = armFixture(repo, { feature: 'inv', tier: 'M', ui: true });
  fs.cpSync(CLEAN, repo.top, { recursive: true });
  uiInit.copyRuntime(ctx);
  const w = { repo, ctx, UI, KIT_KEY, FLOWS_KEY, ui: path.join(repo.top, 'docs', 'inv', 'ui'), control: path.join(ctx.feature.dir, 'ui') };
  w.gen = () => handoff.generate(ctx);
  w.commit = () => repo.commit('docs');
  w.hash = (gate) => uiHash.gateHash(w.ui, gate).hash;
  w.checked = (scope, extra) => ctx.append('ui.checked', Object.assign({
    scope, ok: true, problems: 0, cells: packet.cellsOf(ctx).length, views: 12, notRun: [], browser: BROWSER,
    hash: w.hash(scope === 'kit' ? 'ui-kit' : 'ui-flows'), tree: null, ms: 10,
  }, extra));
  w.pick = (data) => {
    ctx.append('ui.look-picked', Object.assign({ look: 'b', mix: {}, tweaks: 0, round: 1 }, data));
    packet.setUi(ctx, { look: 'b' });
  };
  w.reviewed = () => ctx.append('ui.findings-checked', { round: 1, raised: 0, kept: 0, dropped: 0, canaryMissed: 0, reviewed: 1 });
  w.red = (mod) => mod.lints(ctx).map((lint) => ({ name: lint.name, result: lint.run() })).filter((item) => item.result.ok !== true);
  w.commit();
  approveFixture(ctx, 'spec', ['docs/inv/spec.md']);
  packet.setUi(ctx, { mode: 'M', round: 1, gate: 'ui-kit', step: 'U5' });
  return w;
}

/** Everything the gate ui-kit asks for: generated files, a picked look, one docs commit, a recorded green check and a recorded review. */
function kitGreen(w) {
  w.gen();
  w.reviewed();
  w.pick();
  w.commit();
  w.checked('kit');
  return w;
}

/** Call after the gate ui-kit is approved: the handoff files, one docs commit, a recorded green check of the flows. */
function flowsReady(w) {
  w.ctx.reload();
  handoff.handoff(w.ctx);
  w.commit();
  w.checked('flows');
  w.reviewed();
  return w;
}

/** Approve ui-kit on the real hash, as the typed command does, and make ui-flows green. */
function flowsGreen(w) {
  kitGreen(w);
  approveFixture(w.ctx, 'ui-kit', [KIT_KEY]);
  w.ctx.reload();
  require('../../../scripts/gates/ui-kit').onApproved(w.ctx, {});
  return flowsReady(w);
}

module.exports = { makeWorld, kitGreen, flowsReady, flowsGreen, UI, KIT_KEY, FLOWS_KEY, BROWSER };
