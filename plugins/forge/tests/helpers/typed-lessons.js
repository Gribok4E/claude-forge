'use strict';
const fs = require('node:fs');
const path = require('node:path');
const L = require('../../scripts/lib/lessons');
const protectedStore = require('../../scripts/lib/protected');

/** Record every sealed line of <personal>/lessons.md as saved (and every muted seed line as retired) by a typed command, as /forge:lessons does. */
function allowPlanted(personal) {
  let text;
  try {
    text = fs.readFileSync(path.join(personal, 'lessons.md'), 'utf8');
  } catch (err) {
    return;
  }
  const records = L.parseFile(text, 'lessons').lessons;
  const saved = records.filter((l) => l.state !== 'muted').map((l) => l.id);
  const retired = records.filter((l) => l.state === 'muted').map((l) => l.id);
  if (saved.length > 0) protectedStore.recordLesson(personal, { sub: 'saved', ids: saved, t: 'test' });
  if (retired.length > 0) protectedStore.recordLesson(personal, { sub: 'retired', ids: retired, t: 'test' });
}

module.exports = { allowPlanted };
