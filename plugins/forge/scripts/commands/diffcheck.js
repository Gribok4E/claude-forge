'use strict';
const path = require('node:path');
const diffcheck = require('../lib/diffcheck');
const quality = require('../lib/quality');
const conventions = require('../lib/conventions');
const config = require('../lib/config');

const USAGE = 'forgectl diffcheck [--task T-nnn | --milestone | --final | --staged | --worktree] [--json] | reason <key> <text> | conventions | personal list|on <ids>|off <ids>';
const SCOPE_FLAGS = { '--milestone': 'milestone', '--final': 'final', '--staged': 'staged', '--worktree': 'worktree' };
const SHOWN = { red: 12, weakened: 12, warn: 5 };

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function usage() {
  return refusal(2, 'forgectl diffcheck: usage: ' + USAGE);
}

function needFeature(ctx) {
  if (ctx.feature && ctx.feature.control.state === 'paused') throw refusal(3, `forgectl: feature "${ctx.feature.name}" is paused. The user resumes it with /forge:start`);
  if (!ctx.feature) throw refusal(3, `forgectl: no forge feature on branch "${ctx.branch || '(detached)'}". The user starts one with /forge:start <idea>`);
}

function parse(argv) {
  const opts = { scope: null, task: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    let scope = SCOPE_FLAGS[arg] || null;
    if (arg === '--json') {
      opts.json = true;
      continue;
    }
    if (arg === '--task' || arg.startsWith('--task=')) {
      opts.task = arg === '--task' ? argv[i += 1] : arg.slice('--task='.length);
      if (!opts.task) throw usage();
      scope = 'task';
    }
    if (scope === null || opts.scope !== null) throw usage();
    opts.scope = scope;
  }
  if (opts.scope === null) opts.scope = 'milestone';
  return opts;
}

// #region Print

function detail(item) {
  const name = item.rule || item.name || item.host || '';
  const extra = item.note || (item.other ? `clashes with ${item.other}` : '') || (item.commit ? `commit ${item.commit}` : '') || (item.count && item.kind === 'test-removed' ? `${item.count} removed` : '');
  return `${item.kind}${name ? ' ' + name : ''}  ${diffcheck.where(item)}${extra ? '  ' + extra : ''}`;
}

function block(ctx, title, items, max, render) {
  ctx.out.line(title);
  for (const item of items.slice(0, max)) ctx.out.line('  ' + render(item));
  if (items.length > max) ctx.out.line(`  ${items.length - max} more: see the full result`);
}

function scopeText(result) {
  if (result.scope === 'milestone') return `milestone M${result.milestone}`;
  return result.scope === 'task' ? `task ${result.task}` : result.scope;
}

function print(ctx, result) {
  const open = result.weakened.filter((item) => !item.reason).length;
  ctx.out.line(`diffcheck ${scopeText(result)} (${result.from}..${result.to === 'worktree' || result.to === 'index' ? result.to : 'HEAD'}, ${result.files} files): ${result.ok ? 'OK' : 'RED'}`);
  block(ctx, `red ${result.red.length}`, result.red, SHOWN.red, detail);
  const tail = result.weakened.length > 0 ? ` (shown at the gate; ${open} without a reason)` : '';
  block(ctx, `weakened ${result.weakened.length}${tail}`, result.weakened, SHOWN.weakened, (item) => `${item.key} ${detail(item)}${item.reason ? '  reason: ' + item.reason : ''}`);
  block(ctx, `warn ${result.warn.length}`, result.warn, SHOWN.warn, detail);
  if (open > 0) ctx.out.line('give a reason: forgectl diffcheck reason <key> <text>');
  if (ctx.feature && result.scope !== 'staged' && result.scope !== 'worktree') {
    ctx.out.line('full result: ' + path.join(ctx.feature.paths.evidence, `diffcheck-${result.scope}.json`));
  }
}

/** The short JSON of --json: one line. The full result is in the evidence file. */
function brief(ctx, result) {
  const recorded = Boolean(ctx.feature) && result.scope !== 'staged' && result.scope !== 'worktree';
  return {
    scope: result.scope, task: result.task, milestone: result.milestone, from: result.from, to: result.to, ok: result.ok,
    red: result.red.length, weakened: result.weakened.length, warn: result.warn.length,
    kinds: [...new Set(result.red.map((item) => item.kind))].slice(0, 8),
    file: recorded ? `evidence/diffcheck-${result.scope}.json` : null,
  };
}

// #endregion

// #region Subcommands

function reason(ctx, argv) {
  needFeature(ctx);
  if (argv.length < 2) throw usage();
  diffcheck.explain(ctx, argv[0], argv.slice(1).join(' '));
  ctx.out.line(`diffcheck reason: stored for ${argv[0]}. It is shown at the next gate.`);
  return 0;
}

function showConventions(ctx, argv) {
  if (argv.length > 0) throw usage();
  const map = conventions.detect(ctx.repo.top);
  ctx.out.line(`conventions: ${map.tools.length} tools, ${map.ci.length} CI files. Rule order: ${conventions.RULE_ORDER.join(' > ')}`);
  for (const tool of map.tools.slice(0, 20)) ctx.out.line(`  ${tool.check}: ${tool.tool} (${tool.config})${tool.command ? '  command: ' + tool.command : ''}`);
  const format = map.commitFormat;
  ctx.out.line(`commit messages: ${format.id}${format.share ? ` (${format.share}% of the last commits)` : ''}${format.reason ? ` (${format.reason})` : ''}`);
  for (const file of map.ci.slice(0, 5)) ctx.out.line(`  ci ${file.file}: ${file.lines.slice(0, 3).join(' ; ') || '(no run line found)'}`);
  for (const note of map.notes.slice(0, 5)) ctx.out.line('  note: ' + note);
  return 0;
}

function knownIds() {
  return quality.data().personal.map((rule) => rule.id);
}

function idsOf(argv) {
  const ids = argv.join(',').split(',').map((id) => id.trim()).filter(Boolean);
  const known = knownIds();
  const bad = ids.find((id) => !known.includes(id));
  if (ids.length === 0) throw usage();
  if (bad) throw refusal(2, `diffcheck personal: unknown check "${bad}". Known: ${known.join(', ')}.`);
  return ids;
}

function personal(ctx, argv) {
  const [verb, ...rest] = argv;
  const now = (config.get(ctx, 'personalChecks') || []).filter((id) => knownIds().includes(id));
  if (verb === 'list' && rest.length === 0) {
    ctx.out.line(`personal checks on this machine: ${now.length} on`);
    for (const rule of quality.data().personal) ctx.out.line(`  ${now.includes(rule.id) ? 'on ' : 'off'}  ${rule.id}  (${rule.glob})  ${rule.message}`);
    return 0;
  }
  if (verb !== 'on' && verb !== 'off') throw usage();
  const ids = idsOf(rest);
  if (verb === 'off' && ctx.origin !== 'typed' && ctx.origin !== 'test') {
    throw refusal(1, 'diffcheck personal off: only the user turns a check off. The user removes the name from "personalChecks" in config.json of the forge personal folder.');
  }
  const next = verb === 'on' ? [...new Set(now.concat(ids))] : now.filter((id) => !ids.includes(id));
  config.set(ctx, 'personalChecks', next);
  if (ctx.feature) ctx.append('personal.set', verb === 'on' ? { on: ids, off: [] } : { on: [], off: ids });
  ctx.out.line(`diffcheck personal: ${next.length} on: ${next.join(', ') || '(none)'}`);
  return 0;
}

// #endregion

module.exports = {
  name: 'diffcheck',
  summary: 'Check the diff of a task, a milestone or the feature: secrets, weakened checks, hygiene, scope',
  usage: USAGE,
  needs: { feature: false },
  parse,
  run(ctx, argv) {
    if (argv[0] === 'reason') return reason(ctx, argv.slice(1));
    if (argv[0] === 'conventions') return showConventions(ctx, argv.slice(1));
    if (argv[0] === 'personal') return personal(ctx, argv.slice(1));
    const opts = parse(argv);
    if (opts.scope !== 'staged' && opts.scope !== 'worktree') needFeature(ctx);
    const result = diffcheck.run(ctx, { scope: opts.scope, task: opts.task });
    if (opts.json) ctx.out.line(JSON.stringify(brief(ctx, result)));
    else print(ctx, result);
    return result.ok ? 0 : 1;
  },
};
