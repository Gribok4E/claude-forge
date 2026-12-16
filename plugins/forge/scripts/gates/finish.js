'use strict';
const fs = require('node:fs');
const path = require('node:path');
const store = require('../lib/store');
const findings = require('../lib/findings');
const gitlib = require('../lib/git');
const parts = require('../lib/gateparts');
const report = require('../lib/finalreport');

const MAX_LINES = 8;

function oneLine(text) {
  return String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim();
}

function red(lines) {
  const list = lines.map(oneLine).filter(Boolean);
  return { ok: false, lines: list.slice(0, MAX_LINES).concat(list.length > MAX_LINES ? [`... and ${list.length - MAX_LINES} more`] : []) };
}

function green(lines) {
  return { ok: true, lines: lines || [] };
}

function warn(line) {
  return { ok: false, warn: true, lines: [oneLine(line)] };
}

/** A lint that turns a throw into a red line, never into a crash of the gate. */
function lint(name, check) {
  return {
    name,
    run() {
      try {
        return check();
      } catch (err) {
        return red([`${name}: ${err && err.message ? err.message : err}`]);
      }
    },
  };
}

function isSmall(ctx) {
  return ctx.feature.control.tier === 'S';
}

function scopeOf(ctx) {
  return report.openFix(ctx) ? 'fix' : 'branch';
}

function docFile(ctx, name) {
  return path.join(ctx.feature.docsAbs, name);
}

function readOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    return null;
  }
}

// #region Lints

function doneLint(ctx) {
  return lint('done', () => {
    const open = report.doneOpen(ctx);
    if (open === null) return warn('done: the definition-of-done check is not installed in this plugin version');
    if (open.length === 0) return green();
    return red(open.map((item) => `done: open: ${item.id}${item.text ? ' ' + item.text : ''}`).concat('Run forgectl done for the list.'));
  });
}

function evidenceLint(ctx) {
  return lint('evidence', () => {
    if (report.finalEvidence(ctx) !== 'other-contract') return green();
    return red(['evidence: the green final verify is for another approved plan or baseline. Run forgectl verify --final']);
  });
}

/** The open rework of finish when no commit came after the feedback of the user, else null. */
function openRework(ctx) {
  const taskloop = report.lib(ctx, 'taskloop');
  if (!taskloop || typeof taskloop.state !== 'function') return null;
  const rework = taskloop.state(ctx).openRework.finish;
  if (!rework || !rework.head || rework.head !== gitlib.headSha(ctx.repo.top)) return null;
  return `rework ${rework.count} of finish: no commit since the feedback of the user ("${oneLine(rework.reason).slice(0, 80)}"). Fix it first. Run: forgectl next`;
}

function reworkLint(ctx) {
  return lint('rework', () => {
    const line = openRework(ctx);
    return line ? red([line]) : green();
  });
}

function reviewLint(ctx) {
  return lint('review', () => {
    const scope = scopeOf(ctx);
    const state = findings.roundState(ctx, { scope });
    if (state.decision === 'READY') return green();
    const pack = `forgectl review-check pack --scope ${scope}`;
    if (state.round === 0) return red([`review: no review round for scope ${scope}. Run ${pack}`]);
    if (state.reviewer.missing) return red([`review: round ${state.round} has no recorded run of forge:reviewer. Start the reviewers of the round and add their answers again (forgectl guide review), then run forgectl review-check round`]);
    return red([`review: round ${state.round} of ${state.max} says ${state.decision} (open ${state.open.blocker} blocker, ${state.open.major} major; final verify: ${state.evidence}). Run forgectl review-check round`]);
  });
}

/** Depth deep: a warning when no reviewer run is recorded. The other depth refuses in the lint review. */
function reviewerLint(ctx) {
  return lint('reviewer', () => {
    const control = ctx.feature.control;
    const state = findings.roundState(ctx, { scope: scopeOf(ctx) });
    if (control.depth !== 'deep' || control.tier === 'S' || state.round === 0 || state.reviewer.runs > 0) return green();
    return warn(`reviewer: no run of forge:reviewer is recorded for review round ${state.round}. Depth deep: forge cannot prove that a workflow started the reviewers. Check it before you approve.`);
  });
}

/** The practice IDs that need a row: the ones the diff of the feature touches. Every practice when that cannot be told. */
function practicesToShow(ctx) {
  const quality = report.lib(ctx, 'quality');
  if (quality && typeof quality.touchedPractices === 'function') {
    try {
      const ids = quality.touchedPractices(ctx, { scope: 'final' });
      if (Array.isArray(ids)) return ids;
    } catch (err) {
      return findings.practiceIds(ctx);
    }
  }
  return findings.practiceIds(ctx);
}

function findingsLint(ctx) {
  return lint('findings', () => {
    const lines = findings.list(ctx).filter((f) => !f.end).map((f) => `${f.id} (${f.severity}) has no end. Close it: forgectl review-check close ${f.id} ...`);
    if (!isSmall(ctx)) {
      const given = new Set(findings.practices(ctx).map((row) => row.id));
      for (const id of practicesToShow(ctx)) if (!given.has(id)) lines.push(`practice ${id} is missing.`);
    }
    return lines.length === 0 ? green() : red(lines);
  });
}

function fixLint(ctx) {
  return lint('fix', () => {
    const fix = report.openFix(ctx);
    if (!fix) return green();
    const lines = findings.list(ctx, { fix: fix.n })
      .filter((f) => f.end === 'fixed' && !(f.closed && f.closed.missedBy))
      .map((f) => `${f.id}: name the check that missed it: --missed-by <check> --cause <code>.`);
    return lines.length === 0 ? green() : red(lines);
  });
}

function cleanCheck(ctx) {
  const cleaner = report.lib(ctx, 'cleaner');
  if (!cleaner || typeof cleaner.check !== 'function') return { ok: false, leftovers: [], error: 'the cleanup check is not installed' };
  const found = cleaner.check(ctx) || {};
  return { ok: found.ok === true, leftovers: Array.isArray(found.leftovers) ? found.leftovers : [], error: null };
}

const BLOCKED = 'The sandbox blocks a removal. Run forgectl clean --check: it prints the commands for the user';

function isBlocked(found) {
  return found.leftovers.some((item) => item.blocked === true);
}

function cleanLint(ctx) {
  return lint('clean', () => {
    const found = cleanCheck(ctx);
    if (found.ok) return green();
    if (found.error) return red([`clean: ${found.error}`]);
    return red(found.leftovers.map((item) => `clean: ${item.id} ${item.kind} ${item.ref}: ${item.reason}`).concat(isBlocked(found) ? BLOCKED : 'Run forgectl clean, then forgectl clean --check'));
  });
}

/** Paths that git status shows, or hides by an index bit, and that were not dirty at intake: { names, hidden }. */
function newDirt(ctx) {
  const known = new Set(Array.isArray(ctx.feature.control.dirtyAtIntake) ? ctx.feature.control.dirtyAtIntake : []);
  const found = parts.hiddenChanges(ctx.repo.top, []);
  if (found.error) throw new Error(`git could not list hidden files (${found.error})`);
  const hidden = found.names.filter((name) => !known.has(name));
  const shown = gitlib.statusPorcelain(ctx.repo.top).map((entry) => entry.path).filter((name) => !known.has(name));
  return { names: [...new Set(shown.concat(hidden))], hidden };
}

function committedLint(ctx) {
  return lint('committed', () => {
    const dirt = newDirt(ctx);
    if (dirt.hidden.length > 0) return red(dirt.hidden.slice(0, 5).map((name) => `committed: ${parts.hiddenLine(name)}`));
    const names = dirt.names;
    if (names.length === 0) return green();
    const head = `committed: ${names.length} file${names.length === 1 ? ' is' : 's are'} not committed (first: ${names[0]}).`;
    const docs = ctx.feature.docsRel ? ctx.feature.docsRel.replace(/\/+$/, '') + '/' : null;
    if (docs && names.every((name) => name.startsWith(docs))) return red([`${head} Commit them with explicit paths in one docs commit, then run forgectl propose finish again. Do not run verify again: it writes verify.md again.`]);
    return red([`${head} Commit with explicit paths, then run forgectl verify --final again.`]);
  });
}

function subjectsLint(ctx) {
  return lint('subjects', () => {
    const gitrules = report.lib(ctx, 'gitrules');
    if (!gitrules || typeof gitrules.checkSubjects !== 'function') return warn('subjects: the commit subject check is not installed');
    const from = report.forkOf(ctx);
    if (!from) return warn('subjects: no base commit is stored, the commit subjects were not checked');
    const found = gitrules.checkSubjects(ctx.repo.top, { from, to: 'HEAD', control: ctx.feature.control });
    return found.length === 0 ? green() : red(found.map((row) => `subjects: ${row.sha} "${row.subject}": ${row.problem}`));
  });
}

/** The text of the section "Final" of a test guide, or null. */
function finalSection(text) {
  const lines = String(text).split(/\r?\n/);
  const start = lines.findIndex((line) => /^#{1,6}\s+Final\b/i.test(line));
  if (start === -1) return null;
  const level = /^(#+)/.exec(lines[start])[1].length;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => new RegExp(`^#{1,${level}}\\s`).test(line));
  return [lines[start]].concat(end === -1 ? rest : rest.slice(0, end)).join('\n');
}

function testGuideLint(ctx) {
  return lint('test-guide', () => {
    const rel = `${ctx.feature.docsRel}/test-guide.md`;
    const text = readOrNull(docFile(ctx, 'test-guide.md'));
    if (text === null) return red([`test-guide: ${rel} is missing.`]);
    if (isSmall(ctx)) return green();
    const section = finalSection(text);
    if (section === null) return red([`test-guide: ${rel} has no section "Final".`]);
    const tree = report.shortTree(ctx.live.tree());
    if (tree === '' || !section.includes(tree)) return red([`test-guide: the section "Final" of ${rel} does not name the current tree id ${tree}.`]);
    return green();
  });
}

function readmeLint(ctx) {
  return lint('readme', () => {
    const launcher = report.lib(ctx, 'launcher');
    const found = launcher && typeof launcher.findLauncher === 'function' ? launcher.findLauncher(ctx.repo.top) : null;
    if (!found) return green();
    const text = readOrNull(path.join(ctx.repo.top, 'README.md'));
    if (text !== null && /(^|[\s`./\\])dev(\.cmd)?\s+verify\b/m.test(text)) return green();
    const line = 'readme: README.md does not hold the verify line of the launcher (./dev verify).';
    return ctx.feature.control.repoType === 'new' ? red([line]) : warn(line);
  });
}

function retroLint(ctx) {
  return lint('retro', () => {
    const fix = report.openFix(ctx);
    const scope = fix ? 'fix' : 'finish';
    const found = store.lastEvent(ctx, 'retro.done', (event) => event.data && event.data.scope === scope && (!fix || event.seq > fix.seq));
    return found ? green() : red([`retro: no retrospective with scope ${scope}. Run forgectl retro --scope ${scope}`]);
  });
}

function baseLint(ctx) {
  return lint('base', () => {
    const tree = ctx.live.tree();
    const last = store.lastEvent(ctx, 'base.checked');
    if (!last || (last.data.tree !== undefined && last.data.tree !== tree)) return warn('base: the base was not checked for this code (forgectl base)');
    if (last.data.behind > 0) return warn(`base: the branch is behind ${oneLine(last.data.ref)} by ${last.data.behind}`);
    return green();
  });
}

// #endregion

function documentNames(ctx) {
  return isSmall(ctx) ? ['spec.md', 'test-guide.md'] : ['spec.md', 'design.md', 'plan.md', 'test-guide.md', 'decisions.md'];
}

/** Gate "finish": the documents of the feature, the review loop, the cleanup and the final report. */
module.exports = {
  documents(ctx) {
    return documentNames(ctx).map((name) => {
      const doc = { path: `${ctx.feature.docsRel}/${name}` };
      if (name === 'plan.md') doc.part = 'contract';
      return doc;
    });
  },

  lints(ctx) {
    const small = isSmall(ctx);
    const list = [
      parts.changeLint(ctx), reworkLint(ctx), doneLint(ctx), evidenceLint(ctx), reviewLint(ctx), reviewerLint(ctx), findingsLint(ctx), fixLint(ctx), cleanLint(ctx), committedLint(ctx),
      subjectsLint(ctx), testGuideLint(ctx),
    ];
    if (!small) list.push(readmeLint(ctx), retroLint(ctx));
    if (ctx.feature.control.ui === true) list.push(...parts.optionalLints(ctx, [{ lib: 'ui-compare', fn: 'milestoneLint', args: [{ finish: true }] }]));
    list.push(baseLint(ctx));
    return list;
  },

  summary(ctx) {
    const found = report.summary(ctx);
    const cards = require('./plan').cardWeakened(ctx);
    return cards.length === 0 ? found : Object.assign({}, found, { weakened: (found.weakened || []).concat(cards) });
  },

  canApprove(ctx) {
    const reasons = [];
    let rework = null;
    try {
      rework = openRework(ctx);
    } catch (err) {
      rework = null;
    }
    if (rework) reasons.push(rework);
    let evidence = 'none';
    try {
      evidence = report.finalEvidence(ctx);
    } catch (err) {
      evidence = 'none';
    }
    if (evidence !== 'fresh') reasons.push(evidence === 'other-contract' ? report.OTHER_CONTRACT : report.NO_FINAL);
    let round = null;
    try {
      round = findings.roundState(ctx, { scope: scopeOf(ctx) });
    } catch (err) {
      round = null;
    }
    if (!round || round.decision !== 'READY') reasons.push(`the review loop is not READY (${round ? round.decision : 'not checked'}). Claude runs: forgectl review-check round`);
    let clean = null;
    try {
      clean = cleanCheck(ctx);
    } catch (err) {
      clean = { ok: false, leftovers: [], error: oneLine(err.message) };
    }
    if (!clean.ok) reasons.push(clean.error ? `the cleanup was not checked (${clean.error})` : `${clean.leftovers.length} leftover(s) of forge. ${isBlocked(clean) ? BLOCKED : 'Claude runs: forgectl clean'}`);
    return { ok: reasons.length === 0, reason: reasons.join('; ') };
  },

  /** Closes an open fix, saves the requirement rows for the PR text, then removes what the feature created and shrinks its control folder. */
  onApproved(ctx) {
    const fix = report.openFix(ctx);
    if (fix) {
      const ids = findings.list(ctx, { fix: fix.n }).map((f) => f.id);
      ctx.append('fix.closed', { n: fix.n, findings: ids, tree: ctx.live.tree() });
    }
    const prtext = report.lib(ctx, 'prtext');
    if (prtext && typeof prtext.freeze === 'function') prtext.freeze(ctx);
    const cleaner = report.lib(ctx, 'cleaner');
    if (cleaner && typeof cleaner.shrink === 'function') return cleaner.shrink(ctx);
    return { bytes: 0 };
  },

  lib: { finalSection, newDirt },
};
