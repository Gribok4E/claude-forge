'use strict';
const fs = require('node:fs');
const gitdir = require('../lib/gitdir');
const lessons = require('../lib/lessons');

function warn(line, fix) {
  return { status: 'warn', line, fix };
}

/** Doctor check of the lessons in the personal folder. It changes nothing. */
function run(ctx) {
  const dir = ctx.personal || ctx.personalDir;
  if (!fs.existsSync(dir)) return { status: 'ok', line: 'no personal lessons yet (the folder is created on first use)', fix: '' };
  const all = lessons.readAll(ctx);
  const active = all.personal.filter((lesson) => !lesson.state).length;
  if (all.broken) return warn('the personal lessons file is damaged: only the seed lessons load', 'the next /forge:lessons accept copies the file aside and starts a new one');
  const outer = gitdir.findRepo(dir);
  if (outer) return warn(`the lessons folder is inside the git work tree ${outer.top}`, 'never commit it: move the personal folder out of the repository or add it to the ignore file');
  const lost = all.unsealed + all.bad;
  if (lost > 0) return warn(`${lost} line${lost === 1 ? ' was' : 's were'} edited by hand and ${lost === 1 ? 'is' : 'are'} not loaded`, 'ask Claude to queue the text again (forgectl lessons queue), then type /forge:lessons accept <n>');
  if (active >= lessons.CAP) return warn(`${active} of ${lessons.CAP} personal lessons: the limit is reached`, 'retire one or promote one to a check: /forge:lessons');
  if (all.pending.length >= lessons.PENDING_CAP) return warn(`${all.pending.length} lesson candidates wait for you: no new candidate can be queued`, 'type /forge:lessons, then accept or drop them');
  return { status: 'ok', line: `${active} of ${lessons.CAP} personal lessons, ${all.seed.length} seed, ${all.pending.length} waiting`, fix: '' };
}

module.exports = { name: 'lessons', run };
