'use strict';
const fs = require('node:fs');
const path = require('node:path');
const gitlib = require('./git');
const live = require('./live');
const paths = require('./paths');

const DOCS_ROOT = 'docs';
const GATE_DOCS = ['spec.md', 'design.md', 'plan.md', 'test-guide.md', 'decisions.md'];
const TIERS = ['S', 'M', 'L'];
const DEPTHS = ['standard', 'deep'];
const FACT_KEYS = { tier: 'tier', depth: 'depth', base: 'base', 'base branch': 'base', forge: 'forgeVersion', 'forge version': 'forgeVersion', ui: 'ui', milestones: 'milestones' };
const HASH = /sha256:[0-9a-f]{64}/;
const BUILD_GATE = /^(m[1-9][0-9]?|finish)$/;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function plain(text) {
  return String(text === undefined || text === null ? '' : text).replace(/[`*]/g, '').replace(/\s+/g, ' ').trim();
}

function out(top, args) {
  const r = gitlib.git(top, args);
  return r.code === 0 ? r.stdout.trim() : null;
}

function linesOf(text) {
  return String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

// #region verify.md

function cellsOf(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|')) return null;
  return trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
}

function isRule(cells) {
  return cells.every((cell) => /^:?-{2,}:?$/.test(cell));
}

/** The pairs of one hashes cell: "<key>=sha256:<hex>" parts, split by ";" or "<br>". A short or cut hash gives no pair. */
function hashesOf(cell) {
  const hashes = {};
  for (const part of String(cell).split(/<br\s*\/?>|;/i)) {
    const found = /^\s*`?(.+?)`?\s*(?:=|\s)\s*`?(sha256:[0-9a-f]{64})`?\s*$/.exec(part);
    if (found && HASH.test(found[2])) hashes[found[1].trim()] = found[2];
  }
  return hashes;
}

function factOf(key, value, facts) {
  const name = FACT_KEYS[plain(key).toLowerCase()];
  const text = plain(value);
  if (!name || text === '' || facts[name] !== null) return;
  if (name === 'tier') facts.tier = TIERS.includes(text.toUpperCase()) ? text.toUpperCase() : null;
  else if (name === 'depth') facts.depth = DEPTHS.includes(text.toLowerCase()) ? text.toLowerCase() : null;
  else if (name === 'ui') facts.ui = /^(yes|true)$/i.test(text) ? true : /^(no|false)$/i.test(text) ? false : null;
  else if (name === 'milestones') facts.milestones = /^\d+$/.test(text) ? Number(text) : null;
  else facts[name] = text;
}

/**
 * The run facts and the approvals of a verify.md text: { facts: { tier, depth, base, forgeVersion, ui, milestones }, approvals: [{ gate, hashes, date }] }.
 * <remarks>Missing parts are null. A gate that was approved more than once keeps its last row. The approvals may be table rows or lines "- <gate>: approved ...; <key>=<hash>".</remarks>
 */
function readVerify(text) {
  const facts = { tier: null, depth: null, base: null, forgeVersion: null, ui: null, milestones: null };
  const byGate = new Map();
  let section = '';
  let columns = null;
  for (const line of String(text || '').split(/\r?\n/)) {
    const head = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (head) {
      section = plain(head[1]).toLowerCase();
      columns = null;
      continue;
    }
    const cells = cellsOf(line);
    if (cells === null) {
      const pair = /^\s*[-*]?\s*`?([A-Za-z][A-Za-z0-9 -]{0,20}?)`?:\s*(.+)$/.exec(line);
      if (!pair) continue;
      if (!/^approvals/.test(section)) factOf(pair[1], pair[2], facts);
      else if (/^approved\b/i.test(pair[2].trim())) {
        const gate = plain(pair[1]).toLowerCase();
        const date = /\d{4}-\d{2}-\d{2}/.exec(pair[2]);
        byGate.delete(gate);
        byGate.set(gate, { gate, hashes: hashesOf(pair[2]), date: date ? date[0] : null });
      }
      continue;
    }
    if (isRule(cells)) continue;
    if (/^approvals/.test(section)) {
      if (columns === null) {
        const names = cells.map((cell) => plain(cell).toLowerCase());
        const at = (re, fallback) => (names.findIndex((name) => re.test(name)) === -1 ? fallback : names.findIndex((name) => re.test(name)));
        columns = { gate: at(/^gate/, 0), hashes: at(/hash/, 1), date: at(/date|approved|when/, 2) };
        if (names.some((name) => /^gate/.test(name))) continue;
      }
      const gate = plain(cells[columns.gate]).toLowerCase();
      if (gate === '') continue;
      byGate.delete(gate);
      byGate.set(gate, { gate, hashes: hashesOf(cells[columns.hashes] || ''), date: plain(cells[columns.date]) || null });
    } else if (cells.length >= 2) {
      factOf(cells[0], cells[1], facts);
    }
  }
  return { facts, approvals: Array.from(byGate.values()) };
}

// #endregion

// #region Candidates

/** Was the spec of a docs folder added on this branch: no other branch holds the commit that added it. */
function addedOnBranch(ctx, docsRel) {
  const top = ctx.repo.top;
  const added = out(top, ['log', '--diff-filter=A', '--format=%H', '-1', '--', `${docsRel}/spec.md`]);
  if (!added) return true;
  const own = new Set([ctx.branch, `remotes/origin/${ctx.branch}`, `origin/${ctx.branch}`]);
  const holders = linesOf(out(top, ['branch', '-a', '--contains', added, '--format=%(refname:short)']));
  return holders.every((name) => own.has(name) || /^\(.*\)$/.test(name) || /\/HEAD$/.test(name));
}

function cleanRoot(value) {
  if (typeof value !== 'string') return null;
  const root = value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (root === '' || root.startsWith('/') || /^[a-z]:/i.test(root) || root.split('/').includes('..') || /^\.git(\/|$)/i.test(root)) return null;
  return root;
}

/** The docs roots to search: the --docs value, "docs", and the root of a damaged record (its docsPath and extra.docsRoot). */
function rootsOf(ctx, docs) {
  const control = ctx && ctx.feature && ctx.feature.control ? ctx.feature.control : {};
  const extra = control.extra && typeof control.extra === 'object' ? control.extra : {};
  const docsPath = cleanRoot(control.docsPath);
  const list = [cleanRoot(docs), DOCS_ROOT, docsPath && docsPath.includes('/') ? path.posix.dirname(docsPath) : null, cleanRoot(extra.docsRoot)];
  return list.filter((root, i) => root !== null && list.indexOf(root) === i);
}

/** Folders that hold forge documents and could be adopted: [{ feature, docsRel, addedOnBranch }]. roots: the docs roots (default "docs"). */
function candidates(ctx, roots) {
  if (!ctx || !ctx.repo) throw fail('EREPO', 'not inside a git repository');
  const out = [];
  for (const rootRel of Array.isArray(roots) && roots.length > 0 ? roots : [DOCS_ROOT]) {
    const root = path.join(ctx.repo.top, ...rootRel.split('/'));
    let names = [];
    try {
      names = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
    } catch (err) {
      continue;
    }
    for (const name of names) {
      if (!paths.validFeatureName(name) || !fs.existsSync(path.join(root, name, 'spec.md'))) continue;
      out.push({ feature: name, docsRel: `${rootRel}/${name}`, addedOnBranch: addedOnBranch(ctx, `${rootRel}/${name}`) });
    }
  }
  return out;
}

/** The arguments of "propose adopt": { feature, base, tier, depth, docs }. Throws EUSAGE. */
function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv.map(String) : [];
  const found = { feature: null, base: null, tier: null, depth: null, docs: null };
  for (let i = 0; i < args.length; i += 1) {
    const flag = /^--(base|tier|depth|docs)(?:=(.*))?$/.exec(args[i]);
    if (flag) {
      const value = flag[2] !== undefined ? flag[2] : args[i += 1];
      if (value === undefined || value === '') throw fail('EUSAGE', `adopt: --${flag[1]} needs a value.`);
      if (flag[1] === 'docs' && cleanRoot(value) === null) throw fail('EUSAGE', 'adopt: --docs must be a folder inside the repository, for example specs.');
      found[flag[1]] = flag[1] === 'docs' ? cleanRoot(value) : value;
    } else if (!args[i].startsWith('-') && found.feature === null) {
      found.feature = args[i];
    } else {
      throw fail('EUSAGE', `adopt: unknown argument "${args[i]}". Use: forgectl propose adopt [<feature>] [--base <branch>] [--tier <S|M|L>] [--depth <standard|deep>] [--docs <dir>].`);
    }
  }
  return found;
}

function pick(list, wanted) {
  if (wanted) return { one: list.find((item) => item.feature === wanted) || null, many: [] };
  if (list.length <= 1) return { one: list[0] || null, many: [] };
  const own = list.filter((item) => item.addedOnBranch);
  return own.length === 1 ? { one: own[0], many: [] } : { one: null, many: own.length > 1 ? own : list };
}

// #endregion

// #region Plan

function existingDocs(ctx, docsRel) {
  return GATE_DOCS.filter((name) => fs.existsSync(path.join(ctx.repo.top, ...docsRel.split('/'), name))).map((name) => `${docsRel}/${name}`);
}

function matchOf(top, row, docGatesOk) {
  const keys = Object.keys(row.hashes);
  if (keys.length === 0) return false;
  if (BUILD_GATE.test(row.gate) && !docGatesOk) return false;
  return keys.every((key) => live.hashKey(top, key) === row.hashes[key]);
}

/** True when the record of this machine holds a green final run of the code as it is now. The record of another git folder does not count. */
function hasFinalEvidence(ctx) {
  const control = ctx.feature && ctx.feature.control;
  if (!control || !control.evidence || (control.damaged && control.damaged.code === 'moved')) return false;
  return require('./store').evidenceState(ctx, { final: true }) === 'fresh';
}

function dirtyUnder(top, docsRel) {
  const r = gitlib.git(top, ['status', '--porcelain=v1', '-z', '-uall', '--', docsRel]);
  return r.code === 0 ? r.stdout.split('\0').filter((part) => part.length > 3) : ['?'];
}

function isProtectedBranch(ctx, base) {
  try {
    return require('./gitrules').isProtected(ctx.branch, { base: base ? String(base).replace(/^(origin|upstream)\//, '') : undefined });
  } catch (err) {
    return /^(main|master|develop|dev|trunk)$/.test(ctx.branch) || /^(release|hotfix)\//.test(ctx.branch);
  }
}

/**
 * The facts of the damaged record of the feature on this branch: { here, tier, depth, base }. All empty for another feature.
 * <remarks>here is true when the registry row of this branch holds the feature. Then adopt may run on a protected branch: the feature was armed there with --stay.</remarks>
 */
function restoring(ctx, feature) {
  const none = { here: false, tier: null, depth: null, base: null };
  const found = ctx.feature;
  if (!found || found.name !== feature || !found.control || !found.control.damaged) return none;
  let here = false;
  try {
    const registry = require('./registry');
    const row = registry.row(registry.read(ctx.controlRoot), ctx.branch);
    here = Boolean(row) && row.feature === feature && row.kind !== 'child';
  } catch (err) {
    here = false;
  }
  const c = found.control;
  const base = c.base && typeof c.base === 'object' ? c.base.ref || c.base.sha : typeof c.base === 'string' ? c.base : null;
  return {
    here,
    tier: TIERS.includes(c.tier) ? c.tier : null,
    depth: DEPTHS.includes(c.depth) ? c.depth : null,
    base: typeof base === 'string' && base !== '' ? base : null,
  };
}

/**
 * The adopt plan of a branch without a record: { feature, docsRel, base, tier, depth, ui, milestones, approvals, docs, problems }.
 * <remarks>approvals[].match is true only when every stored hash equals the document now. Evidence is never part of the plan.
 * A milestone or finish approval also needs fresh final evidence in the record of this machine; else noEvidence is true and it does not match.</remarks>
 */
function plan(ctx, options) {
  if (!ctx || !ctx.repo) throw fail('EREPO', 'not inside a git repository');
  const o = options || {};
  const result = { feature: o.feature || null, docsRel: null, base: null, tier: null, depth: null, ui: null, milestones: null, approvals: [], docs: {}, problems: [] };
  const stop = (text) => {
    result.problems.push(text);
    return result;
  };
  if (ctx.feature && !ctx.feature.control.damaged) return stop(`adopt: this branch already has a forge feature (${ctx.feature.name}).`);
  if (!ctx.branch) return stop('adopt: this checkout has no branch. Switch to the feature branch first.');
  const roots = rootsOf(ctx, o.docs);
  const all = candidates(ctx, roots);
  if (all.length === 0) return stop(`adopt: no forge documents on this branch (looked for ${roots.map((root) => `${root}/*/spec.md`).join(', ')}). Another docs folder: forgectl propose adopt --docs <dir>.`);
  const chosen = pick(all, o.feature);
  if (chosen.many.length > 0) return stop(`adopt: more than one candidate: ${chosen.many.map((item) => item.feature).join(', ')}. Run forgectl propose adopt <feature>.`);
  if (!chosen.one) return stop(`adopt: no forge documents for "${o.feature}" on this branch (looked for ${roots.map((root) => `${root}/${o.feature}/spec.md`).join(', ')}).`);
  const top = ctx.repo.top;
  const docsRel = chosen.one.docsRel;
  result.feature = chosen.one.feature;
  result.docsRel = docsRel;

  let text = '';
  try {
    text = fs.readFileSync(path.join(top, ...docsRel.split('/'), 'verify.md'), 'utf8');
  } catch (err) {
    text = '';
  }
  const read = readVerify(text);
  const own = restoring(ctx, result.feature);
  const tier = o.tier ? String(o.tier).toUpperCase() : read.facts.tier || own.tier;
  const depth = o.depth ? String(o.depth).toLowerCase() : read.facts.depth || own.depth;
  const baseRef = o.base || read.facts.base || own.base;
  if (!own.here && isProtectedBranch(ctx, baseRef)) return stop(`adopt: ${ctx.branch} is a protected branch. Switch to the feature branch first.`);
  if (dirtyUnder(top, docsRel).length > 0) return stop(`adopt: ${docsRel}/ has uncommitted changes. Commit or discard them first.`);
  if (!TIERS.includes(tier) || !DEPTHS.includes(depth) || !baseRef) {
    return stop(`adopt: verify.md has no run facts. Ask the user, then run forgectl propose adopt ${result.feature} --base <branch> --tier <S|M|L> --depth <standard|deep>.`);
  }
  const sha = out(top, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`]);
  if (!sha) return stop(`adopt: the base ${baseRef} is not a branch or commit of this clone. Ask the user for the base branch.`);

  const docRows = read.approvals.filter((row) => !BUILD_GATE.test(row.gate));
  const docGatesOk = docRows.length > 0 && docRows.every((row) => matchOf(top, row, true));
  const proven = read.approvals.some((row) => BUILD_GATE.test(row.gate)) && hasFinalEvidence(ctx);
  const approvals = read.approvals.map((row) => {
    const noEvidence = BUILD_GATE.test(row.gate) && !proven;
    return { gate: row.gate, hashes: row.hashes, date: row.date, match: !noEvidence && matchOf(top, row, docGatesOk), noEvidence };
  });
  const docs = {};
  for (const rel of existingDocs(ctx, docsRel)) docs[rel] = live.hashKey(top, rel);
  for (const row of approvals) {
    for (const key of Object.keys(row.hashes)) {
      const now = live.hashKey(top, key);
      if (now !== null) docs[key] = now;
    }
  }
  const stages = approvals.map((row) => /^m(\d+)$/.exec(row.gate)).filter(Boolean).map((found) => Number(found[1]));
  return Object.assign(result, {
    base: { ref: baseRef, sha },
    tier,
    depth,
    ui: read.facts.ui !== null ? read.facts.ui : approvals.some((row) => row.gate === 'ui-kit' || row.gate === 'ui-flows'),
    milestones: read.facts.milestones !== null ? read.facts.milestones : stages.length > 0 ? Math.max(...stages) : null,
    approvals,
    docs,
  });
}

// #endregion

// #region Proposal file

function proposalFile(ctx, feature) {
  if (!paths.validFeatureName(feature)) throw fail('ENAME', `"${feature}" is not a legal feature name`);
  return path.join(ctx.controlRoot, 'adopt', feature, 'proposal.json');
}

/** Save what "propose adopt" showed: <control root>/adopt/<feature>/proposal.json. */
function writeProposal(ctx, adoptPlan) {
  const file = proposalFile(ctx, adoptPlan.feature);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const data = {
    v: 1, feature: adoptPlan.feature, branch: ctx.branch, docsRel: adoptPlan.docsRel, base: adoptPlan.base, tier: adoptPlan.tier, depth: adoptPlan.depth,
    ui: adoptPlan.ui, milestones: adoptPlan.milestones, approvals: adoptPlan.approvals, docs: adoptPlan.docs,
  };
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

function readProposal(ctx, feature) {
  try {
    const data = JSON.parse(fs.readFileSync(proposalFile(ctx, feature), 'utf8'));
    return data !== null && typeof data === 'object' && data.feature === feature ? data : null;
  } catch (err) {
    return null;
  }
}

function removeProposal(ctx, feature) {
  fs.rmSync(proposalFile(ctx, feature), { force: true });
}

// #endregion

module.exports = { candidates, readVerify, plan, parseArgs, writeProposal, readProposal, removeProposal, proposalFile, GATE_DOCS, DOCS_ROOT };
