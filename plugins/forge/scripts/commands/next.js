'use strict';
const path = require('node:path');
const card = require('../lib/card');

const MAX_LINES = 150;
const NAMES_TEMPLATE = /`templates\//;

/** The printer of ctx with a count of the lines and a flag for a line that names a plugin template. */
function recording(out) {
  const seen = { count: 0, template: false };
  const note = (list) => {
    for (const item of list) {
      seen.count += String(item).split(/\r?\n/).length;
      if (NAMES_TEMPLATE.test(item)) seen.template = true;
    }
  };
  const wrapped = Object.assign({}, out, {
    line(text) { note([text]); return out.line(text); },
    lines(list) { note(list); return out.lines(list); },
  });
  if (typeof out.longLines === 'function') wrapped.longLines = (list) => { note(list); return out.longLines(list); };
  return { out: wrapped, seen };
}

/** The line that tells where the plugin templates are and how to read them. */
function templatesLine(pluginRoot) {
  return `templates: ${path.join(pluginRoot, 'templates')}${path.sep} (read a template with the Read tool and its full path; the shell may not read the plugin folder)`;
}

/** One line per red task whose red run is older than a change of its IDs: task green refuses it until its test is reopened. */
function changedRedLines(ctx) {
  const tasks = ctx.feature && ctx.feature.control ? ctx.feature.control.tasks || {} : {};
  const red = Object.keys(tasks).filter((id) => tasks[id] && tasks[id].state === 'red').sort();
  if (red.length === 0) return [];
  const task = require('./task');
  return red.map((id) => [id, task.changedSinceRed(ctx, id)]).filter(([, found]) => found).map(([id, found]) => 'Before task green: ' + task.changedText(id, found).replace(/^forgectl task green \S+: /, ''));
}

module.exports = {
  name: 'next',
  summary: 'Print the card of the current phase: state, next step, guide',
  usage: 'forgectl next',
  maxLines: MAX_LINES,
  run(ctx) {
    const out = ctx.out;
    const rec = recording(out);
    ctx.out = rec.out;
    try {
      card.printNext(ctx);
      const extra = changedRedLines(ctx);
      if (extra.length > 0) rec.out.lines(extra);
    } catch (err) {
      if (err.code !== 'ENOGUIDE') throw err;
      throw Object.assign(new Error(`forgectl next: guide "${err.guide}" is missing in this plugin version`), { exit: 1 });
    } finally {
      ctx.out = out;
    }
    if (rec.seen.template && rec.seen.count < MAX_LINES && ctx.pluginRoot) {
      const line = templatesLine(ctx.pluginRoot);
      if (typeof ctx.out.longLines === 'function') ctx.out.longLines([line]);
      else ctx.out.line(line);
    }
    return 0;
  },
  templatesLine,
  changedRedLines,
};
