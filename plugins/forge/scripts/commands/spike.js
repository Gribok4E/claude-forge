'use strict';
const fs = require('node:fs');
const path = require('node:path');
const created = require('../lib/created');
const paths = require('../lib/paths');

const USAGE = 'forgectl spike start <name> --question "<text>" | forgectl spike end <name> --result "<text>" [--keep-note D-nnn] | forgectl spike list';
const USAGE_START = 'spike: usage: forgectl spike start <name> --question "<text>"';
const USAGE_END = 'spike: usage: forgectl spike end <name> --result "<text>" [--keep-note D-nnn]';
const NAME = /^[a-z0-9][a-z0-9-]{0,30}$/;
const NOTE = /^D-\d{3,}$/;
const MAX_TEXT = 300;
const LIMITS = { S: 1, M: 3, L: 3 };
const SHOWN_ROOT = '<temp root>';

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function oneLine(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

/** Flags of the form --key "<text>": { key: text }. Throws the usage refusal for a flag that is unknown, given twice or empty. */
function parseFlags(argv, allowed, usage) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = String(argv[i]).replace(/^--/, '');
    const value = typeof argv[i + 1] === 'string' ? oneLine(argv[i + 1]) : '';
    if (!String(argv[i]).startsWith('--') || !allowed.includes(key) || flags[key] !== undefined || value === '') throw refusal(2, usage);
    flags[key] = value;
  }
  return flags;
}

function tooLong(what, text) {
  return refusal(2, `spike: the ${what} has ${text.length} characters, the limit is ${MAX_TEXT}. Put long text into a document.`);
}

function isQuick(ctx) {
  return Boolean((ctx.lookup && ctx.lookup.kind === 'quick') || (ctx.feature && ctx.feature.control.kind === 'quick'));
}

function needFeature(ctx) {
  if (isQuick(ctx)) throw refusal(1, 'spike: quick mode has no spikes.');
  if (!ctx.feature) {
    throw refusal(3, `forgectl: no forge feature on branch "${ctx.branch || '(detached)'}". The user starts one with /forge:start <idea>`);
  }
  if (ctx.feature.control.state === 'paused') {
    throw refusal(3, `forgectl: feature "${ctx.feature.name}" is paused. The user resumes it with /forge:start`);
  }
}

function spikeRoot(ctx) {
  return path.join(created.tempRoot(ctx), 'spikes');
}

function folderOf(ctx, name) {
  return path.join(spikeRoot(ctx), `${ctx.feature.name}-${name}`);
}

function isSpike(entry) {
  return entry.kind === 'dir' && Boolean(entry.meta) && entry.meta.purpose === 'spike';
}

/** Open spikes from created.jsonl: all of the repo, or those of one feature. */
function openSpikes(ctx, feature) {
  return created.list(ctx, feature ? { feature } : {}).filter(isSpike);
}

function lstatOf(target) {
  try {
    return fs.lstatSync(target);
  } catch (err) {
    return null;
  }
}

function isPlainDir(target) {
  const st = lstatOf(target);
  return Boolean(st) && st.isDirectory() && !st.isSymbolicLink();
}

/** True when dir is a real folder directly under the spike root of this repo, with no symlink on the way. */
function isSpikeFolder(ctx, dir) {
  const root = spikeRoot(ctx);
  if (path.dirname(dir) !== root) return false;
  if (![ctx.tempRoot, root, dir].every(isPlainDir)) return false;
  try {
    const expected = path.join(fs.realpathSync.native(ctx.tempRoot), 'spikes', path.basename(dir));
    return paths.same(fs.realpathSync.native(dir), expected);
  } catch (err) {
    return false;
  }
}

function start(ctx, argv) {
  const name = argv[0];
  if (typeof name !== 'string' || !NAME.test(name)) throw refusal(2, USAGE_START);
  const { question } = parseFlags(argv.slice(1), ['question'], USAGE_START);
  if (question === undefined) throw refusal(2, USAGE_START);
  if (question.length > MAX_TEXT) throw tooLong('question', question);
  needFeature(ctx);
  const dir = folderOf(ctx, name);
  const taken = [ctx.tempRoot, spikeRoot(ctx)].find((item) => lstatOf(item) && !isPlainDir(item));
  if (taken) throw refusal(1, `spike: ${taken} is not a forge spike folder. Nothing was created.`);
  const open = openSpikes(ctx, ctx.feature.name);
  if (open.some((entry) => entry.ref === dir) || lstatOf(dir)) throw refusal(1, `spike: "${name}" is already open at ${dir}.`);
  const limit = LIMITS[ctx.feature.control.tier] || LIMITS.S;
  if (open.length >= limit) throw refusal(1, `spike: ${open.length} spikes are open (limit ${limit}). End one first: forgectl spike list.`);
  created.add(ctx, { kind: 'spike', path: dir, scope: 'feature', meta: { name } });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  ctx.append('spike.started', { name, question, path: `${SHOWN_ROOT}/spikes/${path.basename(dir)}` });
  ctx.out.line(`spike ${name}: ${dir}`);
  ctx.out.line(`rules: work only in this folder. No installs without the user's OK. End with: forgectl spike end ${name} --result "<answer>"`);
  return 0;
}

function hasDecision(ctx, id) {
  if (!ctx.feature.docsAbs) return false;
  try {
    const text = fs.readFileSync(path.join(ctx.feature.docsAbs, 'decisions.md'), 'utf8');
    return text.split(/\r?\n/).some((line) => new RegExp(`^- ${id}(\\s|$)`).test(line));
  } catch (err) {
    return false;
  }
}

function end(ctx, argv) {
  const name = argv[0];
  if (typeof name !== 'string' || !NAME.test(name)) throw refusal(2, USAGE_END);
  const flags = parseFlags(argv.slice(1), ['result', 'keep-note'], USAGE_END);
  const note = flags['keep-note'];
  if (flags.result === undefined || (note !== undefined && !NOTE.test(note))) throw refusal(2, USAGE_END);
  if (flags.result.length > MAX_TEXT) throw tooLong('result', flags.result);
  needFeature(ctx);
  const dir = folderOf(ctx, name);
  const entry = openSpikes(ctx, ctx.feature.name).find((item) => item.ref === dir);
  if (!entry) throw refusal(1, `spike: "${name}" is not open. Open spikes: forgectl spike list.`);
  if (note !== undefined && !hasDecision(ctx, note)) {
    throw refusal(1, `spike: ${note} is not in decisions.md. Write the answer of the spike there first. Nothing was deleted.`);
  }
  let bytesFreed = 0;
  if (lstatOf(dir)) {
    if (!isSpikeFolder(ctx, dir)) throw refusal(1, `spike: ${dir} is not a forge spike folder. Nothing was deleted.`);
    bytesFreed = created.sizeOf(dir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    dropEmptyParent(dir);
  }
  created.markRemoved(ctx, entry.id, { how: 'spike end', bytes: bytesFreed });
  const data = { name, result: flags.result, bytesFreed };
  if (note !== undefined) data.note = note;
  ctx.append('spike.ended', data);
  ctx.out.line(`spike ${name}: ended, folder deleted (${sizeText(bytesFreed)} freed).${note ? ` Note: ${note}.` : ''}`);
  return 0;
}

/** Remove the "spikes" folder when the last spike is gone. A folder with content stays. */
function dropEmptyParent(dir) {
  try {
    fs.rmdirSync(path.dirname(dir));
  } catch (err) {
    return false;
  }
  return true;
}

function ageText(ms) {
  const minutes = Math.max(0, Math.floor(ms / 60000));
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} h`;
  return `${Math.floor(minutes / (24 * 60))} d`;
}

function sizeText(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

function list(ctx, argv) {
  if (argv.length > 0) throw refusal(2, 'spike: usage: forgectl spike list');
  const open = openSpikes(ctx, ctx.feature ? ctx.feature.name : null);
  if (open.length === 0) {
    ctx.out.line('spike: no open spikes.');
    return 0;
  }
  const now = ctx.now().getTime();
  for (const entry of open) {
    const label = ctx.feature ? entry.meta.name || path.basename(entry.ref) : path.basename(entry.ref);
    const age = ageText(now - new Date(entry.ts).getTime() || 0);
    const size = lstatOf(entry.ref) ? sizeText(created.sizeOf(entry.ref)) : 'folder is missing';
    ctx.out.line(`spike ${label}: ${age}, ${size}, ${entry.ref}`);
  }
  return 0;
}

module.exports = {
  name: 'spike',
  summary: 'Open, end or list a spike: a throwaway folder outside the repo that answers one question',
  usage: USAGE,
  needs: { feature: false },
  run(ctx, argv) {
    if (argv[0] === 'start') return start(ctx, argv.slice(1));
    if (argv[0] === 'end') return end(ctx, argv.slice(1));
    if (argv[0] === 'list') return list(ctx, argv.slice(1));
    throw refusal(2, 'forgectl spike: usage: ' + USAGE);
  },
};
