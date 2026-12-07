'use strict';
const deliver = require('../lib/lesson-deliver');

const RESUME_LINES = 3;

module.exports = {
  name: 'lessons',
  order: 60,
  /** One line when candidates wait for the user. */
  status(ctx) {
    const n = deliver.waiting(ctx);
    return n > 0 ? [`lessons: ${n} waiting for the user (/forge:lessons)`] : [];
  },
  /** Older features of this repo that still need a retrospective. */
  next(ctx) {
    return deliver.catchUp(ctx);
  },
  /** Lessons of the phase and the waiting line, at most 3 lines. */
  resume(ctx) {
    return deliver.resumeLines(ctx, { max: RESUME_LINES });
  },
};
