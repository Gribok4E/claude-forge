'use strict';
const fs = require('node:fs');
const path = require('node:path');
const sandbox = require('../lib/protected-sandbox');
const protectedStore = require('../lib/protected');
const registry = require('../lib/registry');
const ledger = require('../lib/ledger');
const paths = require('../lib/paths');

const RE_APPROVE = 'forge ignores it. The user approves the gate again: forgectl propose <gate>, then /forge:approve <gate> [<id>]';

/** Typed-only ledger events without a seal in the protected store: ['feature "f": ledger event 4 (gate.approved)']. */
function forgeries(controlRoot) {
  let reg;
  try {
    reg = registry.read(controlRoot);
  } catch (err) {
    return [];
  }
  const features = [...new Set(Object.values(reg.branches).map((row) => row.feature))].sort();
  const found = [];
  for (const feature of features) {
    const featurePaths = paths.featurePaths(controlRoot, feature);
    let read;
    try {
      read = ledger.read(featurePaths.ledger);
    } catch (err) {
      continue;
    }
    for (const item of protectedStore.unsealed(featurePaths.dir, read)) found.push(`feature "${feature}": ledger event ${item.seq} (${item.type})`);
  }
  const pf = require('../lib/protected-feature');
  for (const row of pf.latest(controlRoot).values()) {
    if (row.state !== 'armed' || !row.identity) continue;
    let c = null;
    try {
      c = require('../lib/control').load(path.join(controlRoot, row.feature), { fresh: true });
    } catch (err) {
      c = null;
    }
    const field = !c || c.branch !== row.branch ? 'branch' : pf.disagrees(controlRoot, row.feature, c);
    if (field && fs.existsSync(path.join(controlRoot, row.feature, 'ledger.jsonl'))) found.push(`feature "${row.feature}": the ledger ${field} differs from the protected record`);
  }
  return found;
}

function where(facts) {
  const local = facts.top ? path.join(facts.top, '.claude', 'settings.local.json') : null;
  const user = path.join(facts.configDir, 'settings.json');
  return local ? `${local} (this project) or ${user} (every project)` : `${user} (every project)`;
}

/**
 * The settings block to print: the block of protected-sandbox, plus the git worktrees folder of the repo in allowWrite.
 * <remarks>The worktrees folder is added only when no protected folder lies inside it, so denyWrite still covers every approval.</remarks>
 */
function fixBlock(facts) {
  const text = sandbox.block(facts.folders, facts.personal);
  const dir = facts.worktrees;
  if (!dir || facts.folders.some((folder) => paths.isInside(folder, dir))) return text;
  const data = JSON.parse(text);
  const fsBox = data.sandbox.filesystem;
  data.sandbox.filesystem = { allowWrite: (fsBox.allowWrite || []).concat(dir), denyWrite: fsBox.denyWrite };
  return JSON.stringify(data, null, 2);
}

/** True when the settings let Bash write the git worktrees folder, or when there is no such folder to check. */
function worktreesWritable(facts) {
  const dir = facts.worktrees;
  if (!dir || !facts.merged || facts.merged.enabled !== true) return true;
  if (facts.merged.denyWrite.some((entry) => paths.isInside(dir, entry))) return false;
  return facts.merged.allowWrite.some((entry) => paths.isInside(dir, entry));
}

/** Pure verdict. facts: the result of protected-sandbox state() plus { forged: [text], worktrees: the git worktrees folder or null }. */
function judge(facts) {
  const forged = facts.forged || [];
  if (facts.platform !== 'win32' && facts.problems.length > 0) {
    const more = facts.problems.length > 1 ? ` (and ${facts.problems.length - 1} more)` : '';
    return {
      status: 'fail',
      line: `sandbox: ${facts.problems[0]}${more}. A Bash call of the model can forge an approval`,
      fix: `add this block to ${where(facts)}, merged with what the file holds, then start a new session. Forge never writes a settings file. ${fixBlock(facts)}`,
    };
  }
  if (facts.platform !== 'win32' && facts.personalWritable === false) {
    return {
      status: 'fail',
      line: `sandbox: Bash cannot write the personal folder ${facts.personal}. Forge cannot save the typed text or the doctor result in a session`,
      fix: `add this block to ${where(facts)}, merged with what the file holds, then start a new session. Forge never writes a settings file. ${fixBlock(facts)}`,
    };
  }
  if (forged.length > 0) {
    const more = forged.length > 1 ? ` (and ${forged.length - 1} more)` : '';
    return { status: 'warn', line: `${forged[0]}${more} has no seal in the protected store: a forged line or a line of an older forge`, fix: RE_APPROVE };
  }
  if (facts.platform === 'win32') {
    return {
      status: 'warn',
      line: 'sandbox: not available on Windows. Approvals are not protected against a model',
      fix: 'nothing to set. Status and every gate proposal print the line "Weakened: sandbox off"',
    };
  }
  if (!worktreesWritable(facts)) {
    return {
      status: 'warn',
      line: `sandbox: Bash cannot write ${facts.worktrees}. forgectl clean cannot remove git worktrees or their branches`,
      fix: `add this block to ${where(facts)}, merged with what the file holds, then start a new session. Forge never writes a settings file. ${fixBlock(facts)}`,
    };
  }
  if (facts.merged.broken.length > 0) {
    return { status: 'warn', line: `sandbox: cannot read ${facts.merged.broken.join(', ')}`, fix: 'fix the JSON of that file, then run /forge:doctor again' };
  }
  return { status: 'ok', line: `sandbox on: Bash cannot write the approvals of forge (${facts.folders.length} folders denied)`, fix: '' };
}

function run(ctx) {
  const facts = sandbox.state({ env: ctx.env || process.env, repo: ctx.repo, personal: ctx.personal });
  facts.forged = ctx.repo && ctx.controlRoot ? forgeries(ctx.controlRoot) : [];
  facts.worktrees = ctx.repo && ctx.repo.commonDir ? path.join(ctx.repo.commonDir, 'worktrees') : null;
  return judge(facts);
}

module.exports = { name: 'sandbox', run, judge, forgeries, fixBlock };
