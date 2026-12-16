'use strict';
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const gateparts = require('../lib/gateparts');
const packet = require('../lib/ui-packet');
const feedback = require('../lib/ui-feedback');
const handoff = require('../lib/ui-handoff');
const { shared } = require('./ui-kit');

const CELL_DIRS = ['screens', 'emails', 'print', 'system'];
const BUSINESS = /business/i;
const { list, count, cut } = shared;

// #region Lints

function countLint(ctx) {
  return {
    name: 'count',
    run() {
      const d = packet.dirs(ctx);
      let fromMap = null;
      try {
        fromMap = handoff.generate(ctx, { check: true }).cells;
      } catch (err) {
        return { ok: false, lines: ['count: ' + cut(err.message, 160)] };
      }
      const stored = packet.readJson(path.join(d.ui, 'cells.json'));
      const inFile = stored && Array.isArray(stored.cells) ? stored.cells.length : null;
      const check = shared.lastCheck(ctx, 'flows');
      const rendered = check && Number.isInteger(check.data.cells) ? check.data.cells : null;
      const round = packet.uiState(ctx).round || 1;
      const manifest = packet.readJson(path.join(d.control, 'rounds', String(round), 'manifest.json'));
      const onPage = manifest && Number.isInteger(manifest.cells) ? manifest.cells : null;
      const parts = [['map', fromMap], ['cells.json', inFile], ['checked', rendered], ['review page', onPage]];
      const missing = parts.filter((part) => part[1] === null).map((part) => part[0]);
      const known = parts.filter((part) => part[1] !== null);
      const equal = known.every((part) => part[1] === known[0][1]);
      const text = parts.map((part) => `${part[0]} ${part[1] === null ? 'not counted' : part[1]}`).join(', ');
      if (!equal) return { ok: false, lines: [`count: the cell counts differ: ${text}. Run: forgectl ui gen, forgectl ui check --flows, forgectl ui page`] };
      if (missing.includes('cells.json') || missing.includes('checked')) return { ok: false, lines: [`count: ${text}. Run: forgectl ui gen, forgectl ui check --flows`] };
      return { ok: true, lines: missing.length > 0 ? [`count: ${text}`] : [], warn: missing.length > 0 };
    },
  };
}

function pendingLint(ctx) {
  return {
    name: 'pending',
    run() {
      const d = packet.dirs(ctx);
      const lines = [];
      for (const folder of CELL_DIRS) {
        let names = [];
        try {
          names = fs.readdirSync(path.join(d.ui, folder)).filter((name) => name.endsWith('.html')).sort();
        } catch (err) {
          names = [];
        }
        for (const name of names) {
          const n = ((packet.readText(path.join(d.ui, folder, name)) || '').match(/\bdata-kit-pending\b/g) || []).length;
          if (n > 0) lines.push(`${folder}/${name}: ${n} data-kit-pending left`);
        }
      }
      const open = list(packet.readJson(path.join(d.ui, 'kit', 'requests.json'))).filter((item) => item && item.state !== 'done');
      for (const item of open) lines.push(`kit request "${item.name}" is ${item.state || 'open'}, not done`);
      return { ok: lines.length === 0, lines: lines.slice(0, 6).concat(lines.length > 6 ? [`... and ${lines.length - 6} more`] : []) };
    },
  };
}

function approvedKitHash(ctx) {
  const gate = ctx.feature.control.gates && ctx.feature.control.gates['ui-kit'];
  const hashes = gate && gate.approved && gate.approved.hashes ? gate.approved.hashes : null;
  return hashes ? hashes[shared.keyOf(ctx, 'ui-kit')] || null : null;
}

function kitBaseLint(ctx) {
  return {
    name: 'kit-base',
    run() {
      const approved = approvedKitHash(ctx);
      if (!approved) return { ok: false, lines: ['kit-base: the gate ui-kit has no approval. Run: forgectl propose ui-kit, then the user types the line that it prints'] };
      const set = shared.setOf(ctx, 'ui-kit');
      if (!set) return shared.notBuilt('kit-base', 'the UI hash module');
      if (set.hash === approved) return { ok: true, lines: [] };
      return { ok: false, lines: ['an approved kit file changed. New parts belong in kit/additions/. To change the approved kit the user types: /forge:change "<what>".'] };
    },
  };
}

function businessLint(ctx) {
  return {
    name: 'business',
    run() {
      const open = feedback.list(ctx).filter((item) => BUSINESS.test(String(item.kind)));
      return { ok: open.length === 0, lines: open.slice(0, 5).map((item) => cut(`open business conflict ${item.fd}: "${item.text}". Give it to the spec-checker; it may need /forge:change on the spec.`, 200)) };
    },
  };
}

function handoffLint(ctx) {
  return {
    name: 'handoff',
    run() {
      try {
        const stale = handoff.handoff(ctx, { check: true }).stale;
        return stale.length === 0 ? { ok: true, lines: [] } : { ok: false, lines: [`stale or hand-edited: ${stale[0]}${stale.length > 1 ? ` (+${stale.length - 1} more)` : ''}. Run: forgectl ui gen --handoff`] };
      } catch (err) {
        return { ok: false, lines: [cut(err.message, 200)] };
      }
    },
  };
}

// #endregion

// #region Summary

function additions(ctx) {
  let names = [];
  try {
    names = fs.readdirSync(path.join(packet.dirs(ctx).ui, 'kit', 'additions'));
  } catch (err) {
    names = [];
  }
  return [...new Set(names.filter((name) => /\.(css|html)$/.test(name)).map((name) => name.replace(/\.(css|html)$/, '')))].sort();
}

/** What left the map since the approval of ui-kit: lines for "Weakened". */
function mapCuts(ctx) {
  const pinned = packet.readJson(path.join(ctx.feature.dir, 'approved', 'ui-kit', 'map-inventory.json'));
  if (!pinned || !pinned.inventory) return [];
  const now = shared.inventoryOf(ctx);
  if (now.mapHash === pinned.mapHash) return [];
  const uiMap = packet.dep(ctx, 'ui-map');
  let diff = null;
  try {
    diff = uiMap && typeof uiMap.diffInventory === 'function' ? uiMap.diffInventory(pinned.inventory, now.inventory) : null;
  } catch (err) {
    diff = null;
  }
  if (!diff) {
    const ids = (inv, key) => list(inv[key]).map((item) => item.id);
    const na = (value) => /^n\/a/i.test(String(value));
    const toNa = [];
    for (const screen of list(now.inventory.screens)) {
      const old = list(pinned.inventory.screens).find((item) => item.id === screen.id);
      for (const state of Object.keys(screen.states || {})) {
        if (na(screen.states[state]) && old && !na((old.states || {})[state])) toNa.push({ screen: screen.id, state });
      }
    }
    diff = {
      removedScreens: ids(pinned.inventory, 'screens').filter((id) => !ids(now.inventory, 'screens').includes(id)),
      removedFlows: ids(pinned.inventory, 'flows').filter((id) => !ids(now.inventory, 'flows').includes(id)),
      toNa,
    };
  }
  const lines = [];
  for (const id of list(diff.removedScreens)) lines.push(`map cut since ui-kit: screen ${typeof id === 'string' ? id : id.id} removed`);
  for (const id of list(diff.removedFlows)) lines.push(`map cut since ui-kit: flow ${typeof id === 'string' ? id : id.id} removed`);
  for (const item of list(diff.toNa)) lines.push(`map cut since ui-kit: ${item.screen} state ${item.state} changed from designed to n/a`);
  return lines;
}

function deviations(ctx) {
  return list(packet.readJson(path.join(packet.dirs(ctx).ui, 'deviations.json'))).filter((item) => item && item.accepted)
    .map((item) => cut(`accepted deviation ${item.id}: ${item.component} ${item.property} ${item.delta} (${item.cells} cells)`, 160));
}

function weakened(ctx) {
  return mapCuts(ctx).concat(shared.weakenedCommon(ctx), deviations(ctx));
}

function usedKit(ctx) {
  const set = shared.setOf(ctx, 'ui-kit');
  const out = {};
  if (!set) return out;
  for (const file of set.manifest) {
    const m = /^kit\/components\/([^/]+)\.css$/.exec(file.path || '');
    if (m && Object.keys(out).length < 60) out[m[1]] = file.hash;
  }
  return out;
}

// #endregion

function stopServer(ctx) {
  const info = packet.readJson(path.join(packet.dirs(ctx).control, 'server.json'));
  if (!info || !Number.isInteger(info.port) || info.pid === null) return false;
  try {
    const req = http.request({ host: '127.0.0.1', port: info.port, path: '/__forge/stop', method: 'POST', timeout: 1500, headers: { cookie: `forge_ui_${info.port}=${String(info.token || '')}`, 'content-length': 0 } });
    req.on('error', () => {});
    req.on('timeout', () => req.destroy());
    req.end();
    return true;
  } catch (err) {
    return false;
  }
}

/** Gate "ui-flows": the map, all screens, mock data and the kit additions. */
module.exports = {
  mapCuts,
  stopServer,

  documents(ctx) {
    return shared.documentsOf(ctx, 'ui-flows');
  },

  lints(ctx) {
    return [
      gateparts.changeLint(ctx),
      gateparts.committedLint(ctx, [shared.uiRel(ctx).replace(/\/$/, '')]),
      shared.mapLint(ctx),
      shared.checkLint(ctx, 'ui-flows', 'flows', 'lintFlows'),
      shared.freshLint(ctx),
      countLint(ctx),
      pendingLint(ctx),
      kitBaseLint(ctx),
      shared.reviewLint(ctx, 'ui-flows'),
      shared.findingsLint(ctx),
      shared.mustLint(ctx),
      businessLint(ctx),
      handoffLint(ctx),
    ];
  },

  summary(ctx) {
    const inv = shared.inventoryOf(ctx);
    const added = additions(ctx);
    const what = [shared.browserLine(ctx, 'flows')];
    what.push(`Screens: ${count(inv.counts.screens, 'screen')}, ${count(inv.counts.flows, 'flow')} (${inv.counts.top} top), ${count(inv.counts.cells, 'cell')}.`);
    const cuts = mapCuts(ctx);
    what.push(cuts.length === 0 ? 'Map: equal to the list you confirmed at ui-kit, or only grown.' : `Map: ${count(cuts.length, 'cut')} since ui-kit (see Weakened).`);
    what.push(`Kit additions: ${added.length === 0 ? 'none' : cut(added.join(', '), 140)}.`);
    what.push(shared.seenLine(ctx));
    return shared.fit({ what, sourcesNotChecked: gateparts.sourcesNotChecked(ctx), weakened: weakened(ctx), notVerified: shared.notVerifiedCommon(ctx, 'flows'), veto: [] });
  },

  canApprove(ctx) {
    const open = ['spec', 'ui-kit'].filter((gate) => gateparts.ownState(ctx, gate) !== 'approved');
    if (open.length > 0) return { ok: false, reason: 'Gate ui-flows needs the approved gates spec and ui-kit first.' };
    const red = shared.runLints(module.exports.lints(ctx));
    const set = shared.setOf(ctx, 'ui-flows');
    const extras = {
      designHash: set ? set.hash : null, cells: packet.cellsOf(ctx).length, kitAdditions: additions(ctx), usedKit: usedKit(ctx),
      seen: shared.seenOf(ctx), notRun: shared.notRunOf(ctx, 'flows'), weakened: weakened(ctx).length,
    };
    return red.length === 0 ? { ok: true, reason: '', extras } : { ok: false, reason: `red checks: ${red.join(', ')}. Run: forgectl propose ui-flows`, extras };
  },

  /** Record the looks for cleanup, stop the review server and write the handoff files. Never throws. */
  onApproved(ctx) {
    const d = packet.dirs(ctx);
    const looks = path.join(d.ui, 'kit', 'looks');
    const created = packet.dep(ctx, 'created');
    if (created && typeof created.add === 'function' && fs.existsSync(looks)) {
      try {
        created.add(ctx, { kind: 'tracked', ref: looks, scope: 'feature' });
      } catch (err) {
        ctx.append('note.added', { text: 'ui-flows: kit/looks could not be recorded for cleanup; remove it by hand after finish' });
      }
    }
    stopServer(ctx);
    let files = 0;
    try {
      files = handoff.handoff(ctx).files.length;
    } catch (err) {
      files = 0;
    }
    ctx.append('ui.generated', { form: 'handoff', files, cells: packet.cellsOf(ctx).length });
    packet.setUi(ctx, { gate: null, step: 'done' });
  },
};
