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

/** Paths of rels that differ from HEAD or are not tracked: { names } or { error }. */
function uncommitted(top, rels) {
  const r = git.git(top, ['status', '--porcelain=v1', '-z', '-uall', '--'].concat(rels));
  if (r.code !== 0) return { error: oneLine(r.stderr || 'git status failed') };
  return { names: r.stdout.split('\0').filter((part) => part.length > 3).map((part) => part.slice(3)) };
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
      return { ok: false, lines: found.names.slice(0, 5).map((name) => `${name} is not committed. Make one docs commit with explicit paths, then propose again.`) };
    },
  };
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

/** Steps of the quality profile in design.md with mode none: lines for "Weakened". */
function qualityOff(ctx) {
  try {
    const quality = require('./quality');
    const text = fs.readFileSync(path.join(ctx.feature.docsAbs, 'design.md'), 'utf8');
    return quality.parseProfile(text).rows
      .map((row) => ({ row, mode: quality.modeOf(row.mode) }))
      .filter((item) => item.mode.mode === 'none')
      .map((item) => oneLine(`quality check ${item.row.check || '?'} is off: mode none (${item.mode.reason})`));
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

/** Own state of a gate of the feature now: 'approved', 'proposed', 'stale', 'redo', 'none', or null when the feature has no such gate. */
function ownState(ctx, gate) {
  const row = ctx.state().gates.find((item) => item.gate === gate);
  return row ? row.own : null;
}

// #endregion

module.exports = { optionalLib, fromProblems, changeLint, uncommitted, committedLint, optionalLints, guardedLint, uiLints, acceptedTargets, qualityOff, sourcesNotChecked, ownState };
