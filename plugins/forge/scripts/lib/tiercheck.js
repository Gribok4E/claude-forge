'use strict';
const fs = require('node:fs');
const path = require('node:path');
const diff = require('./diff');
const git = require('./git');
const plandoc = require('./plandoc');
const specdoc = require('./specdoc');

const MAX_AC_SMALL = 12;
const RANK = { S: 0, M: 1, L: 2 };
const RULE_KEYS = ['manifest', 'migration', 'contract'];
const NOT_A_COMPONENT = /^(tests?|specs?|docs?|e2e|\.github)$/i;
const LOWER = 'A lower tier is not possible in a running feature. Approve the open gates, or pause and start again.';
const TIER_L = 'tier L for a running feature is later than 1.0. Split the plan: see forgectl guide plan, step 9.';

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function needFeature(ctx) {
  if (!ctx || !ctx.feature || !ctx.repo || !ctx.feature.docsAbs) throw fail('ENOFEATURE', 'no forge feature on this branch');
  return ctx.feature;
}

function readOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'EISDIR') return null;
    throw err;
  }
}

function tierRules(ctx) {
  try {
    return require('./catalogue').load(ctx.pluginRoot).tierRules || {};
  } catch (err) {
    return {};
  }
}

function samplePath(glob) {
  return String(glob).replace(/\\/g, '/').replace(/\*\*/g, 'x').replace(/[*?]/g, 'x').replace(/\{([^,}]*)[^}]*\}/g, '$1');
}

/** Files that differ from the base commit, with new files. The documents of the feature are left out. */
function changedFiles(ctx) {
  const control = ctx.feature.control;
  const top = ctx.repo.top;
  const base = control.base && control.base.sha;
  const out = new Set();
  const tracked = base ? git.git(top, ['diff', '--name-only', base]) : { code: 1, stdout: '' };
  const fresh = git.git(top, ['ls-files', '--others', '--exclude-standard']);
  for (const result of [tracked, fresh]) {
    if (result.code === 0) result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).forEach((line) => out.add(line));
  }
  const docs = ctx.feature.docsRel + '/';
  return [...out].filter((file) => !file.startsWith(docs) && file !== control.domainPath).sort();
}

function componentOf(glob) {
  const parts = String(glob).replace(/\\/g, '/').replace(/^\.\//, '').split('/').filter((part) => part !== '' && !/[*?{]/.test(part));
  if (parts.length === 0 || NOT_A_COMPONENT.test(parts[0])) return null;
  const at = /^(src|source|apps|packages|services|libs?)$/i.test(parts[0]) ? 1 : 0;
  if (parts.length <= at) return null;
  const dir = parts.length - 1 > at || !/\.[A-Za-z0-9]+$/.test(parts[at]);
  return dir && !/tests?$/i.test(parts[at]) ? parts.slice(0, at + 1).join('/') : null;
}

function ruleReasons(rules, globs, files, add) {
  for (const key of RULE_KEYS) {
    if (!Array.isArray(rules[key]) || rules[key].length === 0) continue;
    const matches = diff.anyGlob(rules[key]);
    const glob = globs.find((item) => matches(samplePath(item)));
    const file = files.find((item) => matches(item));
    if (glob) add(key, `the plan part names ${glob} (${key} file)`);
    else if (file) add(key, `${file} changed (${key} file)`);
  }
}

function smallReasons(ctx, options) {
  const feature = ctx.feature;
  const reasons = [];
  const add = (rule, evidence) => reasons.push({ rule, evidence });
  const docs = specdoc.loadDocs(ctx);
  const text = readOrNull(path.join(feature.docsAbs, 'spec.md')) || '';
  const globs = plandoc.parseTasks(text).flatMap((task) => task.files);
  const files = Array.isArray(options.changedFiles) ? options.changedFiles : changedFiles(ctx);
  ruleReasons(options.rules || tierRules(ctx), globs, files, add);
  const tags = new Map(docs.domain.rules.map((rule) => [rule.id, rule.tags]));
  for (const change of docs.spec.changes) {
    if (change.id && (tags.get(change.id) || []).includes('permissions')) add('permissions', `${change.id} has the tag permissions`);
  }
  const acs = docs.spec.reqs.filter((req) => !req.withdrawn).flatMap((req) => req.acs.filter((ac) => !ac.withdrawn)).length;
  if (acs > MAX_AC_SMALL) add('size', `${acs} acceptance criteria (at most ${MAX_AC_SMALL})`);
  const components = [...new Set(globs.map(componentOf).filter(Boolean))];
  if (components.length > 1) add('components', `the plan part names ${components.length} component folders (${components.join(', ')})`);
  return reasons;
}

function mediumReasons(ctx) {
  const text = readOrNull(path.join(ctx.feature.docsAbs, 'plan.md'));
  if (text === null) return [];
  const items = specdoc.loadDocs(ctx).decisions.items;
  const isAnswered = (id) => items.some((item) => item.id === id && item.state === 'decided' && item.f.picked !== 'default');
  const problem = plandoc.sizeProblem(text, isAnswered);
  return problem ? [{ rule: 'size', evidence: problem }] : [];
}

/**
 * Check the tier again: { tier, ok, reasons: [{ rule, evidence }], suggest: 'M'|'split'|null, message }.
 * options: { changedFiles, rules } replace the files read from git and the catalogue rules.
 */
function recheck(ctx, options) {
  const feature = needFeature(ctx);
  const tier = feature.control.tier;
  const reasons = tier === 'S' ? smallReasons(ctx, options || {}) : mediumReasons(ctx);
  const ok = reasons.length === 0;
  const list = reasons.map((item) => item.evidence).join('; ');
  let message = `tier ${tier} is right`;
  if (!ok && tier === 'S') message = `Tier S does not fit: ${list}. Ask the user, then run forgectl change tier M.`;
  else if (!ok) message = `Tier ${tier} is too big: ${list}`;
  return { tier, ok, reasons, suggest: ok ? null : (tier === 'S' ? 'M' : 'split'), message };
}

/** Raise the tier of the running feature. Only S to M: { ok, msg }. The gates design and plan are then required, so code locks by itself. */
function move(ctx, to) {
  const feature = needFeature(ctx);
  const from = feature.control.tier;
  const target = String(to || '').toUpperCase();
  if (!(target in RANK)) return { ok: false, msg: `Unknown tier "${to}". Use: forgectl change tier M.` };
  if (target === from) return { ok: false, msg: `The feature is tier ${from} already.` };
  if (RANK[target] < RANK[from]) return { ok: false, msg: LOWER };
  if (target === 'L') return { ok: false, msg: TIER_L };
  const reasons = recheck(ctx).reasons.map((item) => item.evidence);
  ctx.append('feature.raised', { tier: target, from, reasons });
  ctx.append('feature.updated', { extra: { movedFrom: from } });
  if (typeof ctx.reload === 'function') ctx.reload();
  return { ok: true, msg: `Tier ${target} now (from ${from}). The gates design and plan are required and not approved: code is locked. Next: forgectl guide design.` };
}

module.exports = { recheck, move, changedFiles, componentOf, MAX_AC_SMALL };
