'use strict';
const fs = require('node:fs');
const path = require('node:path');
const jsonfile = require('./jsonfile');
const paths = require('./paths');
const registry = require('./registry');
const state = require('./state');
const live = require('./live');

const OPERATIONS = [
  ['MERGE_HEAD', 'merge'], ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'], ['CHERRY_PICK_HEAD', 'cherry-pick'],
  ['REVERT_HEAD', 'revert'], ['BISECT_START', 'bisect'],
];
const CODE_PHASES = new Set(['build', 'finish', 'done']);
const REVERTABLE = ['spec.md', 'design.md', 'plan.md'];
const TIERS = ['S', 'M', 'L'];
const DEPTHS = ['standard', 'deep'];

function item(code, level, line, action, extra) {
  return Object.assign({ code, level, line, action: action || null }, extra);
}

function pathOfKey(key) {
  if (typeof key !== 'string') return 'a document';
  const at = key.lastIndexOf('#');
  return at === -1 ? key : key.slice(0, at);
}

function firstDiff(recorded, current) {
  const key = Object.keys(recorded || {}).find((k) => !current || current[k] !== recorded[k]);
  return key === undefined ? null : key;
}

function recordChecks(ctx, list) {
  const c = ctx.feature.control;
  const newer = (typeof c.v === 'number' && c.v > 1) || (c.damaged && c.damaged.code === 'newer');
  if (newer) {
    const from = (c.damaged && c.damaged.forge) || c.forge || 'a newer version';
    list.push(item('K01', 'block',
      `feature "${ctx.feature.name}" was written by forge ${from}. This is forge ${ctx.version}. Run: claude plugin update forge@forge`,
      'claude plugin update forge@forge', { feature: ctx.feature.name, from, to: ctx.version }));
    return false;
  }
  if (c.damaged) {
    const name = ctx.feature.name;
    const docs = typeof c.docsPath === 'string' && c.docsPath !== '' ? c.docsPath : `docs/${name}`;
    const facts = TIERS.includes(c.tier) && DEPTHS.includes(c.depth) && c.base && (c.base.ref || c.base.sha) ? '' : ' --base <branch> --tier <S|M|L> --depth <standard|deep>';
    if (c.damaged.code === 'moved' && c.damaged.empty) {
      list.push(item('K02', 'block',
        `this folder belongs to "${name}" of another git folder. Code stays locked. Another repository now: the user types /forge:pause. Moved or cloned: run forgectl propose adopt ${name}, then the user types /forge:approve adopt`,
        '/forge:pause', { feature: name, why: c.damaged.why }));
      return false;
    }
    if (c.damaged.code === 'moved') {
      list.push(item('K02', 'block',
        `the git folder of "${name}" changed after its arming. Code stays locked. Moved or cloned repository: run forgectl propose adopt ${name}${facts}. Then the user types: /forge:approve adopt`,
        '/forge:approve adopt', { feature: name, why: c.damaged.why }));
      return false;
    }
    list.push(item('K02', 'block',
      `the record of "${name}" is damaged (${c.damaged.why}). Code stays locked. ${docs}/spec.md must exist and be committed. Then run: forgectl propose adopt ${name}${facts}. Then the user types: /forge:approve adopt`,
      '/forge:approve adopt', { feature: ctx.feature.name, why: c.damaged.why }));
    return false;
  }
  return true;
}

function openChange(ctx) {
  try {
    const changeimpact = require('./changeimpact');
    if (!changeimpact.isOpen(ctx)) return null;
    return Object.assign({}, changeimpact.current(ctx), { fresh: changeimpact.isFresh(ctx).ok });
  } catch (err) {
    return null;
  }
}

/** @remarks Skipped in an agent worktree before 'wt sync': its documents are those of an older commit. */
function documentChecks(ctx, list) {
  const c = ctx.feature.control;
  if (c.state !== 'armed' || (ctx.lookup && ctx.lookup.via === 'agent-worktree')) return;
  const hashes = ctx.live.hashes();
  let change;
  for (const name of state.gatesFor(c)) {
    const gate = c.gates[name];
    const own = state.own(gate, hashes[name]);
    if (own === 'stale') {
      const doc = pathOfKey(firstDiff(gate.approved.hashes, hashes[name]));
      const dir = require('./approved').dir(ctx, name);
      if (change === undefined) change = openChange(ctx);
      if (change) {
        const next = change.fresh ? `forgectl propose ${name}` : `forgectl change impact, then forgectl propose ${name}`;
        list.push(item('K03', 'warn',
          `${doc} differs from the approved text of gate ${name}: change ${change.id || '(no id)'} is open. Next: ${next}`,
          change.fresh ? `forgectl propose ${name}` : 'forgectl change impact', { gate: name, path: doc, approvedDir: dir, change: change.id || null }));
        continue;
      }
      if (state.isUpgrade(gate, hashes[name])) {
        list.push(item('K03', 'warn',
          `the rules in ${doc} need a new approval: forge was updated (it now checks the area name too), or a rule changed. Run: forgectl propose ${name}. Then the user types the line that it prints`,
          `forgectl propose ${name}`, { gate: name, path: doc, approvedDir: dir, upgrade: true }));
        continue;
      }
      const added = state.uncoveredIds(c, name);
      if (added.length > 0) {
        list.push(item('K03', 'warn',
          `${doc} changed after the approval of gate ${name}. It must cover the new ${added.slice(0, 8).join(', ')}. Code is locked. When the row and the task are in: forgectl propose ${name}. Then the user types the line that it prints`,
          `forgectl propose ${name}`, { gate: name, path: doc, approvedDir: dir }));
        continue;
      }
      const locked = c.kind === 'program' ? '' : ' Code is locked.';
      const undo = REVERTABLE.includes(path.posix.basename(doc)) ? `forgectl change revert ${doc}` : 'undo it with Edit';
      list.push(item('K03', 'warn',
        `${doc} changed after the approval of gate ${name}.${locked} Undo the edit (${undo}) or the user types /forge:change <text>`,
        '/forge:change <text>', { gate: name, path: doc, approvedDir: dir }));
    } else if (own === 'redo') {
      const doc = pathOfKey(firstDiff(gate.proposed.hashes, hashes[name]));
      list.push(item('K04', 'warn', `${doc} changed after it was presented. Run: forgectl propose ${name}`, `forgectl propose ${name}`, { gate: name, path: doc }));
    }
  }
}

function scopeRecord(c, computed) {
  if (computed.phase === 'done' || computed.milestone === null) return { record: c.evidence.final, gate: 'finish', flag: '--final' };
  return { record: c.evidence.milestone[String(computed.milestone)] || null, gate: 'm' + computed.milestone, flag: '--milestone' };
}

function evidenceCheck(ctx, list) {
  const c = ctx.feature.control;
  const cheap = state.compute(c, { hashes: ctx.live.hashes(), tree: null });
  if (!CODE_PHASES.has(cheap.phase)) return;
  const scope = scopeRecord(c, cheap);
  const proposed = c.gates[scope.gate] && c.gates[scope.gate].proposed;
  if (!scope.record && !proposed) return;
  if (!scope.record || scope.record.verdict !== 'green') return;
  const tree = ctx.live.tree();
  if (tree === null || tree === scope.record.tree) return;
  const changed = live.changedFiles(ctx.repo, scope.record.tree, tree, 3);
  const files = changed && changed.count > 0 ? ` (${changed.count} ${changed.count === 1 ? 'file' : 'files'}: ${changed.names.join(', ')})` : '';
  list.push(item('K05', 'warn', `code changed after the green run${files}. Run: forgectl verify ${scope.flag}`, `forgectl verify ${scope.flag}`,
    { count: changed ? changed.count : null, names: changed ? changed.names : [] }));
}

function isSideCheckout(ctx) {
  const found = ctx.lookup || {};
  if (found.via === 'agent-worktree' || found.via === 'task-branch') return true;
  return found.via === 'branch' && Boolean(found.recordBranch) && found.branch !== found.recordBranch;
}

/** @remarks Skipped in a child, task or agent checkout: its HEAD is not the HEAD the record holds. */
function historyCheck(ctx, list) {
  if (isSideCheckout(ctx)) return;
  const recorded = ctx.feature.control.head;
  const current = live.head(ctx.repo);
  if (!recorded || !current || recorded === current) return;
  let ancestor = false;
  try {
    ancestor = require('./git').isAncestor(ctx.repo.top, recorded, current);
  } catch (err) {
    ancestor = false;
  }
  if (!ancestor) {
    list.push(item('K06', 'info', 'history was rewritten since the last forge call. Evidence is checked by the code tree id, nothing is lost.', null));
  }
}

function branchCheck(ctx, list) {
  if (ctx.feature || !ctx.branch || ctx.lookup.ambiguous || ctx.lookup.error || ctx.repo.linked) return;
  for (const home of require('./store').homeFeatures(ctx)) {
    if (!home.refGone && !home.sameHead) continue;
    list.push(item('K07', 'warn',
      `the feature ${home.feature} belongs to branch ${home.branch}, this is ${ctx.branch}. If the branch was renamed, the user types /forge:start to move it. Code on ${ctx.branch} is not gated.`,
      '/forge:start', { feature: home.feature, from: home.branch, to: ctx.branch }));
  }
}

function operationCheck(ctx, list) {
  for (const [name, kind] of OPERATIONS) {
    if (!fs.existsSync(path.join(ctx.repo.gitDir, name))) continue;
    list.push(item('K08', 'info', `a ${kind} is in progress. Finish it before verify.`, null, { kind }));
    return;
  }
}

function versionCheck(ctx, list) {
  const from = ctx.feature.control.forge;
  if (!from || from === ctx.version) return;
  list.push(item('K09', 'info', `forge was updated from ${from} to ${ctx.version}. New lint rules apply to documents approved from now on.`, null, { from, to: ctx.version }));
}

function docsCheck(ctx, list) {
  const c = ctx.feature.control;
  if (typeof c.docsPath !== 'string' || c.state !== 'armed') return;
  const found = paths.findDir(ctx.repo.top, c.docsPath);
  const hasRecords = Object.keys(c.gates).some((name) => c.gates[name].approved || c.gates[name].proposed);
  const wrong = found.clash.length > 0 || (found.rel === null ? hasRecords : found.rel !== c.docsPath);
  if (wrong) list.push(item('K10', 'warn', `the docs folder ${c.docsPath} is missing or has another letter case. Run /forge:doctor`, '/forge:doctor', { path: c.docsPath }));
}

function homeCheck(ctx, list) {
  const record = ctx.lookup.record;
  if (ctx.lookup.via !== 'branch' || !record || record.kind === 'child' || ctx.repo.linked) return;
  if (typeof record.home === 'string' && paths.same(record.home, ctx.repo.top)) return;
  const home = fs.realpathSync(ctx.repo.top);
  registry.write(ctx.controlRoot, (reg) => {
    const current = reg.branches[ctx.lookup.recordBranch];
    if (!current) return false;
    current.home = home;
    return true;
  });
  record.home = home;
  list.push(item('K11', 'info', null, null, { home }));
}

function remember(ctx, list) {
  const file = path.join(ctx.feature.dir, 'check.json');
  let known = {};
  try {
    known = (jsonfile.readJson(file) || {}).active || {};
  } catch (err) {
    known = {};
  }
  const active = {};
  for (const entry of list) {
    if (entry.line === null) continue;
    const key = entry.code + ' ' + entry.line;
    active[key] = true;
    if (known[key]) continue;
    if (entry.code === 'K09') ctx.append('forge.updated', { from: entry.from, to: entry.to });
    else ctx.append('check.mismatch', { code: entry.code, line: entry.line.slice(0, 400) });
  }
  if (Object.keys(active).sort().join('\n') !== Object.keys(known).sort().join('\n')) jsonfile.writeJsonAtomic(file, { v: 1, active });
}

function safely(fn, ctx, list) {
  try {
    fn(ctx, list);
  } catch (err) {
    list.push(item('K00', 'info', null, null, { error: err.message }));
  }
}

/** The consistency check: [{ code, level, line, action }]. It may append check.mismatch and forge.updated and fix the registry home. */
function run(ctx) {
  const list = [];
  if (!ctx.repo) return list;
  if (ctx.configError) {
    list.push(item('K13', 'warn', 'config.json in the personal folder cannot be read. Defaults are used. Run /forge:doctor', '/forge:doctor'));
  }
  if (ctx.lookup.error) {
    list.push(item('K02', 'block', `the record of "registry" is damaged (${ctx.lookup.error}). Code stays locked. Run: forgectl doctor --repair`,
      'forgectl doctor --repair', { feature: null, why: ctx.lookup.error }));
    return list;
  }
  if (!ctx.feature) {
    safely(branchCheck, ctx, list);
    return list;
  }
  if (!recordChecks(ctx, list)) return list;
  for (const fn of [documentChecks, evidenceCheck, historyCheck, operationCheck, versionCheck, docsCheck, homeCheck]) safely(fn, ctx, list);
  if (ctx.feature.refolded) list.push(item('K12', 'info', null, null));
  list.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  safely(remember, ctx, list);
  return list;
}

module.exports = { run };
