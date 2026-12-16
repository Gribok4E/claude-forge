'use strict';
const fs = require('node:fs');
const path = require('node:path');
const changeimpact = require('./changeimpact');
const git = require('./git');

const MAX_LINES = 20;

function oneLine(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

/** A library of this plugin copy, or null when it is not built yet or does not load. */
function optionalLib(ctx, name) {
  const file = path.join(ctx.pluginRoot, 'scripts', 'lib', name + '.js');
  try {
    return fs.existsSync(file) ? require(file) : null;
  } catch (err) {
    return null;
  }
}

// #region Lints

/** A lint result from problems [{ id, level, msg }]: { ok, lines }. Only a problem of level "error" makes it red. */
function fromProblems(prefix, problems) {
  const list = Array.isArray(problems) ? problems : [];
  const errors = list.filter((item) => item.level !== 'warn');
  const lines = list.map((item) => `${prefix}${item.id ? ' ' + item.id : ''}${item.level === 'warn' ? ' (warning)' : ''}: ${oneLine(item.msg)}`);
  return { ok: errors.length === 0, lines: lines.slice(0, MAX_LINES).concat(lines.length > MAX_LINES ? [`... and ${lines.length - MAX_LINES} more`] : []) };
}

/** The lint "change": red while an open change has no fresh impact run. */
function changeLint(ctx) {
  return {
    name: 'change',
    run() {
      const fresh = changeimpact.isFresh(ctx);
      return { ok: fresh.ok, lines: fresh.ok ? [] : [fresh.msg] };
    },
  };
}

/**
 * Tracked paths of rels that git status does not see and whose file differs from the index: { names } or { error }. No rels means the whole repo.
 * @remarks A path counts when it has the bit assume-unchanged or skip-worktree. A skip-worktree path with no file is sparse checkout and does not count.
 */
function hiddenChanges(top, rels) {
  const r = git.git(top, ['ls-files', '-v', '-s', '-z', '--'].concat(rels || []));
  if (r.code !== 0) return { error: oneLine(r.stderr || 'git ls-files failed') };
  const flagged = [];
  for (const part of r.stdout.split('\0')) {
    const m = /^([a-zS]) \d+ ([0-9a-f]+) \d\t([\s\S]+)$/.exec(part);
    if (m) flagged.push({ name: m[3], blob: m[2], skip: m[1] === 'S' || m[1] === 's' });
  }
  const names = [];
  const present = [];
  for (const item of flagged) {
    if (fs.existsSync(path.join(top, ...item.name.split('/')))) present.push(item);
    else if (!item.skip) names.push(item.name);
  }
  if (present.length === 0) return { names };
  const h = git.git(top, ['hash-object', '--'].concat(present.map((item) => item.name)));
  if (h.code !== 0) return { error: oneLine(h.stderr || 'git hash-object failed') };
  const blobs = h.stdout.split(/\r?\n/);
  present.forEach((item, i) => {
    if (blobs[i] !== item.blob) names.push(item.name);
  });
  return { names };
}

/** Paths of rels that differ from HEAD, are not tracked, or are hidden from git status: { names, hidden } or { error }. */
function uncommitted(top, rels) {
  const r = git.git(top, ['status', '--porcelain=v1', '-z', '-uall', '--'].concat(rels));
  if (r.code !== 0) return { error: oneLine(r.stderr || 'git status failed') };
  const names = r.stdout.split('\0').filter((part) => part.length > 3).map((part) => part.slice(3));
  const hidden = hiddenChanges(top, rels);
  if (hidden.error) return { error: hidden.error };
  return { names: [...new Set(names.concat(hidden.names))], hidden: hidden.names };
}

/** The line for a path that git status does not show because of an index bit. */
function hiddenLine(name) {
  return `${name} is hidden from git status (assume-unchanged or skip-worktree) and differs from git. Run git update-index --no-assume-unchanged --no-skip-worktree -- ${name}, then commit it.`;
}

/**
 * The lint "committed": the documents of the gate equal their text at HEAD.
 * @remarks Tier S passes: it commits its documents once, at finish.
 */
function committedLint(ctx, rels) {
  return {
    name: 'committed',
    run() {
      if (ctx.feature.control.tier === 'S') return { ok: true, lines: [] };
      const found = uncommitted(ctx.repo.top, rels);
      if (found.error) return { ok: false, lines: [`committed: git could not check the documents (${found.error})`] };
      if (found.names.length === 0) return { ok: true, lines: [] };
      const hidden = new Set(found.hidden);
      return { ok: false, lines: found.names.slice(0, 5).map((name) => (hidden.has(name) ? hiddenLine(name) : `${name} is not committed. Make one docs commit with explicit paths, then propose again.`)) };
    },
  };
}

/** The entries of the decisions log, or [] when the documents cannot be read. */
function decisionItems(ctx) {
  try {
    return require('./specdoc').loadDocs(ctx).decisions.items;
  } catch (err) {
    return [];
  }
}

function providerResult(name, raw) {
  if (Array.isArray(raw)) return fromProblems(name + ' lint', raw);
  if (raw && typeof raw === 'object') {
    if (Array.isArray(raw.problems)) {
      const shaped = raw.problems.map((item) => (typeof item === 'string' ? { id: '', level: 'error', msg: item } : item));
      const result = fromProblems(name + ' lint', shaped);
      return { ok: raw.ok === undefined ? result.ok : Boolean(raw.ok), lines: result.lines };
    }
    return { ok: Boolean(raw.ok), lines: Array.isArray(raw.lines) ? raw.lines.map(oneLine) : [] };
  }
  return { ok: true, lines: [] };
}

/** Lints of other areas that exist in this plugin copy: [{ name, run }]. wanted: [{ lib, fn, args }]. A missing module gives no lint. */
function optionalLints(ctx, wanted) {
  const out = [];
  for (const item of wanted) {
    const mod = optionalLib(ctx, item.lib);
    if (!mod || typeof mod[item.fn] !== 'function') continue;
    out.push(guardedLint(item.lib, () => mod[item.fn](ctx, ...(item.args || []))));
  }
  return out;
}

/** A lint of another area that needs the feature: { name, run }. check() gives a provider result; a throw of the provider is red, never a crash of the gate. */
function guardedLint(name, check) {
  return {
    name,
    run() {
      try {
        return providerResult(name, check());
      } catch (err) {
        return { ok: false, lines: [`${name} lint: ${oneLine(err && err.message ? err.message : err)}`] };
      }
    },
  };
}

/** The lint "ui" of a feature with UI: the check fn of ui-handoff ('needsCheck' or 'planCheck'). No UI or no module gives no lint. */
function uiLints(ctx, fn) {
  if (ctx.feature.control.ui !== true) return [];
  const handoff = optionalLib(ctx, 'ui-handoff');
  if (!handoff || typeof handoff[fn] !== 'function') return [];
  return [guardedLint('ui', () => handoff[fn](ctx))];
}

// #endregion

// #region Summary parts

/** Data targets that are not local and that the user accepted: lines for "Weakened". */
function acceptedTargets(ctx) {
  const targets = optionalLib(ctx, 'targets');
  if (!targets || typeof targets.guard !== 'function') return [];
  try {
    const accepted = targets.guard(ctx, 'integration').accepted || [];
    return accepted.map((name) => `data target ${name} is not local (accepted by the user)`);
  } catch (err) {
    return [];
  }
}

/** Steps of the quality profile in design.md with mode none, and coverage globs that leave code out: lines for "Weakened". */
function qualityOff(ctx) {
  try {
    const quality = require('./quality');
    const text = fs.readFileSync(path.join(ctx.feature.docsAbs, 'design.md'), 'utf8');
    const rows = quality.parseProfile(text).rows;
    const off = rows
      .map((row) => ({ row, mode: quality.modeOf(row.mode) }))
      .filter((item) => item.mode.mode === 'none')
      .map((item) => oneLine(`quality check ${item.row.check || '?'} is off: mode none (${item.mode.reason})`));
    const coverage = rows.find((row) => row.check === 'coverage');
    const globs = (cell) => String(cell || '').trim();
    if (coverage && globs(coverage.exclude) !== '') off.push(oneLine(`coverage exclusion: ${globs(coverage.exclude)}`));
    if (coverage && globs(coverage.include) !== '') off.push(oneLine(`coverage counts only: ${globs(coverage.include)}`));
    return off;
  } catch (err) {
    return [];
  }
}

/** Sources of the last cite check that could not be read: lines for "Sources not checked". */
function sourcesNotChecked(ctx) {
  try {
    const event = require('./store').lastEvent(ctx, 'cites.checked');
    const list = event && event.data && Array.isArray(event.data.notChecked) ? event.data.notChecked : [];
    return list.map((item) => (typeof item === 'string' ? item : `${item.source} (${item.count})`)).map(oneLine).filter(Boolean);
  } catch (err) {
    return [];
  }
}

/** The seq of the newest approval of the gates m1 to m<count>, or 0. */
function lastMilestoneSeq(ctx, count) {
  const gates = ctx.feature.control.gates || {};
  const seqs = Object.keys(gates).filter((name) => /^m\d+$/.test(name) && Number(name.slice(1)) <= count && gates[name].approved).map((name) => Number(gates[name].approved.seq) || 0);
  return Math.max(0, ...seqs);
}

/**
 * Reopened tests and IDs accepted with --unchanged that no milestone gate has shown yet: lines for "Weakened".
 * before: a milestone number gives the rows of the milestones before it; null (the gate finish) gives the reopened tests that no gate has shown and ALL the unchanged IDs.
 * @remarks A change after /forge:approve m1 reopens tasks of M1. The gate m1 is over, so the next gate lists what they recorded.
 */
function lateProof(ctx, before) {
  const events = require('./store').events(ctx, { type: ['task.started', 'task.red', 'acceptance.held', 'test.reopened'] });
  const after = lastMilestoneSeq(ctx, before === null ? Infinity : before - 1);
  const home = {};
  const out = [];
  for (const event of events) {
    const d = event.data || {};
    if (event.type === 'task.started') home[d.task] = d.milestone;
    const milestone = d.milestone === undefined ? home[d.task] : d.milestone;
    const unchanged = Array.isArray(d.unchanged) && d.unchanged.length > 0;
    if ((event.seq <= after && !(before === null && unchanged)) || (before !== null && !(Number.isInteger(milestone) && milestone < before))) continue;
    const where = `${d.task || 'task hold'}${Number.isInteger(milestone) ? `, M${milestone}` : ''}`;
    if (event.type === 'test.reopened') out.push(`reopened test ${d.file} (${where}): ${oneLine(d.reason || 'no reason').slice(0, 80)}${d.decision ? ` [${d.decision}]` : ''}`);
    else if (unchanged) {
      out.push(`IDs without a new failing test, unchanged by decision${d.decision ? ' ' + d.decision : ''} (${where}): ${d.unchanged.join(', ')}`);
    }
  }
  return [...new Set(out)];
}

/** Own state of a gate of the feature now: 'approved', 'proposed', 'stale', 'redo', 'none', or null when the feature has no such gate. */
function ownState(ctx, gate) {
  const row = ctx.state().gates.find((item) => item.gate === gate);
  return row ? row.own : null;
}

// #endregion

module.exports = { optionalLib, fromProblems, changeLint, hiddenChanges, hiddenLine, uncommitted, committedLint, decisionItems, optionalLints, guardedLint, uiLints, acceptedTargets, qualityOff, sourcesNotChecked, lateProof, ownState };
