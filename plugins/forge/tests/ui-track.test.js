'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const paths = require('../scripts/lib/paths');
const changed = require('../scripts/lib/changed');
const gate = require('../scripts/lib/gate');
const uiMap = require('../scripts/lib/ui-map');
const uiLint = require('../scripts/lib/ui-lint');
const { cleanCopy } = require('./fixtures/10-frontend-track/helper');

test('BK-083: a cells.json row (state only in the id) bakes its own state', () => {
  const f = cleanCopy();
  try {
    const map = uiMap.load(f.uiDir);
    const row = (id) => {
      const cell = uiMap.findCell(map, id);
      return { id: cell.id, file: cell.file, kind: cell.kind, flows: [], top: false, br: [], mustLook: false, milestone: null };
    };
    const empty = row('SC-001?state=empty&role=clerk');
    const many = row('SC-001?state=many&role=clerk');
    const emptyHtml = uiLint.bakeCell(f.ctx, empty);
    const manyHtml = uiLint.bakeCell(f.ctx, many);
    assert.notEqual(emptyHtml, manyHtml);
    assert.match(emptyHtml, /data-state="empty"/);
    assert.match(emptyHtml, /data-role="clerk"/);
    assert.match(manyHtml, /data-state="many"/);
    assert.equal(emptyHtml, uiLint.bakeCell(f.ctx, uiMap.findCell(map, empty.id)));
    const draft = uiLint.bakeCell(f.ctx, row('SC-002?state=default&record=draft'));
    assert.match(draft, /data-record-status="draft"/);
  } finally {
    f.cleanup();
  }
});

test('BK-082: UI mock and runtime scripts and UI text files are documents while code is locked', () => {
  assert.equal(paths.docType('ui/mock/item.js'), 'ui');
  assert.equal(paths.docType('ui/kit/runtime/pin.js'), 'ui');
  assert.equal(paths.docType('ui/review/round-1/findings-review-1.txt'), 'ui');
  assert.equal(paths.docType('ui/review/inbox.txt'), 'ui');
  assert.equal(paths.docType('ui/emails/EM-001-x.txt'), 'ui');
  assert.equal(paths.docType('ui/screens/x.js'), 'other');
  assert.equal(paths.docType('ui/mock/deep/x.js'), 'other');
  assert.equal(paths.docType('mock/item.js'), 'other');
  assert.equal(paths.docType('notes.txt'), 'other');
  const control = { docsPath: 'docs/f', domainPath: 'docs/domain.md' };
  assert.equal(changed.isDocument('docs/f/ui/mock/item.js', control), true);
  assert.equal(changed.isDocument('docs/f/ui/kit/runtime/data.js', control), true);
  assert.equal(changed.isDocument('docs/f/ui/review/round-1/findings-walk-1.txt', control), true);
  assert.equal(changed.isDocument('docs/f/mock/item.js', control), false);
  assert.equal(changed.isDocument('src/mock/item.js', control), false);

  const state = {
    feature: 'f', top: path.resolve('/nowhere/repo'), docsRel: 'docs/f', domainRel: 'docs/domain.md', control: null, attackDir: null,
    frozenTests: [], lock: { open: false, reason: 'gate-missing', gate: 'ui-kit', file: null, missing: ['ui-kit', 'plan'], error: null },
  };
  const repo = { top: state.top, linked: false };
  const deps = {
    pluginRoot: path.resolve('/nowhere/plugin'), personalDir: path.resolve('/nowhere/personal/forge'),
    check: (start) => (String(start).startsWith(state.top) ? { state: 'armed', repo, record: { feature: 'f', kind: 'feature' }, controlRoot: path.join(state.top, '.git', 'forge') } : { state: 'none', repo: null, controlRoot: null }),
    loadState: () => state,
    roleOf: () => null,
  };
  const req = (target) => ({ tool: 'Write', targets: [target], cwd: state.top, agentType: null, isSubagent: false });
  assert.equal(gate.decide(req('docs/f/ui/mock/item.js'), deps).decision, 'pass');
  assert.equal(gate.decide(req('docs/f/ui/review/round-1/findings-review-1.txt'), deps).decision, 'pass');
  assert.equal(gate.decide(req('docs/f/ui/screens/x.js'), deps).code, 'G-LOCKED');
  assert.equal(gate.decide(req('src/item.js'), deps).code, 'G-LOCKED');
});

test('BK-084: propose ui-kit and ui-flows say when no UI review was recorded', (t) => {
  const fs = require('node:fs');
  const { makeWorld, kitGreen } = require('./fixtures/10-frontend-track/flow-world');
  const kitGate = require('../scripts/gates/ui-kit');
  const flowsGate = require('../scripts/gates/ui-flows');
  const w = kitGreen(makeWorld(t));
  const floor = 'the reviewer finds only some defects: the seeded defects give a floor, not a proof';
  let lines = kitGate.summary(w.ctx).notVerified;
  assert.match(lines[0], /^UI review: not run\. No reviewer packet for round 1\./);
  assert.equal(lines.includes(floor), false);
  assert.match(flowsGate.summary(w.ctx).notVerified[0], /^UI review: not run\./);

  const round = path.join(w.ui, 'review', 'round-1');
  fs.mkdirSync(path.join(round, 'packet-1'), { recursive: true });
  fs.mkdirSync(path.join(round, 'packet-2'), { recursive: true });
  fs.writeFileSync(path.join(round, 'findings.json'), JSON.stringify({ round: 1, canary: { 'packet-1': '0 of 2', 'packet-2': '0 of 2' }, dropped: 0, findings: [] }));
  lines = kitGate.summary(w.ctx).notVerified;
  assert.equal(lines[0], 'UI review: not reviewed. Round 1 has no findings file for packet-1, packet-2, so no reviewer finding was recorded.');
  assert.equal(lines.includes(floor), false);

  fs.writeFileSync(path.join(round, 'findings-review-1.txt'), 'nothing\n');
  lines = kitGate.summary(w.ctx).notVerified;
  assert.equal(lines[0], 'UI review: round 1 not reviewed for packet-2 (no findings file)');
  assert.equal(lines[1], 'UI review: round 1 seeded defects found: packet-1 0 of 2');
  assert.equal(lines.includes(floor), true);

  fs.writeFileSync(path.join(round, 'findings-review-2.txt'), 'nothing\n');
  fs.writeFileSync(path.join(round, 'findings.json'), JSON.stringify({ round: 1, canary: { 'packet-1': '2 of 2', 'packet-2': '1 of 2' }, dropped: 0, findings: [] }));
  lines = kitGate.summary(w.ctx).notVerified;
  assert.equal(lines.some((line) => line.startsWith('UI review:')), false);
  assert.equal(lines.includes(floor), true);
});

test('BK-084: the gates ui-kit and ui-flows refuse when no review was recorded; a kit review does not count for the flows', async (t) => {
  const fs = require('node:fs');
  const world = require('./fixtures/10-frontend-track/flow-world');
  const { approveFixture } = require('./helpers/store');
  const kitGate = require('../scripts/gates/ui-kit');
  const flowsGate = require('../scripts/gates/ui-flows');
  const packet = require('../scripts/lib/ui-packet');
  const w = world.makeWorld(t);
  const red = (gate) => w.red(gate).map((item) => item.name);
  w.gen();
  w.pick();
  w.commit();
  w.checked('kit');
  assert.deepEqual(red(kitGate), ['review']);
  assert.equal(w.red(kitGate)[0].result.lines[0], 'review: no UI review is recorded for the gate ui-kit. Run: forgectl ui shots, start the forge:ui-reviewer agents, then forgectl ui check --findings 1');
  assert.equal(kitGate.canApprove(w.ctx).ok, false);
  w.reviewed({ reviewed: 0 });
  assert.deepEqual(red(kitGate), ['review'], 'a check that found no reviewer file is no review');

  const round = path.join(w.ui, 'review', 'round-1');
  fs.mkdirSync(path.join(round, 'packet-1'), { recursive: true });
  fs.writeFileSync(path.join(round, 'packet-1', 'packet.json'), '{}');
  assert.equal(packet.checkFindings(w.ctx, 1).reviewed, 0);
  fs.writeFileSync(path.join(round, 'findings-rank-1.txt'), 'rank: X > Y > Z\n');
  assert.equal(packet.checkFindings(w.ctx, 1).reviewed, 0, 'a rank file is no review');
  fs.writeFileSync(path.join(round, 'findings-review-1.txt'), 'nothing\n');
  assert.equal(packet.checkFindings(w.ctx, 1).reviewed, 1);
  const old = new Date(Date.now() - 3600000);
  fs.utimesSync(path.join(round, 'findings-review-1.txt'), old, old);
  assert.equal(packet.checkFindings(w.ctx, 1).reviewed, 0, 'a findings file older than its packet is about older screens');
  w.reviewed();
  assert.deepEqual(red(kitGate), []);

  approveFixture(w.ctx, 'ui-kit', [world.KIT_KEY]);
  w.ctx.reload();
  kitGate.onApproved(w.ctx, {});
  require('../scripts/lib/ui-handoff').handoff(w.ctx);
  w.commit();
  w.checked('flows');
  assert.deepEqual(red(flowsGate), ['review']);
  assert.match(w.red(flowsGate)[0].result.lines[0], /for the gate ui-flows\. Run: forgectl ui gen --handoff, forgectl ui shots,/);
  w.reviewed();
  assert.deepEqual(red(flowsGate), []);
});
