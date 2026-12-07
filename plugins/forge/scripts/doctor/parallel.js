'use strict';
const fs = require('node:fs');
const path = require('node:path');

const OLD_WAVE_MS = 24 * 60 * 60 * 1000;

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

/** Pure verdict. facts: { deadLocked: [path], oldWaves: [{ feature, id, hours }], deep: boolean }. */
function judge(facts) {
  const dead = facts.deadLocked || [];
  const old = facts.oldWaves || [];
  const parts = [];
  const fixes = [];
  if (dead.length > 0) {
    parts.push(`${plural(dead.length, 'agent worktree is', 'agent worktrees are')} locked by a process that is gone (${path.basename(dead[0])}${dead.length > 1 ? ', ...' : ''})`);
    fixes.push('run forgectl wave status, then forgectl wave abort; with no open wave: forgectl clean');
  }
  if (old.length > 0) {
    const first = old[0];
    parts.push(`${plural(old.length, 'wave is', 'waves are')} open for more than 24 hours (${first.id} of ${first.feature}, ${first.hours} h)`);
    fixes.push('run forgectl wave status in that feature, then forgectl wave merge or forgectl wave abort');
  }
  if (parts.length > 0) return { status: 'warn', line: 'wave leftovers: ' + parts.join('; '), fix: fixes.join('; ') };
  if (facts.deep) {
    return { status: 'ok', line: 'no wave leftovers. Deep depth uses the Workflow tool', fix: 'if the Workflow tool is missing: forgectl guide deep (part "Fallback")' };
  }
  return { status: 'ok', line: 'no wave leftovers', fix: '' };
}

function deadLocked(repo) {
  const wtsync = require('../lib/wtsync');
  const wtmark = require('../lib/wtmark');
  const root = path.join(wtmark.mainTop(repo), '.claude', 'worktrees') + path.sep;
  return wtsync.lockInfo(repo.top)
    .filter((row) => row.locked && row.pid !== null && !row.alive && path.resolve(row.path).startsWith(root))
    .map((row) => row.path);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch (err) {
    return null;
  }
}

function namesIn(dir) {
  try {
    return fs.readdirSync(dir);
  } catch (err) {
    return [];
  }
}

function oldWaves(controlRoot, nowMs) {
  const out = [];
  for (const feature of namesIn(controlRoot)) {
    const dir = path.join(controlRoot, feature, 'waves');
    for (const name of namesIn(dir).filter((item) => /^w\d+\.json$/.test(item))) {
      const record = readJson(path.join(dir, name));
      if (!record || record.state !== 'open') continue;
      const age = nowMs - Date.parse(record.startedAt);
      if (age > OLD_WAVE_MS) out.push({ feature, id: record.id || name.replace(/\.json$/, ''), hours: Math.floor(age / 3600000) });
    }
  }
  return out;
}

function run(ctx) {
  if (!ctx.repo) return { status: 'ok', line: 'not in a git repository: no waves', fix: '' };
  let dead = [];
  try {
    dead = deadLocked(ctx.repo);
  } catch (err) {
    dead = [];
  }
  const deep = Boolean(ctx.feature && ctx.feature.control && ctx.feature.control.depth === 'deep');
  return judge({ deadLocked: dead, oldWaves: ctx.controlRoot ? oldWaves(ctx.controlRoot, ctx.now().getTime()) : [], deep });
}

module.exports = { name: 'parallel', run, judge };
