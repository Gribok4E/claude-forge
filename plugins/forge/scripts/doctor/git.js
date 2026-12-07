'use strict';
const fs = require('node:fs');
const path = require('node:path');
const proc = require('../lib/proc');

const MIN = [2, 30];

function parse(text) {
  const found = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(text || ''));
  return found ? [Number(found[1]), Number(found[2])] : null;
}

/** True when the repo config turns the reftable ref storage on. Reads the config file, starts no process. */
function usesReftable(repo) {
  if (!repo) return false;
  try {
    return /^\s*refstorage\s*=\s*reftable\s*$/im.test(fs.readFileSync(path.join(repo.commonDir, 'config'), 'utf8'));
  } catch (err) {
    return false;
  }
}

/** Pure verdict. facts: { code, stdout, reftable }. */
function judge(facts) {
  const need = MIN.join('.');
  if (facts.code !== 0) return { status: 'fail', line: 'git not found on PATH', fix: `install git ${need} or newer and start a new session` };
  const version = parse(facts.stdout);
  const text = String(facts.stdout).trim().replace(/^git version\s+/, '');
  if (!version) return { status: 'fail', line: `git prints no version: "${text}"`, fix: `install git ${need} or newer` };
  if (version[0] < MIN[0] || (version[0] === MIN[0] && version[1] < MIN[1])) {
    return { status: 'fail', line: `git ${text} is too old (need ${need})`, fix: `update git to ${need} or newer` };
  }
  if (facts.reftable) {
    return { status: 'warn', line: 'forge starts git to read the branch here: slower hooks', fix: 'nothing to do: this repository uses extensions.refStorage=reftable' };
  }
  return { status: 'ok', line: `git ${text}`, fix: '' };
}

function run(ctx) {
  const r = proc.run('git', ['--version'], { timeoutMs: 4000 });
  return judge({ code: r.code, stdout: r.stdout, reftable: usesReftable(ctx.repo) });
}

module.exports = { name: 'git', run, judge, usesReftable };
