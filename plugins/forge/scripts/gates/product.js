'use strict';
const fs = require('node:fs');
const path = require('node:path');
const designdoc = require('../lib/designdoc');
const parts = require('../lib/gateparts');
const program = require('../lib/program');

const ONLY_PROGRAM = 'Gate product exists only for a program (tier L).';

function isProgram(ctx) {
  return Boolean(ctx && ctx.feature && ctx.feature.control.kind === 'program');
}

function relOf(ctx, file) {
  return `${ctx.feature.docsRel}/${file}`;
}

function textOf(ctx, file) {
  try {
    return fs.readFileSync(path.join(ctx.feature.docsAbs, file), 'utf8');
  } catch (err) {
    return '';
  }
}

function programLint(ctx) {
  return { name: 'program', run: () => parts.fromProblems('program lint', program.lintProgram(ctx)) };
}

function architectureLint(ctx, options) {
  return {
    name: 'architecture',
    run() {
      const file = path.join(ctx.feature.docsAbs, 'architecture.md');
      try {
        return parts.fromProblems('architecture lint', designdoc.lintDesign(ctx, Object.assign({}, options, { profile: 'architecture', file })));
      } catch (err) {
        if (err.code === 'EDESIGN_NOFILE') return { ok: false, lines: ['architecture lint D1: ' + err.message] };
        throw err;
      }
    },
  };
}

function andList(ids) {
  return ids.length < 3 ? ids.join(' and ') : `${ids.slice(0, -1).join(', ')} and ${ids[ids.length - 1]}`;
}

function roadmapLine(roadmap) {
  const items = roadmap.items.map((item) => `${item.id} ${item.title} (${item.tier})`);
  const shown = items.slice(0, 8).join(', ') + (items.length > 8 ? `, +${items.length - 8} more` : '');
  return `roadmap: ${shown || 'no item'}${roadmap.later.length > 0 ? `; later: ${roadmap.later.join(', ')}` : ''}`;
}

function requirementsLine(roadmap, productText) {
  const wanted = program.productRequirements(productText);
  const covered = new Set(roadmap.items.flatMap((item) => item.covers));
  const inItem = wanted.filter((id) => covered.has(id)).length;
  const later = wanted.filter((id) => !covered.has(id) && roadmap.later.includes(id)).length;
  const open = wanted.length - inItem - later;
  return `requirements: ${inItem} of ${wanted.length} in an item, ${later} marked later${open > 0 ? `, ${open} in no item` : ''}`;
}

function parallelLine(roadmap) {
  const sets = program.parallelSets(roadmap.items);
  if (sets.length === 0) return 'can run in parallel: none (every item is linked by a dependency or a hot area)';
  const after = roadmap.items.some((item) => item.id === 'F-00') ? ' after F-00' : '';
  return `can run in parallel${after}: ${sets.slice(0, 3).map(andList).join('; ')}${sets.length > 3 ? `; +${sets.length - 3} more` : ''} (no dependency path, no shared hot area)`;
}

function modelLine(ctx, roadmap) {
  if (!roadmap.model) return 'branch model: not decided';
  const found = program.programOf(ctx);
  const base = Object.assign({}, found, { control: Object.assign({}, found.control, { extra: {} }) });
  const branch = program.baseOf(base, roadmap).baseBranch;
  const text = roadmap.model.value === 'host' ? `host, features start from ${branch}` : `integration branch ${branch}`;
  return `branch model: ${text}${roadmap.model.d ? ` (${roadmap.model.d})` : ''}`;
}

function cannotRun(text) {
  const section = designdoc.parse(text).sections['DS-05'];
  const lines = section ? section.text.split(/\r?\n/).map((line) => line.trim().replace(/^[-*]\s+/, '')) : [];
  return lines.filter((line) => /^cannot run locally:\s*\S/i.test(line) && !/^cannot run locally:\s*(none|n\/a)\b/i.test(line));
}

/** Gate "product" of a program (tier L): product.md, architecture.md and roadmap.md as a whole. */
module.exports = {
  documents(ctx) {
    return program.FILES.map((file) => ({ path: relOf(ctx, file) }));
  },

  /** options.check replaces the machine check of the tools rows (tests). */
  lints(ctx, options) {
    if (!isProgram(ctx)) return [{ name: 'program', run: () => ({ ok: false, lines: [ONLY_PROGRAM] }) }];
    return [
      parts.changeLint(ctx),
      parts.committedLint(ctx, program.FILES.map((file) => relOf(ctx, file))),
      programLint(ctx),
      architectureLint(ctx, options),
    ];
  },

  summary(ctx) {
    if (!isProgram(ctx)) return { what: [ONLY_PROGRAM], sourcesNotChecked: [], weakened: [], notVerified: [], veto: [] };
    const roadmap = program.parseRoadmap(textOf(ctx, 'roadmap.md'));
    const architecture = textOf(ctx, 'architecture.md');
    const tools = designdoc.toolsList(architecture);
    const costly = designdoc.costly(architecture).map((row) => `${row.d || '?'} ${row.decision} = ${row.choice}`);
    return {
      what: [`product: ${relOf(ctx, 'product.md')}, architecture.md, roadmap.md`],
      extra: [
        roadmapLine(roadmap),
        requirementsLine(roadmap, textOf(ctx, 'product.md')),
        parallelLine(roadmap),
        modelLine(ctx, roadmap),
        `costly decisions (your answers): ${costly.join('; ') || 'none'}`,
      ],
      sourcesNotChecked: parts.sourcesNotChecked(ctx),
      weakened: parts.acceptedTargets(ctx),
      notVerified: tools.filter((row) => row.here === false).map((row) => `${row.name} is not on this machine (${row.needed})`).concat(cannotRun(architecture)),
      veto: designdoc.vetoList(architecture).map((row) => `${row.d || '?'} ${row.detail} = ${row.chosen} (undo: ${row.undo || '?'})`),
    };
  },

  canApprove(ctx) {
    return isProgram(ctx) ? { ok: true, reason: '' } : { ok: false, reason: ONLY_PROGRAM };
  },

  /** Store the branch model of the approved roadmap in the program record. */
  onApproved(ctx) {
    if (!isProgram(ctx)) return;
    const roadmap = program.parseRoadmap(textOf(ctx, 'roadmap.md'));
    const found = program.programOf(ctx);
    const clean = Object.assign({}, found, { control: Object.assign({}, found.control, { extra: {} }) });
    const base = program.baseOf(clean, roadmap);
    const extra = found.control.extra || {};
    if (extra.branchModel === base.model && extra.baseBranch === base.baseBranch) return;
    ctx.append('feature.updated', { extra: { branchModel: base.model, baseBranch: base.baseBranch } });
  },
};
