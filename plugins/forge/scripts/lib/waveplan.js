'use strict';

const DEFAULT_RULES = {
  hot: [
    '*.sln', '*.slnx', '*.csproj', 'Directory.*.props', 'Directory.*.targets', 'global.json', 'nuget.config',
    '**/Program.cs', '**/Startup.cs', '**/*DbContext.cs', '**/Migrations/**', '**/*ModelSnapshot.cs', '**/appsettings*.json',
    'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'tsconfig*.json', 'vite.config.*', '**/routes.*', '**/index.ts',
    'dev', 'dev.cmd', 'compose*.y*ml', 'Dockerfile*', '.github/**', 'README.md', 'CLAUDE.md',
  ],
  protected: [
    '.husky/**', '.vscode/**', '.devcontainer/**', '.mcp.json', '.envrc', '.claude/**', '.idea/**', '.npmrc',
    '.pre-commit-config.yaml', '.gitattributes', '.gitignore',
  ],
  width: { perCores: 4, min: 2, max: 4 },
  maxFailedWaves: 2,
  minGain: 1.2,
};
const STOPS = ['tier', 'milestone', 'contracts', 'gate-open', 'open-wave', 'failed-waves', 'gain', 'too-few'];

// #region Globs

function clean(glob) {
  return String(glob || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function prefixOf(glob) {
  const text = clean(glob).toLowerCase();
  const star = text.indexOf('*');
  return star === -1 ? text : text.slice(0, star);
}

/** True when two globs can match the same path: the text before the first "*" of one is a prefix of the other. Case is ignored. */
function globsOverlap(a, b) {
  const x = prefixOf(a);
  const y = prefixOf(b);
  return x.startsWith(y) || y.startsWith(x);
}

function toRegExp(glob) {
  let re = '';
  const text = clean(glob).replace(/\/$/, '/**');
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '*' && text[i + 1] === '*') {
      i += 1;
      if (text[i + 1] === '/') {
        i += 1;
        re += '(?:.*/)?';
      } else {
        re += '.*';
      }
    } else if (ch === '*') {
      re += '[^/]*';
    } else if (ch === '?') {
      re += '[^/]';
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp('^' + re + '$', 'i');
}

/** True when a pattern matches a path (or the glob of a task, read as a path). A pattern without "/" matches the last name. */
function matches(pattern, target) {
  const pat = clean(pattern);
  const rel = clean(target);
  if (pat === '' || rel === '') return false;
  const subject = pat.replace(/\/$/, '').includes('/') ? rel : rel.split('/').pop();
  return toRegExp(pat).test(subject) || toRegExp(pat.replace(/\/$/, '') + '/**').test(rel);
}

function firstHit(patterns, globs) {
  for (const glob of globs) {
    if ((patterns || []).some((pattern) => matches(pattern, glob))) return glob;
  }
  return null;
}

// #endregion

// #region Rules

function listOf(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim() !== '') : [];
}

/** The rules with the defaults filled in. */
function withDefaults(rules) {
  const given = rules && typeof rules === 'object' ? rules : {};
  const width = Object.assign({}, DEFAULT_RULES.width, given.width);
  return {
    hot: Array.isArray(given.hot) ? listOf(given.hot) : DEFAULT_RULES.hot.slice(),
    protected: Array.isArray(given.protected) ? listOf(given.protected) : DEFAULT_RULES.protected.slice(),
    width,
    maxFailedWaves: Number.isInteger(given.maxFailedWaves) ? given.maxFailedWaves : DEFAULT_RULES.maxFailedWaves,
    minGain: typeof given.minGain === 'number' ? given.minGain : DEFAULT_RULES.minGain,
  };
}

/** Builders that may run at once on a machine with this many cores. */
function widthFor(cpus, rules, maxParallel) {
  const w = withDefaults(rules).width;
  const cores = Number.isFinite(cpus) && cpus > 0 ? cpus : 1;
  const byCores = Math.min(w.max, Math.max(w.min, Math.floor(cores / w.perCores)));
  return Number.isInteger(maxParallel) && maxParallel > 0 ? Math.min(byCores, maxParallel) : byCores;
}

/** A milestone as a number: 'M2', 'm2' and 2 give 2; anything else gives null. */
function milestoneNumber(value) {
  if (Number.isInteger(value)) return value;
  const m = /^m?(\d{1,2})$/i.exec(String(value === null || value === undefined ? '' : value).trim());
  return m ? Number(m[1]) : null;
}

// #endregion

// #region Plan

function globalStop(input, rules, mine, states) {
  if (input.tier === 'S' || input.tier === 'quick' || input.kind === 'quick') return 'tier';
  const current = milestoneNumber(input.current);
  if (current !== null && current !== milestoneNumber(input.milestone)) return 'milestone';
  if (mine.length === 0) return 'too-few';
  if (states[mine[0].id] !== 'done') return 'contracts';
  if (input.gateOpen) return 'gate-open';
  if (input.openWave) return 'open-wave';
  const history = input.history || {};
  if ((history.failedInMilestone || 0) >= rules.maxFailedWaves) return 'failed-waves';
  const gains = listGains(history.lastGains);
  if (gains.length >= 2 && gains.slice(-2).every((gain) => gain < rules.minGain)) return 'gain';
  return null;
}

function listGains(value) {
  return Array.isArray(value) ? value.filter((gain) => typeof gain === 'number') : [];
}

function underDocs(glob, docsRel) {
  if (!docsRel) return false;
  const docs = clean(docsRel).toLowerCase().replace(/\/+$/, '');
  const prefix = prefixOf(glob).replace(/\/+$/, '');
  return prefix === docs || prefix.startsWith(docs + '/');
}

function needsStack(task, coverage) {
  const map = coverage || {};
  return (task.covers || []).some((id) => map[id] && map[id].level === 'e2e');
}

/** Why a candidate cannot run in a wave at all, or null. */
function mainReason(task, input, hot, protectedGlobs) {
  if (task.size !== 'M' && task.size !== 'L') return 'size-' + String(task.size || 'none').toLowerCase();
  if (task.parallelSafe !== true) return 'not-parallel-safe';
  if (task.kit === true) return 'kit';
  const files = listOf(task.files);
  if (files.length === 0) return 'no-files';
  const docs = files.find((glob) => underDocs(glob, input.docsRel));
  if (docs) return 'docs-path:' + docs;
  const guarded = firstHit(protectedGlobs, files);
  if (guarded) return 'protected:' + guarded;
  const hit = firstHit(hot, files);
  if (hit) return 'hot:' + hit;
  return needsStack(task, input.coverage) ? 'needs-stack' : null;
}

function openDependency(task, all, states) {
  const blocker = all.find((other) => other.enabling === task.id && states[other.id] !== 'done');
  return blocker ? blocker.id : null;
}

function overlapWith(task, kept) {
  for (const other of kept) {
    for (const mine of task.files) {
      const theirs = other.files.find((glob) => globsOverlap(mine, glob));
      if (!theirs) continue;
      const longer = prefixOf(mine).length >= prefixOf(theirs).length ? mine : theirs;
      return `overlap:${other.id}:${clean(longer).slice(0, prefixOf(longer).length) || clean(longer)}`;
    }
  }
  return null;
}

function cardOf(task) {
  return { task: task.id, title: task.title || '', size: task.size, files: listOf(task.files) };
}

/**
 * The independence rule: planWave({ tier, milestone, current, tasks, states, coverage, rules, recipeHot, contractProtected, cpus, maxParallel,
 * history, docsRel, gateOpen, openWave }) -> { wave: [T], main: [{ task, reason }], later: [{ task, reason }], width, stop, cards, hot, protected }.
 * Pure. states: { T: 'new' | 'started' | 'done' }. stop is null or one of STOPS; with a stop the wave is empty.
 */
function planWave(input) {
  const rules = withDefaults(input.rules);
  const hot = rules.hot.concat(listOf(input.recipeHot), listOf(input.contractProtected));
  const states = input.states || {};
  const wanted = milestoneNumber(input.milestone);
  const all = Array.isArray(input.tasks) ? input.tasks : [];
  const mine = all.filter((task) => milestoneNumber(task.milestone) === wanted);
  const width = widthFor(input.cpus, rules, input.maxParallel);
  const out = { milestone: wanted, wave: [], main: [], later: [], width, stop: null, cards: [], hot, protected: rules.protected };
  out.stop = globalStop(input, rules, mine, states);
  if (out.stop) return out;
  const kept = [];
  for (const task of mine) {
    const state = states[task.id] || 'new';
    if (state === 'done') continue;
    const reason = state !== 'new' ? 'state-' + state : mainReason(task, input, hot, rules.protected);
    if (reason) {
      out.main.push({ task: task.id, reason });
      continue;
    }
    const blocker = openDependency(task, all, states);
    const clash = blocker ? null : overlapWith(task, kept);
    if (blocker) out.later.push({ task: task.id, reason: 'waits:' + blocker });
    else if (clash) out.later.push({ task: task.id, reason: clash });
    else if (kept.length >= width) out.later.push({ task: task.id, reason: 'width' });
    else kept.push(task);
  }
  if (kept.length < 2) {
    out.stop = 'too-few';
    for (const task of kept) out.main.push({ task: task.id, reason: 'alone' });
    return out;
  }
  out.wave = kept.map((task) => task.id);
  out.cards = kept.map(cardOf);
  return out;
}

// #endregion

module.exports = { planWave, globsOverlap, matches, widthFor, withDefaults, milestoneNumber, DEFAULT_RULES, STOPS };
