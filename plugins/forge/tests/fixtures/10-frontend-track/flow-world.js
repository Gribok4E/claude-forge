'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('../../helpers/repo');
const { armFixture, approveFixture } = require('../../helpers/store');
const store = require('../../../scripts/lib/store');
const packet = require('../../../scripts/lib/ui-packet');
const handoff = require('../../../scripts/lib/ui-handoff');

const UI = 'docs/inv/ui/';
const KIT_KEY = UI + '#ui:kit';
const FLOWS_KEY = UI + '#ui:flows';

const MAP = {
  v: 1, now: '2026-03-14T10:30:00Z', locales: ['en-GB', 'pseudo'], themes: ['light', 'dark'], widths: [320, 375, 768, 1280],
  roles: [{ id: 'clerk', start: 'SC-012', phone: false }], entries: [], acSurfaces: {},
  objects: [{ id: 'invoice', statuses: ['draft', 'paid'], actions: ['edit'], attributes: [] }], rules: [],
  screens: [
    { id: 'SC-012', name: 'invoice-list', kind: 'screen', route: '/invoices', template: 'list', object: 'invoice', traits: ['list'], roles: ['clerk'], ac: ['AC-001.1'], states: { empty: 'designed' } },
    { id: 'SC-014', name: 'invoice-edit', kind: 'screen', route: '/invoices/{id}', template: 'form', object: 'invoice', traits: ['form'], roles: ['clerk'], ac: ['AC-002.1'], states: {} },
  ],
  flows: [
    { id: 'FL-001', role: 'clerk', task: 'Send an invoice', top: true, steps: [{ cell: 'SC-012?state=default', action: 'open-row', to: 'SC-014?state=default', ac: ['AC-001.2'] }], appOnly: [] },
    { id: 'FL-002', role: 'clerk', task: 'Find an invoice', top: false, steps: [{ cell: 'SC-012?state=empty', action: 'filter', to: 'SC-012?state=default', ac: ['AC-001.1'] }], appOnly: [] },
  ],
  elements: {}, brTable: [], noUi: [], kitNeeds: ['button'], widgets: [], calls: [], asserts: [],
};

const screen = (id, text) => `<!doctype html>\n<html lang="en-GB">\n<body data-screen="${id}">\n<h1 data-ui="title">${text}</h1>\n<p data-ui="total">Total 119.00</p>\n</body>\n</html>\n`;

/** A feature "inv" in tier M with an approved spec and a small UI folder. The lint, token and map modules are stubs; the hash module is the real one. */
function makeWorld(t) {
  const repo = makeRepo();
  t.after(() => repo.cleanup());
  const ctx = armFixture(repo, { feature: 'inv', tier: 'M', ui: true });
  const w = { repo, ctx, UI, KIT_KEY, FLOWS_KEY, ui: path.join(repo.top, 'docs', 'inv', 'ui'), control: path.join(ctx.feature.dir, 'ui'), lint: { kit: [], flows: [], map: [], files: [] } };
  repo.write('docs/inv/spec.md', '# Spec\n\nAC-001.1 The clerk sees the invoices.\n');
  repo.write(UI + 'brief.md', '# UI brief\n\n## Brand inputs\n\n- Logo: placeholder\n');
  repo.write(UI + 'formats.json', JSON.stringify({ locale: 'en-GB', golden: [] }));
  repo.write(UI + 'map.json', JSON.stringify(MAP, null, 2));
  repo.write(UI + 'kit/kit.json', JSON.stringify({ origin: 'seed', kitMode: 'own', components: { button: {} } }));
  repo.write(UI + 'kit/components/button.css', '.kit-button { color: var(--color-accent); }\n');
  repo.write(UI + 'kit/components/button.html', '<section data-kit="button.primary.default"><button class="kit-button">Save</button></section>\n');
  repo.write(UI + 'kit/requests.json', '[]\n');
  repo.write(UI + 'screens/SC-012-invoice-list.html', screen('SC-012', 'Invoices'));
  repo.write(UI + 'screens/SC-014-invoice-edit.html', screen('SC-014', 'Edit invoice'));
  repo.write(UI + 'review/.gitignore', '*\n');
  const result = (problems) => ({ ok: problems.length === 0, problems });
  ctx.uiDeps = {
    'ui-map': null,
    'ui-lint': { lintKit: () => result(w.lint.kit), lintFlows: () => result(w.lint.flows), lintMap: () => result(w.lint.map), lintFiles: () => result(w.lint.files) },
    'ui-tokens': { craft: () => w.craft || { spaceSteps: 8, typeSteps: 5, radiusValues: 2, offScale: [] } },
    findings: null,
  };
  w.setMap = (change) => {
    const map = JSON.parse(fs.readFileSync(path.join(w.ui, 'map.json'), 'utf8'));
    change(map);
    fs.writeFileSync(path.join(w.ui, 'map.json'), JSON.stringify(map, null, 2));
  };
  w.gen = () => handoff.generate(ctx);
  w.commit = () => repo.commit('docs');
  w.hash = (gate) => require('../../../scripts/lib/ui-hash').gateHash(w.ui, gate).hash;
  w.checked = (scope, extra) => ctx.append('ui.checked', Object.assign({ scope, ok: true, problems: 0, cells: packet.cellsOf(ctx).length, views: 12, notRun: [], browser: 'Chrome 158', hash: w.hash(scope === 'kit' ? 'ui-kit' : 'ui-flows'), tree: null, ms: 10 }, extra));
  w.pick = (data) => {
    ctx.append('ui.look-picked', Object.assign({ look: 'b', mix: {}, tweaks: 0, round: 1 }, data));
    packet.setUi(ctx, { look: 'b' });
  };
  w.reviewed = (extra) => ctx.append('ui.findings-checked', Object.assign({ round: 1, raised: 0, kept: 0, dropped: 0, canaryMissed: 0, reviewed: 1 }, extra));
  w.sent = (comments) => {
    fs.mkdirSync(w.control, { recursive: true });
    fs.writeFileSync(path.join(w.control, 'feedback.json'), JSON.stringify({ round: 1, sent: true, comments }));
  };
  w.red = (mod) => mod.lints(ctx).map((lint) => ({ name: lint.name, result: lint.run() })).filter((item) => item.result.ok !== true);
  w.commit();
  approveFixture(ctx, 'spec', ['docs/inv/spec.md']);
  packet.setUi(ctx, { mode: 'M', round: 1, gate: 'ui-kit', step: 'U5' });
  return w;
}

/** Everything the gate ui-kit asks for: generated files, a picked look, a green recorded check, a recorded review, one docs commit. */
function kitGreen(w) {
  w.gen();
  w.reviewed();
  w.pick();
  w.commit();
  w.checked('kit');
  return w;
}

/** Approve ui-kit on the real hash and make ui-flows green. */
function flowsGreen(w) {
  kitGreen(w);
  const kit = require('../../../scripts/gates/ui-kit');
  approveFixture(w.ctx, 'ui-kit', [KIT_KEY]);
  w.ctx.reload();
  kit.onApproved(w.ctx, {});
  handoff.handoff(w.ctx);
  w.commit();
  w.checked('flows');
  w.reviewed();
  return w;
}

module.exports = { makeWorld, kitGreen, flowsGreen, MAP, UI, KIT_KEY, FLOWS_KEY, screen, store };
