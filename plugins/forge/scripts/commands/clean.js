'use strict';
const os = require('node:os');
const cleaner = require('../lib/cleaner');
const created = require('../lib/created');
const paths = require('../lib/paths');

const { quote } = cleaner;

const USAGE = 'forgectl clean [--check] [--dry-run] [--drop <id,...>] [--keep <id,...> --reason "<text>"] [--images] [--machine]';
const WORDS = {
  worktree: ['worktree', 'worktrees'], branch: ['branch', 'branches'], dir: ['temp folder', 'temp folders'], file: ['file', 'files'],
  cache: ['cache folder', 'cache folders'], tracked: ['tracked path', 'tracked paths'], compose: ['compose project', 'compose projects'],
  image: ['image', 'images'], process: ['process', 'processes'],
};

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function usage() {
  return refusal(2, 'forgectl clean: usage: ' + USAGE);
}

function parse(argv) {
  const opts = { check: false, dryRun: false, drop: [], keep: null, reason: null, images: false, machine: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      i += 1;
      if (argv[i] === undefined || String(argv[i]).startsWith('--')) throw usage();
      return String(argv[i]);
    };
    if (arg === '--check') opts.check = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--images') opts.images = true;
    else if (arg === '--machine') opts.machine = true;
    else if (arg === '--drop') opts.drop = opts.drop.concat(value().split(',').map((id) => id.trim()).filter(Boolean));
    else if (arg === '--keep') opts.keep = (opts.keep || []).concat(value().split(',').map((id) => id.trim()).filter(Boolean));
    else if (arg === '--reason') opts.reason = value();
    else throw usage();
  }
  if (opts.keep !== null && opts.keep.length === 0) throw usage();
  if ((opts.keep === null) !== (opts.reason === null)) throw usage();
  const modes = [opts.check, opts.dryRun, opts.keep !== null, opts.machine, opts.drop.length > 0 || opts.images].filter(Boolean).length;
  if (modes > 1) throw usage();
  return opts;
}

function size(bytes) {
  if (bytes >= 1e9) return (bytes / 1e9).toFixed(1) + ' GB';
  if (bytes >= 1e6) return Math.round(bytes / 1e6) + ' MB';
  if (bytes >= 1e3) return Math.round(bytes / 1e3) + ' KB';
  return bytes + ' B';
}

function shown(ref) {
  const text = String(ref);
  let temp = os.tmpdir();
  try {
    temp = require('node:fs').realpathSync(temp);
  } catch (err) {
    temp = os.tmpdir();
  }
  for (const root of [temp, os.tmpdir()]) {
    if (text.startsWith(root)) return '<temp>' + text.slice(root.length).replace(/\\/g, '/');
  }
  return text;
}

function counts(items) {
  const by = new Map();
  for (const item of items) by.set(item.kind, (by.get(item.kind) || 0) + 1);
  return Array.from(by.keys()).map((kind) => {
    const n = by.get(kind);
    const words = WORDS[kind] || [kind, kind];
    const volumes = kind === 'compose' ? items.reduce((sum, item) => sum + (item.volumes || 0), 0) : 0;
    return `${n} ${words[n === 1 ? 0 : 1]}` + (volumes > 0 ? ` (${volumes} volume${volumes === 1 ? '' : 's'})` : '');
  }).join(', ');
}

function head(ctx, phase) {
  return ctx.feature ? `clean: feature ${ctx.feature.name}, phase ${phase}` : 'clean: no forge feature on this branch';
}

function itemLine(entry, reason, ask) {
  const word = (WORDS[entry.kind] || [entry.kind])[0];
  return `  ${entry.id} ${word} ${shown(entry.ref)}  ${reason}` + (ask ? ' -> ask the user' : '');
}

function openItems(view) {
  const list = [];
  for (const item of view.keep) if (!item.decided) list.push(itemLine(item.entry, item.reason, true));
  for (const entry of view.unknown) if (!entry.kept) list.push(itemLine(entry, 'not in the list', true));
  return list;
}

function decidedItems(view) {
  const list = [];
  for (const item of view.keep) if (item.decided) list.push(itemLine(item.entry, 'kept: ' + (item.entry.reason || item.reason), false));
  for (const entry of view.unknown) if (entry.kept) list.push(itemLine(entry, 'kept: ' + entry.reason, false));
  for (const record of view.keptRecords || []) {
    if (!view.keep.some((item) => item.entry.id === record.id)) list.push(itemLine({ id: record.id, kind: 'worktree', ref: record.path }, 'kept record: ' + record.reason, false));
  }
  return list;
}

function tail(ctx, view) {
  const open = openItems(view);
  const decided = decidedItems(view);
  if (open.length > 0) ctx.out.lines([`kept ${open.length}:`].concat(open));
  if (decided.length > 0) ctx.out.lines([`kept by the user ${decided.length}:`].concat(decided));
  if (view.wait.length > 0) ctx.out.line(`in use ${view.wait.length}: ` + view.wait.slice(0, 3).map((item) => `${item.entry.id} (${item.reason})`).join(', '));
  const images = view.images.filter((image) => !image.kept);
  if (images.length > 0) {
    ctx.out.line('images (not removed, ask the user): ' + images.map((image) => `${image.ref} ${image.bytes ? size(image.bytes) : image.reason}`).join(', '));
  }
  if (view.foreignWorktrees > 0) ctx.out.line(`info: ${view.foreignWorktrees} worktree(s) under .claude/worktrees are not in the list. Forge does not remove them.`);
  const steps = [];
  if (open.length > 0) steps.push(`ask the user about the ${open.length} kept item${open.length === 1 ? '' : 's'}, then: forgectl clean --drop <ids>  or  --keep <id> --reason "<text>"`);
  if (images.length > 0) steps.push('ask the user about the images, then: forgectl clean --images  or  --keep <id> --reason "<text>"');
  if (steps.length > 0) ctx.out.line('next: ' + steps.join('; '));
  return open.length + images.length;
}

function runMachine(ctx) {
  const rows = cleaner.machine(ctx.personal);
  const done = cleaner.machineClean(ctx.personal);
  const gone = new Set(done.removed.map((item) => item.hash));
  ctx.out.line(`clean: ${rows.length} repo${rows.length === 1 ? '' : 's'} known on this machine`);
  for (const row of rows) {
    const features = row.features.map((item) => `${item.name} (${item.state}, ${size(item.bytes)})`).join(', ') || 'none';
    if (gone.has(row.hash)) ctx.out.line(`  ${row.hash} the repo is gone: temp root removed (${size(row.tempBytes)})`);
    else if (!row.exists) ctx.out.line(`  ${row.hash} the repo is gone: its temp root is a link and stays`);
    else ctx.out.line(`  ${row.hash} ${row.commonDir}  temp ${size(row.tempBytes)}  features: ${features}`);
  }
  if (done.bytes > 0) ctx.out.line(`freed ${size(done.bytes)}`);
  if (rows.some((row) => row.exists)) ctx.out.line('next: run forgectl clean inside each listed repo');
  return 0;
}

function runKeep(ctx, opts) {
  const view = cleaner.plan(ctx, { sizes: false });
  const ids = [];
  for (const wanted of opts.keep) {
    const found = cleaner.keepIds(ctx, view, wanted);
    if (found === null) {
      printRecordSteps(ctx, view);
      if (view.remove.some((entry) => entry.id === wanted)) throw refusal(1, `clean: ${wanted} needs no decision of the user. Run forgectl clean, it removes the item.`);
      throw refusal(1, `clean: ${wanted} is not a kept item. Run forgectl clean --dry-run to see the ids.`);
    }
    for (const id of found) if (!ids.includes(id)) ids.push(id);
  }
  for (const id of ids) created.keep(ctx, id, 'user: ' + opts.reason);
  const one = ids.length === 1;
  ctx.out.line(`clean: ${ids.join(', ')} ${one ? 'is' : 'are'} kept (${opts.reason.replace(/\s+/g, ' ').trim().slice(0, 100)}). The check no longer names ${one ? 'it' : 'them'}.`);
  const later = cleaner.kept(ctx);
  ctx.out.longLines(cleaner.keptLines(later, 20));
  return 0;
}

function runCheck(ctx) {
  const view = cleaner.plan(ctx, { sizes: false });
  const left = cleaner.leftoversOf(view);
  if (ctx.feature) {
    try {
      ctx.append('clean.ran', { removed: 0, kept: view.keep.length, unknown: view.unknown.length, bytes: 0, check: true });
    } catch (err) {
      ctx.out.line('clean: the check could not be written to the ledger');
    }
  }
  ctx.out.line(head(ctx, view.phase));
  if (left.length === 0) {
    ctx.out.line(`check: clean (${view.wait.length} in use, ${decidedItems(view).length} kept by the user)`);
    return 0;
  }
  ctx.out.line(`check: ${left.length} leftover${left.length === 1 ? '' : 's'}:`);
  const blocked = left.filter((item) => item.blocked).length;
  const most = blocked > 0 ? 12 : 25;
  for (const item of left.slice(0, most)) ctx.out.line(`  ${item.id} ${(WORDS[item.kind] || [item.kind])[0]} ${shown(item.ref)}  ${item.reason}`);
  if (left.length > most) ctx.out.line(`  ... ${left.length - most} more`);
  if (blocked > 0) printRecordSteps(ctx, view);
  const ask = 'ask the user about what stays: forgectl clean --drop <ids>  or  --keep <id> --reason "<text>"';
  if (blocked === 0) ctx.out.line('next: forgectl clean, then ' + ask);
  else if (left.length > blocked) ctx.out.line(`next for the other ${left.length - blocked}: ` + (cleaner.removable(view) ? 'forgectl clean, then ' : '') + ask);
  if (blocked === 0) printRecordSteps(ctx, view);
  return 1;
}

function refuseDrops(view) {
  if (view.notKept.length > 0) {
    throw refusal(1, `clean: ${view.notKept[0]} is not a kept item. Run forgectl clean --dry-run to see the ids.`);
  }
  if (view.refused.length === 0) return;
  const first = view.refused[0];
  if (first.never) throw refusal(1, `clean: ${shown(first.ref)} is never deleted by forge.`);
  const hint = first.holder ? ` Drop the worktree too: forgectl clean --drop ${first.holder},${first.id}` : '';
  throw refusal(1, `clean: ${shown(first.ref)} was not removed: ${first.reason}.${hint}`);
}

/** The items of --drop that the sandbox blocks: the worktrees named in the command whose record git cannot change here, and their branches in the plan. */
function blockedDrops(view) {
  const trees = view.blocked.items.filter((item) => item.entry.kind === 'worktree' && view.named.includes(item.entry.id));
  return view.blocked.items.filter((item) => trees.includes(item) || (item.entry.kind === 'branch' && trees.some((tree) => paths.same(tree.path, item.path))));
}

/**
 * Refuse a --drop of a blocked worktree and print the commands for the user.
 * <remarks>Nothing is removed. git would delete the folder with its uncommitted files and then stop at the record.</remarks>
 */
function runBlockedDrop(ctx, view, named) {
  ctx.out.line(head(ctx, view.phase));
  ctx.out.line('removed 0');
  ctx.out.line(`not dropped ${named.length}: ${counts(named.map((item) => item.entry))}. The sandbox blocks .git/worktrees, so nothing was deleted`);
  for (const item of named.slice(0, 8)) ctx.out.line(`  ${item.entry.id} ${(WORDS[item.entry.kind] || [item.entry.kind])[0]} ${shown(item.entry.ref)}`);
  if (named.length > 8) ctx.out.line(`  ... ${named.length - 8} more`);
  const other = view.named.filter((id) => !named.some((item) => item.entry.id === id));
  if (other.length > 0) ctx.out.line(`also not dropped in this run: ${other.join(', ')}. The sandbox does not block them: forgectl clean --drop ${other.join(',')}`);
  ctx.out.line('The user runs these commands in a terminal outside Claude Code. They delete the uncommitted files of these worktrees:');
  ctx.out.longLines(manualSteps(ctx.repo.top, named, view.records).map((step) => '  ' + step));
  ctx.out.line('then: forgectl clean --check. Branches may stay: after the prune forgectl clean removes them, or --keep <id> --reason "<text>" keeps one');
  ctx.out.long(keepLine((view.records.length > 0 ? ['prune'] : []).concat(named.map((item) => item.entry.id))));
  return 1;
}

function runDry(ctx, view) {
  ctx.out.line(head(ctx, view.phase));
  const would = view.remove.concat(view.gone);
  ctx.out.line(`would remove ${would.length}` + (would.length > 0 ? `: ${counts(would)}` : ''));
  for (const entry of view.remove.slice(0, 12)) ctx.out.line(`  ${entry.id} ${(WORDS[entry.kind] || [entry.kind])[0]} ${shown(entry.ref)}  ${size(entry.bytes || 0)}`);
  if (view.remove.length > 12) ctx.out.line(`  ... ${view.remove.length - 12} more`);
  ctx.out.line(`would free ${size(view.bytes)}`);
  if (view.launcher) ctx.out.line('would run ./dev down first (the stack is up)');
  if (view.doneFeatures.length > 0) ctx.out.line('would remove the control folder of: ' + view.doneFeatures.map((item) => item.feature).join(', '));
  if (view.docker !== 'ok') ctx.out.line('Docker: not checked (Docker is not running)');
  tail(ctx, view);
  return 0;
}

const MAX_STEPS = 15;
const DENIED = /operation not permitted|EPERM|permission denied|read-only file system|EROFS/i;
const AFTER = 'then: forgectl clean --check. Branches may stay: after the prune forgectl clean removes them, or --keep <id> --reason "<text>" keeps one. Do not run forgectl clean again before the prune: it stops at the same place. No sandbox setting helps, Claude Code keeps .git/worktrees read-only for Bash';

function keepLine(ids) {
  return `or ask the user to keep them for now: forgectl clean --keep ${ids.join(',')} --reason "<text>". The finish report then lists them with these commands.`;
}

/**
 * The git commands the user runs by hand when the sandbox stopped a removal, or [] when nothing failed with EPERM and no dead record is left.
 * <remarks>failed: the kept items this run added, as { entry, reason, locked }. Only worktrees and branches are listed. records: see deadRecords in cleaner.js.</remarks>
 */
function manualSteps(top, failed, records) {
  const dead = records || [];
  const git = failed.filter((item) => item.entry.kind === 'worktree' || item.entry.kind === 'branch');
  if (dead.length === 0 && !git.some((item) => DENIED.test(String(item.reason || '')))) return [];
  const prefix = 'git -C ' + quote(top);
  const standing = git.filter((item) => item.entry.kind === 'worktree' && !dead.some((record) => paths.same(record.path, item.entry.ref)));
  const locked = dead.filter((record) => record.locked).map((record) => record.path).concat(standing.filter((item) => item.locked).map((item) => item.entry.ref));
  const branches = git.filter((item) => item.entry.kind === 'branch').map((item) => quote(item.entry.ref));
  const each = locked.length + standing.length + branches.length <= MAX_STEPS ? branches : [branches.join(' ')].filter(Boolean);
  return locked.map((ref) => `${prefix} worktree unlock ${quote(ref)}`).concat(
    standing.map((item) => `${prefix} worktree remove --force ${quote(item.entry.ref)}`),
    `${prefix} worktree prune`,
    each.map((ref) => `${prefix} branch -D ${ref}`),
  );
}

/** The items of a plan that the user may have to remove by hand: what is blocked now, and the branches that only a dead worktree record holds. */
function handItems(view) {
  const held = view.remove.filter((entry) => entry.kind === 'branch' && view.records.some((record) => record.branch === entry.ref));
  return view.blocked.items.concat(held.filter((entry) => !view.blocked.items.some((item) => item.entry.id === entry.id)).map((entry) => ({ entry })));
}

function printRecordSteps(ctx, view) {
  const items = handItems(view);
  const steps = manualSteps(ctx.repo.top, items, view.records);
  if (steps.length === 0) return;
  const blocked = view.blocked.items.length > 0 || view.blocked.records;
  ctx.out.line((blocked
    ? 'next: forgectl clean cannot do this here, the sandbox blocks .git/worktrees. The user'
    : 'if forgectl clean stops at the worktree records (the sandbox blocks .git/worktrees), the user') + ' runs these commands in a terminal outside Claude Code:');
  ctx.out.longLines(steps.map((step) => '  ' + step));
  ctx.out.line('then: forgectl clean --check. Branches may stay: after the prune forgectl clean removes them, or --keep <id> --reason "<text>" keeps one');
  ctx.out.long(keepLine((view.records.length > 0 ? ['prune'] : []).concat(items.map((item) => item.entry.id))));
}

function lostText(lost) {
  if (lost === null || lost === undefined) return 'uncommitted files not checked, they may be lost';
  if (lost === 0) return 'no uncommitted file lost';
  return `lost ${lost} uncommitted file${lost === 1 ? '' : 's'}`;
}

/** The worktrees whose folder git deleted before the sandbox stopped it at the record. */
function printDeleted(ctx, deleted) {
  if (deleted.length === 0) return;
  ctx.out.line(`deleted only the folder of ${deleted.length}: ${counts(deleted)}. git keeps their records (the sandbox stopped git)`);
  for (const item of deleted.slice(0, 8)) ctx.out.line(itemLine(item, lostText(item.lost), false));
  if (deleted.length > 8) {
    const lost = deleted.slice(8).reduce((sum, item) => sum + (item.lost || 0), 0);
    ctx.out.line(`  ... ${deleted.length - 8} more, ${lostText(lost)}`);
  }
}

async function runPlain(ctx, view) {
  const done = await cleaner.apply(ctx, view);
  ctx.out.line(head(ctx, view.phase));
  ctx.out.line(`removed ${done.removed.length}` + (done.removed.length > 0 ? `: ${counts(done.removed)}` : ''));
  printDeleted(ctx, done.deleted || []);
  ctx.out.line(`freed ${size(done.bytes)}`);
  ctx.out.lines(done.notes);
  const failed = done.kept.slice(view.keep.length);
  const steps = manualSteps(ctx.repo.top, failed, done.records);
  const blocked = steps.length === 0 ? [] : failed.filter((item) => item.entry.kind === 'worktree' || item.entry.kind === 'branch');
  if (steps.length > 0) {
    if (blocked.length > 0) ctx.out.line(`blocked ${blocked.length}: ${counts(blocked.map((item) => item.entry))}`);
    ctx.out.line('the sandbox stopped git (operation not permitted). Run these commands yourself, in a terminal outside Claude Code:');
    ctx.out.longLines(steps.map((step) => '  ' + step));
    ctx.out.line(AFTER);
    const standing = blocked.filter((item) => item.entry.kind === 'branch' || !(done.records || []).some((record) => paths.same(record.path, item.entry.ref)));
    const ids = ((done.records || []).length > 0 ? ['prune'] : []).concat(standing.map((item) => item.entry.id));
    ctx.out.long(keepLine(ids));
  }
  const open = tail(ctx, Object.assign({}, view, { keep: done.kept.filter((item) => !blocked.includes(item)) }));
  return open > 0 || steps.length > 0 ? 1 : 0;
}

/**
 * The entry checks of the CLI for every mode but --machine: hooks alive in an armed repo, no newer record (K01), no damaged ledger (K02).
 * <remarks>The module needs alive "never", so that --machine also runs in a repo whose hooks are down or whose ledger is damaged.</remarks>
 */
function guard(ctx) {
  if (ctx.lookup && ctx.lookup.armed && !(ctx.alive && ctx.alive.fresh)) throw refusal(3, 'forgectl: forge hooks are not running: run /forge:doctor');
  const block = (code) => (Array.isArray(ctx.check) ? ctx.check : []).find((item) => item && item.code === code && item.level === 'block');
  const found = block('K01') || block('K02');
  if (found) throw refusal(1, 'forgectl: ' + found.line);
  if (ctx.lookup && ctx.lookup.ambiguous) throw refusal(1, `forgectl: two features fit this checkout: ${(ctx.lookup.candidates || []).join(', ')}. Run /forge:doctor`);
}

module.exports = {
  name: 'clean',
  manualSteps,
  summary: 'Remove what forge created (worktrees, task branches, temp folders, containers) and list what stays',
  usage: USAGE,
  needs: { repo: false, feature: false, alive: 'never' },
  async run(ctx, argv) {
    const opts = parse(argv);
    if (opts.machine) return runMachine(ctx);
    if (!ctx.repo) throw refusal(3, 'forgectl: not inside a git repository');
    guard(ctx);
    if (opts.keep !== null) return runKeep(ctx, opts);
    if (opts.check) return runCheck(ctx);
    const view = cleaner.plan(ctx, { drop: opts.drop, images: opts.images });
    refuseDrops(view);
    const named = blockedDrops(view);
    if (named.length > 0) return runBlockedDrop(ctx, view, named);
    return opts.dryRun ? runDry(ctx, view) : runPlain(ctx, view);
  },
};
