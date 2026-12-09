'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const doctor = require('../lib/doctor');

const USAGE = 'forgectl doctor [--quick] [--report] [--json] [--repair] | forgectl doctor --sandbox-block';
const FLAGS = new Set(['--quick', '--report', '--json', '--repair']);
const BLOCK_FLAG = '--sandbox-block';
const BLOCK_HINT = 'Print the block in full: forgectl doctor --sandbox-block';
const { STATUSES, TIMEOUT_MS } = doctor;
const MAX_TEXT = 200;
const MAX_JSON_LINE = 236;
const ALLOW_RULE_LINE = 'allow rule to add: Bash(forgectl *)';

function cut(text) {
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT - 3) + '...' : text;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function realOrNull(p) {
  try {
    return fs.realpathSync(p);
  } catch (err) {
    return null;
  }
}

function pathForms(p) {
  if (typeof p !== 'string' || p === '') return [];
  const forms = new Set([p, realOrNull(p)].filter(Boolean));
  for (const form of [...forms]) forms.add(form.replace(/\\/g, '/'));
  return [...forms];
}

function userName() {
  try {
    return os.userInfo().username;
  } catch (err) {
    return '';
  }
}

function redactRules(ctx) {
  const dirs = [];
  const add = (p, label) => pathForms(p).forEach((form) => dirs.push([form, label]));
  if (ctx.repo) {
    add(ctx.repo.top, '<repo>');
    add(ctx.repo.commonDir, '<repo>/.git');
    add(ctx.repo.gitDir, '<repo>/.git');
  }
  add(ctx.pluginRoot, '<plugin>');
  add(ctx.personal, '<home>/forge');
  add(os.homedir(), '<home>');
  add(os.tmpdir(), '<tmp>');
  dirs.sort((a, b) => b[0].length - a[0].length);
  const words = [];
  if (ctx.feature) words.push([ctx.feature.name, '<feature>']);
  if (ctx.lookup && ctx.lookup.feature) words.push([ctx.lookup.feature, '<feature>']);
  if (ctx.branch) words.push([ctx.branch, '<branch>']);
  if (ctx.repo) words.push([path.basename(ctx.repo.top), '<repo>']);
  words.push([userName(), '<user>']);
  return { dirs, words: words.filter((pair) => pair[0]).sort((a, b) => b[0].length - a[0].length) };
}

/** Text for --report: no home path, repo path, plugin path, repo name, branch, feature name or user name. */
function redact(ctx, text) {
  const rules = redactRules(ctx);
  const flags = process.platform === 'win32' ? 'gi' : 'g';
  let out = String(text);
  for (const [dir, label] of rules.dirs) out = out.replace(new RegExp(escapeRegExp(dir), flags), label);
  for (const [word, label] of rules.words) {
    out = out.replace(new RegExp('(?<![A-Za-z0-9_<])' + escapeRegExp(word) + '(?![A-Za-z0-9_>])', flags), label);
  }
  try {
    const privacy = require('../lib/privacy');
    if (typeof privacy.redact === 'function') out = String(privacy.redact(out));
  } catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND') throw err;
  }
  return out;
}

function sorted(results) {
  return STATUSES.flatMap((status) => results.filter((item) => item.status === status));
}

function fitJson(item) {
  const copy = Object.assign({}, item);
  for (const key of ['fix', 'line']) {
    while (JSON.stringify(copy).length > MAX_JSON_LINE && copy[key].length > 3) {
      copy[key] = copy[key].slice(0, Math.max(0, copy[key].length - 23)) + '...';
    }
  }
  return JSON.stringify(copy);
}

function printJson(ctx, results) {
  ctx.out.line('[');
  results.forEach((item, index) => ctx.out.line(fitJson(item) + (index < results.length - 1 ? ',' : '')));
  ctx.out.line(']');
}

function printText(ctx, results, everyLine) {
  const oks = results.filter((item) => item.status === 'ok');
  for (const item of results.filter((entry) => entry.status !== 'ok')) {
    ctx.out.line(`${item.status === 'fail' ? 'FAIL' : 'warn'} ${item.name}: ${item.line}`);
    if (item.block) {
      ctx.out.long('  fix: ' + item.fix);
      ctx.out.longLines(item.block.split(/\r?\n/));
    } else if (item.fix) ctx.out.line('  fix: ' + item.fix);
  }
  if (everyLine) oks.forEach((item) => ctx.out.line(`ok   ${item.name}: ${item.line}`));
  else if (oks.length > 0) ctx.out.line(`ok   ${oks.length} check${oks.length === 1 ? '' : 's'}: ${oks.map((item) => item.name).join(', ')}`);
  if (!everyLine && !(ctx.config && ctx.config.selfApprove === true)) ctx.out.line(ALLOW_RULE_LINE);
  const count = (status) => results.filter((item) => item.status === status).length;
  ctx.out.line(`doctor: ${count('fail')} fail, ${count('warn')} warn, ${count('ok')} ok`);
}

/** Rebuild a damaged registry.json from the ledgers. Returns the lines to print. */
function repair(ctx) {
  if (!ctx.repo) return ['repair: not inside a git repository. Nothing was changed.'];
  const result = require('../lib/registry').rebuild(ctx.controlRoot, ctx.now());
  if (!result.rebuilt) return ['repair: registry.json reads without damage. Nothing was changed.'];
  const rows = Object.keys(result.branches).sort().map((branch) => `${branch} -> ${result.branches[branch].feature}`);
  const lines = [`repair: registry.json was rebuilt from the ledgers: ${rows.length > 0 ? rows.join(', ') : 'no feature found'}`];
  if (result.skipped.length > 0) lines.push(`repair: no row for: ${result.skipped.join(', ')} (no readable ledger, or the branch has another feature)`);
  lines.push(`repair: the damaged file is kept: ${result.kept}`);
  ctx.reload();
  return lines;
}

function sandboxBlock(ctx) {
  const sandbox = require('../lib/protected-sandbox');
  const facts = sandbox.state({ env: ctx.env || process.env, repo: ctx.repo, personal: ctx.personal });
  return sandbox.block(facts.folders, facts.personal);
}

/** A sandbox FAIL keeps its JSON block out of the cut fix text: { fix, block }. The block is printed in full, never cut. */
function splitBlock(item) {
  const at = item.name === 'sandbox' && item.status === 'fail' && typeof item.fix === 'string' ? item.fix.indexOf('{') : -1;
  if (at < 0) return { fix: item.fix, block: null };
  let block = item.fix.slice(at);
  try {
    block = JSON.stringify(JSON.parse(block), null, 2);
  } catch (err) {
    block = block.trim();
  }
  return { fix: item.fix.slice(0, at).trim(), block };
}

async function run(ctx, argv, options) {
  const args = argv || [];
  if (args.length === 1 && args[0] === BLOCK_FLAG) {
    ctx.out.longLines(sandboxBlock(ctx).split(/\r?\n/));
    return 0;
  }
  if (args.some((arg) => !FLAGS.has(arg))) {
    (ctx.stderr || process.stderr).write('forgectl doctor: usage: ' + USAGE + '\n');
    return 2;
  }
  const report = args.includes('--report');
  const repaired = args.includes('--repair') ? repair(ctx) : [];
  if (!args.includes('--json')) ctx.out.lines(report ? repaired.map((line) => redact(ctx, line)) : repaired);
  const json = args.includes('--json');
  const results = sorted(await doctor.runAll(ctx, Object.assign({}, options, { quick: args.includes('--quick'), cached: false }))).map((item) => {
    const parts = splitBlock(item);
    const fix = parts.block && json ? `${BLOCK_HINT}. Then ${parts.fix}` : parts.fix;
    const out = {
      name: item.name, status: item.status,
      line: cut(report ? redact(ctx, item.line) : item.line),
      fix: parts.block && !json ? (report ? redact(ctx, fix) : fix) : cut(report ? redact(ctx, fix) : fix),
    };
    if (parts.block && !json) out.block = report ? redact(ctx, parts.block) : parts.block;
    return out;
  });
  if (json) printJson(ctx, results);
  else printText(ctx, results, report);
  return results.some((item) => item.status === 'fail') ? 1 : 0;
}

module.exports = {
  name: 'doctor',
  summary: 'Check that forge can work on this machine and in this repository',
  usage: USAGE,
  needs: { repo: false, feature: false, alive: 'never' },
  maxLines: 120,
  run,
  runAll: doctor.runAll,
  lastRun: doctor.cached,
  redact,
  TIMEOUT_MS,
};
