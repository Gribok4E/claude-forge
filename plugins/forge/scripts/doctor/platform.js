'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const paths = require('../lib/paths');

/** True when the volume of the repo tells "HEAD" from "head"; null when it cannot be probed. */
function caseSensitive(repo) {
  if (!repo) return null;
  try {
    fs.statSync(path.join(repo.gitDir, 'HEAD'));
  } catch (err) {
    return null;
  }
  try {
    fs.statSync(path.join(repo.gitDir, 'head'));
    return false;
  } catch (err) {
    return true;
  }
}

/** core.autocrlf of the repo config file, or null when it is not set there. Starts no process. */
function autocrlf(repo) {
  if (!repo) return null;
  try {
    const found = /^\s*autocrlf\s*=\s*(\S+)\s*$/im.exec(fs.readFileSync(path.join(repo.commonDir, 'config'), 'utf8'));
    return found ? found[1].toLowerCase() : null;
  } catch (err) {
    return null;
  }
}

function clashes(ctx) {
  if (!ctx.repo) return [];
  const wanted = ['docs'];
  if (ctx.feature && ctx.feature.docsRel) wanted.push(ctx.feature.docsRel);
  return [...new Set(wanted.flatMap((rel) => paths.findDir(ctx.repo.top, rel).clash))];
}

/** Pure verdict. facts: { os, inRepo, sensitive, autocrlf, clash: [names] }. */
function judge(facts) {
  if (!facts.inRepo) return { status: 'ok', line: `${facts.os}, not in a git repository`, fix: '' };
  const volume = facts.sensitive === null ? 'unknown' : (facts.sensitive ? 'case-sensitive' : 'case-insensitive');
  const line = `${facts.os}, volume ${volume}, core.autocrlf in the repo config: ${facts.autocrlf || 'not set'}`;
  if (facts.sensitive && facts.clash.length > 0) {
    return {
      status: 'warn', line: `two docs folders differ by letter case only: ${facts.clash.join(', ')}`,
      fix: 'merge them into one folder; on Windows and macOS only one of them exists',
    };
  }
  return { status: 'ok', line, fix: '' };
}

function run(ctx) {
  return judge({
    os: `${process.platform} ${os.release()} ${process.arch}`, inRepo: Boolean(ctx.repo),
    sensitive: caseSensitive(ctx.repo), autocrlf: autocrlf(ctx.repo), clash: clashes(ctx),
  });
}

module.exports = { name: 'platform', quick: true, run, judge, caseSensitive, autocrlf };
