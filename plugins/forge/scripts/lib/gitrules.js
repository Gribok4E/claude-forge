'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { git, isAncestor, mergeBase } = require('./git');

const PROTECTED = new Set(['main', 'master', 'develop', 'dev', 'trunk']);
const PROTECTED_PREFIX = ['release/', 'hotfix/'];
const KNOWN_REMOTES = ['origin', 'upstream'];
const TYPES = ['feat', 'fix', 'test', 'docs', 'refactor', 'chore'];
const SEEN_TYPES = TYPES.concat(['build', 'ci', 'perf', 'style', 'revert']);
const TEMPLATES = ['{ticket} {text}', '{ticket}: {text}', '{type}: {text}', '{type}: {text} ({ticket})', '{text}'];
const TICKET = '[A-Z][A-Z0-9]+-\\d+';
const MAX_SUBJECT = 72;
const HISTORY = 20;
const WIN_SHARE = 0.6;
const GLOBAL_VALUE = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env', '--attr-source']);
const LONG_VALUE = new Set(['--message', '--file', '--author', '--date', '--reuse-message', '--reedit-message', '--fixup', '--squash', '--template', '--cleanup', '--pathspec-from-file', '--trailer']);
const SHORT_VALUE = 'mFCct';
const WRAPPERS = new Set(['env', 'command', 'sudo', 'time', 'nohup', 'exec']);
const ADD_ALL = new Set(['-A', '--all', '-u', '--update', '.', ':/', '*', '--no-ignore-removal']);

const MESSAGES = {
  'protected-branch': (f) => `forge: commit refused: ${f.branch} is a protected branch. Work on the feature branch.`,
  'amend-published': () => 'forge: commit refused: the last commit is already on a remote branch. Make a new commit instead of --amend.',
  'no-verify': () => "forge: commit refused: --no-verify skips the repo's own checks. Fix what the hook reports, or tell the user.",
  'no-sign': () => 'forge: commit refused: forge never turns commit signing off. If signing fails, stop and tell the user.',
  'add-all': () => 'forge: commit refused: stage explicit paths (git add -- <path> ...), never -a, -A, "." or -u.',
};

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function out(top, args) {
  const r = git(top, args);
  return r.code === 0 ? r.stdout.trim() : null;
}

function linesOf(text) {
  return String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function configGet(top, key, type) {
  return out(top, type ? ['config', '--get', '--type=' + type, key] : ['config', '--get', key]);
}

function refOf(base) {
  if (base && typeof base === 'object') return typeof base.ref === 'string' && base.ref !== '' ? base.ref : null;
  return typeof base === 'string' && base !== '' ? base : null;
}

function localName(ref, remotes) {
  for (const remote of remotes) {
    if (ref.startsWith(remote + '/')) return ref.slice(remote.length + 1);
  }
  return ref;
}

/** True for main, master, develop, dev, trunk, release/*, hotfix/*, the base and the extra names. options: { base, extra, remote }. */
function isProtected(name, options) {
  const o = options || {};
  if (typeof name !== 'string' || name === '') return false;
  if (PROTECTED.has(name) || PROTECTED_PREFIX.some((prefix) => name.startsWith(prefix))) return true;
  if ((o.extra || []).includes(name)) return true;
  const ref = refOf(o.base);
  if (ref === null) return false;
  return name === ref || name === localName(ref, KNOWN_REMOTES.concat(o.remote ? [o.remote] : []));
}

function branchExists(top, name) {
  return git(top, ['show-ref', '--verify', '--quiet', 'refs/heads/' + name]).code === 0;
}

/** Can forge make branches under forge/<feature>/: { ok, blocker }. A branch named forge or forge/<feature> blocks them. */
function refPrefixFree(top, feature) {
  for (const name of ['forge', 'forge/' + feature]) {
    if (branchExists(top, name)) return { ok: false, blocker: name };
  }
  return { ok: true, blocker: null };
}

function typeGroup(list) {
  return `(?:${list.join('|')})(?:\\([^)]*\\))?!?`;
}

function classOf(subject) {
  const type = typeGroup(SEEN_TYPES);
  if (new RegExp(`^${type}: .+ \\(${TICKET}\\)$`).test(subject)) return '{type}: {text} ({ticket})';
  if (new RegExp(`^${type}: \\S`).test(subject)) return '{type}: {text}';
  if (new RegExp(`^${TICKET}: \\S`).test(subject)) return '{ticket}: {text}';
  if (new RegExp(`^${TICKET} \\S`).test(subject)) return '{ticket} {text}';
  return '{text}';
}

function hasCommitlint(top) {
  let names = [];
  try {
    names = fs.readdirSync(top);
  } catch (err) {
    names = [];
  }
  if (names.some((name) => /^(?:commitlint\.config\.[a-z]+|\.commitlintrc(?:\.[a-z]+)?)$/.test(name))) return true;
  try {
    return /commitlint/.test(fs.readFileSync(path.join(top, '.husky', 'commit-msg'), 'utf8'));
  } catch (err) {
    return false;
  }
}

function sample(template) {
  return template.replace('{ticket}', 'ABC-12').replace('{type}', 'feat').replace('{text}', 'Add the refund endpoint');
}

/** The commit subject form of a repo: { template, needsTicket, example, source }. Reads the last 20 subjects of baseRef and the commit lint files. */
function detectMessage(top, baseRef) {
  const ref = refOf(baseRef) || 'HEAD';
  const subjects = linesOf(out(top, ['log', '-' + HISTORY, '--no-merges', '--format=%s', ref, '--']));
  const counts = new Map();
  for (const subject of subjects) counts.set(classOf(subject), (counts.get(classOf(subject)) || 0) + 1);
  const need = Math.max(1, Math.ceil(subjects.length * WIN_SHARE));
  const winner = TEMPLATES.find((template) => template !== '{text}' && (counts.get(template) || 0) >= need) || null;
  let template = winner || '{text}';
  let source = subjects.length === 0
    ? `no commit on ${ref}`
    : `${counts.get(template) || 0} of ${subjects.length} subjects on ${ref}`;
  if (winner === null && hasCommitlint(top)) {
    template = '{type}: {text}';
    source = 'a commitlint file in the repository';
  }
  if (configGet(top, 'commit.template')) source += '; commit.template is set';
  const example = subjects.find((subject) => classOf(subject) === template && template !== '{text}') || sample(template);
  return { template, needsTicket: template.includes('{ticket}'), example, source };
}

function messageOf(control) {
  const stored = control && control.extra && control.extra.git ? control.extra.git : {};
  const message = stored.message && typeof stored.message === 'object' ? stored.message : {};
  return {
    template: TEMPLATES.includes(message.template) ? message.template : '{text}',
    coAuthor: stored.coAuthor === 'none' ? 'none' : 'default',
  };
}

/** A commit subject in the stored form, at most 72 characters. Throws ETYPE, ETEXT, ENOTICKET. */
function subject(control, parts) {
  const p = parts || {};
  const { template } = messageOf(control);
  const text = String(p.text === undefined || p.text === null ? '' : p.text).replace(/\s+/g, ' ').trim();
  if (text === '') throw fail('ETEXT', 'a commit subject needs a text');
  if (template.includes('{type}') && !TYPES.includes(p.type)) throw fail('ETYPE', `the commit type must be one of: ${TYPES.join(' ')}`);
  const ticket = control && typeof control.ticket === 'string' ? control.ticket.trim() : '';
  if (template.includes('{ticket}') && ticket === '') throw fail('ENOTICKET', 'the commit subjects of this repository need a ticket and the feature has none');
  const fixed = template.replace('{ticket}', ticket).replace('{type}', p.type || '');
  const room = MAX_SUBJECT - (fixed.length - '{text}'.length);
  return fixed.replace('{text}', () => (text.length > room ? text.slice(0, Math.max(1, room)).trimEnd() : text));
}

function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function patternOf(template) {
  const source = escapeRe(template)
    .replace('\\{ticket\\}', TICKET)
    .replace('\\{type\\}', typeGroup(TYPES))
    .replace('\\{text\\}', '\\S.*');
  return new RegExp('^' + source + '$');
}

/** Subjects of from..to that break a rule: [{ sha, subject, problem }]. Merge commits are skipped. */
function checkSubjects(top, options) {
  const o = options || {};
  const { template, coAuthor } = messageOf(o.control);
  const pattern = patternOf(template);
  const r = git(top, ['log', '--no-merges', '--format=%H%x00%s%x00%B%x01', `${o.from}..${o.to || 'HEAD'}`, '--']);
  if (r.code !== 0) throw fail('EGIT', `the commits ${o.from}..${o.to || 'HEAD'} cannot be read`);
  const found = [];
  for (const record of r.stdout.split('\x01')) {
    const [sha, title, body] = record.replace(/^\s+/, '').split('\0');
    if (!sha || title === undefined) continue;
    const add = (problem) => found.push({ sha: sha.slice(0, 7), subject: title, problem });
    if (/^(?:fixup!|squash!|amend!|wip\b)/i.test(title)) add('fixup or wip');
    else if (!pattern.test(title)) add('pattern');
    if (title.length > MAX_SUBJECT) add('longer than 72');
    if (coAuthor === 'none' && /^co-authored-by:/im.test(body || '')) add('co-author trailer');
  }
  return found;
}

function keyFileOf(value) {
  if (!value || /^(?:key::|ssh-|ecdsa-|sk-)/.test(value)) return null;
  return value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value;
}

/** Commit signing state: { on, format, keyFile, keyFileExists }. keyFileExists is null when the key is not a file. */
function signing(top) {
  const on = configGet(top, 'commit.gpgsign', 'bool') === 'true';
  const format = (configGet(top, 'gpg.format') || 'openpgp').toLowerCase();
  const keyFile = format === 'ssh' ? keyFileOf(configGet(top, 'user.signingkey')) : null;
  return { on, format, keyFile, keyFileExists: keyFile === null ? null : fs.existsSync(keyFile) };
}

/** Are user.name and user.email set: { name, email }. Booleans only, never the values. */
function identity(top) {
  return { name: Boolean(configGet(top, 'user.name')), email: Boolean(configGet(top, 'user.email')) };
}

/** True when a remote branch holds the commit. */
function isPublished(top, sha) {
  const r = git(top, ['branch', '-r', '--contains', sha]);
  return r.code === 0 && r.stdout.trim() !== '';
}

function remotes(top) {
  return linesOf(out(top, ['remote']));
}

/** The remote of a feature: the stored one, else the remote that the base ref names, else the only remote; null without one. */
function remoteName(top, control) {
  const known = remotes(top);
  const stored = control && control.extra && control.extra.git ? control.extra.git.remote : null;
  if (typeof stored === 'string' && known.includes(stored)) return stored;
  const ref = refOf(control && control.base);
  const named = ref === null ? undefined : known.find((remote) => ref.startsWith(remote + '/'));
  if (named) return named;
  if (known.includes('origin')) return 'origin';
  return known.length === 1 ? known[0] : null;
}

function resolves(top, ref) {
  return git(top, ['rev-parse', '--verify', '--quiet', ref + '^{commit}']).code === 0;
}

function gitVersion(top) {
  const found = /(\d+)\.(\d+)/.exec(out(top, ['--version']) || '');
  return found ? [Number(found[1]), Number(found[2])] : [0, 0];
}

function rehearse(top, ref) {
  const version = gitVersion(top);
  if (version[0] < 2 || (version[0] === 2 && version[1] < 38)) return null;
  const r = git(top, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', 'HEAD', ref]);
  if (r.code !== 0 && r.code !== 1) return null;
  const conflicts = r.code === 0 ? [] : r.stdout.split('\0').slice(1).filter(Boolean);
  return { ok: r.code === 0, conflicts: [...new Set(conflicts)].sort() };
}

function fetchedAt(top) {
  const rel = out(top, ['rev-parse', '--git-path', 'FETCH_HEAD']);
  if (!rel) return null;
  try {
    return fs.statSync(path.resolve(top, rel)).mtime.toISOString();
  } catch (err) {
    return null;
  }
}

function changedSince(top, from, to) {
  const r = git(top, ['diff', '--name-only', '-z', from, to, '--']);
  return r.code === 0 ? r.stdout.split('\0').filter(Boolean) : [];
}

function ownPublished(top, ref) {
  const first = linesOf(out(top, ['rev-list', '--reverse', `${ref}..HEAD`]))[0];
  return first ? isPublished(top, first) : false;
}

/**
 * Where the branch stands against its base: { known, remote, base, ref, sha, behind, ahead, fetchedAt, overlap, rehearsal, published }.
 * Runs no network command and does not touch the working tree. Throws ENOBASE when no base is stored.
 */
function baseState(ctx) {
  const control = ctx.feature ? ctx.feature.control : null;
  const stored = refOf(control && control.base);
  if (stored === null) throw fail('ENOBASE', 'no base branch is stored');
  const top = ctx.repo.top;
  const named = remoteName(top, control);
  const base = localName(stored, named ? [named] : []);
  const remoteRef = named ? `${named}/${base}` : null;
  const useRemote = remoteRef !== null && resolves(top, 'refs/remotes/' + remoteRef);
  const ref = useRemote ? remoteRef : base;
  const state = {
    known: false, remote: useRemote ? named : null, base, ref, sha: null, behind: null, ahead: null,
    fetchedAt: useRemote ? fetchedAt(top) : null, overlap: [], rehearsal: null, published: false,
  };
  if (!resolves(top, ref)) return state;
  const counts = /^(\d+)\s+(\d+)$/.exec(out(top, ['rev-list', '--left-right', '--count', `${ref}...HEAD`]) || '');
  if (!counts) return state;
  const fork = mergeBase(top, ref, 'HEAD');
  const theirs = fork ? new Set(changedSince(top, fork, ref)) : new Set();
  return Object.assign(state, {
    known: true,
    sha: out(top, ['rev-parse', '--short=7', ref + '^{commit}']),
    behind: Number(counts[1]),
    ahead: Number(counts[2]),
    overlap: fork ? changedSince(top, fork, 'HEAD').filter((name) => theirs.has(name)).sort() : [],
    rehearsal: rehearse(top, ref),
    published: ownPublished(top, ref),
  });
}

/** 'none' (no remote copy), 'same', 'ahead', 'behind' or 'diverged': the branch against <remote>/<branch>. */
function remoteCopy(top, remote, branch) {
  const ref = `refs/remotes/${remote}/${branch}`;
  if (!remote || !branch || !resolves(top, ref)) return 'none';
  const mineHasTheirs = isAncestor(top, ref, 'HEAD');
  const theirsHasMine = isAncestor(top, 'HEAD', ref);
  if (mineHasTheirs && theirsHasMine) return 'same';
  if (mineHasTheirs) return 'ahead';
  return theirsHasMine ? 'behind' : 'diverged';
}

function splitCommand(command) {
  const text = String(command || '');
  const list = [];
  let words = [];
  let word = null;
  let quote = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endSegment = () => {
    endWord();
    if (words.length > 0) list.push(words);
    words = [];
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < text.length) word += text[i += 1];
      else word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      if (word === null) word = '';
    } else if (ch === '\\' && i + 1 < text.length) {
      word = (word || '') + text[i += 1];
    } else if ('\n\r;|&()'.includes(ch)) {
      endSegment();
    } else if (/\s/.test(ch)) {
      endWord();
    } else {
      word = (word || '') + ch;
    }
  }
  endSegment();
  return list;
}

function gitCall(words) {
  let i = 0;
  while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]) || WRAPPERS.has(words[i]))) i += 1;
  if (i >= words.length || !/^(?:.*[\\/])?git(?:\.exe)?$/i.test(words[i])) return null;
  const call = { sub: null, args: [], noSign: false };
  for (i += 1; i < words.length; i += 1) {
    const word = words[i];
    if (!word.startsWith('-')) {
      call.sub = word;
      call.args = words.slice(i + 1);
      break;
    }
    if (word === '-c' && /^commit\.gpgsign=(?:false|0|no|off)$/i.test(words[i + 1] || '')) call.noSign = true;
    if (GLOBAL_VALUE.has(word)) i += 1;
  }
  return call.sub === null ? null : call;
}

function commitFlags(args) {
  const flags = { amend: false, noVerify: false, noSign: false, all: false };
  let rest = false;
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i];
    if (rest || !word.startsWith('-')) {
      if (word === '.' || word === ':/') flags.all = true;
    } else if (word === '--') {
      rest = true;
    } else if (word.startsWith('--')) {
      const name = word.split('=')[0];
      if (name === '--amend') flags.amend = true;
      if (name === '--no-verify') flags.noVerify = true;
      if (name === '--no-gpg-sign') flags.noSign = true;
      if (name === '--all') flags.all = true;
      if (LONG_VALUE.has(name) && !word.includes('=')) i += 1;
    } else {
      for (let j = 1; j < word.length; j += 1) {
        const letter = word[j];
        if (letter === 'n') flags.noVerify = true;
        if (letter === 'a') flags.all = true;
        if (SHORT_VALUE.includes(letter)) {
          if (j === word.length - 1) i += 1;
          break;
        }
        if (letter === 'S' || letter === 'u') break;
      }
    }
  }
  return flags;
}

/**
 * Check a shell command that holds a git commit: null or { rule, message }. facts: { branch, base, headPublished }.
 * Rules: protected-branch, amend-published, no-verify, no-sign, add-all. Text matching, best effort.
 */
function checkCommitCommand(command, facts) {
  const f = facts || {};
  const calls = splitCommand(command).map(gitCall).filter(Boolean);
  const commits = calls.filter((call) => call.sub === 'commit').map((call) => Object.assign({}, call, commitFlags(call.args)));
  if (commits.length === 0) return null;
  const hit = (rule) => ({ rule, message: MESSAGES[rule](f) });
  if (isProtected(f.branch, { base: f.base })) return hit('protected-branch');
  if (f.headPublished && commits.some((call) => call.amend)) return hit('amend-published');
  if (commits.some((call) => call.noVerify)) return hit('no-verify');
  if (calls.some((call) => call.noSign) || commits.some((call) => call.noSign)) return hit('no-sign');
  const addsAll = calls.some((call) => call.sub === 'add' && call.args.some((word) => ADD_ALL.has(word)));
  if (addsAll || commits.some((call) => call.all)) return hit('add-all');
  return null;
}

/** The text without the user and token part of URLs. */
function stripCredentials(text) {
  return String(text)
    .replace(/\b(https?:\/\/)[^\s/@]+@/gi, '$1')
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]*@/gi, '$1');
}

module.exports = {
  isProtected, refPrefixFree, detectMessage, subject, checkSubjects, signing, identity, isPublished, baseState,
  checkCommitCommand, stripCredentials, remoteName, remoteCopy, TYPES, TEMPLATES, MESSAGES,
};
