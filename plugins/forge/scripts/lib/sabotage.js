'use strict';
const fs = require('node:fs');
const path = require('node:path');
const approved = require('./approved');
const created = require('./created');
const diff = require('./diff');
const gitlib = require('./git');
const jsonfile = require('./jsonfile');
const plandoc = require('./plandoc');
const proc = require('./proc');
const quality = require('./quality');
const results = require('./results');
const store = require('./store');
const targets = require('./targets');
const { ALWAYS_EXCLUDED } = require('./treeid');

const KINDS = ['logic', 'authz', 'concurrency', 'validation', 'telemetry'];
const GUARD_KINDS = KINDS.slice(1);
const SUITES = ['fast', 'attack'];
const LOGIC = { standard: 5, deep: 10 };
const LOGIC_SLOW = { standard: 3, deep: 5 };
const PER_FILE = 2;
const FINISH = 'finish';
const MAX_ATTACK = 3;
const SLOW_CONTROL_MS = 3 * 60 * 1000;
const MIN_TIMEOUT_MS = 60 * 1000;
const CONTROL_TIMEOUT_MS = 20 * 60 * 1000;
const PREPARE_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_WALK = 50000;
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const NOT_CODE = /\.(md|markdown|txt|json|ya?ml|xml|toml|ini|lock|csv|svg|png|jpe?g|gif|ico|pdf|sln|csproj|props|targets|http|snap|map|editorconfig|gitignore|gitattributes)$/i;
const FALLBACK_RULES = {
  testGlobs: [
    '**/*.test.*', '**/*.spec.*', '**/*Tests.cs', '**/*Test.cs', '**/*.Tests/**', '**/tests/**', '**/test/**', '**/__tests__/**',
    '**/*_test.*', '**/test_*.py',
  ],
  protectedDefaults: [
    '.editorconfig', '.globalconfig', 'Directory.Build.props', 'Directory.Packages.props', 'global.json', 'eslint.config.*', '.eslintrc*',
    '.prettierrc*', 'tsconfig*.json', 'stryker-config.json', '.gitleaks.toml', '.github/workflows/**', 'azure-pipelines.yml', 'dev', 'dev.cmd',
    'compose*.y*ml', '**/attack/**/guard.*',
  ],
};
const GUARD_SIGNS = {
  authz: /authori[sz]|permission|forbid|\brole\b|\btenant/i,
  concurrency: /rowversion|concurrency|\betag\b|if-match|idempot|\block\b|semaphore|mutex/i,
  validation: /validat|argument(null|outofrange)?exception|\bguard\.|bad ?request|unprocessable/i,
  telemetry: /activitysource|\bmeter\b|\bilogger\b|\blog(ger)?\.(log|info|warn|error)|\bspan\b|\bmetric/i,
};
const EMPTY_RECIPE = { steps: [], canaries: [], worktreeLinks: [], worktreePrepare: null };

function fail(code, message, extra) {
  return Object.assign(new Error(message), { code }, extra);
}

function readJsonOrNull(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return null;
  }
}

// #region Rules and plan data

/** The test globs and the default protected files: rules/quality.json, or a built-in list while that file is missing. */
function qualityRules(pluginRoot) {
  const data = readJsonOrNull(path.join(pluginRoot, 'rules', 'quality.json')) || {};
  return {
    testGlobs: Array.isArray(data.testGlobs) && data.testGlobs.length > 0 ? data.testGlobs : FALLBACK_RULES.testGlobs,
    protectedDefaults: Array.isArray(data.protectedDefaults) && data.protectedDefaults.length > 0 ? data.protectedDefaults : FALLBACK_RULES.protectedDefaults,
    skips: Array.isArray(data.skips) ? data.skips : [],
  };
}

function matcher(globs) {
  const res = globs.map((glob) => diff.globToRe(glob));
  const atRoot = globs.filter((glob) => glob.startsWith('**/')).map((glob) => diff.globToRe(glob.slice(3)));
  return (rel) => {
    const file = String(rel).replace(/\\/g, '/');
    return res.some((re) => re.test(file)) || atRoot.some((re) => re.test(file));
  };
}

function stackOf(ctx) {
  return quality.recipeName(ctx.feature.control, ctx.pluginRoot);
}

/** The parsed recipes/<stack>/quality.json, or an empty recipe. */
function recipe(ctx) {
  const stack = String(stackOf(ctx));
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(stack)) return { ...EMPTY_RECIPE };
  const data = readJsonOrNull(path.join(ctx.pluginRoot, 'recipes', stack, 'quality.json'));
  return Object.assign({}, EMPTY_RECIPE, data && typeof data === 'object' ? data : null);
}

function isArgv(list) {
  return Array.isArray(list) && list.length > 0 && list.every((item) => typeof item === 'string' && item !== '');
}

function hasDependencies(file) {
  const data = readJsonOrNull(file);
  if (!data || typeof data !== 'object') return false;
  return ['dependencies', 'devDependencies', 'optionalDependencies'].some((key) => data[key] && typeof data[key] === 'object' && Object.keys(data[key]).length > 0);
}

/**
 * The prepare argv for a throwaway worktree, or null when there is nothing to prepare.
 * @remarks worktreePrepare is one argv, or a list of { ifFile | ifDependencies, command }: the first entry whose file is in dir wins.
 */
function prepareCommand(rec, dir) {
  const list = rec && rec.worktreePrepare;
  if (!Array.isArray(list) || list.length === 0) return null;
  if (isArgv(list)) return list;
  for (const entry of list) {
    if (!entry || typeof entry !== 'object' || !isArgv(entry.command)) continue;
    if (typeof entry.ifFile === 'string' && fs.existsSync(path.join(dir, entry.ifFile))) return entry.command;
    if (typeof entry.ifDependencies === 'string' && hasDependencies(path.join(dir, entry.ifDependencies))) return entry.command;
  }
  return null;
}

function argvOf(line) {
  if (typeof line !== 'string' || line.trim() === '') return null;
  const parsed = plandoc.tokenize(line);
  return parsed.error || !parsed.tokens || parsed.tokens.length === 0 ? null : parsed.tokens;
}

function envOf(list) {
  const env = {};
  for (const item of list || []) {
    const at = item.indexOf('=');
    if (at > 0) env[item.slice(0, at)] = item.slice(at + 1);
  }
  return env;
}

/** What a run needs from the approved plan: { fast, attack, results, cwd, env, timeoutMs, protected }. Throws EPLAN. */
function suiteInfo(ctx) {
  let contract;
  try {
    contract = plandoc.loadContract(ctx, { approved: true });
  } catch (err) {
    throw fail('EPLAN', `no approved plan to read the test commands from (${err.message})`);
  }
  const verify = contract.verify || {};
  const fast = argvOf(verify.task);
  if (!fast) throw fail('EPLAN', 'the approved plan has no task line that can run without a shell');
  return {
    fast,
    fastText: verify.task,
    attack: argvOf((verify.attack || [])[0]),
    results: (verify.results || []).map((line) => line.replace(/\s+(trx|junit)$/, '')),
    resultLines: verify.results || [],
    cwd: verify.cwd || '',
    env: envOf(verify.env),
    timeoutMs: verify.timeout ? Number(verify.timeout) * 1000 : null,
    protected: contract.protected || [],
  };
}

/** The scope of a run: { label, finish, last } or null. In phase finish the label is "finish" and the range starts at the last milestone gate. */
function scopeOf(ctx) {
  const state = ctx.state();
  if (Number.isInteger(state.milestone) && state.milestone > 0) return { label: `M${state.milestone}`, finish: false, last: null };
  const count = ctx.feature.control.milestones;
  if (state.phase === 'finish' && Number.isInteger(count) && count > 0) return { label: FINISH, finish: true, last: count };
  return null;
}

function milestoneLabel(ctx) {
  const scope = scopeOf(ctx);
  return scope ? scope.label : null;
}

function finishBase(ctx, last) {
  const event = store.lastEvent(ctx, 'gate.approved', (item) => Boolean(item.data) && item.data.gate === 'm' + last);
  const base = ctx.feature.control.base;
  return (event && event.head) || (base && base.sha) || null;
}

/**
 * The commit range of the open milestone: { from, to }. It is the milestone range of diffcheck (area 05 rule first).
 * @remarks An unknown range falls back to the feature base. This only makes the range larger.
 */
function rangeOf(ctx) {
  const scope = scopeOf(ctx);
  if (scope && scope.finish) {
    const from = finishBase(ctx, scope.last);
    if (!from) throw fail('ENOMILESTONE', 'the feature has no base commit');
    return { from, to: 'HEAD' };
  }
  let r = null;
  try {
    r = require('./diffcheck').rangeOf(ctx, 'milestone');
  } catch (err) {
    if (!err || !['ENOMILESTONE', 'ENORANGE'].includes(err.code)) throw err;
  }
  if (r && r.from) return { from: r.from, to: r.to || 'HEAD' };
  const base = ctx.feature.control.base;
  if (!base || !base.sha) throw fail('ENOMILESTONE', 'the feature has no base commit');
  return { from: base.sha, to: 'HEAD' };
}

function changedCode(ctx, range, info) {
  const rules = qualityRules(ctx.pluginRoot);
  const isTest = matcher(rules.testGlobs);
  const isProtected = matcher(rules.protectedDefaults.concat(info.protected));
  const args = diff.rangeArgs(range.from, range.to, ctx.feature.docsRel);
  const isCode = (file) => !isTest(file) && !isProtected(file) && !NOT_CODE.test(file);
  const all = diff.nameStatus(ctx.repo.top, args);
  const changed = all.filter((item) => item.status !== 'D').map((item) => item.path);
  const removed = all.filter((item) => item.status === 'D' && isCode(item.path)).map((item) => item.path);
  return { changed, code: changed.filter(isCode), removed, isTest, isProtected, args };
}

function addedLines(ctx, args) {
  const shown = gitlib.git(ctx.repo.top, ['diff', '-U0', '--no-color', '-M', ...args]);
  return shown.code === 0 ? diff.parseAdded(shown.stdout) : [];
}

function rangesOf(lines) {
  const out = [];
  for (const n of lines.slice().sort((a, b) => a - b)) {
    const last = out[out.length - 1];
    if (last && n <= last[1] + 1) last[1] = Math.max(last[1], n);
    else out.push([n, n]);
  }
  return out;
}

function evidenceFile(ctx, label) {
  return path.join(ctx.feature.paths.evidence, `sabotage-${label}.json`);
}

function mutationGate(ctx) {
  try {
    const found = approved.textOf(ctx, `${ctx.feature.docsRel}/design.md`);
    const rows = found ? quality.parseProfile(found.text).rows || [] : [];
    return rows.some((row) => row.check === 'mutation' && row.mode === 'gate');
  } catch (err) {
    return false;
  }
}

function guardsDue(ctx, added, lastMilestone) {
  const earlier = new Set();
  for (const event of store.events(ctx, { type: 'sabotage.run' })) {
    if (event.data && event.data.ok) for (const kind of event.data.guards || []) earlier.add(kind);
  }
  const present = GUARD_KINDS.filter((kind) => added.some((item) => GUARD_SIGNS[kind].test(item.text)));
  return GUARD_KINDS.filter((kind) => (present.includes(kind) && !earlier.has(kind)) || (lastMilestone && (present.includes(kind) || earlier.has(kind))));
}

/** What the saboteur must deliver for the open milestone, or in phase finish for the commits after the last milestone gate. Read-only. */
function plan(ctx) {
  const control = ctx.feature.control;
  const state = ctx.state();
  const label = milestoneLabel(ctx);
  const faultFile = `${ctx.feature.docsRel}/.forge-in/faults.json`;
  if (control.tier === 'S' || control.kind === 'quick' || !label) {
    return { milestone: label, logic: 0, guards: [], files: [], suites: { fast: null, attack: null }, faultFile, reason: label ? 'tier S and quick mode have no sabotage run' : 'no open milestone' };
  }
  const info = suiteInfo(ctx);
  const range = rangeOf(ctx);
  const code = changedCode(ctx, range, info);
  const added = addedLines(ctx, code.args).filter((item) => code.code.includes(item.file));
  const files = code.code.map((file) => ({ file, ranges: rangesOf(added.filter((item) => item.file === file).map((item) => item.line)) }));
  const last = readJsonOrNull(evidenceFile(ctx, label));
  const slow = Boolean(last && last.control && last.control.ms > SLOW_CONTROL_MS);
  const depth = control.depth === 'deep' ? 'deep' : 'standard';
  const mutation = mutationGate(ctx);
  const wanted = mutation ? 0 : (slow ? LOGIC_SLOW : LOGIC)[depth];
  return {
    milestone: label,
    logic: Math.min(wanted, PER_FILE * files.length),
    guards: guardsDue(ctx, added, label !== FINISH && state.milestones !== null && state.milestone === state.milestones),
    files,
    removed: code.removed.length,
    suites: { fast: info.fast, attack: info.attack },
    fastText: info.fastText,
    from: range.from,
    to: range.to,
    faultFile,
    slow,
    mutation,
  };
}

function countText(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** Why a plan asks for 0 faults, as a short text. */
function zeroReason(p) {
  const since = `since ${p.milestone === FINISH ? 'the last milestone gate' : 'the start of the milestone'}, ${String(p.from).slice(0, 7)}`;
  if (p.files.length > 0) return `${countText(p.files.length, 'code file')} changed ${since}: the approved mutation tool covers them`;
  return p.removed > 0 ? `only removed code (${countText(p.removed, 'file')}) ${since}` : `no code file changed ${since}`;
}

/** The text of forgectl sabotage plan. */
function planLines(p) {
  if (p.logic === 0 && p.guards.length === 0) {
    if (p.reason || !p.milestone) return [`sabotage plan ${p.milestone || '-'}: 0 faults${p.reason ? ` (${p.reason})` : ''}. Nothing is due.`];
    return [
      `sabotage plan ${p.milestone}: 0 faults (${zeroReason(p)}). Start no saboteur.`,
      'record the proof for this code tree: forgectl sabotage run',
    ];
  }
  const lines = [`sabotage plan ${p.milestone}: ${p.logic} logic faults, ${p.guards.length} guard faults`];
  if (p.logic > 0) {
    lines.push(`logic (changed code files, pick ${p.logic}, at most ${PER_FILE} per file):`);
    const shown = p.files.slice(0, 20);
    for (const item of shown) lines.push(`  ${item.file} ${item.ranges.slice(0, 6).map((r) => (r[0] === r[1] ? String(r[0]) : `${r[0]}-${r[1]}`)).join(',') || '-'}`);
    if (p.files.length > shown.length) lines.push(`  ... ${p.files.length - shown.length} more files`);
  }
  if (p.mutation) lines.push('logic faults: 0, the approved mutation tool covers them');
  if (p.slow) lines.push('the last control run took more than 3 minutes: fewer logic faults');
  lines.push(`guard faults due now: ${p.guards.length > 0 ? p.guards.join(', ') : 'none'}`);
  lines.push(`suites: fast = "${p.fastText}" (plan.md task line), attack = ${p.suites.attack ? 'the attack line of plan.md' : 'none'}`);
  lines.push(`write: ${p.faultFile}   then: forgectl sabotage run --from ${p.faultFile}`);
  return lines;
}

// #endregion

// #region Fault checks

function countOf(hay, needle) {
  return hay.split(needle).length - 1;
}

function balance(text) {
  return ['()', '{}', '[]'].map(([open, close]) => countOf(text, open) - countOf(text, close)).join(',');
}

function leaves(top, file) {
  if (path.isAbsolute(file) || /^[A-Za-z]:/.test(file)) return true;
  const rel = path.relative(top, path.resolve(top, file));
  return rel === '' || rel.startsWith('..') || path.isAbsolute(rel) || rel.split(path.sep)[0] === '.git';
}

/** null for a fault that may be planted, else the reason. */
function validate(top, fault, { changed, isTest, isProtected }) {
  const f = fault || {};
  if (typeof f.file !== 'string' || f.file === '' || typeof f.find !== 'string' || f.find === '' || typeof f.replace !== 'string') {
    return 'fields file, find and replace are required';
  }
  if (leaves(top, f.file)) return 'the path leaves the repository';
  if (f.find === f.replace) return 'find and replace are equal';
  const rel = f.file.replace(/\\/g, '/').replace(/^\.\//, '');
  if (isTest(rel)) return 'the file is a test file';
  if (isProtected(rel)) return 'the file is a protected file';
  if ((f.kind || 'logic') === 'logic' && !changed.includes(rel)) return 'the file is not changed in this range';
  let text;
  try {
    text = fs.readFileSync(path.join(top, ...rel.split('/')), 'utf8');
  } catch (err) {
    return 'the file does not exist';
  }
  const n = countOf(text, f.find);
  if (n !== 1) return `find text occurs ${n} times (must be 1)`;
  if (balance(f.find) !== balance(f.replace)) return 'brackets are not balanced after the replace';
  return null;
}

function cleanFault(raw, index) {
  const f = raw && typeof raw === 'object' ? raw : {};
  return {
    id: typeof f.id === 'string' && /^[A-Za-z0-9_-]{1,12}$/.test(f.id) ? f.id : `F${index + 1}`,
    kind: f.kind === undefined ? 'logic' : f.kind,
    file: typeof f.file === 'string' ? f.file.replace(/\\/g, '/').replace(/^\.\//, '') : f.file,
    find: f.find,
    replace: f.replace,
    suite: f.suite === undefined ? 'fast' : f.suite,
    why: typeof f.why === 'string' ? f.why.replace(/\s+/g, ' ').trim().slice(0, 120) : '',
  };
}

function checkFaults(ctx, faults, code, info) {
  const seen = new Set();
  for (const f of faults) {
    const bad = (reason) => fail('EFAULT', `sabotage: fault ${f.id}: ${reason}.`);
    if (seen.has(f.id)) throw bad('the id is used twice');
    seen.add(f.id);
    if (!KINDS.includes(f.kind)) throw bad(`kind must be one of ${KINDS.join(', ')}`);
    if (!SUITES.includes(f.suite)) throw bad('suite must be fast or attack');
    if (f.suite === 'attack' && !info.attack) throw bad('suite attack needs the attack line of plan.md');
    const reason = validate(ctx.repo.top, f, { changed: code.changed, isTest: code.isTest, isProtected: code.isProtected });
    if (reason) throw bad(reason);
  }
  if (faults.filter((f) => f.suite === 'attack').length > MAX_ATTACK) throw fail('EFAULT', `sabotage: at most ${MAX_ATTACK} faults may use the suite attack.`);
  const perFile = new Map();
  for (const f of faults.filter((item) => item.kind === 'logic')) perFile.set(f.file, (perFile.get(f.file) || 0) + 1);
  for (const [file, n] of perFile) {
    if (n > PER_FILE) throw fail('EFAULT', `sabotage: ${n} logic faults in ${file}: at most ${PER_FILE} per file.`);
  }
}

// #endregion

// #region Throwaway worktree

function mainState(top) {
  const status = gitlib.git(top, ['status', '--porcelain=v1', '-z', '-uall']);
  const head = gitlib.git(top, ['rev-parse', 'HEAD']);
  if (status.code !== 0 || head.code !== 0) throw fail('EGIT', 'git could not read the state of the main tree');
  return { status: status.stdout, head: head.stdout.trim() };
}

function dirtyOutsideDocs(ctx) {
  const r = gitlib.git(ctx.repo.top, ['status', '--porcelain=v1', '-z', '-uall', '--', ':(top)', `:(top,exclude)${ctx.feature.docsRel}`, ...ALWAYS_EXCLUDED.map((rel) => `:(top,exclude)${rel}`)]);
  if (r.code !== 0) throw fail('EGIT', 'git could not read the state of the main tree');
  return r.stdout !== '';
}

function unlink(target) {
  try {
    if (!fs.lstatSync(target).isSymbolicLink()) return;
  } catch (err) {
    return;
  }
  try {
    fs.unlinkSync(target);
  } catch (err) {
    fs.rmdirSync(target);
  }
}

function linkFolders(top, dir, rels) {
  const made = [];
  for (const rel of Array.isArray(rels) ? rels : []) {
    if (typeof rel !== 'string' || rel === '' || leaves(top, rel)) continue;
    const from = path.join(top, ...rel.split('/'));
    const to = path.join(dir, ...rel.split('/'));
    if (!fs.existsSync(from) || fs.existsSync(to)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.symlinkSync(from, to, 'junction');
    made.push(to);
  }
  return made;
}

function isLinkedWorktree(dir) {
  try {
    return fs.lstatSync(path.join(dir, '.git')).isFile();
  } catch (err) {
    return false;
  }
}

function dropWorktree(top, dir, links) {
  for (const link of links) unlink(link);
  const linked = isLinkedWorktree(dir);
  if (linked) gitlib.git(top, ['worktree', 'remove', '--force', dir]);
  if (fs.existsSync(dir)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch (err) {
      return false;
    }
  }
  if (linked) gitlib.git(top, ['worktree', 'prune']);
  return !fs.existsSync(dir);
}

function removeOld(ctx, purpose) {
  const old = created.list(ctx, { feature: ctx.feature.name }).filter((item) => item.kind === 'worktree' && item.meta && item.meta.purpose === purpose);
  for (const item of old) {
    const links = (item.meta.links || []).map((rel) => path.join(item.ref, ...String(rel).split('/')));
    if (dropWorktree(ctx.repo.top, item.ref, links)) created.markRemoved(ctx, item.id, { how: `${purpose} leftover` });
  }
}

function stamp(date) {
  return date.toISOString().replace(/[-:.]/g, '').replace('T', '-').replace('Z', '');
}

/**
 * Run fn(dir) in a detached shared clone of HEAD outside the repo: { value, mainUntouched, removed }.
 * @remarks The folder is written to created.jsonl before git creates it, and it is removed in every case.
 * A clone writes nothing under .git of the repo, so it works when the sandbox denies .git/worktrees.
 */
async function withWorktree(ctx, purpose, links, fn) {
  const top = ctx.repo.top;
  removeOld(ctx, purpose);
  const before = mainState(top);
  const dir = path.join(ctx.tempRoot, `${purpose}-${stamp(ctx.now())}-${process.pid}`);
  const rels = (Array.isArray(links) ? links : []).filter((rel) => typeof rel === 'string');
  const { id } = created.add(ctx, { kind: 'worktree', path: dir, scope: 'run', meta: { purpose, links: rels } });
  fs.mkdirSync(ctx.tempRoot, { recursive: true });
  const added = require('./cleanroom').cloneAt(top, dir, before.head);
  if (added.code !== 0) {
    if (dropWorktree(top, dir, [])) created.markRemoved(ctx, id, { how: 'not created' });
    throw fail('EWORKTREE', `git could not create the throwaway clone: ${added.stderr.trim().split('\n')[0]}`);
  }
  let made = [];
  let value;
  let removed = false;
  try {
    made = linkFolders(top, dir, rels);
    value = await fn(dir);
  } finally {
    removed = dropWorktree(top, dir, made.length > 0 ? made : rels.map((rel) => path.join(dir, ...rel.split('/'))));
    if (removed) created.markRemoved(ctx, id, { how: purpose });
  }
  const after = mainState(top);
  return { value, removed, mainUntouched: after.status === before.status && after.head === before.head };
}

// #endregion

// #region Suite runs

function walk(root, onFile) {
  const stack = [''];
  let seen = 0;
  while (stack.length > 0 && seen < MAX_WALK) {
    const rel = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch (err) {
      continue;
    }
    for (const entry of entries) {
      seen += 1;
      const child = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(child);
      } else if (entry.isFile()) {
        onFile(child);
      }
    }
  }
}

function resultFiles(dir, globs) {
  if (globs.length === 0) return [];
  const match = matcher(globs);
  const out = [];
  walk(dir, (rel) => {
    if (match(rel)) out.push(path.join(dir, ...rel.split('/')));
  });
  return out;
}

function readResults(dir, globs) {
  const parsed = [];
  for (const file of resultFiles(dir, globs)) {
    try {
      parsed.push(results.parseResultFile(file));
    } catch (err) {
      return null;
    }
  }
  return parsed.length === 0 ? null : results.mergeResults(parsed);
}

function runEnv(ctx, info, guard) {
  return Object.assign({}, guard.runEnv, info.env, { NODE_TEST_CONTEXT: undefined });
}

/** One suite run in dir: { state: 'green'|'red'|'timeout'|'no-result', exit, ms, total, by }. */
async function runSuite(dir, argv, opts) {
  for (const file of resultFiles(dir, opts.results)) fs.rmSync(file, { force: true });
  const cwd = path.join(dir, ...String(opts.cwd || '').split('/').filter(Boolean));
  require('./runner').makeResultFolders({ results: (opts.results || []).map((glob) => `${glob} junit`) }, cwd);
  const r = await proc.runAsync(argv[0], argv.slice(1), { cwd, env: opts.env, timeoutMs: opts.timeoutMs });
  const ms = r.durationMs;
  if (r.timedOut) return { state: 'timeout', exit: r.code, ms };
  const res = readResults(dir, opts.results);
  if (!res || res.total === 0) return { state: 'no-result', exit: r.code, ms };
  if (res.failed > 0) {
    const by = res.tests.filter((t) => t.outcome === 'failed').map((t) => t.name).slice(0, 3);
    return { state: 'red', exit: r.code, ms, total: res.total, by };
  }
  if (r.code !== 0) return { state: 'no-result', exit: r.code, ms };
  return { state: 'green', exit: 0, ms, total: res.total };
}

function verdictOf(state) {
  if (state === 'red') return 'killed';
  if (state === 'green') return 'survived';
  return state === 'timeout' ? 'killed-timeout' : 'invalid';
}

async function plantAndRun(dir, fault, argv, opts) {
  const file = path.join(dir, ...fault.file.split('/'));
  const text = fs.readFileSync(file, 'utf8');
  const line = text.slice(0, text.indexOf(fault.find)).split('\n').length;
  fs.writeFileSync(file, text.replace(fault.find, () => fault.replace));
  let r;
  try {
    r = argv ? await runSuite(dir, argv, opts) : { state: 'no-result', ms: 0 };
  } finally {
    gitlib.git(dir, ['checkout', '-q', '--', fault.file]);
  }
  const clean = gitlib.git(dir, ['status', '--porcelain=v1', '-uno']);
  return {
    id: fault.id, kind: fault.kind, at: `${fault.file}:${line}`, suite: fault.suite, why: fault.why, find: fault.find, replace: fault.replace,
    verdict: verdictOf(r.state), by: r.by || [], ms: r.ms, restored: clean.code === 0 && clean.stdout.trim() === '',
  };
}

function launcherOf(dir) {
  const name = process.platform === 'win32' ? 'dev.cmd' : 'dev';
  return fs.existsSync(path.join(dir, name)) ? (process.platform === 'win32' ? name : './dev') : null;
}

async function attackBlock(dir, faults, info, opts) {
  const out = [];
  if (faults.length === 0) return out;
  const launcher = launcherOf(dir);
  let up = true;
  if (launcher) up = (await proc.runAsync(launcher, ['up', '--isolated'], { cwd: dir, env: opts.env, timeoutMs: opts.timeoutMs })).code === 0;
  try {
    for (const fault of faults) out.push(await plantAndRun(dir, fault, up ? info.attack : null, opts));
  } finally {
    if (launcher) await proc.runAsync(launcher, ['down'], { cwd: dir, env: opts.env, timeoutMs: opts.timeoutMs });
  }
  return out;
}

// #endregion

// #region Run

/** The key of the reason for a survived fault: fault:<milestone>:<fault id>. */
function faultKey(label, id) {
  return `fault:${label}:${id}`;
}

/**
 * The survived faults of the last run of the open milestone: [{ id, file, kind, why, reason }]. reason is '' until diffcheck reason stored one.
 * @remarks A survivor with a reason is an equivalent fault that the user sees under "Weakened". It does not need a new test.
 */
function survivors(ctx) {
  const label = milestoneLabel(ctx);
  const last = label ? readJsonOrNull(evidenceFile(ctx, label)) : null;
  if (!last || !Array.isArray(last.faults)) return [];
  const why = new Map();
  for (const event of store.events(ctx, { type: 'weakened.explained' })) if (event.data) why.set(event.data.key, event.data.text);
  return last.faults.filter((f) => f.verdict === 'survived')
    .map((f) => ({ id: f.id, file: f.at || f.file, kind: f.kind, why: f.why || '', reason: why.get(faultKey(label, f.id)) || '', key: faultKey(label, f.id) }));
}

function reasonedIds(ctx) {
  return new Set(survivors(ctx).filter((f) => f.reason !== '').map((f) => f.id));
}

function tally(faults) {
  const n = (verdict) => faults.filter((f) => f.verdict === verdict).length;
  return { killed: n('killed'), killedTimeout: n('killed-timeout'), survived: n('survived'), invalid: n('invalid') };
}

function retrySet(ctx, label, faults) {
  const last = readJsonOrNull(evidenceFile(ctx, label));
  if (!last || !Array.isArray(last.faults)) throw fail('ERETRY', 'sabotage: --retry needs an earlier run of this milestone. Run without --retry.');
  const reasoned = reasonedIds(ctx);
  const accepted = (f) => f.verdict === 'survived' && reasoned.has(f.id);
  const open = last.faults.filter((f) => (f.verdict === 'survived' || f.verdict === 'invalid') && !accepted(f));
  const kept = last.faults.filter((f) => f.verdict === 'killed' || f.verdict === 'killed-timeout' || accepted(f));
  const keptIds = new Set(kept.map((f) => f.id));
  const invalidIds = new Set(last.faults.filter((f) => f.verdict === 'invalid').map((f) => f.id));
  const todo = faults.filter((f) => !keptIds.has(f.id) && !invalidIds.has(f.id));
  return { kept, todo, needed: open.length, planned: Number.isInteger(last.planned) ? last.planned : last.faults.length };
}

function record(ctx, result, guards) {
  const t = tally(result.faults);
  const file = evidenceFile(ctx, result.milestone);
  if (result.control.state === 'green') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const { ok, ...kept } = result;
    jsonfile.writeJsonAtomic(file, kept);
  }
  ctx.append('sabotage.run', {
    milestone: result.milestone, tree: ctx.live.tree(), ok: result.ok, control: result.control.state, planned: result.planned,
    killed: t.killed, killedTimeout: t.killedTimeout, survived: t.survived, invalid: t.invalid, mainUntouched: result.mainUntouched,
    guards: result.ok ? guards : [], retry: Boolean(result.retry), file: `evidence/${path.basename(file)}`,
  });
}

/**
 * Plant every fault in a throwaway worktree and run the tests: the evidence object plus ok.
 * @remarks Throws ECONTROL, EDIRTY, ETARGETS, EMAINCHANGED, EFAULT, ECOUNT, EPLAN, ERETRY. The main tree is never written.
 */
async function run(ctx, options) {
  const opts = options || {};
  const label = milestoneLabel(ctx);
  if (!label) throw fail('ENOMILESTONE', 'sabotage: no open milestone and not in phase finish.');
  const p = plan(ctx);
  if (p.reason) throw fail('ENOMILESTONE', `sabotage: ${p.reason}.`);
  const info = suiteInfo(ctx);
  const guard = targets.guard(ctx, 'attack');
  if (!guard.ok) throw fail('ETARGETS', 'sabotage: data targets are not all local (forgectl targets). No run.');
  if (dirtyOutsideDocs(ctx)) throw fail('EDIRTY', `sabotage: uncommitted changes outside ${ctx.feature.docsRel}/. Commit first: the worktree is made from HEAD.`);
  const code = changedCode(ctx, { from: p.from, to: p.to }, info);
  let faults = (Array.isArray(opts.faults) ? opts.faults : []).map(cleanFault);
  let kept = [];
  let needed = p.logic + p.guards.length;
  let planned = needed;
  const unreasoned = survivors(ctx).filter((f) => f.reason === '').map((f) => f.id);
  if (!opts.retry && unreasoned.length > 0) {
    throw fail('ESURVIVOR', `sabotage: ${unreasoned.join(', ')} survived the last run. Add a test and run with --retry, or for an equivalent fault: forgectl diffcheck reason ${unreasoned[0]} <why>, then --retry. No run.`);
  }
  if (opts.retry) {
    const set = retrySet(ctx, label, faults);
    ({ kept, needed, planned } = set);
    faults = set.todo;
  }
  checkFaults(ctx, faults, code, info);
  if (faults.length < needed) throw fail('ECOUNT', `sabotage: ${faults.length} faults given, ${needed} needed (see forgectl sabotage plan).`);

  const env = runEnv(ctx, info, guard);
  const base = { results: info.results, cwd: info.cwd, env };
  const minTimeout = opts.minTimeoutMs || MIN_TIMEOUT_MS;
  const rec = recipe(ctx);
  const done = await withWorktree(ctx, 'sabotage', rec.worktreeLinks, async (dir) => {
    const prepare = prepareCommand(rec, dir);
    if (prepare) {
      const r = await proc.runAsync(prepare[0], prepare.slice(1), { cwd: dir, env, timeoutMs: PREPARE_TIMEOUT_MS });
      if (r.code !== 0) return { control: { state: 'prepare-failed', total: 0, ms: r.durationMs }, faults: [] };
    }
    const control = await runSuite(dir, info.fast, { ...base, timeoutMs: opts.controlTimeoutMs || info.timeoutMs || CONTROL_TIMEOUT_MS });
    const out = { control: { state: control.state, total: control.total || 0, ms: control.ms }, faults: [] };
    if (control.state !== 'green') return out;
    const each = { ...base, timeoutMs: Math.max(minTimeout, 3 * control.ms) };
    for (const fault of faults.filter((f) => f.suite === 'fast')) out.faults.push(await plantAndRun(dir, fault, info.fast, each));
    out.faults.push(...await attackBlock(dir, faults.filter((f) => f.suite === 'attack'), info, each));
    return out;
  });

  const all = kept.concat(done.value.faults);
  const t = tally(all);
  const reasoned = reasonedIds(ctx);
  const accepted = all.filter((f) => f.verdict === 'survived' && reasoned.has(f.id)).length;
  const result = {
    milestone: label, control: done.value.control, faults: all, mainUntouched: done.mainUntouched, worktreeRemoved: done.removed,
    planned, retry: Boolean(opts.retry), ok: false,
  };
  if (planned === 0 && all.length === 0) result.none = zeroReason(p);
  result.ok = result.control.state === 'green' && done.mainUntouched && t.survived === accepted && t.killed + t.killedTimeout + accepted >= planned
    && all.every((f) => f.restored !== false);
  if (!done.mainUntouched) {
    ctx.append('sabotage.run', { milestone: label, tree: ctx.live.tree(), ok: false, control: result.control.state, planned, ...tally([]), mainUntouched: false, guards: [], retry: result.retry, file: null });
    throw fail('EMAINCHANGED', 'sabotage: the main tree changed during the run. Stop and report this to the user.');
  }
  record(ctx, result, p.guards);
  if (result.control.state !== 'green') {
    throw fail('ECONTROL', `sabotage: the control run is not green (${result.control.state}). Fix the suite first. No fault was planted.`, { state: result.control.state });
  }
  return result;
}

function secondsOf(ms) {
  return `${Math.max(1, Math.round((ms || 0) / 1000))} s`;
}

function pad(text, width) {
  return String(text).padEnd(width);
}

function faultLine(f) {
  let tail = f.verdict;
  if (f.verdict === 'killed') tail = f.by && f.by.length > 0 ? `killed by ${f.by[0]}` : 'killed';
  if (f.verdict === 'killed-timeout') tail = 'killed (timeout)';
  if (f.verdict === 'survived') tail = `SURVIVED${f.why ? `  (${f.why})` : ''}`;
  if (f.verdict === 'invalid') tail = 'INVALID (no test result: the build failed or no test ran)';
  return `  ${pad(f.id, 4)}${pad(f.kind, 12)}${pad(f.at, 34)} ${tail}`.slice(0, 200);
}

/** The text of forgectl sabotage run. */
function resultLines(result) {
  const t = tally(result.faults);
  const parts = [`${t.killed} killed`];
  if (t.killedTimeout > 0) parts.push(`${t.killedTimeout} killed by timeout`);
  if (t.survived > 0) parts.push(`${t.survived} survived`);
  if (t.invalid > 0) parts.push(`${t.invalid} invalid`);
  const head = `sabotage ${result.milestone}: control green (${result.control.total} tests, ${secondsOf(result.control.ms)}).`;
  const lines = [result.none && result.ok
    ? `${head} 0 faults planted: ${result.none}. The tests ran once and the proof is recorded.`
    : `${head} ${result.faults.length} faults: ${parts.join(', ')}: ${result.ok ? 'PASS' : 'RED'}`];
  const shown = result.faults.slice(0, 30);
  for (const f of shown) lines.push(faultLine(f));
  if (result.faults.length > shown.length) lines.push(`  ... ${result.faults.length - shown.length} more in the evidence file`);
  lines.push(`main tree untouched: ${result.mainUntouched ? 'yes' : 'NO'}. worktree removed: ${result.worktreeRemoved ? 'yes' : 'NO (forgectl clean)'}.`);
  const survived = result.faults.filter((f) => f.verdict === 'survived').map((f) => f.id);
  if (survived.length > 0) lines.push(`next: add a test for ${survived.join(', ')} (task card via forgectl rework), then forgectl sabotage run --from <file> --retry`);
  else if (t.invalid > 0) lines.push('next: ask the saboteur once for replacements of the invalid faults, then forgectl sabotage run --from <file> --retry');
  else if (!result.ok) lines.push(`next: ${t.killed + t.killedTimeout} valid faults, ${result.planned} planned. Ask the saboteur for the missing faults.`);
  return lines;
}

/** The green run with 0 planned faults that is the newest proof of the open milestone for this code tree, with the plan of now: { event, plan } or null. */
function zeroRun(ctx) {
  const label = milestoneLabel(ctx);
  const event = label ? store.lastEvent(ctx, 'sabotage.run', (item) => Boolean(item.data) && item.data.milestone === label) : null;
  if (!event || event.data.ok !== true || event.data.planned !== 0 || event.data.tree !== ctx.live.tree()) return null;
  try {
    return { event, plan: plan(ctx) };
  } catch (err) {
    if (err.code === 'EPLAN' || err.code === 'ENOMILESTONE') return null;
    throw err;
  }
}

/**
 * The refusal text when the proof of the open milestone has 0 faults although the milestone changed code, or null.
 * @remarks Only an older forge records such a proof. It must not open the milestone gate.
 */
function emptyProof(ctx) {
  const found = zeroRun(ctx);
  if (!found || found.plan.logic + found.plan.guards.length === 0) return null;
  return `sabotage: the proof of ${found.plan.milestone} has 0 planted faults, but ${found.plan.milestone} changed ${countText(found.plan.files.length, 'code file')}. Run: forgectl sabotage plan`;
}

/** The line of the gate summary for a milestone in which no fault was planted, with the reason, or null. */
function gateLine(ctx) {
  const found = zeroRun(ctx);
  return found && found.plan.logic + found.plan.guards.length === 0 && !found.plan.reason ? `Planted faults: none, ${zeroReason(found.plan)}` : null;
}

function orderOf(name) {
  const n = parseInt(name.slice(10), 10);
  return Number.isInteger(n) ? n : Number.MAX_SAFE_INTEGER;
}

/** The "Planted faults" table for verify.md. */
function mdSection(ctx) {
  let names = [];
  try {
    names = fs.readdirSync(ctx.feature.paths.evidence).filter((name) => /^sabotage-(M\d+|finish)\.json$/.test(name)).sort((a, b) => orderOf(a) - orderOf(b));
  } catch (err) {
    names = [];
  }
  const rows = [];
  for (const name of names) {
    const data = readJsonOrNull(path.join(ctx.feature.paths.evidence, name));
    for (const f of (data && data.faults) || []) {
      const by = (f.by || [])[0] || (f.verdict === 'killed-timeout' ? 'timeout' : '-');
      rows.push(`| ${data.milestone || name.slice(9, -5)} | ${f.id} | ${f.kind} | ${f.at} | ${f.verdict} | ${String(by).replace(/\|/g, '/')} |`);
    }
  }
  if (rows.length === 0) return ['No fault was planted.'];
  return ['| Milestone | Fault | Kind | Where | Verdict | Killed by |', '|---|---|---|---|---|---|', ...rows];
}

// #endregion

module.exports = {
  plan, planLines, validate, run, resultLines, mdSection, balance,
  withWorktree, runSuite, suiteInfo, recipe, prepareCommand, qualityRules, matcher, runEnv, evidenceFile, milestoneLabel, survivors, faultKey, emptyProof, gateLine,
  KINDS, GUARD_KINDS, MAX_ATTACK,
};
