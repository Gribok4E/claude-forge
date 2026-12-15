'use strict';
const fs = require('node:fs');
const path = require('node:path');
const paths = require('../lib/paths');
const registry = require('../lib/registry');
const ledger = require('../lib/ledger');
const live = require('../lib/live');
const protectedFeature = require('../lib/protected-feature');
const approved = require('../lib/approved');

const STALE_LOCK_MS = 30000;
const SYNC_FOLDERS = /(^|\/)(onedrive[^/]*|dropbox|google drive|googledrive|icloud drive|mobile documents|icloud~[^/]*)(\/|$)/i;
const ADOPT = 'the user types: /forge:approve adopt';
const CLEAN = 'forgectl clean';
const HASHER_KEY = /^([^#]+)#[a-z][a-z0-9-]*:/;

function list(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    return [];
  }
}

function writable(dir) {
  const probe = path.join(dir, `doctor.tmp-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(probe, '');
    fs.rmSync(probe, { force: true });
    return null;
  } catch (err) {
    return err.code || err.message;
  }
}

function leftovers(root, features, nowMs) {
  const found = [];
  const dirs = [[root, 'registry.lock'], ...features.map((name) => [path.join(root, name), 'lock'])];
  for (const [dir, lockName] of dirs) {
    for (const entry of list(dir)) {
      const rel = path.relative(root, path.join(dir, entry.name)).replace(/\\/g, '/');
      if (entry.isFile() && /\.tmp-/.test(entry.name)) found.push('temp file ' + rel);
      if (entry.isDirectory() && entry.name === lockName) {
        try {
          if (nowMs - fs.statSync(path.join(dir, entry.name)).mtimeMs > STALE_LOCK_MS) found.push('stale lock ' + rel);
        } catch (err) {
          continue;
        }
      }
    }
  }
  return found;
}

function lostLine(item) {
  const folder = path.join(item.root, item.feature);
  if (fs.existsSync(folder)) {
    return [
      `feature "${item.feature}": the feature folder is there, but its ledger is missing or empty, and the protected store holds it as armed on branch "${item.branch}". Code writes there stay locked`,
      ADOPT,
    ];
  }
  return [
    `feature "${item.feature}": the feature folder is missing, but the protected store holds it as armed on branch "${item.branch}". Code writes there stay locked`,
    `restore the folder ${folder} from a backup, or ${ADOPT}`,
  ];
}

function ledgerFindings(root, feature, out, lost) {
  const file = paths.featurePaths(root, feature).ledger;
  let read;
  try {
    read = ledger.read(file);
  } catch (err) {
    out.fail.push([`feature "${feature}": the ledger cannot be read (${err.code || err.message})`, ADOPT]);
    return;
  }
  if (read.missing || read.events.length === 0) {
    out.fail.push(lost.has(feature) ? lostLine(lost.get(feature)) : [`feature "${feature}": the ledger is missing or empty`, ADOPT]);
    return;
  }
  if (read.damage) out.fail.push([`feature "${feature}": the ledger is damaged at line ${read.damage.line} (${read.damage.why})`, ADOPT]);
}

function keyPath(key) {
  const special = HASHER_KEY.exec(key);
  if (special) return special[1];
  const at = key.lastIndexOf('#');
  return at === -1 ? key : key.slice(0, at);
}

/** The repo-relative file to read for an approved key: the file itself, or the first file of a folder copy; null for an empty folder. */
function fileOfKey(base, rel) {
  const clean = rel.replace(/\/+$/, '');
  const abs = path.join(base, ...clean.split('/'));
  let stat = null;
  try {
    stat = fs.statSync(abs);
  } catch (err) {
    return clean;
  }
  if (!stat.isDirectory()) return clean;
  const files = fs.readdirSync(abs, { recursive: true }).map((name) => String(name).split(path.sep).join('/'))
    .filter((name) => fs.statSync(path.join(abs, ...name.split('/'))).isFile()).sort();
  return files.length === 0 ? null : clean + '/' + files[0];
}

/** Warn when an approved copy of the current feature does not give its approved text through approved.text. */
function approvedCopyFindings(ctx, out) {
  const control = ctx.feature && ctx.feature.control;
  if (!control || !control.gates) return;
  for (const gate of Object.keys(control.gates).sort()) {
    const record = control.gates[gate] && control.gates[gate].approved;
    if (!record || !record.hashes) continue;
    let base;
    try {
      base = approved.dir(ctx, gate);
    } catch (err) {
      continue;
    }
    for (const key of Object.keys(record.hashes).sort()) {
      const rel = keyPath(key);
      const file = fileOfKey(base, rel);
      if (file !== null && approved.text(ctx, gate, file) !== null) continue;
      out.warn.push([
        `feature "${ctx.feature.name}": the approved copy of ${rel} (gate ${gate}) is missing or does not match the approval`,
        `forgectl propose ${gate}, then the user types: /forge:approve ${gate} [<id>]`,
      ]);
    }
  }
}

/** Feature folders on disk: a legal feature name that holds a ledger.jsonl or a control.json. */
function featureFolders(root) {
  return list(root)
    .filter((entry) => entry.isDirectory() && paths.validFeatureName(entry.name))
    .filter((entry) => ['ledger.jsonl', 'control.json'].some((name) => fs.existsSync(path.join(root, entry.name, name))))
    .map((entry) => entry.name);
}

function branchGone(repo, branch) {
  if (repo.head.branch === branch || repo.head.branch === '.invalid') return false;
  return live.refSha(repo, 'refs/heads/' + branch) === null;
}

function verdict(out, okLine) {
  for (const status of ['fail', 'warn']) {
    if (out[status].length > 0) {
      const more = out[status].length > 1 ? ` (and ${out[status].length - 1} more)` : '';
      return { status, line: out[status][0][0] + more, fix: out[status][0][1] };
    }
  }
  return { status: 'ok', line: okLine, fix: '' };
}

function run(ctx) {
  if (!ctx.repo) return { status: 'ok', line: 'not in a git repository: no control folder here', fix: '' };
  const root = ctx.controlRoot;
  const out = { fail: [], warn: [] };
  const exists = fs.existsSync(root);
  const denied = writable(exists ? root : ctx.repo.commonDir);
  if (denied) return { status: 'fail', line: `the control folder is not writable: ${root} (${denied})`, fix: `check the rights of ${exists ? root : ctx.repo.commonDir}` };
  if (SYNC_FOLDERS.test(ctx.repo.top.replace(/\\/g, '/'))) {
    out.warn.push(['the repository is in a synced folder: lock folders are not safe there', 'move the repository out of the synced folder']);
  }
  if (!exists) return verdict(out, 'no control folder yet: no forge command ran in this repository');
  let reg;
  try {
    reg = registry.read(root);
  } catch (err) {
    return { status: 'fail', line: `registry.json is damaged: ${err.message}`, fix: `forgectl doctor --repair. The broken file is ${path.join(root, 'registry.json')}` };
  }
  const branches = Object.keys(reg.branches).sort();
  const features = [...new Set(branches.map((branch) => reg.branches[branch].feature))].sort();
  const lost = new Map(protectedFeature.lost(root).map((item) => [item.feature, Object.assign({ root }, item)]));
  const onDisk = featureFolders(root).filter((name) => !features.includes(name)).sort();
  for (const feature of features.concat(onDisk)) ledgerFindings(root, feature, out, lost);
  for (const item of lost.values()) if (!features.includes(item.feature) && !onDisk.includes(item.feature)) out.fail.push(lostLine(item));
  for (const text of leftovers(root, features, Date.now())) out.warn.push([text, CLEAN]);
  approvedCopyFindings(ctx, out);
  for (const branch of branches) {
    if (branchGone(ctx.repo, branch)) {
      out.warn.push([
        `feature "${reg.branches[branch].feature}": its branch "${branch}" no longer exists`,
        'if the branch was renamed, the user types /forge:start on the new branch; else forgectl clean',
      ]);
    }
  }
  return verdict(out, `writable, ${features.length} feature record${features.length === 1 ? '' : 's'}, every ledger reads without damage`);
}

module.exports = { name: 'control-folder', quick: true, run };
