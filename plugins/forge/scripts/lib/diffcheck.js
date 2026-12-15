'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const diff = require('./diff');
const proc = require('./proc');
const quality = require('./quality');
const conventions = require('./conventions');
const secretscan = require('./secretscan');
const store = require('./store');
const { git, statusPorcelain } = require('./git');
const { ALWAYS_EXCLUDED, codeInDocs } = require('./treeid');

const SCOPES = ['task', 'milestone', 'final', 'staged', 'worktree'];
const FAST_KINDS = ['secret', 'conflict-marker', 'build-output', 'forge-input-file'];
const MAX_DIFF_BYTES = 64 * 1024 * 1024;
const MAX_NEW_FILE = 1024 * 1024;
const MAX_LINE = 4000;
const NOISE_LINES = 20;
const SUMMARY_LINES = 3;
const TASK_ID = /^T-\d{3}$/;
const KEY = /^w:[0-9a-f]{6}$/;
const URL = /\b[a-z][a-z0-9+.-]*:\/\/([^\s/'"<>)]+)/gi;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const RULE_FILE = /(^|\/)BR-\d{3}\.json$/;
const TEXT_DOC = /\.(md|markdown|rst|txt|adoc)$/i;

function fail(code, message, exit) {
  return Object.assign(new Error(message), { code, exit: exit === undefined ? 1 : exit });
}

function guarded(name) {
  try {
    return require(name);
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND' && String(err.message).includes(name.replace(/^\.\//, ''))) return null;
    throw err;
  }
}

function readOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    return null;
  }
}

function shortSha(top, rev) {
  const r = git(top, ['rev-parse', '--short', rev]);
  return r.code === 0 ? r.stdout.trim() : rev;
}

// #region Range

function milestoneBase(ctx, n) {
  const gate = n <= 1 ? 'plan' : 'm' + (n - 1);
  const event = store.lastEvent(ctx, 'gate.approved', (item) => item.data && item.data.gate === gate);
  const control = ctx.feature.control;
  return (event && event.head) || (control.base && control.base.sha) || null;
}

function isCommit(to) {
  return typeof to === 'string' && to !== '--cached';
}

function sameCommit(top, a, b) {
  const r = git(top, ['rev-parse', '--quiet', `${a}^{commit}`, `${b}^{commit}`]);
  const ids = r.stdout.split(/\r?\n/).filter(Boolean);
  return r.code === 0 && ids.length === 2 && ids[0] === ids[1];
}

function ownRange(ctx, scope) {
  if (scope === 'milestone') {
    const n = ctx.state().milestone;
    if (n === null || n === undefined) throw fail('ENOMILESTONE', 'diffcheck: no open milestone. Use --final or --task T-nnn.');
    return { from: milestoneBase(ctx, n), to: 'HEAD', milestone: n };
  }
  if (scope === 'final') {
    const base = ctx.feature.control.base;
    return { from: base && base.sha, to: 'HEAD', milestone: null };
  }
  return { from: 'HEAD', to: null, milestone: null };
}

/** The diff range of a scope: { from, to, milestone }. to: 'HEAD', null (working tree) or '--cached'. */
function rangeOf(ctx, scope, task) {
  if (scope === 'staged') return { from: 'HEAD', to: '--cached', milestone: null };
  if (scope === 'worktree' || !ctx.feature) return { from: 'HEAD', to: null, milestone: null };
  if (scope === 'milestone' && (ctx.state().milestone === null || ctx.state().milestone === undefined)) {
    throw fail('ENOMILESTONE', 'diffcheck: no open milestone. Use --final or --task T-nnn.');
  }
  const taskloop = guarded('./taskloop');
  const range = taskloop && typeof taskloop.range === 'function' ? taskloop.range(ctx, scope, task) : ownRange(ctx, scope);
  if (!range || typeof range.from !== 'string' || range.from === '') throw fail('ENORANGE', `diffcheck: the start commit of the scope ${scope} is not known.`);
  const to = range.to === undefined || range.to === 'worktree' ? null : range.to;
  const milestone = range.milestone === undefined ? null : range.milestone;
  if (scope === 'milestone' && isCommit(to) && sameCommit(ctx.repo.top, range.from, to)) {
    const own = milestoneBase(ctx, ctx.state().milestone);
    if (own) return { from: own, to, milestone };
  }
  return { from: range.from, to, milestone };
}

function inDocs(file, docsRel) {
  return Boolean(docsRel) && (file === docsRel || file.startsWith(docsRel + '/'));
}

function isAgentPath(file) {
  return ALWAYS_EXCLUDED.some((rel) => file === rel || file.startsWith(rel + '/'));
}

/**
 * True when a changed path is code for the checks.
 * @remarks A source file under the docs folder is code: only documents and the UI kit there are left out.
 */
function isCodePath(file, docsRel) {
  if (isAgentPath(file)) return false;
  return !inDocs(file, docsRel) || codeInDocs(file.slice(docsRel.length + 1));
}

function needClean(ctx) {
  const docsRel = ctx.feature.docsRel;
  const dirty = statusPorcelain(ctx.repo.top).filter((entry) => {
    const file = entry.path.replace(/\\/g, '/').replace(/\/+$/, '');
    return isCodePath(file, docsRel);
  });
  if (dirty.length > 0) {
    throw fail('EDIRTY', `diffcheck: uncommitted changes outside ${docsRel}/: commit the task first, or use --task T-nnn.`);
  }
}

// #endregion

// #region Diff

function bigDiff(top, args) {
  const r = proc.run('git', ['--no-optional-locks', '-C', top, ...args], { maxBuffer: MAX_DIFF_BYTES + 1024 * 1024, timeoutMs: 120000 });
  if (r.code !== 0 || Buffer.byteLength(r.stdout || '') > MAX_DIFF_BYTES) {
    const text = String(r.stderr || '').trim();
    if (r.code !== 0 && text !== '' && !/maxBuffer|ENOBUFS/i.test(text)) throw fail('EGIT', `diffcheck: git ${args[0]} failed: ${text.split(/\r?\n/)[0]}`);
    throw fail('ETOOLARGE', 'diffcheck: the diff is larger than 64 MB. Not scanned. Commit in smaller parts.');
  }
  return r.stdout;
}

function newFileLines(top, file) {
  let buffer = null;
  try {
    const abs = path.join(top, ...file.split('/'));
    if (fs.statSync(abs).size > MAX_NEW_FILE) return null;
    buffer = fs.readFileSync(abs);
  } catch (err) {
    return [];
  }
  if (buffer.includes(0)) return null;
  const lines = buffer.toString('utf8').split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines.map((text, i) => ({ file, line: i + 1, text }));
}

function collect(top, range, docsRel, withUntracked) {
  const args = diff.rangeArgs(range.from, range.to, null);
  const files = diff.nameStatus(top, args);
  const text = bigDiff(top, ['diff', '-U0', '--no-color', '-M', ...args]);
  const added = diff.parseAdded(text);
  const removed = diff.parseRemoved(text);
  const plain = diff.numstat(top, args, false);
  const noSpace = diff.numstat(top, args, true);
  const binary = [];
  for (const file of files) {
    const stat = plain.get(file.path);
    if (file.status === 'A' && stat && stat.added === null) binary.push(file.path);
  }
  for (const file of withUntracked ? diff.untracked(top) : []) {
    const lines = newFileLines(top, file);
    files.push({ status: 'A', path: file, untracked: true });
    if (lines === null) binary.push(file);
    else added.push(...lines);
  }
  const code = (item) => {
    const file = item.file === undefined ? item.path : item.file;
    return isCodePath(file, docsRel);
  };
  return { files, added, removed, plain, noSpace, binary, codeFiles: files.filter(code), codeAdded: added.filter(code), codeRemoved: removed.filter(code) };
}

function treeNames(top, range) {
  const args = isCommit(range.to) ? ['ls-tree', '-r', '--name-only', '-z', range.to] : ['ls-files', '-z'];
  const r = git(top, args);
  return r.code === 0 ? r.stdout.split('\0').filter(Boolean) : [];
}

// #endregion

// #region Weakened

function keyOf(item, text) {
  const parts = [item.kind, item.rule || '', item.file || '', String(text || '').trim()];
  return 'w:' + crypto.createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 6);
}

function weak(out, item, text) {
  const entry = Object.assign({ key: keyOf(item, text) }, item);
  if (!out.weakened.some((other) => other.key === entry.key && other.line === entry.line)) out.weakened.push(entry);
}

function deletedTests(w, out) {
  for (const file of w.codeFiles) {
    if (file.status === 'D' && w.isTest(file.path)) weak(out, { kind: 'test-deleted', file: file.path });
    if (file.status === 'R' && w.isTest(file.from) && !w.isTest(file.path)) weak(out, { kind: 'test-deleted', file: file.from, note: 'renamed to ' + file.path });
  }
}

function isDecl(w, item) {
  const text = item.text.slice(0, MAX_LINE);
  return (w.isTest(item.file) && w.data.testDecl.test(text)) || (w.inlineDecl !== null && w.inlineDecl.test(text));
}

function countDecl(lines, w) {
  const map = new Map();
  for (const item of lines) {
    if (isDecl(w, item)) map.set(item.file, (map.get(item.file) || 0) + 1);
  }
  return map;
}

function removedTests(w, out) {
  const gone = countDecl(w.codeRemoved, w);
  const come = countDecl(w.codeAdded, w);
  for (const [file, count] of gone) {
    const net = count - (come.get(file) || 0);
    const deleted = w.codeFiles.some((item) => item.status === 'D' && item.path === file);
    if (net > 0 && !deleted) weak(out, { kind: 'test-removed', file, count: net });
  }
}

/** True when a rule of rules/quality.json applies to a file: "tests": true limits it to test files, "glob" to matching files. */
function ruleFits(w, rule, file) {
  if (rule.tests === true && !w.isTest(file)) return false;
  return typeof rule.glob !== 'string' || diff.anyGlob([rule.glob])(file);
}

function mark(w, out, kind, rule, item, text) {
  if (ruleFits(w, rule, item.file)) weak(out, { kind, rule: rule.id, file: item.file, line: item.line }, text);
}

function markers(w, out) {
  for (const item of w.codeAdded) {
    const text = item.text.slice(0, MAX_LINE);
    for (const rule of w.data.skips) if (rule.re.test(text)) mark(w, out, 'test-skipped', rule, item, text);
    for (const rule of w.data.suppressions) if (rule.re.test(text)) mark(w, out, 'suppression', rule, item, text);
  }
  const addedText = new Map();
  for (const item of w.codeAdded) addedText.set(item.file, (addedText.get(item.file) || '') + '\n' + item.text.slice(0, MAX_LINE));
  for (const item of w.codeRemoved) {
    const text = item.text.slice(0, MAX_LINE);
    for (const rule of w.removedChecks) {
      if (rule.re.test(text) && !rule.re.test(addedText.get(item.file) || '')) weak(out, { kind: 'suppression', rule: rule.id, file: item.file }, text);
    }
  }
}

/**
 * A protected file that changed, was deleted or renamed. An added file counts when it can override a config of a parent folder
 * (a nested .editorconfig, .eslintrc or Directory.Build.props): its glob is "**\/<name>" and the file is not at the repo root.
 */
function protectedFiles(w, out) {
  for (const file of w.codeFiles) {
    if (file.status === 'A') {
      if (file.path.includes('/') && w.isNestedConfig(file.path)) weak(out, { kind: 'protected-changed', file: file.path, note: 'new nested config' });
      continue;
    }
    const name = w.isProtected(file.path) ? file.path : file.from && w.isProtected(file.from) ? file.from : null;
    if (name) weak(out, { kind: 'protected-changed', file: name });
  }
}

const IMPORT_LINE = /^\s*(?:$|import\b|using\s|from\s+\S+\s+import\b|(?:const|let|var)\s+[^=]+=\s*require\s*\(|require\s*\(|#include\b|\/\/|\/\*|\*|#(?!\[))/;

/** True when the added lines of an existing test file hold a block that is no new test: no test declaration and not only imports or comments. */
function strayInsert(w, lines) {
  const sorted = (lines || []).slice().sort((a, b) => a.line - b.line);
  let block = [];
  const stray = (list) => list.length > 0 && !list.some((item) => isDecl(w, item)) && !list.every((item) => IMPORT_LINE.test(item.text.slice(0, MAX_LINE)));
  for (const item of sorted) {
    if (block.length > 0 && item.line !== block[block.length - 1].line + 1) {
      if (stray(block)) return true;
      block = [];
    }
    block.push(item);
  }
  return stray(block);
}

/**
 * An existing test file that changed: a removed line, a rename, or added lines outside a new test
 * (a mock, an early return, a retry or a timeout before the old assertions).
 */
function editedTests(w, out) {
  const touched = new Set(w.codeRemoved.map((item) => item.file));
  const added = new Map();
  for (const item of w.codeAdded) added.set(item.file, (added.get(item.file) || []).concat(item));
  for (const file of w.codeFiles) {
    const old = file.status === 'R' ? file.from : file.path;
    if ((file.status !== 'M' && file.status !== 'R') || !w.isTest(old)) continue;
    if (touched.has(old)) weak(out, { kind: 'test-edited', file: old });
    else if (file.status === 'R' && w.isTest(file.path)) weak(out, { kind: 'test-edited', file: old, note: 'renamed to ' + file.path });
    else if (strayInsert(w, added.get(file.path))) weak(out, { kind: 'test-edited', file: old, note: 'lines added outside a new test' });
  }
}

// #endregion

// #region Red and warn

function secrets(w, out) {
  const scan = secretscan.scanLines(w.added);
  const seen = new Set();
  const add = (hit) => {
    const id = `${hit.rule}\0${hit.file}\0${hit.line}`;
    if (seen.has(id)) return;
    seen.add(id);
    out.red.push(hit.line > 0 ? { kind: 'secret', rule: hit.rule, file: hit.file, line: hit.line } : { kind: 'secret', rule: hit.rule, file: hit.file });
  };
  scan.hits.forEach(add);
  secretscan.scanPaths(w.files.filter((file) => file.status === 'A').map((file) => file.path)).forEach(add);
  for (const hit of scan.allowed) {
    const line = w.added.find((item) => item.file === hit.file && item.line === hit.line);
    weak(out, { kind: 'suppression', rule: 'allow-secret', file: hit.file, line: hit.line }, line ? line.text.slice(0, MAX_LINE) : '');
  }
  if (w.scope !== 'final') return;
  const history = secretscan.scanHistory(w.top, w.range.from, w.range.to);
  if (!history.ok) out.red.push({ kind: 'secret', rule: 'history-not-scanned', file: '(commits of the branch)' });
  for (const hit of history.hits || []) add(hit);
}

function hygiene(w, out) {
  for (const item of w.codeAdded) {
    const marker = w.data.conflict.test(item.text) && !(item.text.startsWith('=') && TEXT_DOC.test(item.file));
    if (marker) out.red.push({ kind: 'conflict-marker', file: item.file, line: item.line });
  }
  for (const file of w.codeFiles) {
    if (file.status !== 'D' && w.isBuild(file.path)) out.red.push({ kind: 'build-output', file: file.path });
  }
  for (const file of w.files) {
    const input = file.path.includes('/.forge-in/') || file.path.startsWith('.forge-in/');
    if (input && file.status !== 'D' && !file.untracked) out.red.push({ kind: 'forge-input-file', file: file.path });
  }
  for (const file of w.binary) if (!inDocs(file, w.docsRel)) out.warn.push({ kind: 'binary-added', file });
}

function whitespace(w, out) {
  for (const [file, stat] of w.plain) {
    if (stat.added === null || inDocs(file, w.docsRel)) continue;
    const real = w.noSpace.get(file) || { added: 0, deleted: 0 };
    const noise = stat.added - (real.added || 0);
    if (stat.added + stat.deleted > 0 && (real.added || 0) + (real.deleted || 0) === 0) out.red.push({ kind: 'whitespace-only', file });
    else if (noise >= NOISE_LINES && noise >= stat.added / 2) out.warn.push({ kind: 'mostly-whitespace', file, noise });
  }
}

function caseClash(w, out) {
  const changed = new Set(w.files.map((file) => file.path.toLowerCase()));
  const seen = new Map();
  for (const name of treeNames(w.top, w.range).concat(w.files.filter((file) => file.untracked).map((file) => file.path))) {
    const lower = name.toLowerCase();
    if (seen.has(lower) && seen.get(lower) !== name && changed.has(lower)) out.red.push({ kind: 'case-clash', file: name, other: seen.get(lower) });
    else seen.set(lower, name);
  }
}

function migrations(w, out) {
  for (const file of w.codeFiles) {
    const old = file.status === 'R' ? file.from : file.path;
    if (['M', 'D', 'R'].includes(file.status) && w.isMigration(old)) out.red.push({ kind: 'migration-changed', file: old });
  }
}

function dependencies(w, out) {
  if (w.design === null) return;
  const design = w.design.toLowerCase();
  for (const item of w.codeAdded) {
    for (const manifest of w.manifests) {
      if (!manifest.match(item.file)) continue;
      const hit = manifest.re.exec(item.text.slice(0, MAX_LINE));
      if (hit && !design.includes(hit[1].toLowerCase())) out.red.push({ kind: 'dependency-not-in-design', name: hit[1], file: item.file, line: item.line });
    }
  }
}

const OWN_NOTES = {
  domain: 'a changed rule here is not the text approved at gate spec',
  rule: 'differs from a fresh "forgectl rules export". Run it, never edit this file by hand',
};

function textAt(top, rev, file) {
  if (!isCommit(rev)) return readOrNull(path.join(top, ...file.split('/')));
  const r = git(top, ['show', `${rev}:${file}`]);
  return r.code === 0 ? r.stdout : null;
}

/** The state of a file that forge itself makes, see rules.ownFiles: 'fresh', 'changed' or null. */
function ownState(w, file) {
  if (w.ownFiles === undefined) w.ownFiles = require('./rules').ownFiles(w.ctx);
  return w.ownFiles(file, textAt(w.top, w.range.to, file), textAt(w.top, w.range.from, file));
}

function outside(file, task, own) {
  const item = { kind: 'out-of-scope', file, task };
  return own === 'changed' ? Object.assign(item, { note: /\.json$/i.test(file) ? OWN_NOTES.rule : OWN_NOTES.domain }) : item;
}

function outOfScope(w, out) {
  const card = w.card;
  if (!card) return;
  const globs = Array.isArray(card.files) ? card.files : [];
  let inCard = null;
  try {
    inCard = globs.length > 0 ? diff.anyGlob(globs) : () => false;
  } catch (err) {
    return;
  }
  for (const file of w.codeFiles) {
    for (const name of (file.from ? [file.from] : []).concat(file.path)) {
      const own = inCard(name) ? 'fresh' : ownState(w, name);
      if (own === 'fresh') continue;
      out.red.push(outside(name, card.id, own));
      break;
    }
  }
}

/**
 * Milestone and final scope: a code file that no task card names in its "files" globs is red, as is a committed file under .claude/worktrees.
 * @remarks Code committed with no open task, or before the first task of a milestone, is found here. Protected files, attack tests and build output
 * are left to their own checks. A file that forge itself made passes while it is what forge makes. A rule file of the export that was changed by hand
 * is red even when a card names it: tier S has no other check for it. A card with no "files" line allows no file, as in outOfScope. Skipped when the plan has no card.
 */
function outsideCards(w, out) {
  for (const file of w.files) {
    if (isAgentPath(file.path) && file.status !== 'D') out.red.push({ kind: 'out-of-scope', file: file.path, task: '(agent worktree)' });
  }
  const list = w.allCards;
  if (!Array.isArray(list) || list.length === 0) return;
  const globs = [].concat(...list.map((card) => (Array.isArray(card.files) ? card.files : [])));
  let inCards = null;
  try {
    inCards = globs.length > 0 ? diff.anyGlob(globs) : () => false;
  } catch (err) {
    return;
  }
  for (const file of w.codeFiles) {
    for (const name of [file.path].concat(file.from ? [file.from] : [])) {
      const named = inCards(name) || w.isProtected(name) || w.isAttack(name) || w.isBuild(name);
      const own = named && !RULE_FILE.test(name) ? 'fresh' : ownState(w, name);
      if (own === 'fresh' || (named && own === null)) continue;
      out.red.push(outside(name, '(no card)', own));
      break;
    }
  }
}

function hostOf(authority) {
  const noUser = authority.slice(authority.lastIndexOf('@') + 1);
  if (noUser.startsWith('[')) return noUser.slice(0, noUser.indexOf(']') + 1).toLowerCase();
  return noUser.split(':')[0].toLowerCase();
}

/** True when a host is this machine or a single-label name (a container of the local stack). */
function localHost(host) {
  return LOCAL_HOSTS.has(host) || (host !== '' && !host.includes('.'));
}

function attackHosts(w, out) {
  for (const item of w.codeAdded) {
    if (!w.isAttack(item.file)) continue;
    URL.lastIndex = 0;
    let m = URL.exec(item.text.slice(0, MAX_LINE));
    while (m !== null) {
      const host = hostOf(m[1]);
      if (!localHost(host)) {
        out.red.push({ kind: 'attack-host', host, file: item.file, line: item.line });
        break;
      }
      m = URL.exec(item.text.slice(0, MAX_LINE));
    }
  }
}

function personalChecks(w, out) {
  const rules = w.personal.filter((rule) => rule.class !== 'warn');
  for (const item of rules.length > 0 ? w.codeAdded : []) {
    for (const rule of rules) {
      if (rule.match(item.file) && rule.re.test(item.text.slice(0, MAX_LINE))) out.red.push({ kind: 'personal', rule: rule.id, file: item.file, line: item.line });
    }
  }
  if (!w.personal.some((rule) => rule.id === 'cs-short-summary')) return;
  let open = null;
  for (const item of w.codeAdded) {
    if (!/\.cs$/i.test(item.file) || !/^\s*\/\/\//.test(item.text)) {
      open = null;
      continue;
    }
    if (/<summary>/.test(item.text)) open = { file: item.file, line: item.line, last: item.line, count: 0 };
    if (open && (open.file !== item.file || item.line > open.last + 1)) open = null;
    if (!open) continue;
    open.last = item.line;
    if (item.text.replace(/^\s*\/\/\/\s*/, '').replace(/<\/?summary>/g, '').trim() !== '') open.count += 1;
    if (/<\/summary>/.test(item.text)) {
      if (open.count > SUMMARY_LINES) out.warn.push({ kind: 'long-summary', file: open.file, line: open.line, lines: open.count });
      open = null;
    }
  }
}

function commitMessages(w, out) {
  const format = conventions.messageFormat(conventions.lastSubjects(w.top, w.range.from));
  if (format.id === 'none') return;
  const r = git(w.top, ['log', '--format=%h%x09%s', `${w.range.from}..${w.range.to}`]);
  for (const line of r.code === 0 ? r.stdout.split(/\r?\n/) : []) {
    const [sha, ...rest] = line.split('\t');
    if (sha && !conventions.followsFormat(format.id, rest.join('\t'))) out.red.push({ kind: 'commit-message', rule: format.id, commit: sha });
  }
}

/** Warnings of a build log that sit on added lines, plus one item when the total is above the baseline. */
function newWarnings(logText, added, baselineCount, patterns) {
  const lines = new Set(added.map((item) => `${item.file.toLowerCase()}:${item.line}`));
  const out = [];
  let total = 0;
  for (const raw of String(logText || '').split(/\r?\n/)) {
    const line = raw.slice(0, MAX_LINE);
    const rule = patterns.find((item) => item.re.test(line));
    if (!rule) continue;
    total += 1;
    const m = rule.re.exec(line);
    const file = String(m[1]).replace(/\\/g, '/').toLowerCase();
    const hit = [...lines].find((key) => {
      const [name, n] = [key.slice(0, key.lastIndexOf(':')), key.slice(key.lastIndexOf(':') + 1)];
      return n === m[2] && (file === name || file.endsWith('/' + name));
    });
    if (hit) out.push({ kind: 'new-warning', rule: rule.id, file: hit.slice(0, hit.lastIndexOf(':')), line: Number(m[2]) });
  }
  if (Number.isInteger(baselineCount) && total > baselineCount) out.push({ kind: 'new-warning', rule: 'above-baseline', file: '(warning log)', count: total, baseline: baselineCount });
  return out;
}

/**
 * The final verify line must stand in each CI file and, at scope final, in README.md.
 * @remarks The README part is red only in a new repo. In an existing repo it is a warning.
 */
function ciLine(w, out) {
  const final = w.contract && w.contract.verify ? w.contract.verify.final : null;
  const lines = (Array.isArray(final) ? final : [final]).filter((line) => typeof line === 'string' && line.trim() !== '').map((line) => line.trim());
  if (lines.length === 0) return;
  const names = treeNames(w.top, w.range);
  const textOf = (file) => String(readOrNull(path.join(w.top, ...file.split('/'))) || '');
  const ci = names.filter(diff.anyGlob(w.data.ciFiles));
  const ciText = ci.map(textOf).join('\n');
  const missingCi = lines.find((line) => !ciText.includes(line));
  if (ci.length > 0 && missingCi) out.red.push({ kind: 'ci-line-mismatch', file: ci[0], want: missingCi });
  if (w.scope !== 'final') return;
  const readme = names.find((name) => /^readme(\.md)?$/i.test(name));
  const readmeText = readme ? textOf(readme) : '';
  const missing = lines.find((line) => !readmeText.includes(line));
  if (!missing) return;
  const item = { kind: 'ci-line-mismatch', file: readme || 'README.md', want: missing };
  if (w.existingRepo) out.warn.push(item);
  else out.red.push(item);
}

// #endregion

// #region World

function approvedText(ctx, gate, name) {
  const rel = `${ctx.feature.docsRel}/${name}`;
  let text = null;
  try {
    text = require('./approved').text(ctx, gate, rel);
  } catch (err) {
    text = null;
  }
  return text === null ? readOrNull(path.join(ctx.feature.docsAbs, name)) : text;
}

function documents(ctx, scope, task) {
  const none = { design: null, contract: null, card: null, allCards: null, protectedGlobs: [] };
  if (!ctx.feature || scope === 'staged' || scope === 'worktree') return none;
  const small = ctx.feature.control.tier === 'S';
  const plandoc = require('./plandoc');
  let contract = null;
  try {
    contract = plandoc.loadContract(ctx, { approved: true });
  } catch (err) {
    contract = null;
  }
  let card = null;
  if (scope === 'task') {
    const planText = readOrNull(path.join(ctx.feature.docsAbs, small ? 'spec.md' : 'plan.md'));
    card = planText === null ? null : plandoc.task(planText, task);
    if (!card && small) {
      const fixesText = readOrNull(path.join(ctx.feature.docsAbs, plandoc.FIXES));
      card = fixesText === null ? null : plandoc.task(fixesText, task);
    }
    if (!card) throw fail('ENOTASK', `diffcheck: unknown task ${task} in ${small ? `spec.md or ${plandoc.FIXES}` : 'plan.md'}.`);
  }
  let allCards = null;
  if (scope === 'milestone' || scope === 'final') {
    try {
      allCards = require('./taskloop').cards(ctx);
    } catch (err) {
      allCards = null;
    }
  }
  return {
    design: small ? approvedText(ctx, 'spec', 'spec.md') : approvedText(ctx, 'design', 'design.md'),
    contract,
    card,
    allCards,
    protectedGlobs: contract ? contract.protected : [],
  };
}

function safeGlobs(globs) {
  const good = [];
  for (const glob of globs || []) {
    try {
      diff.globToRe(glob);
      good.push(glob);
    } catch (err) {
      continue;
    }
  }
  return diff.anyGlob(good);
}

function enabledPersonal(ctx, data) {
  let names = [];
  try {
    names = require('./config').get(ctx, 'personalChecks') || [];
  } catch (err) {
    names = [];
  }
  return data.personal.filter((rule) => names.includes(rule.id)).map((rule) => Object.assign({}, rule, { match: diff.anyGlob([rule.glob]) }));
}

function worldOf(ctx, scope, task, range, options) {
  const data = quality.data();
  const docsRel = ctx.feature ? ctx.feature.docsRel : null;
  const docs = documents(ctx, scope, task);
  const diffs = collect(ctx.repo.top, range, docsRel, scope === 'task' || scope === 'worktree');
  return Object.assign(diffs, docs, {
    ctx, top: ctx.repo.top, scope, range, docsRel, data,
    existingRepo: Boolean(ctx.feature) && ctx.feature.control.repoType !== 'new',
    isTest: diff.anyGlob(data.testGlobs),
    isBuild: diff.anyGlob(data.buildOutput),
    isMigration: diff.anyGlob(data.migrations),
    isAttack: diff.anyGlob(data.attackGlobs),
    isProtected: safeGlobs(data.protectedDefaults.concat(docs.protectedGlobs)),
    isNestedConfig: safeGlobs(data.protectedDefaults.filter((glob) => glob.startsWith('**/') && !glob.slice(3).includes('/'))),
    removedChecks: (data.removedChecks || []).map((rule) => Object.assign({}, rule, { re: rule.re instanceof RegExp ? rule.re : new RegExp(rule.re) })),
    inlineDecl: typeof data.inlineTestDecl === 'string' ? new RegExp(data.inlineTestDecl) : null,
    manifests: data.manifests.map((item) => Object.assign({}, item, { match: diff.anyGlob([item.glob]) })),
    personal: enabledPersonal(ctx, data),
    warningLog: options.warningLog === undefined ? null : options.warningLog,
    warningBaseline: options.warningBaseline,
  });
}

// #endregion

// #region Run

function reasons(ctx) {
  const map = new Map();
  if (!ctx.feature) return map;
  for (const event of store.events(ctx, { type: 'weakened.explained' })) map.set(event.data.key, event.data.text);
  return map;
}

function evidenceName(result) {
  return `diffcheck-${result.scope}.json`;
}

function record(ctx, result) {
  const dir = ctx.feature.paths.evidence;
  fs.mkdirSync(dir, { recursive: true });
  store.writeJsonAtomic(path.join(dir, evidenceName(result)), result);
  const data = {
    scope: result.scope, from: result.from, to: result.to, tree: result.tree, ok: result.ok,
    red: result.red.length, weakened: result.weakened.length, warn: result.warn.length,
    weakenedKeys: result.weakened.map((item) => item.key).slice(0, 100), file: 'evidence/' + evidenceName(result),
  };
  if (result.milestone !== null) data.milestone = result.milestone;
  if (result.task) data.task = result.task;
  ctx.append('diffcheck.run', data);
}

function check(w, out) {
  secrets(w, out);
  hygiene(w, out);
  if (w.scope === 'staged') {
    out.red = out.red.filter((item) => FAST_KINDS.includes(item.kind));
    out.weakened = [];
    out.warn = [];
    return;
  }
  deletedTests(w, out);
  removedTests(w, out);
  markers(w, out);
  protectedFiles(w, out);
  whitespace(w, out);
  caseClash(w, out);
  migrations(w, out);
  dependencies(w, out);
  attackHosts(w, out);
  personalChecks(w, out);
  if (w.scope === 'task') outOfScope(w, out);
  if (w.warningLog !== null) out.red.push(...newWarnings(w.warningLog, w.codeAdded, w.warningBaseline, w.data.warningPatterns));
  if (w.scope !== 'milestone' && w.scope !== 'final') return;
  outsideCards(w, out);
  editedTests(w, out);
  commitMessages(w, out);
  ciLine(w, out);
}

/** One item of red, weakened or warn as a line: "<kind> <rule or name>  <file>:<line>  <note>". */
function itemLine(item) {
  const name = item.rule || item.name || item.host || '';
  const extra = item.note || (item.want ? `must hold the line: ${item.want}` : '') || (item.other ? `clashes with ${item.other}` : '') || (item.commit ? `commit ${item.commit}` : '') || (item.count && item.kind === 'test-removed' ? `${item.count} removed` : '');
  return `${item.kind}${name ? ' ' + name : ''}  ${where(item)}${extra ? '  ' + extra : ''}`;
}

/**
 * Check the diff of a scope: run(ctx, { scope, task, record, warningLog, warningBaseline })
 * -> { scope, task, milestone, from, to, tree, files, ok, red, weakened, warn }.
 * With a feature it writes evidence/diffcheck-<scope>.json and the event diffcheck.run (record: false skips both).
 * Throws EDIRTY, ENOMILESTONE, ENOTASK, ETOOLARGE, ESCOPE.
 * @remarks For the scope milestone, `task` may be "M<n>": the range of that milestone.
 */
function run(ctx, options) {
  const opts = options || {};
  const scope = opts.scope || 'milestone';
  if (!SCOPES.includes(scope)) throw fail('ESCOPE', `diffcheck: unknown scope "${scope}".`, 2);
  if (!ctx.repo) throw fail('EREPO', 'diffcheck: not inside a git repository', 3);
  if (!ctx.feature && scope !== 'staged' && scope !== 'worktree') throw fail('ENOFEATURE', 'diffcheck: no forge feature here. Only the scopes staged and worktree work without one.', 3);
  if (scope === 'task' && !TASK_ID.test(String(opts.task))) throw fail('ENOTASK', `diffcheck: unknown task ${opts.task} in plan.md.`);
  const range = rangeOf(ctx, scope, opts.task);
  if (scope === 'milestone' || scope === 'final') needClean(ctx);
  const w = worldOf(ctx, scope, opts.task, range, opts);
  const out = { red: [], weakened: [], warn: [] };
  check(w, out);
  const why = reasons(ctx);
  for (const item of out.weakened) item.reason = why.get(item.key) || '';
  const top = ctx.repo.top;
  const result = {
    scope,
    task: scope === 'task' ? opts.task : null,
    milestone: range.milestone,
    from: shortSha(top, range.from),
    to: isCommit(range.to) ? shortSha(top, range.to) : range.to === '--cached' ? 'index' : 'worktree',
    tree: ctx.live.tree(),
    files: w.codeFiles.length,
    ok: out.red.length === 0,
    red: out.red,
    weakened: out.weakened,
    warn: out.warn,
  };
  if (ctx.feature && scope !== 'staged' && scope !== 'worktree' && opts.record !== false) record(ctx, result);
  return result;
}

// #endregion

// #region Weakened list

function lastApprovalSeq(ctx) {
  const event = store.lastEvent(ctx, 'gate.approved');
  return event ? event.seq : 0;
}

function latestRuns(ctx, since) {
  const byScope = new Map();
  for (const event of store.events(ctx, { type: 'diffcheck.run', since })) byScope.set(event.data.scope, event);
  return [...byScope.values()];
}

function itemsOf(ctx, events) {
  const out = new Map();
  for (const event of events) {
    const file = path.join(ctx.feature.dir, ...String(event.data.file || '').split('/'));
    let saved = null;
    try {
      saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      saved = null;
    }
    const fresh = saved && saved.tree === event.data.tree && Array.isArray(saved.weakened);
    const list = fresh ? saved.weakened : (event.data.weakenedKeys || []).map((key) => ({ key, kind: 'unknown', file: '(run the diffcheck again)' }));
    for (const item of list) if (!out.has(item.key)) out.set(item.key, item);
  }
  return [...out.values()];
}

/** The weakened items of the latest runs since the last approval: [{ key, kind, rule, file, line, reason }]. */
function weakenedOpen(ctx) {
  if (!ctx.feature) return [];
  const why = reasons(ctx);
  return itemsOf(ctx, latestRuns(ctx, lastApprovalSeq(ctx))).map((item) => ({
    key: item.key, kind: item.kind, rule: item.rule || '', file: item.file, line: item.line || 0, reason: why.get(item.key) || '',
  })).concat(faultItems(ctx).map((item) => ({ key: item.key, kind: item.kind, rule: item.rule, file: item.file, line: 0, reason: item.reason })));
}

/** The survived faults of the last sabotage run of the open milestone, as weakened items of kind fault-survived. */
function faultItems(ctx) {
  if (!ctx.feature) return [];
  try {
    return require('./sabotage').survivors(ctx).map((f) => ({ key: f.id, store: f.key, kind: 'fault-survived', rule: f.kind || '', file: f.file || '-', line: 0, reason: f.reason }));
  } catch (err) {
    return [];
  }
}

/** Store the reason of one weakened item of the last runs, or of a survived fault (key = fault id): explain(ctx, key, text) -> { seq }. Throws EKEY, ETEXT. */
function explain(ctx, key, text) {
  const reason = String(text || '').replace(/\s+/g, ' ').trim();
  const fault = faultItems(ctx).find((item) => item.key === String(key));
  const known = fault || (KEY.test(String(key)) && itemsOf(ctx, latestRuns(ctx, 0)).some((item) => item.key === key));
  if (!known) throw fail('EKEY', `diffcheck reason: no weakened item with the key ${key} in the last run.`);
  if (reason === '' || reason.length > 300) throw fail('ETEXT', 'diffcheck reason: give a reason of 1 to 300 characters.', 2);
  if (secretscan.scanText(reason).length > 0) throw fail('ETEXT', 'diffcheck reason: the text looks like a secret. Write the reason without it.', 2);
  return ctx.append('weakened.explained', fault ? { key: fault.store, text: reason, kind: 'fault-survived' } : { key, text: reason });
}

function where(item) {
  return item.line ? `${item.file}:${item.line}` : item.file;
}

/** The weakened items that an approval covered: [{ key, kind, rule, file, line, reason, gate }], oldest approval first. */
function weakenedApproved(ctx) {
  if (!ctx.feature) return [];
  const gateOf = new Map();
  for (const event of store.events(ctx, { type: 'gate.approved' })) {
    const keys = event.data && Array.isArray(event.data.weakenedKeys) ? event.data.weakenedKeys : [];
    for (const key of keys) if (typeof key === 'string' && !gateOf.has(key)) gateOf.set(key, String(event.data.gate || '?'));
  }
  if (gateOf.size === 0) return [];
  const known = new Map(itemsOf(ctx, latestRuns(ctx, 0)).filter((item) => item.kind !== 'unknown').map((item) => [item.key, item]));
  const why = reasons(ctx);
  return [...gateOf.keys()].map((key) => {
    const item = known.get(key) || { key, kind: 'unknown', file: '-' };
    return { key, kind: item.kind, rule: item.rule || '', file: item.file, line: item.line || 0, reason: why.get(key) || '', gate: gateOf.get(key) };
  });
}

/** The "Weakened" table for verify.md, as lines: the open items and the items an approval covered. */
function mdSection(ctx) {
  const open = weakenedOpen(ctx);
  const openKeys = new Set(open.map((item) => item.key));
  const items = open.concat(weakenedApproved(ctx).filter((item) => !openKeys.has(item.key)));
  if (items.length === 0) return ['Weakened checks: none.'];
  const lines = ['| key | kind | where | reason | state |', '|---|---|---|---|---|'];
  for (const item of items) {
    const state = item.gate ? `approved at ${item.gate}` : 'open';
    lines.push(`| ${item.key} | ${item.kind}${item.rule ? ' ' + item.rule : ''} | ${where(item)} | ${item.reason ? item.reason.replace(/\|/g, '/') : '(no reason)'} | ${state} |`);
  }
  return lines;
}

/** Hash over the protected files of the repo and their blob ids: 'sha256:<hex>'. */
function protectedHash(ctx) {
  const docs = documents(ctx, 'milestone', null);
  const isProtected = safeGlobs(quality.data().protectedDefaults.concat(docs.protectedGlobs));
  const r = git(ctx.repo.top, ['ls-files', '-s', '-z']);
  const rows = [];
  for (const entry of r.code === 0 ? r.stdout.split('\0') : []) {
    const m = /^\d+ ([0-9a-f]+) \d+\t([\s\S]+)$/.exec(entry);
    if (m && isProtected(m[2])) rows.push(`${m[2]}\0${m[1]}`);
  }
  return 'sha256:' + crypto.createHash('sha256').update(rows.sort().join('\n')).digest('hex');
}

// #endregion

module.exports = {
  SCOPES, FAST_KINDS, MAX_DIFF_BYTES, run, rangeOf, weakenedOpen, weakenedApproved, explain, mdSection, protectedHash, newWarnings, localHost, keyOf, where, itemLine,
  messageFormat: conventions.messageFormat,
};
