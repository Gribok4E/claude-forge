'use strict';
const fs = require('node:fs');
const path = require('node:path');
const designdoc = require('../lib/designdoc');
const parts = require('../lib/gateparts');

const NEEDS = 'Gate design needs the approved gates spec, ui-kit and ui-flows first.';
const NEEDS_SPEC = 'Gate design needs the approved gate spec first.';
const PROSE_LIMIT = 200;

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

function cannotRun(text) {
  const section = designdoc.parse(text).sections['DS-05'];
  const lines = section ? section.text.split(/\r?\n/).map((line) => line.trim().replace(/^[-*]\s+/, '')) : [];
  return lines.filter((line) => /^cannot run locally:\s*\S/i.test(line) && !/^cannot run locally:\s*(none|n\/a)\b/i.test(line));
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
      weakened: parts.acceptedTargets(ctx),
      notVerified: tools.filter((row) => row.here === false).map((row) => `${row.name} is not on this machine (${row.needed})`).concat(cannotRun(text)),
      veto: designdoc.vetoList(text).map((row) => `${row.d || '?'} ${row.detail} = ${row.chosen} (undo: ${row.undo || '?'})`),
    };
  },

  canApprove(ctx) {
    const ui = ctx.feature.control.ui === true;
    const needed = ui ? ['spec', 'ui-kit', 'ui-flows'] : ['spec'];
    const open = needed.filter((gate) => parts.ownState(ctx, gate) !== 'approved');
    return open.length === 0 ? { ok: true, reason: '' } : { ok: false, reason: ui ? NEEDS : NEEDS_SPEC };
  },
};
