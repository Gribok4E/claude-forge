'use strict';
const fs = require('node:fs');
const path = require('node:path');
const L = require('../../scripts/lib/lessons');
const protectedStore = require('../../scripts/lib/protected');

/** Record every sealed line of <personal>/lessons.md in the protected log with its state and level, as /forge:lessons does. */
function allowPlanted(personal) {
  let text;
  try {
    text = fs.readFileSync(path.join(personal, 'lessons.md'), 'utf8');
  } catch (err) {
    return;
  }
  const records = L.parseFile(text, 'lessons').lessons;
  const rows = [];
  const saved = records.filter((l) => l.state !== 'muted').map((l) => l.id);
  const retired = records.filter((l) => l.state === 'muted' || l.state === 'retired').map((l) => l.id);
  if (saved.length > 0) rows.push({ sub: 'saved', ids: saved, t: 'test' });
  if (retired.length > 0) rows.push({ sub: 'retired', ids: retired, t: 'test' });
  for (const l of records.filter((item) => item.state === 'check')) {
    rows.push({ sub: 'promoted', ids: [l.id], check: l.check, a: l.a, b: l.b, bad: l.bad, good: l.good, level: l.level, t: 'test' });
  }
  protectedStore.recordLesson(personal, rows);
}

/** The user types /forge:lessons and reads every pending candidate. */
function showPending(ctx) {
  require('../../scripts/lib/lesson-write').markShown(ctx, L.readAll(ctx).pending);
}

/** The user reads the list, then accepts. */
function acceptShown(ctx, numbers) {
  showPending(ctx);
  return require('../../scripts/lib/lesson-write').accept(ctx, numbers);
}

module.exports = { allowPlanted, showPending, acceptShown };
