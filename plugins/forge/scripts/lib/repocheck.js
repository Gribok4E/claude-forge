'use strict';
const fs = require('node:fs');
const path = require('node:path');
const gitdir = require('./gitdir');
const gitLib = require('./git');

const FALLBACK_BRANCHES = ['main', 'master', 'develop', 'dev'];
const RULE_FILES = ['CLAUDE.md', 'AGENTS.md', '.editorconfig', 'CONTRIBUTING.md', '.github/pull_request_template.md'];
const CODE_EXTENSIONS = ['.cs', '.fs', '.vb', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.kt', '.swift', '.rb', '.php', '.c', '.h', '.cpp', '.hpp', '.sql'];
const IN_PROGRESS = [
  ['merge', ['MERGE_HEAD']],
  ['rebase', ['rebase-merge', 'rebase-apply']],
  ['cherry-pick', ['CHERRY_PICK_HEAD']],
  ['bisect', ['BISECT_LOG']],
];
const PREFIXES = ['feature/', 'feat/'];
const SLUG_MAX = 40;
const MAX_SCAN_BYTES = 200000;
const MAX_WORKFLOWS = 50;
const SITE_FILES = [/^mkdocs\.ya?ml$/, /^docusaurus\.config\.[a-z]+$/, /^docfx\.json$/, /^\.readthedocs\.ya?ml$/];
const SITE_IN_DOCS = ['conf.py', '_config.yml', '.vitepress'];
const LINT_FILES = [/^\.markdownlint/, /^\.remarkrc/, /^\.vale\.ini$/];
const LINT_WORDS = ['markdownlint', 'remark ', 'vale '];
const STACK_BY_EXT = {
  '.cs': 'dotnet', '.fs': 'dotnet', '.vb': 'dotnet', '.csproj': 'dotnet', '.sln': 'dotnet', '.slnx': 'dotnet',
  '.ts': 'typescript', '.tsx': 'typescript', '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
  '.py': 'python', '.go': 'go', '.java': 'java', '.kt': 'java', '.html': 'web', '.css': 'web',
};
const STACK_BY_NAME = [
  [/^package\.json$/, 'node'],
  [/^(docker-)?compose[^/]*\.ya?ml$/, 'docker'],
  [/^Dockerfile/, 'docker'],
];
const STACK_ORDER = ['dotnet', 'typescript', 'javascript', 'node', 'python', 'go', 'java', 'web', 'docker'];

function git(top, args) {
  return gitLib.git(top, args);
}

function out(top, args) {
  const r = git(top, args);
  return r.code === 0 ? r.stdout.trim() : null;
}

function refExists(top, ref) {
  return git(top, ['show-ref', '--verify', '--quiet', ref]).code === 0;
}

function exists(file) {
  try {
    fs.statSync(file);
    return true;
  } catch (err) {
    return false;
  }
}

function readSmall(file) {
  try {
    if (fs.statSync(file).size > MAX_SCAN_BYTES) return '';
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    return '';
  }
}

function names(dir) {
  try {
    return fs.readdirSync(dir);
  } catch (err) {
    return [];
  }
}

// #region Repo state

function inProgressOf(repo) {
  for (const [name, files] of IN_PROGRESS) {
    if (files.some((file) => exists(path.join(repo.gitDir, file)))) return name;
  }
  return null;
}

function defaultBranchOf(top) {
  const head = out(top, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']);
  if (head) return head.replace(/^origin\//, '');
  for (const name of FALLBACK_BRANCHES) {
    if (refExists(top, 'refs/heads/' + name) || refExists(top, 'refs/remotes/origin/' + name)) return name;
  }
  return null;
}

function baseRefOf(top, branch) {
  if (refExists(top, 'refs/remotes/origin/' + branch)) return 'origin/' + branch;
  return refExists(top, 'refs/heads/' + branch) ? branch : null;
}

function lastFetchOf(repo) {
  for (const dir of [repo.gitDir, repo.commonDir]) {
    try {
      return fs.statSync(path.join(dir, 'FETCH_HEAD')).mtime;
    } catch (err) {
      continue;
    }
  }
  return null;
}

function trackedFiles(top) {
  const r = git(top, ['ls-files', '-z']);
  return r.code === 0 ? r.stdout.split('\0').filter((name) => name !== '') : [];
}

function catalogueExtensions() {
  try {
    const file = path.join(__dirname, '..', '..', 'rules', 'catalogue.json');
    const list = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')).codeExtensions;
    return Array.isArray(list) && list.length > 0 ? list : CODE_EXTENSIONS;
  } catch (err) {
    return CODE_EXTENSIONS;
  }
}

function hasCode(files, extensions) {
  const known = new Set(extensions.map((ext) => String(ext).toLowerCase()));
  return files.some((file) => known.has(path.posix.extname(file).toLowerCase()));
}

/** The stack tags of the tracked files, for example ['dotnet', 'docker']. */
function detectStack(top, files) {
  const found = new Set();
  for (const file of files || trackedFiles(top)) {
    const tag = STACK_BY_EXT[path.posix.extname(file).toLowerCase()];
    if (tag) found.add(tag);
    const base = path.posix.basename(file);
    for (const [pattern, name] of STACK_BY_NAME) if (pattern.test(base)) found.add(name);
  }
  return STACK_ORDER.filter((tag) => found.has(tag));
}

/** The paths git status reports (untracked files too); a rename gives both names. */
function readDirtySet(top) {
  const set = [];
  for (const entry of gitLib.statusPorcelain(top)) {
    for (const name of [entry.path, entry.origPath]) if (name && !set.includes(name)) set.push(name);
  }
  return set;
}

function refusal(code, message) {
  return { code, message };
}

function emptyResult() {
  return {
    ok: false, refusal: null, top: null, branch: null, unborn: false, headSha: null, defaultBranch: null, onDefault: false, base: null,
    lastFetchAt: null, hasRemote: false, inProgress: null, linkedWorktree: false, repoKind: 'new', dirtySet: [], ruleFiles: [], stack: [],
  };
}

/**
 * The git facts intake needs. Never fetches. options: { codeExtensions }.
 * Refusal codes: NO_REPO, DETACHED, IN_PROGRESS.
 */
function inspectRepo(startDir, options) {
  const result = emptyResult();
  const repo = gitdir.findRepo(startDir);
  if (!repo) {
    result.refusal = refusal('NO_REPO', 'Not a git repository. For a new product: ask the user, run "git init -b main", then run intake check again.');
    return result;
  }
  result.top = repo.top;
  result.linkedWorktree = repo.linked;
  result.inProgress = inProgressOf(repo);
  if (result.inProgress) {
    result.refusal = refusal('IN_PROGRESS', `A ${result.inProgress} is in progress. Finish or abort it first.`);
    return result;
  }
  result.branch = gitLib.currentBranch(repo.top);
  if (!result.branch) {
    result.refusal = refusal('DETACHED', 'HEAD is detached. Switch to a branch first.');
    return result;
  }
  result.headSha = gitLib.headSha(repo.top);
  result.unborn = result.headSha === null;
  result.defaultBranch = defaultBranchOf(repo.top) || (result.unborn ? result.branch : null);
  result.onDefault = result.defaultBranch !== null && result.branch === result.defaultBranch;
  result.hasRemote = (out(repo.top, ['remote']) || '') !== '';
  result.lastFetchAt = lastFetchOf(repo);
  if (result.onDefault) {
    result.base = { branch: result.branch, sha: result.headSha };
  } else if (result.defaultBranch) {
    const ref = baseRefOf(repo.top, result.defaultBranch);
    const sha = ref && result.headSha ? gitLib.mergeBase(repo.top, 'HEAD', ref) : null;
    result.base = sha ? { branch: result.defaultBranch, sha } : null;
  }
  const files = result.unborn ? [] : trackedFiles(repo.top);
  const extensions = (options && options.codeExtensions) || catalogueExtensions();
  result.repoKind = !result.unborn && hasCode(files, extensions) ? 'existing' : 'new';
  result.stack = detectStack(repo.top, files);
  result.dirtySet = readDirtySet(repo.top);
  result.ruleFiles = RULE_FILES.filter((name) => exists(path.join(repo.top, ...name.split('/'))));
  result.ok = true;
  return result;
}

// #endregion

// #region Proposals

function datePart(date) {
  const d = date instanceof Date ? date : new Date();
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
}

function words(text) {
  return String(text || '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').split('-').filter(Boolean);
}

/** A slug that starts with the ticket key or the date: 'fin-1234-invoice-export' or '20261206-invoice-export'. */
function makeSlug({ title, ticket, date } = {}) {
  const head = words(ticket).join('-') || datePart(date);
  let slug = head.slice(0, SLUG_MAX);
  for (const word of words(title)) {
    if (slug.length + 1 + word.length > SLUG_MAX) break;
    slug += '-' + word;
  }
  return slug;
}

/** The branch name for a slug: { name, prefix, exists }. The prefix is the most used of feature/ and feat/. */
function proposeBranch(top, slug) {
  const refs = (out(top, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes']) || '').split(/\r?\n/)
    .map((ref) => ref.replace(/^refs\/heads\//, '').replace(/^refs\/remotes\/[^/]+\//, ''));
  let prefix = PREFIXES[0];
  let best = 0;
  for (const candidate of PREFIXES) {
    const count = refs.filter((ref) => ref.startsWith(candidate)).length;
    if (count > best) {
      best = count;
      prefix = candidate;
    }
  }
  const name = prefix + slug;
  return { name, prefix, exists: refExists(top, 'refs/heads/' + name) };
}

// #endregion

// #region Docs path

function configTrue(top, key) {
  return out(top, ['config', '--get', key]) === 'true';
}

function sparseFinding(top, docsRoot) {
  if (!configTrue(top, 'core.sparseCheckout')) return null;
  if (!configTrue(top, 'core.sparseCheckoutCone')) return { kind: 'sparse-unknown', evidence: 'core.sparseCheckout without cone mode' };
  const listed = out(top, ['sparse-checkout', 'list']);
  if (listed === null) return { kind: 'sparse-unknown', evidence: 'git sparse-checkout list failed' };
  const cones = listed.split(/\r?\n/).map((line) => line.trim().replace(/\/+$/, '')).filter(Boolean);
  const inside = cones.some((cone) => docsRoot === cone || docsRoot.startsWith(cone + '/'));
  return inside ? null : { kind: 'sparse', evidence: 'the sparse-checkout cone list has no ' + docsRoot };
}

function workflowTexts(top) {
  const dir = path.join(top, '.github', 'workflows');
  return names(dir).filter((name) => /\.ya?ml$/i.test(name)).sort().slice(0, MAX_WORKFLOWS)
    .map((name) => ({ rel: '.github/workflows/' + name, text: readSmall(path.join(dir, name)) }));
}

function siteFinding(top, docsRoot, workflows) {
  const rootFile = names(top).find((name) => SITE_FILES.some((pattern) => pattern.test(name)));
  if (rootFile) return { kind: 'docs-site', evidence: rootFile };
  const inDocs = SITE_IN_DOCS.find((name) => exists(path.join(top, ...docsRoot.split('/'), name)));
  if (inDocs) return { kind: 'docs-site', evidence: docsRoot + '/' + inDocs };
  const flow = workflows.find((item) => item.text.includes('pages') && item.text.includes(docsRoot));
  return flow ? { kind: 'docs-site', evidence: flow.rel } : null;
}

function packageScripts(top) {
  try {
    const scripts = JSON.parse(readSmall(path.join(top, 'package.json')).replace(/^﻿/, '') || '{}').scripts;
    return scripts && typeof scripts === 'object' ? Object.values(scripts).join('\n') + '\n' : '';
  } catch (err) {
    return '';
  }
}

function hasLintWord(text) {
  return LINT_WORDS.some((word) => (text + ' ').includes(word));
}

function lintFinding(top, workflows) {
  const file = names(top).find((name) => LINT_FILES.some((pattern) => pattern.test(name)));
  if (file) return { kind: 'md-lint', evidence: file };
  const flow = workflows.find((item) => hasLintWord(item.text.replace(/\r?\n/g, ' \n')));
  if (flow) return { kind: 'md-lint', evidence: flow.rel };
  return hasLintWord(packageScripts(top).replace(/\n/g, ' \n')) ? { kind: 'md-lint', evidence: 'package.json scripts' } : null;
}

/** Can forge write its documents under docsRoot: { ok, findings: [{ kind, evidence }] }. Kinds: sparse, sparse-unknown, docs-site, md-lint. */
function checkDocsPath(top, docsRoot) {
  const root = String(docsRoot || 'docs').replace(/\\/g, '/').replace(/\/+$/, '');
  const workflows = workflowTexts(top);
  const findings = [sparseFinding(top, root), siteFinding(top, root, workflows), lintFinding(top, workflows)].filter(Boolean);
  return { ok: findings.length === 0, findings };
}

// #endregion

module.exports = {
  inspectRepo, readDirtySet, makeSlug, proposeBranch, checkDocsPath, detectStack,
  RULE_FILES, FALLBACK_BRANCHES, CODE_EXTENSIONS,
};
