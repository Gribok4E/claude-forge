'use strict';
const lessons = require('./lessons');
const write = require('./lesson-write');
const metrics = require('./metrics');

const SUBS = ['list', 'accept', 'drop', 'retire', 'level', 'promote', 'export', 'metrics'];
const NUMBER = /^[1-9]\d{0,8}$/;
const LESSON_ID = /^([LTF]-[0-9a-f]{6}([0-9a-f]{2})?|S-\d{2})$/;
const COMPACT_AFTER = 3;
const TEXT = {
  accept: 'lessons: name each number, for example /forge:lessons accept 14 16. You approve each lesson.',
  add: 'lessons: "add" is not typed here. Tell Claude the lesson in chat; Claude queues it with forgectl lessons queue --kind lesson --text "<text>"; then type /forge:lessons to read it and /forge:lessons accept <n> to save it.',
  busy: 'lessons: another session is writing the lessons. Try again.',
  ids: 'lessons: name each lesson ID, for example /forge:lessons retire L-3fa2c1',
  level: 'lessons: usage: /forge:lessons level <id> warn|block',
  notRecorded: 'lessons: forge could not record this list, so accept will refuse. Check that the folder "approved" of your forge folder can be written: /forge:doctor',
  foot: 'Type: /forge:lessons accept <n> ...     /forge:lessons drop <n>     /forge:lessons metrics',
};

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many || one + 's'}`;
}

function inClaudeMd(ctx) {
  if (!ctx.repo) return () => false;
  let text = '';
  try {
    text = require('node:fs').readFileSync(require('node:path').join(ctx.repo.top, 'CLAUDE.md'), 'utf8');
  } catch (err) {
    text = '';
  }
  return (fact) => lessons.holdsText(text, fact.text);
}

function headLine(all) {
  const active = all.personal.filter((lesson) => !lesson.state).length;
  const checks = all.personal.filter((lesson) => lesson.state === 'check').length;
  const taste = all.taste.filter((lesson) => !lesson.state).length;
  const facts = all.facts.filter((lesson) => !lesson.state).length;
  const muted = all.muted.length > 0 ? ` (${all.muted.length} muted)` : '';
  return `forge lessons: ${active} of ${lessons.CAP} personal, ${all.seed.length} seed${muted}, ${plural(checks, 'check')}, ${taste} taste, `
    + `${plural(facts, 'fact')} in this repo`;
}

function candidateLines(cand, compact) {
  const kind = (cand.kind || 'lesson').padEnd(6);
  if (cand.kind === 'check') return [`  ${cand.id} ${kind} ${cand.check} "${cand.a}" in ${cand.b}  (from ${cand.from}, level ${cand.level || 'warn'})`];
  const first = `  ${cand.id} ${kind} ${cand.text}`;
  if (compact || cand.kind !== 'lesson') return [first];
  return [first, `${' '.repeat(cand.id.length + 10)}stack=${cand.stack || 'all'} role=${cand.role || 'main'} cause=${cand.cause || 'none'}`];
}

function decisionLines(ctx, all) {
  const table = lessons.counters(ctx);
  return all.personal.filter((lesson) => !lesson.state && table[lesson.id] && table[lesson.id].recurred >= 2)
    .map((lesson) => `  ${lesson.id} came back ${table[lesson.id].recurred} times: /forge:lessons promote ${lesson.id}  or  /forge:lessons retire ${lesson.id}`);
}

function factLines(ctx, all) {
  const held = inClaudeMd(ctx);
  const facts = all.facts.filter((fact) => !fact.state);
  if (!ctx.repo) return ['lessons: project facts need a repo'];
  if (facts.length === 0) return ['forge facts: none in this repo'];
  return [`forge facts: ${facts.length} in this repo`].concat(facts.map((fact) => `  ${fact.id} ${fact.text}${held(fact) ? '  (in CLAUDE.md)' : ''}`));
}

/**
 * The lines of "lessons list". options = { all, facts, typed }. Never throws for a damaged personal folder.
 * @remarks Only typed: true records the shown candidates (markShown): the user typed the list. The list of forgectl is run by Claude and records nothing.
 */
function listLines(ctx, options) {
  const opts = options || {};
  const all = lessons.readAll(ctx);
  if (opts.facts) return factLines(ctx, all);
  const lines = [headLine(all)];
  if (all.pending.length > 0) {
    lines.push('Waiting for you:');
    for (const cand of all.pending) lines.push(...candidateLines(cand, all.pending.length > COMPACT_AFTER));
  }
  const decisions = decisionLines(ctx, all);
  if (decisions.length > 0) lines.push('Needs a decision:', ...decisions);
  if (all.unsealed + all.bad > 0) lines.push(`edited by hand, not loaded: ${plural(all.unsealed + all.bad, 'line')}`);
  lines.push(...require('./lesson-deliver').fileWarnings(ctx, all));
  if (opts.all) {
    for (const lesson of all.personal) lines.push(`  ${lesson.id} ${lesson.text}${lesson.state ? `  (${lesson.state})` : ''}`);
    for (const lesson of all.seed) lines.push(`  ${lesson.id} ${lesson.text}${all.muted.includes(lesson.id) ? '  (muted)' : ''}`);
  }
  if (all.pending.length > 0) {
    lines.push(TEXT.foot);
    if (opts.typed !== true) return lines;
    try {
      write.markShown(ctx, all.pending);
    } catch (err) {
      lines.push(TEXT.notRecorded);
    }
  }
  return lines;
}

/** The lines of the metrics view for the personal folder of a ctx. options = { tier, last }. */
function metricsLines(ctx, options) {
  const all = lessons.readAll(ctx);
  const ids = all.personal.filter((lesson) => !lesson.state).map((lesson) => lesson.id);
  return metrics.view(metrics.read(ctx.personal || ctx.personalDir), Object.assign({ ids }, options));
}

function result(code, lines) {
  return { code, lines };
}

function fromWrite(out) {
  return result(out.ok ? 0 : 1, out.errors.concat(out.lines));
}

function accept(ctx, words) {
  if (words.length === 0 || words.some((word) => !NUMBER.test(word))) return result(1, [TEXT.accept]);
  const out = write.accept(ctx, words);
  const lines = out.refused.map((item) => item.msg).concat(out.saved.map((item) => `saved ${item.n} as ${item.id}: ${(lessons.parseLine(item.line) || {}).text || ''}`));
  return result(out.refused.length > 0 ? 1 : 0, lines);
}

function drop(ctx, words) {
  if (words.length === 0 || words.some((word) => !NUMBER.test(word))) return result(1, ['lessons: name each number, for example /forge:lessons drop 15']);
  return fromWrite(write.drop(ctx, words));
}

function retire(ctx, words) {
  if (words.length === 0 || words.some((word) => !LESSON_ID.test(word))) return result(1, [TEXT.ids]);
  return fromWrite(write.retire(ctx, words));
}

function level(ctx, words) {
  if (words.length !== 2 || !LESSON_ID.test(words[0])) return result(2, [TEXT.level]);
  if (!write.LEVELS.includes(words[1])) return result(2, [TEXT.level]);
  return fromWrite(write.setLevel(ctx, words[0], words[1]));
}

function promote(ctx, words) {
  if (words.length !== 1 || !LESSON_ID.test(words[0])) return result(1, [TEXT.ids.replace('retire', 'promote')]);
  const id = words[0];
  const lesson = lessons.readAll(ctx).personal.find((item) => item.id === id);
  if (!lesson) return result(1, [`lessons: no lesson ${id}`]);
  const count = lessons.counters(ctx)[id] || { loaded: 0, recurred: 0 };
  return result(0, [
    `${id} ${lesson.text}`,
    `loaded in ${plural(count.loaded, 'feature')}, came back ${plural(count.recurred, 'time')}${lesson.state ? `, state ${lesson.state}` : ''}`,
    `Claude: propose a check for ${id}. Choose forbid, require or together; write one bad sample and one good sample; then run:`,
    `forgectl lessons queue --kind check --from ${id} --check <kind> --a "<text>" --b "<glob>" --bad "<sample>" --good "<sample>" --text "<what it checks>"`,
    'When no plain pattern can express the lesson, say so. Full steps: forgectl guide lessons',
  ]);
}

function exportOne(ctx, words) {
  if (words.length !== 1 || !LESSON_ID.test(words[0])) return result(1, [TEXT.ids.replace('retire', 'export')]);
  const out = write.exportLine(ctx, words[0]);
  return out.ok ? result(0, ['Seed line for the plugin author (replace NN):', out.line]) : result(1, out.errors);
}

const HANDLERS = {
  list: (ctx, words) => (words.length === 0 ? result(0, listLines(ctx, { typed: true })) : result(2, ['lessons: "list" takes no word'])),
  accept, drop, retire, level, promote,
  export: exportOne,
  metrics: (ctx) => result(0, metricsLines(ctx)),
};

/**
 * The typed command /forge:lessons: { code: 0 | 1 | 2, lines }. argv = the words after "lessons". Works without a repo and without a feature.
 * @remarks Only typed.js may call it: "accept" is the approval of the user.
 */
function run(ctx, argv) {
  const words = (Array.isArray(argv) ? argv : []).map(String);
  const sub = words[0] || 'list';
  if (sub === 'add') return result(1, [TEXT.add]);
  if (!SUBS.includes(sub)) return result(2, [`lessons: unknown sub-command "${sub.slice(0, 40)}". Use: ${SUBS.join(', ')}`]);
  try {
    return HANDLERS[sub](ctx, words.slice(1));
  } catch (err) {
    if (err && err.code === 'ELOCKED') return result(1, [TEXT.busy]);
    throw err;
  }
}

module.exports = { run, listLines, metricsLines, SUBS, TEXT };
