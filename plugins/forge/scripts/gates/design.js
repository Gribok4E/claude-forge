'use strict';
const fs = require('node:fs');
const path = require('node:path');
const designdoc = require('../lib/designdoc');
const parts = require('../lib/gateparts');

const NEEDS = 'Gate design needs the approved gates spec, ui-kit and ui-flows first.';
const NEEDS_SPEC = 'Gate design needs the approved gate spec first.';
const PROSE_LIMIT = 200;
const MAX_REASONS = 5;

function relOf(ctx) {
  return ctx.feature.docsRel + '/design.md';
}

function textOf(ctx) {
  try {
    return fs.readFileSync(path.join(ctx.feature.docsAbs, 'design.md'), 'utf8');
  } catch (err) {
    return null;
  }
}

function designLint(ctx, options) {
  return {
    name: 'design',
    run() {
      try {
        return parts.fromProblems('design lint', designdoc.lintDesign(ctx, options));
      } catch (err) {
        if (err.code === 'EDESIGN_NOFILE') return { ok: false, lines: ['design lint D1: ' + err.message] };
        throw err;
      }
    },
  };
}

/**
 * The recipe of the feature for the quality profile, or null.
 * @remarks quality.recipeName picks the name: extra.recipe, a stack name, the first stack tag that a recipe lists, else "generic".
 */
function recipeOf(ctx, quality) {
  try {
    return quality.recipe(ctx.pluginRoot, quality.recipeName(ctx.feature.control, ctx.pluginRoot));
  } catch (err) {
    return null;
  }
}

/** The lint "quality" of area 09b on the table of DS-07. A section that is n/a or inherited has no table to check. */
function qualityLints(ctx) {
  const quality = parts.optionalLib(ctx, 'quality');
  if (!quality || typeof quality.lintProfile !== 'function') return [];
  return [parts.guardedLint('quality', () => {
    const text = textOf(ctx);
    const section = text === null ? null : designdoc.parse(text).sections['DS-07'];
    if (!section || section.na || section.inherits) return [];
    const control = ctx.feature.control;
    const found = quality.lintProfile(text, { tier: control.tier, existing: control.repoType === 'existing', recipe: recipeOf(ctx, quality) });
    return found.map((item) => ({ id: '', level: 'error', msg: item.line ? `${item.msg} (line ${item.line})` : item.msg }));
  })];
}

function count(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function toolsLine(tools) {
  const missing = tools.filter((row) => row.here === false);
  const first = missing[0] ? `: ${missing[0].name} -> ${missing[0].install}` : '';
  return `tools and downloads: ${count(tools.length, 'row')}, ${missing.length} missing here${first}${missing.length > 1 ? ` (+${missing.length - 1} more)` : ''}`;
}

function oldAppLine(text) {
  const section = designdoc.parse(text).sections['DS-12'];
  const lines = section ? section.text.split(/\r?\n/).map((line) => line.trim().replace(/^[-*]\s+/, '')) : [];
  const found = lines.find((line) => /^old app on new schema:/i.test(line));
  return found ? found.replace(/^old app/i, 'Old app') : null;
}

function dataLine(text) {
  const rows = designdoc.dataChanges(text);
  if (rows.length === 0) return 'data changes: none';
  const of = (kind) => rows.filter((row) => row.kind === kind).length;
  const other = rows.length - of('additive') - of('destructive');
  const old = oldAppLine(text);
  return `data changes: ${of('additive')} additive, ${of('destructive')} destructive${other > 0 ? `, ${other} other` : ''}.${old ? ' ' + old : ''}`;
}

/** Parts that cannot run locally: the one-line form, and the lines under the heading "Cannot run locally" of the local stack fragment. */
function cannotRun(text) {
  const section = designdoc.parse(text).sections['DS-05'];
  const lines = section ? section.text.split(/\r?\n/).map((line) => line.trim()) : [];
  const out = [];
  let inside = false;
  for (const raw of lines) {
    if (/^#{3,6}\s/.test(raw)) {
      inside = /^#{3,6}\s+cannot run locally\s*$/i.test(raw);
      continue;
    }
    const line = raw.replace(/^[-*]\s+/, '');
    if (/^cannot run locally:\s*\S/i.test(line)) {
      if (!/^cannot run locally:\s*(none|n\/a)\b/i.test(line)) out.push(line);
    } else if (inside && line !== '' && !/^<!--.*-->$/.test(line) && !/^(none|n\/a)\b/i.test(line)) {
      out.push('cannot run locally: ' + line);
    }
  }
  return out;
}

/** The lines of the red lints, at most MAX_REASONS. A lint that throws is red too. */
function redLines(lints) {
  const out = [];
  for (const lint of lints) {
    let result;
    try {
      result = lint.run() || {};
    } catch (err) {
      result = { ok: false, lines: [`${lint.name} lint: ${err && err.message ? err.message : err}`] };
    }
    if (result.ok || result.warn === true) continue;
    const lines = Array.isArray(result.lines) && result.lines.length > 0 ? result.lines : [`lint ${lint.name} is red`];
    out.push(...lines.map((line) => String(line).replace(/\s+/g, ' ').trim()));
  }
  return out.slice(0, MAX_REASONS);
}

/** Gate "design": design.md as a whole. */
module.exports = {
  documents(ctx) {
    return [{ path: relOf(ctx) }];
  },

  /** options.check replaces the machine check of the tools rows (tests). */
  lints(ctx, options) {
    return [
      parts.changeLint(ctx),
      parts.committedLint(ctx, [relOf(ctx)]),
      designLint(ctx, options),
      ...parts.optionalLints(ctx, [{ lib: 'signals', fn: 'lint', args: ['design'] }, { lib: 'rules', fn: 'lint', args: ['design'] }]),
      ...qualityLints(ctx),
      ...parts.uiLints(ctx, 'needsCheck'),
    ];
  },

  summary(ctx) {
    const text = textOf(ctx) || '';
    const stats = designdoc.stats(text);
    const tools = designdoc.toolsList(text);
    const costly = designdoc.costly(text).map((row) => `${row.d || '?'} ${row.decision} = ${row.choice}`);
    const inherits = stats.inherits > 0 ? `, ${stats.inherits} inherited` : '';
    return {
      what: [`design.md: prose ${stats.prose}/${PROSE_LIMIT}, ${count(stats.sections, 'section')}, ${stats.na} n/a${inherits}`],
      extra: [`costly decisions (your answers): ${costly.join('; ') || 'none'}`, toolsLine(tools), dataLine(text)],
      sourcesNotChecked: parts.sourcesNotChecked(ctx),
      weakened: parts.qualityOff(ctx).concat(parts.acceptedTargets(ctx)),
      notVerified: tools.filter((row) => row.here === false).map((row) => `${row.name} is not on this machine (${row.needed})`).concat(cannotRun(text)),
      veto: designdoc.vetoList(text).map((row) => `${row.d || '?'} ${row.detail} = ${row.chosen} (undo: ${row.undo || '?'})`),
    };
  },

  /**
   * May the user approve the gate now: { ok, reason }. options go to lints (tests).
   * @remarks Runs the lints of the gate again, as propose does: a document or a state that turned red after the proposal refuses.
   */
  canApprove(ctx, options) {
    const ui = ctx.feature.control.ui === true;
    const needed = ui ? ['spec', 'ui-kit', 'ui-flows'] : ['spec'];
    const open = needed.filter((gate) => parts.ownState(ctx, gate) !== 'approved');
    if (open.length > 0) return { ok: false, reason: ui ? NEEDS : NEEDS_SPEC };
    const red = redLines(module.exports.lints(ctx, options));
    return red.length === 0 ? { ok: true, reason: '' } : { ok: false, reason: red.join('; ') };
  },

  /** A feature of a program stores the hashes of the program documents it was designed against (rule D10). */
  onApproved(ctx) {
    if (!ctx.feature.control.program) return;
    const hashes = require('../lib/program').programHashes(ctx);
    if (hashes) ctx.append('feature.updated', { extra: { programHashes: hashes } });
  },
};
