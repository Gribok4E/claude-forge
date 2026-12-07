'use strict';
const fs = require('node:fs');
const path = require('node:path');
const git = require('../lib/git');
const specdoc = require('../lib/specdoc');
const designdoc = require('../lib/designdoc');
const taskloop = require('../lib/taskloop');

const MAX_LINES = 120;
const LINE_CHARS = 240;
const MAX_WAVE_LINES = 8;
const CAPS = { covers: 30, design: 30, rules: 25 };
const HEADINGS = ['Covers', 'Design', 'Rules', 'Files', 'Tests first', 'Commands'];

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function cut(text, max) {
  const line = String(text).replace(/\s+/g, ' ').trim();
  return line.length > max ? line.slice(0, max - 3) + '...' : line;
}

// #region Documents

function domainRel(ctx) {
  const rel = ctx.feature.control.domainPath;
  return typeof rel === 'string' && rel !== '' ? rel : 'docs/domain.md';
}

/** The text of a document of the feature: the approved copy when there is one, else the working file, else null. */
function docText(ctx, name) {
  const rel = name === 'domain' ? domainRel(ctx) : `${ctx.feature.docsRel}/${name}`;
  try {
    const found = require('../lib/approved').textOf(ctx, rel);
    if (found && typeof found.text === 'string') return found.text;
  } catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND') throw err;
  }
  try {
    return fs.readFileSync(path.join(ctx.repo.top, ...rel.split('/')), 'utf8');
  } catch (err) {
    return null;
  }
}

function plainLines(lines, max) {
  const kept = (Array.isArray(lines) ? lines : []).map((line) => String(line).trimEnd()).filter((line) => line.trim() !== '' && !/^\s*<!--.*-->\s*$/.test(line));
  const out = kept.slice(0, max).map((line) => (line.length > LINE_CHARS ? line.slice(0, LINE_CHARS - 3) + '...' : line));
  if (kept.length > max) out.push(`(${kept.length - max} more lines were cut)`);
  return out;
}

/** The text of IDs of the spec: { 'AC-001.1': '[tags] text' }. Other IDs get the first line that starts with the ID. */
function idTexts(ctx, ids) {
  const spec = docText(ctx, 'spec.md') || '';
  const design = docText(ctx, 'design.md') || '';
  const out = {};
  for (const req of specdoc.parseSpec(spec).reqs) {
    for (const ac of req.acs) if (!ac.withdrawn) out[ac.id] = `${ac.tags.length > 0 ? `[${ac.tags.join(', ')}] ` : ''}${ac.text}`;
  }
  const lines = spec.split(/\r?\n/).concat(design.split(/\r?\n/));
  for (const id of ids) {
    if (out[id]) continue;
    const mark = new RegExp(`^[\\s|#*-]*${id.replace(/[.]/g, '\\.')}(?![\\w.])[\\s|:]*(.*)$`);
    const hit = lines.map((line) => mark.exec(line)).find(Boolean);
    if (hit) out[id] = hit[1].replace(/\s*\|\s*/g, ' | ').replace(/[|\s]+$/, '').trim();
  }
  return out;
}

/** The lines of one "### BR-nnn" block of the spec part "Rules by example". */
function ruleTable(ctx, id) {
  const lines = specdoc.sections(docText(ctx, 'spec.md') || '').get('Rules by example') || [];
  const start = lines.findIndex((line) => new RegExp(`^### ${id}\\b`).test(line) || line.includes(`forge:rule ${id}`));
  if (start === -1) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^### /.test(line) || /forge:rule BR-/.test(line));
  return [lines[start].replace(/^### /, '')].concat(end === -1 ? rest : rest.slice(0, end));
}

function ruleLines(ctx, ids) {
  const domain = specdoc.parseDomain(docText(ctx, 'domain') || '').rules;
  const out = [];
  for (const id of ids) {
    const rule = domain.find((item) => item.id === id);
    if (rule) out.push(...rule.block);
    const table = ruleTable(ctx, id);
    if (table.length > 0) out.push(...(rule ? table.slice(1) : table));
    if (!rule && table.length === 0) out.push(`${id}: no text found in ${domainRel(ctx)} or spec.md. Report it under Questions.`);
  }
  return out;
}

function designLines(ctx, ids) {
  const parsed = designdoc.parse(docText(ctx, 'design.md') || '');
  const out = [];
  for (const id of ids) {
    const section = parsed.sections[id];
    if (!section) out.push(`${id}: not found in design.md. Report it under Questions.`);
    else out.push(`${id} ${section.title}`, ...String(section.text || '').split(/\r?\n/));
  }
  return out;
}

/** The lines below "Output" in agents/<role>.md. */
function outputBlock(ctx, role) {
  let text;
  try {
    text = fs.readFileSync(path.join(ctx.pluginRoot, 'agents', role + '.md'), 'utf8');
  } catch (err) {
    return [];
  }
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const at = lines.findIndex((line) => line.trim() === 'Output');
  return at === -1 ? [] : lines.slice(at + 1).filter((line) => line.trim() !== '');
}

// #endregion

/** The lines of an open wave for this task, from area 06. No wave, or the module is not installed: no line. */
function waveLines(ctx, id) {
  let wavestore;
  try {
    wavestore = require('../lib/wavestore');
  } catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND') throw err;
    return [];
  }
  const lines = typeof wavestore.cardLines === 'function' ? wavestore.cardLines(ctx, id) : [];
  return (Array.isArray(lines) ? lines : []).slice(0, MAX_WAVE_LINES).map(String);
}

function heldTests(ctx, id) {
  const held = taskloop.state(ctx).held;
  return Object.keys(held).flatMap((key) => held[key]).filter((item) => item && item.task === id).map((item) => item.path);
}

function fit(parts) {
  const size = () => parts.reduce((sum, part) => sum + part.lines.length, 0);
  for (const name of ['design', 'rules', 'covers']) {
    const part = parts.find((item) => item.name === name);
    while (part && size() > MAX_LINES && part.lines.length > 3) {
      part.lines.splice(-2, 2, '(lines were cut: the card is over its limit)');
    }
  }
  return parts;
}

/** The brief of forge:builder: the task card of args.task. At most 120 lines. */
function build(ctx, args) {
  const id = args && args.task;
  if (typeof id !== 'string' || id === '') throw refusal(2, 'forgectl brief: builder needs --task T-nnn');
  let card;
  try {
    card = taskloop.cards(ctx).find((item) => item.id === id);
  } catch (err) {
    if (err.code !== 'ENOPLAN') throw err;
    throw refusal(1, `No task cards: ${err.message}.`);
  }
  if (!card) throw refusal(1, `unknown task ${id}`);
  const [covers, design, rules, files, testsFirst, commands] = HEADINGS;
  const texts = idTexts(ctx, card.covers);
  const held = heldTests(ctx, id);
  const parts = fit([
    { name: 'head', lines: [`# ${id} ${card.title || ''}`.trim(), 'Build this one task. This card is your only source.'] },
    { name: 'covers', lines: [`### ${covers}`].concat(card.covers.length === 0
      ? [`none: an enabling task${card.enabling ? ` for ${card.enabling}` : ''}. It needs no red record.`]
      : plainLines(card.covers.map((cid) => `- ${cid}: ${texts[cid] || 'no text found in spec.md. Report it under Questions.'}`), CAPS.covers)) },
    { name: 'design', lines: [`### ${design}`].concat(card.design.length === 0 ? ['none'] : plainLines(designLines(ctx, card.design), CAPS.design)) },
    { name: 'rules', lines: [`### ${rules}`].concat(card.rules.length === 0 ? ['none'] : plainLines(ruleLines(ctx, card.rules), CAPS.rules)) },
    { name: 'tests', lines: [`### ${testsFirst}`, cut(card.tests || 'none', LINE_CHARS)]
      .concat(held.length > 0 ? [`Held acceptance tests (copied in by "task start", frozen): ${held.slice(0, 8).join(', ')}`] : [])
      .concat(card.example ? [`Example: ${cut(card.example, LINE_CHARS)}`] : []) },
  ]);
  const take = (name) => parts.find((part) => part.name === name).lines;
  return {
    mode: 'task',
    base: git.headSha(ctx.repo.top) || undefined,
    sections: {
      task: take('head').concat(take('covers')),
      inputs: take('design').concat(take('rules'), take('tests')),
      limits: [
        `### ${files}`,
        ...(card.files.length > 0 ? card.files.slice(0, 20).map((glob) => `- ${glob}`) : ['- (the card names no files)']),
        'Edit only these files, and the test files of this task. A needed file that is not listed: stop and return NEEDS_CONTEXT.',
        'Never edit a frozen test. A wrong test: report it, do not change it.',
        ...waveLines(ctx, id),
      ],
      output: [
        `### ${commands}`,
        `1. forgectl task start ${id}`,
        ...(card.covers.length > 0 ? ['2. Write the failing tests. Each test name carries its ID.', `3. forgectl task red ${id}`] : []),
        `${card.covers.length > 0 ? 4 : 2}. Write the smallest code that passes.`,
        `${card.covers.length > 0 ? 5 : 3}. forgectl task green ${id}`,
        `${card.covers.length > 0 ? 6 : 4}. One commit with explicit paths. The subject starts with "${id}".`,
        ...outputBlock(ctx, 'builder'),
      ],
    },
  };
}

module.exports = { role: 'builder', build, docText, idTexts, ruleTable, designLines, plainLines, outputBlock, MAX_LINES, HEADINGS };
