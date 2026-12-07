'use strict';
const doctor = require('../commands/doctor');

const FLAGS = new Set(['--quick', '--report', '--json', '--repair']);

/** Entry module of the skill doctor: runs the doctor runner in this process. Words that are no flag are ignored. */
function run(ctx, argv) {
  return doctor.run(ctx, (argv || []).filter((arg) => FLAGS.has(arg)));
}

module.exports = { name: 'doctor', run };
