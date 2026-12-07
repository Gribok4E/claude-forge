'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const gitLib = require('../lib/git');
const hash = require('../lib/hash');
const paths = require('../lib/paths');
const repocheck = require('../lib/repocheck');
const store = require('../lib/store');
const tierLib = require('../lib/tier');

const SHAPE_EXAMPLE = 'features=1,req=1,areas=1,data=none,contract=none,component=no,ui=none,routes=no,files=2,lines=20';
const SHAPE_HINT = `<shape>: ${SHAPE_EXAMPLE} (optional: routes, tags=money+state, files, lines)`;
const USAGES = {
  check: 'forgectl intake check [--ticket <KEY>] [--title "<title>"] [--shape <shape>] [--docs <dir>] [--base <branch>]',
  arm: 'forgectl intake arm --slug <slug> --title "<title>" --tier S|M|L --depth standard|deep --shape <shape> [--branch <name> | --stay] [--base <branch>] '
    + '[--docs <dir>] [--ticket <KEY>] [--tracker jira|github|other|none] [--first-commit] [--user-chose] [--item F-nn]',
  set: 'forgectl intake set [--ticket <KEY>] [--tracker jira|github|other|none] [--depth standard|deep] [--product-kind service|cli|library] '
    + '[--source-add <id>] [--source-remove <id>]',
  retier: 'forgectl intake retier --shape <shape> [--tier S|M|L]',
  confirm: 'forgectl intake confirm',
};
const FLAGS = {
  check: { value: ['ticket', 'title', 'shape', 'docs', 'base'], bool: [], many: [] },
  arm: {
    value: ['slug', 'title', 'tier', 'depth', 'shape', 'branch', 'base', 'docs', 'ticket', 'tracker', 'item', 'session'],
    bool: ['stay', 'first-commit', 'user-chose'], many: [],
  },
  set: { value: ['ticket', 'tracker', 'depth', 'product-kind'], bool: [], many: ['source-add', 'source-remove'] },
  retier: { value: ['shape', 'tier'], bool: [], many: [] },
  confirm: { value: [], bool: [], many: [] },
};
const TITLE = /^[\p{L}\p{N} ._-]{3,60}$/u;
const SLUG = /^[a-z0-9][a-z0-9-]{2,39}$/;
const DATE_HEAD = /^\d{8}(-|$)/;
const TICKET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const JIRA = /^[A-Z][A-Z0-9]+-\d+$/;
const DOCS = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
const ITEM = /^F-\d{2,}$/;
const SESSION = /^[A-Za-z0-9._-]{1,128}$/;
const SOURCE = /^(domain|code|ticket|pages|external:[a-z0-9-]{2,30})$/;
const TRACKERS = ['jira', 'github', 'other', 'none'];
const DEPTHS = ['standard', 'deep'];
const PRODUCT_KINDS = ['service', 'cli', 'library'];
const ITEM_BRANCH = 'feature/';
const DOCTOR_MS = 12 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const FIRST_COMMIT = 'chore: start repository';
const MAX_IDEA = 600;
const MAX_PATHS_CHARS = 2600;
const MAX_DATA_CHARS = 3400;
const HASH_CHARS = 76;
const DOCS_ASK = {
  sparse: 'is outside the sparse checkout',
  'sparse-unknown': 'may be outside the sparse checkout',
  'docs-site': 'is published as a docs site',
  'md-lint': 'is checked by a markdown lint',
};
const DOCS_NOTE = {
  sparse: 'outside the sparse checkout',
  'sparse-unknown': 'the sparse checkout could not be read',
  'docs-site': 'a docs site',
  'md-lint': 'a markdown lint',
};

const deps = { program: undefined, slots: undefined };

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function usage(sub, why) {
  return refusal(2, `intake ${sub}: ${why ? why + '. ' : ''}usage: ${USAGES[sub]}`);
}

function count(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function row(key, text) {
  return key.padEnd(12) + text;
}

function short(sha) {
  return String(sha).slice(0, 7);
}

// #region Arguments

/** The flags of a sub-command: { name: value | true | [values] }. Throws the usage refusal for an unknown, doubled or empty flag. */
function parseFlags(sub, argv) {
  const spec = FLAGS[sub];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    const name = arg.startsWith('--') ? arg.slice(2) : null;
    if (name !== null && spec.bool.includes(name)) {
      if (flags[name]) throw usage(sub, `--${name} is given twice`);
      flags[name] = true;
      continue;
    }
    const many = name !== null && spec.many.includes(name);
    if (name === null || !(many || spec.value.includes(name))) throw usage(sub, `unknown argument "${arg.slice(0, 40)}"`);
    const value = i + 1 < argv.length ? String(argv[i + 1]) : '';
    if (value === '' || value.startsWith('--')) throw usage(sub, `--${name} needs a value`);
    if (!many && flags[name] !== undefined) throw usage(sub, `--${name} is given twice`);
    if (many) flags[name] = (flags[name] || []).concat(value);
    else flags[name] = value;
    i += 1;
  }
  return flags;
}

function checkCommon(sub, flags) {
  if (flags.title !== undefined && !TITLE.test(flags.title)) {
    throw usage(sub, '--title must match letters, digits, space, dot, "_" and "-" (3 to 60 characters). Free text does not go on the command line');
  }
  if (flags.ticket !== undefined && !TICKET.test(flags.ticket)) throw usage(sub, '--ticket must be a ticket key, for example FIN-1234');
  if (flags.docs !== undefined && (!DOCS.test(flags.docs) || flags.docs.split('/').includes('..') || /^\.git(\/|$)/i.test(flags.docs))) {
    throw usage(sub, '--docs must be a folder path inside the repository, for example specs');
  }
  if (flags.base !== undefined && !BRANCH.test(flags.base)) throw usage(sub, '--base must be a branch name');
  if (flags.tracker !== undefined && !TRACKERS.includes(flags.tracker)) throw usage(sub, `--tracker must be one of: ${TRACKERS.join(', ')}`);
  if (flags.depth !== undefined && !DEPTHS.includes(flags.depth)) throw usage(sub, `--depth must be one of: ${DEPTHS.join(', ')}`);
  if (flags.tier !== undefined && !tierLib.TIERS.includes(flags.tier)) throw usage(sub, `--tier must be one of: ${tierLib.TIERS.join(', ')}`);
  if (flags['product-kind'] !== undefined && !PRODUCT_KINDS.includes(flags['product-kind'])) throw usage(sub, `--product-kind must be one of: ${PRODUCT_KINDS.join(', ')}`);
}

/** The parsed shape, or null after the error lines were printed. */
function shapeOf(ctx, sub, text) {
  const shape = tierLib.parseShape(text);
  if (!shape.error) return shape;
  ctx.out.line(`intake ${sub}: bad --shape`);
  ctx.out.lines(shape.error);
  ctx.out.line(SHAPE_HINT);
  return null;
}

// #endregion

// #region Repo facts

function needFeature(ctx) {
  if (!ctx.repo) throw refusal(3, 'forgectl: not inside a git repository');
  if (!ctx.feature) {
    throw refusal(3, `forgectl: no forge feature on branch "${ctx.branch || '(detached)'}". The user starts one with /forge:start <idea>`);
  }
  if (ctx.feature.control.state === 'paused') {
    throw refusal(3, `forgectl: feature "${ctx.feature.name}" is paused. The user resumes it with /forge:start`);
  }
  return ctx.feature.control;
}

function phaseOf(ctx) {
  try {
    return ctx.state().phase || ctx.feature.control.state;
  } catch (err) {
    return 'unknown';
  }
}

function lastDoctor(ctx) {
  let run = null;
  try {
    run = require('../lib/doctor').cached(ctx);
  } catch (err) {
    return null;
  }
  if (!run || run.forge !== ctx.version || (run.repo || null) !== paths.repoHash(ctx.repo)) return null;
  const age = ctx.now().getTime() - new Date(run.t).getTime();
  return Number.isFinite(age) && age >= 0 && age < DOCTOR_MS ? run : null;
}

/** The doctor line from the saved run: { text, warn }. Throws the refusal for a failed check. */
function doctorFact(ctx) {
  const run = lastDoctor(ctx);
  if (!run) return { text: 'WARN: not run in the last 12 hours. The user can type /forge:doctor', warn: true };
  const failed = run.results.find((item) => item && item.status === 'fail');
  if (failed) {
    const clean = (text) => String(text || '').replace(/\s+/g, ' ').trim().replace(/[.]+$/, '');
    throw refusal(1, `Doctor failed: ${failed.name}: ${clean(failed.line)}. Fix: ${clean(failed.fix) || 'see /forge:doctor'}. Run /forge:doctor.`);
  }
  const warns = run.results.filter((item) => item && item.status === 'warn').length;
  return { text: `ok (cached${warns > 0 ? ', ' + count(warns, 'warning') : ''})`, warn: false };
}

function refExists(top, ref) {
  return gitLib.git(top, ['show-ref', '--verify', '--quiet', ref]).code === 0;
}

/** The base of the feature: { ref, sha } or null when no default branch is known. sha is null on an unborn branch. */
function baseOf(info, wanted) {
  if (wanted === undefined || wanted === (info.base && info.base.branch)) return info.base ? { ref: info.base.branch, sha: info.base.sha } : null;
  if (wanted === info.branch) return { ref: wanted, sha: info.headSha };
  const ref = ['refs/remotes/origin/' + wanted, 'refs/heads/' + wanted].find((name) => refExists(info.top, name));
  const sha = ref && info.headSha ? gitLib.mergeBase(info.top, 'HEAD', ref) : null;
  if (!sha) throw refusal(1, `Base branch ${wanted} was not found. Pass --base <branch> with an existing branch.`);
  return { ref: wanted, sha };
}

function docsFact(info, flags, fallback) {
  const root = (flags.docs || fallback || 'docs').replace(/\/+$/, '');
  const findings = repocheck.checkDocsPath(info.top, root).findings;
  const chosen = flags.docs !== undefined;
  const first = findings[0];
  return {
    root,
    findings,
    chosen,
    ask: first && !chosen
      ? `${root}/ ${DOCS_ASK[first.kind] || first.kind} (${first.evidence}). Ask the user for another folder and pass --docs <dir> (suggested: ${root === 'specs' ? 'forge-docs' : 'specs'}).`
      : null,
  };
}

/**
 * The program that a roadmap item starts in: { name, docsRoot, domainPath, stackedOn }, or null.
 * @remarks On the branch of a feature of the program the start is stacked: stackedOn holds that branch and its tip.
 */
function programFact(ctx, info) {
  const own = ctx.feature ? ctx.feature.control : null;
  if (!own) return null;
  const fact = (name, stackedOn) => ({ name, docsRoot: own.extra && own.extra.docsRoot ? own.extra.docsRoot : null, domainPath: own.domainPath, stackedOn });
  if (own.kind === 'program') return fact(ctx.feature.name, null);
  if (own.kind !== 'feature' || typeof own.program !== 'string' || own.program === '') return null;
  return fact(own.program, { branch: info.branch, tip: info.headSha });
}

function loadSlots() {
  if (deps.slots !== undefined) return deps.slots;
  try {
    return require('../lib/slots');
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') return null;
    throw err;
  }
}

function programRecord(ctx, name) {
  if (!paths.validFeatureName(name)) return null;
  const featurePaths = paths.featurePaths(ctx.controlRoot, name);
  let control = null;
  try {
    control = require('../lib/control').loadInfo(featurePaths.dir).control;
  } catch (err) {
    control = null;
  }
  if (!control || control.kind !== 'program' || control.damaged) return null;
  const docsRel = typeof control.docsPath === 'string' ? control.docsPath : null;
  return { name, dir: featurePaths.dir, docsRel, docsAbs: docsRel === null ? null : path.join(ctx.repo.top, ...docsRel.split('/')), paths: featurePaths, control, refolded: false };
}

/**
 * The program of a feature checkout that "forgectl wt add" made for this roadmap item, in the form of programFact plus { slot, record }, or null.
 * @remarks The branch of such a checkout has no forge record. The row of slots.json names the item and the program.
 */
function slotRow(ctx, info) {
  if (ctx.feature || !ctx.controlRoot) return null;
  const lib = loadSlots();
  const row = lib && typeof lib.rowOf === 'function' ? lib.rowOf(ctx.controlRoot, info.top) : null;
  return row && typeof row.program === 'string' && row.program !== '' ? row : null;
}

function slotFact(ctx, info, flags) {
  const itemId = flags.item;
  const row = slotRow(ctx, info);
  if (!row) return null;
  if (row.item !== itemId) throw refusal(1, `This checkout was made for the roadmap item ${row.item || '(none)'}, not for ${itemId}. Pass --item ${row.item || '<its item>'}, or start ${itemId} in its own checkout.`);
  if (row.branch && row.branch !== info.branch) throw refusal(1, `This checkout was made for the branch ${row.branch}, but it is on ${info.branch}. Switch back to ${row.branch} first.`);
  const record = programRecord(ctx, row.program);
  if (!record) return null;
  if (flags.branch !== undefined) throw refusal(1, `This checkout already has the branch of ${itemId} (${info.branch}): do not pass --branch.`);
  const extra = record.control.extra || {};
  return { name: row.program, docsRoot: extra.docsRoot || null, domainPath: record.control.domainPath, stackedOn: null, slot: row.slot };
}

/**
 * The only program of this repository, for an item start on a branch with no forge record (branch model host: the default branch). Null when there is no program.
 * @remarks Throws when the repository has more than one program: the branch does not say which one is meant.
 */
function hostFact(ctx) {
  if (ctx.feature || !ctx.controlRoot) return null;
  const lib = loadProgram();
  if (!lib || typeof lib.programNames !== 'function') return null;
  const names = lib.programNames(ctx);
  if (!Array.isArray(names) || names.length === 0) return null;
  if (names.length > 1) {
    throw refusal(1, `This repository has ${names.length} programs (${names.join(', ')}) and this branch belongs to none of them. Start the item on the branch of its program, or in a checkout that forgectl wt add made for it.`);
  }
  const record = programRecord(ctx, names[0]);
  if (!record) return null;
  const extra = record.control.extra || {};
  return { name: names[0], docsRoot: extra.docsRoot || null, domainPath: record.control.domainPath, stackedOn: null, host: true };
}

/** The quick record of this branch, or null. A feature start replaces it. */
function quickOf(ctx) {
  return ctx.feature && ctx.feature.control.kind === 'quick' ? ctx.feature.name : null;
}

/** Everything check and arm must know before they act. Throws the refusals of the repo, the branch and the doctor. */
function gather(ctx, flags, options) {
  const info = repocheck.inspectRepo(ctx.cwd);
  if (info.refusal) throw refusal(1, info.refusal.message);
  if (ctx.lookup && ctx.lookup.error) throw refusal(1, 'The forge record of this repository is damaged. The user types /forge:doctor.');
  const program = options && options.item ? programFact(ctx, info) || slotFact(ctx, info, flags) || (slotRow(ctx, info) ? null : hostFact(ctx)) : null;
  if (options && options.item && !program) {
    throw refusal(1, 'intake arm --item works on the branch of a program (tier L), in a checkout that forgectl wt add made for the item or, for a stacked start, on the branch of a feature of that program. A branch with no forge record works only when the repository has exactly one program. This branch has none of them.');
  }
  const quick = quickOf(ctx);
  if (ctx.lookup && ctx.lookup.feature && !program && !quick) {
    throw refusal(1, `Branch ${ctx.branch} already has the feature ${ctx.lookup.feature} (${phaseOf(ctx)}). Type /forge:start to resume it, or switch branch.`);
  }
  const doctor = doctorFact(ctx);
  const base = baseOf(info, flags.base);
  const slot = options && options.item ? null : slotRow(ctx, info);
  return { info, doctor, base, program, quick, slot, docs: docsFact(info, flags, program ? program.docsRoot : null) };
}

// #endregion

// #region check

function fetchText(info, now) {
  if (!info.hasRemote) return { text: ', no remote', warn: false };
  if (!info.lastFetchAt) return { text: '', warn: false };
  const days = Math.floor((now.getTime() - info.lastFetchAt.getTime()) / DAY_MS);
  if (days < 1) return { text: ', last fetch today', warn: false };
  return { text: `, last fetch ${count(days, 'day')} ago  WARN: ask the user to pull first`, warn: true };
}

function ticketHead(ticket) {
  return String(ticket || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function docsLine(docs) {
  if (docs.findings.length === 0) return row('docs', `${docs.root}/ ok (not sparse, no docs site, no markdown lint in CI)`);
  const notes = docs.findings.map((item) => `${DOCS_NOTE[item.kind] || item.kind}: ${item.evidence}`).join('; ');
  return row('docs', docs.chosen ? `${docs.root}/ chosen by the user (note: ${notes})` : `${docs.root}/ needs a decision (${notes})`);
}

function tierLines(rule) {
  const lines = [row('tier', `${rule.tier} standard  <- ${rule.why.join('; ')} (provisional)`)];
  if (rule.depth === 'deep') lines.push(row('depth', `deep is recommended (${rule.depthWhy.join('; ')}). Ask the user; without an answer use standard.`));
  if (rule.split) lines.push(row('hint', 'two features: one forge run per feature is smaller. Ask the user.'));
  if (rule.quickHint) lines.push(row('hint', 'this looks like a quick change: the user can type /forge:quick <text> instead'));
  return lines;
}

function runCheck(ctx, argv) {
  const flags = parseFlags('check', argv);
  checkCommon('check', flags);
  const shape = flags.shape === undefined ? null : shapeOf(ctx, 'check', flags.shape);
  if (flags.shape !== undefined && !shape) return 2;
  const { info, doctor, base, docs, quick, slot } = gather(ctx, flags);
  const item = slot && typeof slot.item === 'string' && ITEM.test(slot.item) ? slot.item : null;
  const asks = [];
  let warnings = doctor.warn ? 1 : 0;
  if (info.unborn) asks.push('ASK: Unborn branch (no commit yet). Ask the user, then pass --first-commit to intake arm.');
  if (docs.ask) asks.push('ASK: ' + docs.ask);
  if (!base) asks.push('ASK: No default branch found. Ask the user for the base branch and pass --base <branch>.');
  const fetch = fetchText(info, ctx.now());
  if (fetch.warn) warnings += 1;
  const slug = flags.title
    ? repocheck.makeSlug({ title: flags.title, ticket: flags.ticket, date: ctx.now() })
    : `${ticketHead(flags.ticket) || repocheck.makeSlug({ date: ctx.now() })}-<words of the title>`;
  const branch = repocheck.proposeBranch(info.top, slug);
  if (branch.exists) warnings += 1;
  const rule = shape ? tierLib.proposeTier(shape, info.repoKind) : null;
  const body = [
    row('repo', `${info.repoKind}, top ${info.top}, branch ${info.branch}${info.onDefault ? ' (default)' : ''}, ${info.unborn ? 'no commit yet' : 'HEAD ' + short(info.headSha)}`),
    row('base', base ? `${base.ref}${base.sha ? ' at ' + short(base.sha) : ' (no commit yet)'}${fetch.text}` : 'not found'),
  ];
  if (info.dirtySet.length > 0) body.push(row('dirty', `${count(info.dirtySet.length, 'file')} (stored at arm; forge does not touch them)`));
  if (quick) body.push(row('quick', `the quick change ${quick} is on this branch. A feature that stays on this branch replaces it.`));
  if (item) body.push(row('program', `${slot.program}: this is the feature checkout of the roadmap item ${item} (slot ${slot.slot}). Start it with --item ${item}; its tier is S or M.`));
  body.push(docsLine(docs));
  if (info.ruleFiles.length > 0) body.push(row('rules', info.ruleFiles.join(', ')));
  body.push(row('doctor', doctor.text));
  body.push(row('proposal', `slug ${slug}  branch ${info.branch === (base && base.ref) ? branch.name : info.branch + ' (current)'}${branch.exists ? '  WARN: this branch exists' : ''}`));
  if (rule) body.push(...tierLines(rule));
  else body.push(row('tier', `not proposed: pass --shape ${SHAPE_EXAMPLE}`));
  if (rule && flags.title) {
    body.push(row('next', `forgectl intake arm --slug ${slug} --title "${flags.title}" --tier ${rule.tier} --depth standard --shape ${tierLib.formatShape(shape)}`
      + (flags.ticket ? ' --ticket ' + flags.ticket : '') + (flags.docs ? ' --docs ' + flags.docs : '') + (flags.base ? ' --base ' + flags.base : '') + (item ? ' --item ' + item : '')));
  } else {
    body.push(row('next', `forgectl intake check --title "<title>" --shape ${shape ? tierLib.formatShape(shape) : '<shape>'}${flags.ticket ? ' --ticket ' + flags.ticket : ''} (the title: 3 to 60 letters, digits and spaces)`));
  }
  const notes = [asks.length > 0 ? count(asks.length, 'question') : null, warnings > 0 ? count(warnings, 'warning') : null].filter(Boolean);
  ctx.out.line(`intake check: ${asks.length > 0 ? 'ASK' : 'OK'}${notes.length > 0 ? ` (${notes.join(', ')})` : ''}`);
  ctx.out.lines(body);
  ctx.out.lines(asks);
  return 0;
}

// #endregion

// #region arm

function loadProgram() {
  if (deps.program !== undefined) return deps.program;
  try {
    return require('../lib/program');
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') return null;
    throw err;
  }
}

function loadDrafts() {
  try {
    return require('../lib/drafts');
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') return null;
    throw err;
  }
}

function checkArmFlags(flags) {
  for (const name of ['slug', 'title', 'tier', 'depth', 'shape']) if (flags[name] === undefined) throw usage('arm', `--${name} is missing`);
  checkCommon('arm', flags);
  if (flags.branch !== undefined && flags.stay) throw usage('arm', 'use --branch or --stay, not both');
  if (flags.branch !== undefined && (!BRANCH.test(flags.branch) || /\.\.|\/\/|\/$|\.lock$|@\{/.test(flags.branch))) throw usage('arm', '--branch must be a legal branch name');
  if (flags.session !== undefined && !SESSION.test(flags.session)) throw usage('arm', '--session must be a session id');
  if (flags.item !== undefined) {
    if (!ITEM.test(flags.item)) throw usage('arm', '--item must be a roadmap item, for example F-02');
    if (flags.stay) throw usage('arm', '--item picks the branch itself: do not pass --stay');
    if (flags.tier === 'L') throw usage('arm', 'a roadmap item is tier S or M');
  }
}

function slugOk(slug, ticket) {
  if (!SLUG.test(slug) || !paths.validFeatureName(slug)) return false;
  const head = ticketHead(ticket);
  return DATE_HEAD.test(slug) || (head !== '' && (slug === head || slug.startsWith(head + '-')));
}

function exists(file) {
  try {
    fs.lstatSync(file);
    return true;
  } catch (err) {
    return false;
  }
}

function featureTaken(ctx, slug) {
  const record = paths.featurePaths(ctx.controlRoot, slug);
  let size = 0;
  try {
    size = fs.statSync(record.ledger).size;
  } catch (err) {
    size = 0;
  }
  return size > 0 || Boolean(store.registry.mainBranchOf(store.registry.read(ctx.controlRoot), slug));
}

function contentHash(file) {
  try {
    return 'sha256:' + crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch (err) {
    return 'gone';
  }
}

/** Put the dirty paths and their hashes into the event data while the event stays under the size limit of the ledger: the number of stored paths. */
function fitDirty(top, data, dirty) {
  let size = JSON.stringify(data).length;
  for (const rel of dirty) {
    const cost = JSON.stringify(rel).length + 1;
    if (size + cost > MAX_PATHS_CHARS) break;
    data.dirtyAtIntake.push(rel);
    size += cost;
  }
  for (const rel of data.dirtyAtIntake) {
    const cost = JSON.stringify(rel).length + HASH_CHARS;
    if (size + cost > MAX_DATA_CHARS) break;
    data.extra.dirtyHashes[rel] = contentHash(path.join(top, ...rel.split('/')));
    size += cost;
  }
  return data.dirtyAtIntake.length;
}

function gitStep(top, args, what, options) {
  const result = gitLib.git(top, args, options);
  if (result.code !== 0) throw refusal(1, `intake arm: ${what} failed: ${String(result.stderr || result.stdout).replace(/\s+/g, ' ').trim().slice(0, 300) || 'git exit ' + result.code}`);
  return result.stdout.trim();
}

/** One empty commit on an unborn branch. Staged files stay staged and are not part of it. Returns the commit id. */
function firstCommit(top, branch) {
  const tree = gitStep(top, ['mktree'], 'the first commit', { input: '' });
  const commit = gitStep(top, ['commit-tree', tree, '-m', FIRST_COMMIT], 'the first commit (is git user.name and user.email set?)');
  gitStep(top, ['update-ref', '-m', 'forge: ' + FIRST_COMMIT, 'refs/heads/' + branch, commit], 'the first commit');
  return commit;
}

function takeDraft(ctx, session) {
  const lib = loadDrafts();
  if (!lib || !session) return null;
  let draft = null;
  try {
    draft = lib.take(ctx.personal, session, 'start');
  } catch (err) {
    draft = null;
  }
  const text = draft && typeof draft.text === 'string' ? draft.text.trim() : '';
  return text === '' ? null : { text, restore: () => lib.save(ctx.personal, session, { skill: 'start', text, cwd: ctx.cwd }) };
}

function undoBranch(top, from, made) {
  if (!made) return;
  gitLib.git(top, ['switch', '--quiet', from]);
  if (gitLib.currentBranch(top) === from) gitLib.git(top, ['branch', '-d', made]);
}

/**
 * The branch plan: { name, isNew }. Throws the refusal for a branch that exists.
 * @remarks A roadmap item gets the branch feature/<item slug>, the name that the feature checkouts of a program use. In such a checkout the branch exists and is kept.
 */
function branchPlan(info, base, flags, slug, item, program) {
  if (program && program.slot) return { name: info.branch, isNew: false };
  const wantsNew = flags.branch !== undefined || flags.item !== undefined || (!flags.stay && info.branch === base.ref);
  if (!wantsNew) return { name: info.branch, isNew: false };
  const name = flags.branch || (item ? ITEM_BRANCH + item.slug : repocheck.proposeBranch(info.top, slug).name);
  if (refExists(info.top, 'refs/heads/' + name)) throw refusal(1, `Branch ${name} exists. Use --branch <other> or switch to it and use --stay.`);
  return { name, isNew: true };
}

/** The roadmap row of the item: { id, slug }, or null when the program module cannot read the roadmap. */
function roadmapItem(ctx, lib, id, named) {
  if (typeof lib.programOf !== 'function' || typeof lib.roadmapOf !== 'function') return null;
  const found = lib.programOf(ctx, named);
  const roadmap = found ? lib.roadmapOf(ctx, found) : null;
  const item = roadmap && Array.isArray(roadmap.items) ? roadmap.items.find((entry) => entry && entry.id === id) : null;
  return item && typeof item.slug === 'string' && item.slug !== '' ? { id, slug: item.slug } : null;
}

/** The start check of a roadmap item: the roadmap row { id, slug } or null. Throws the refusal of the program module and of a slug that does not name the item. */
function programStart(ctx, facts, flags) {
  if (flags.item === undefined) return null;
  const lib = loadProgram();
  if (!lib || typeof lib.checkStart !== 'function') throw refusal(1, 'intake arm --item is not in this version of forge (the program module is missing).');
  const named = { program: facts.program.name };
  const verdict = lib.checkStart(ctx, flags.item, facts.info.headSha, named);
  if (!verdict || !verdict.ok) throw refusal(1, (verdict && verdict.msg) || `The roadmap item ${flags.item} cannot start now.`);
  const item = roadmapItem(ctx, lib, flags.item, named);
  if (item && flags.slug !== item.slug && !flags.slug.endsWith('-' + item.slug)) {
    throw refusal(1, `The slug of the roadmap item ${item.id} must end with "${item.slug}", for example ${repocheck.makeSlug({ date: ctx.now() })}-${item.slug}. Forge finds a finished item by that name.`);
  }
  return item;
}

/** The checks of arm that change nothing: { shape, rule, tierBy, branch, docsPath, domainPath }. */
function planArm(ctx, facts, flags, shape) {
  const { info, base, docs, program } = facts;
  if (!slugOk(flags.slug, flags.ticket)) throw refusal(1, 'Slug must match [a-z0-9-]{3,40} and start with the ticket key or a date.');
  const rule = tierLib.proposeTier(shape, info.repoKind);
  if (tierLib.tierRank(flags.tier) < tierLib.tierRank(rule.tier) && !flags['user-chose']) {
    throw refusal(1, `The rule gives tier ${rule.tier} (${rule.why.join('; ')}). A lower tier needs the user: ask, then pass --tier ${flags.tier} --user-chose.`);
  }
  if (flags.tier === 'S' && flags.depth === 'deep') throw refusal(1, 'Tier S has no depth "deep". Use --depth standard, or a higher tier.');
  if (info.unborn && !flags['first-commit']) throw refusal(1, 'Unborn branch: pass --first-commit after the user agreed.');
  if (docs.ask) throw refusal(1, docs.ask);
  if (!base) throw refusal(1, 'No default branch found. Pass --base <branch>.');
  const docsPath = `${docs.root}/${flags.slug}`;
  if (exists(path.join(info.top, ...docsPath.split('/')))) throw refusal(1, `${docsPath}/ already exists. Pick another slug.`);
  if (featureTaken(ctx, flags.slug)) throw refusal(1, `A forge feature with the name ${flags.slug} exists in this repository. Pick another slug.`);
  const item = programStart(ctx, facts, flags);
  const branch = branchPlan(info, base, flags, flags.slug, item, program);
  return {
    rule,
    tierBy: flags.tier === rule.tier ? 'rule' : 'user',
    branch,
    docsPath,
    domainPath: program && typeof program.domainPath === 'string' && program.domainPath !== '' ? program.domainPath : `${docs.root}/domain.md`,
  };
}

function armData(ctx, facts, flags, shape, plan) {
  const { info, docs, program } = facts;
  const ticket = flags.ticket || null;
  const sources = ['domain'];
  if (info.repoKind === 'existing') sources.push('code');
  if (ticket) sources.push('ticket');
  const extra = {
    title: flags.title, shape, tierBy: plan.tierBy, sources, tracker: flags.tracker || (ticket && JIRA.test(ticket) ? 'jira' : 'none'),
    docsRoot: docs.root, intakeAt: ctx.now().toISOString(), stack: info.stack, dirtyHashes: {},
  };
  if (flags.item) extra.roadmapItem = flags.item;
  if (flags.item && program.stackedOn) extra.stackedOn = program.stackedOn;
  return {
    feature: flags.slug, branch: plan.branch.name, kind: flags.tier === 'L' ? 'program' : 'feature', program: program ? program.name : null,
    tier: flags.tier, depth: flags.depth, repoType: info.repoKind, docsPath: plan.docsPath, domainPath: plan.domainPath,
    base: null, dirtyAtIntake: [], idea: null, ticket, extra,
  };
}

function armLines(data, facts, plan, result) {
  const chosen = plan.tierBy === 'user' ? `, chosen by the user; the rule gives ${plan.rule.tier}` : '';
  const from = `${data.base.ref} ${short(data.base.sha)}`;
  const isProgram = data.kind === 'program';
  const lines = [
    'intake arm: OK',
    row('feature', `${data.feature} "${data.extra.title}"  tier ${data.tier} (provisional${chosen})  depth ${data.depth}`),
  ];
  if (data.program) lines.push(row('program', `${data.program}, roadmap item ${data.extra.roadmapItem}`));
  if (facts.program && facts.program.slot) lines.push(row('checkout', `feature checkout, slot ${facts.program.slot}`));
  if (data.extra.stackedOn) lines.push(row('stacked', `on ${data.extra.stackedOn.branch} at ${short(data.extra.stackedOn.tip)}. After that branch is merged, forgectl status prints the rebase command for the user.`));
  lines.push(row('branch', plan.branch.isNew
    ? `${data.branch} (new, from ${from}${result.committed ? ', first commit made' : ''})`
    : `${data.branch} (current; base ${from}${result.committed ? ', first commit made' : ''})`));
  lines.push(row('docs', `${data.docsPath}/   rules: ${data.domainPath}`));
  lines.push(row('gates', tierLib.baseGates(data.tier).join(', ')));
  lines.push(row('locked', isProgram
    ? 'no: a program does not lock code. Each feature of the roadmap gets its own gates.'
    : 'code edits are blocked until the gates are approved. Off switch: /forge:pause'));
  lines.push(row('sources', data.extra.sources.map((id) => (id === 'ticket' ? 'ticket ' + data.ticket : id)).join(', ')));
  const all = facts.info.dirtySet.length;
  if (result.stored < all) lines.push(row('dirty', `WARN: ${count(all, 'file')}, only the first ${result.stored} are stored. Forge will report the other files as changes.`));
  else if (all > 0) lines.push(row('dirty', `${count(all, 'file')} stored; forge does not touch them`));
  if (result.quick) lines.push(row('quick', `the quick change ${result.quick} is closed: this feature replaces it on the branch`));
  if (!result.idea) lines.push(row('idea', 'none saved. Take the idea from the message of the user.'));
  else if (result.idea.length > MAX_IDEA) lines.push(row('idea', `saved (the first ${MAX_IDEA} of ${result.idea.length} characters)`));
  else lines.push(row('idea', `saved (${result.idea.length} characters)`));
  lines.push(row('next', 'forgectl next'));
  return lines;
}

function runArm(ctx, argv) {
  const flags = parseFlags('arm', argv);
  checkArmFlags(flags);
  const shape = shapeOf(ctx, 'arm', flags.shape);
  if (!shape) return 2;
  const facts = gather(ctx, flags, { item: flags.item !== undefined });
  const plan = planArm(ctx, facts, flags, shape);
  const { info } = facts;
  const data = armData(ctx, facts, flags, shape, plan);
  const result = { committed: false, stored: 0, idea: null, quick: null };
  let baseSha = facts.base.sha;
  if (info.unborn) {
    baseSha = firstCommit(info.top, info.branch);
    result.committed = true;
  }
  data.base = { ref: facts.base.ref, sha: baseSha };
  const draft = takeDraft(ctx, flags.session || ctx.sessionId);
  let made = null;
  try {
    if (draft) {
      result.idea = draft.text;
      data.idea = draft.text.length > MAX_IDEA ? draft.text.slice(0, MAX_IDEA) + '...' : draft.text;
    }
    result.stored = fitDirty(info.top, data, info.dirtySet);
    if (plan.branch.isNew) {
      gitStep(info.top, ['switch', '--quiet', '-c', plan.branch.name], `git switch -c ${plan.branch.name}`);
      made = plan.branch.name;
    }
    store.arm(ctx, data);
    if (!plan.branch.isNew) result.quick = facts.quick;
  } catch (err) {
    undoBranch(info.top, info.branch, made);
    if (draft) {
      try {
        draft.restore();
      } catch (cause) {
        made = null;
      }
    }
    ctx.reload();
    if (err.code === 'EEXISTS' || err.code === 'ENAME') throw refusal(1, `intake arm: ${err.message}. Pick another slug or branch.`);
    throw err;
  }
  ctx.out.lines(armLines(data, facts, plan, result));
  return 0;
}

// #endregion

// #region set, retier, confirm

function specApproved(control) {
  return Boolean(control.gates && control.gates.spec && control.gates.spec.approved);
}

function sourcesOf(control) {
  const stored = control.extra && Array.isArray(control.extra.sources) ? control.extra.sources.filter((item) => typeof item === 'string') : null;
  if (stored) return stored;
  const list = ['domain'];
  if (control.repoType === 'existing') list.push('code');
  if (control.ticket) list.push('ticket');
  return list;
}

function newDepth(control, wanted) {
  if (wanted === undefined || wanted === control.depth) return null;
  if (wanted === 'standard') throw refusal(1, 'The depth is deep. This version of forge cannot lower it.');
  if (control.tier === 'S') throw refusal(1, 'Tier S has no depth "deep". Raise the tier first: forgectl intake retier --shape <shape>.');
  return 'deep';
}

function runSet(ctx, argv) {
  const flags = parseFlags('set', argv);
  checkCommon('set', flags);
  const add = flags['source-add'] || [];
  const remove = flags['source-remove'] || [];
  for (const id of add.concat(remove)) {
    if (!SOURCE.test(id)) throw usage('set', `"${id.slice(0, 40)}" is not a source (sources: domain, code, ticket, pages, external:<name>)`);
  }
  if (Object.keys(flags).length === 0) throw usage('set', 'nothing to set');
  const control = needFeature(ctx);
  if (specApproved(control)) throw refusal(1, 'The spec is approved. Sources and depth change through /forge:change.');
  if (remove.includes('domain')) throw refusal(1, 'The source "domain" is always required.');
  const depth = newDepth(control, flags.depth);
  const extra = {};
  const lines = ['intake set: OK'];
  if (flags.tracker !== undefined) {
    extra.tracker = flags.tracker;
    lines.push(row('tracker', flags.tracker));
  }
  if (flags.ticket !== undefined) {
    extra.ticket = flags.ticket;
    lines.push(row('ticket', flags.ticket));
  }
  if (flags.depth !== undefined) lines.push(row('depth', flags.depth));
  if (flags['product-kind'] !== undefined) {
    extra.productKind = flags['product-kind'];
    lines.push(row('product', flags['product-kind']));
  }
  if (add.length + remove.length > 0) {
    const sources = sourcesOf(control).filter((id) => !remove.includes(id));
    for (const id of add) if (!sources.includes(id)) sources.push(id);
    extra.sources = sources;
    lines.push(row('sources', sources.join(', ')));
  }
  const ordered = {};
  for (const key of ['sources', 'tracker', 'ticket', 'productKind']) if (extra[key] !== undefined) ordered[key] = extra[key];
  if (Object.keys(ordered).length > 0) ctx.append('feature.updated', { extra: ordered });
  if (depth) ctx.append('feature.raised', { depth, from: control.depth, reasons: ['the user asked for deep'] });
  ctx.out.lines(lines);
  return 0;
}

function runRetier(ctx, argv) {
  const flags = parseFlags('retier', argv);
  checkCommon('retier', flags);
  if (flags.shape === undefined) throw usage('retier', '--shape is missing');
  const shape = shapeOf(ctx, 'retier', flags.shape);
  if (!shape) return 2;
  const control = needFeature(ctx);
  if (control.kind !== 'feature') throw refusal(1, `A ${control.kind} has no tier to change.`);
  const rule = tierLib.proposeTier(shape, control.repoType);
  const target = flags.tier || rule.tier;
  const why = rule.why.join('; ');
  if (specApproved(control)) throw refusal(1, `The tier is part of the approved spec. Type /forge:change tier ${target}.`);
  if (tierLib.tierRank(target) < tierLib.tierRank(rule.tier)) {
    throw refusal(1, `The rule gives tier ${rule.tier} (${why}). A lower tier is not possible after arming.`);
  }
  if (target === 'L') {
    throw refusal(1, `${rule.tier === 'L' ? `The rule gives tier L (${why})` : 'Tier L was asked for'}. A feature cannot become a program. `
      + 'Ask the user: split the work, or pause this feature (/forge:pause) and start the program with /forge:start.');
  }
  const byUser = target !== rule.tier;
  const lines = ['intake retier: OK'];
  const extra = { shape };
  const rank = tierLib.tierRank(target) - tierLib.tierRank(control.tier);
  if (rank < 0) {
    lines.push(row('tier', `${control.tier} stays: the rule now gives ${target}, and this version of forge cannot lower a tier after arming`));
  } else {
    extra.tierBy = byUser ? 'user' : 'rule';
    const reason = byUser ? `chosen by the user; the rule gives ${rule.tier}` : why;
    lines.push(row('tier', `${target} (${rank > 0 ? 'was ' + control.tier : 'no change'})  <- ${reason}`));
    if (rank > 0) ctx.append('feature.raised', { tier: target, from: control.tier, reasons: byUser ? ['chosen by the user'] : rule.why });
  }
  ctx.append('feature.updated', { extra });
  const now = rank > 0 ? target : control.tier;
  lines.push(row('gates', tierLib.baseGates(now).join(', ')));
  if (now !== 'S' && control.depth !== 'deep' && rule.depth === 'deep') {
    lines.push(row('depth', `deep is recommended (${rule.depthWhy.join('; ')}). Ask the user, then run: forgectl intake set --depth deep`));
  }
  lines.push(row('next', 'forgectl next'));
  ctx.out.lines(lines);
  return 0;
}

function coverageLines(ctx) {
  try {
    return JSON.parse(fs.readFileSync(path.join(ctx.pluginRoot, 'rules', 'catalogue.json'), 'utf8').replace(/^﻿/, '')).coverageLines || null;
  } catch (err) {
    return null;
  }
}

function runConfirm(ctx, argv) {
  parseFlags('confirm', argv);
  const control = needFeature(ctx);
  const specdoc = require('../lib/specdoc');
  const speclint = require('../lib/speclint');
  const cites = require('../lib/cites');
  const docs = specdoc.loadDocs(ctx);
  if (docs.missing.includes('decisions')) {
    throw refusal(1, control.tier === 'S'
      ? `${docs.rel.spec} has no "## Decisions" part. Write the decisions first (forgectl guide discover).`
      : `${docs.rel.decisions} does not exist. Write the decisions first (forgectl guide discover).`);
  }
  const found = speclint.lintDecisions({ docs, tier: control.tier, coverageLines: coverageLines(ctx), computed: cites.computeAll(ctx, docs).computed });
  const red = found.problems.filter((problem) => problem.level !== 'warn').length;
  if (red > 0) throw refusal(1, `forgectl lint decisions is red: ${count(red, 'problem')}.`);
  const shape = control.extra && control.extra.shape && typeof control.extra.shape === 'object' ? tierLib.formatShape(control.extra.shape) : null;
  ctx.append('playback.confirmed', { decisionsHash: hash.docHash(docs.texts.decisions), tier: control.tier, shape });
  ctx.out.lines(['intake confirm: OK', row('playback', `confirmed, tier ${control.tier}`), row('next', 'forgectl next')]);
  return 0;
}

// #endregion

const SUBS = { check: runCheck, arm: runArm, set: runSet, retier: runRetier, confirm: runConfirm };

function sessionArg(args) {
  const at = Array.isArray(args) ? args.indexOf('--session') : -1;
  const value = at === -1 ? null : args[at + 1];
  return typeof value === 'string' && SESSION.test(value) ? value : null;
}

module.exports = {
  name: 'intake',
  summary: 'Check the repository, arm a feature on a branch, set its sources and depth, run the tier rule again, confirm the playback',
  usage: Object.values(USAGES).concat(SHAPE_HINT).join(' | '),
  needs: { repo: false, feature: false, alive: 'always' },
  deps,
  ctxOptions(args) {
    const sessionId = sessionArg(args);
    return sessionId ? { sessionId } : null;
  },
  run(ctx, argv) {
    const args = Array.isArray(argv) ? argv : [];
    const sub = args[0];
    if (typeof sub !== 'string' || !Object.prototype.hasOwnProperty.call(SUBS, sub)) {
      throw refusal(2, `intake: ${sub === undefined ? 'a sub-command is missing' : `unknown sub-command "${String(sub).slice(0, 40)}"`}. usage: ${Object.values(USAGES).join(' | ')}`);
    }
    return SUBS[sub](ctx, args.slice(1));
  },
};
