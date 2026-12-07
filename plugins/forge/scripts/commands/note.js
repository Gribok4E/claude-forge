'use strict';

const MAX_CHARS = 500;

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

module.exports = {
  name: 'note',
  summary: 'Save one free note in the ledger',
  usage: 'forgectl note [--] "<text>"',
  run(ctx, argv) {
    const args = argv[0] === '--' ? argv.slice(1) : argv;
    if (argv[0] !== '--' && args.length > 0 && args[0].startsWith('--')) throw refusal(2, 'forgectl note: usage: forgectl note "<text>"');
    const text = args.join(' ').replace(/\s*[\r\n]+\s*/g, ' ').trim();
    if (text === '') throw refusal(2, 'forgectl note: usage: forgectl note "<text>"');
    if (text.length > MAX_CHARS) {
      throw refusal(1, `forgectl note: the note has ${text.length} characters, the limit is ${MAX_CHARS}. Put long text into a document.`);
    }
    const result = require('../lib/store').append(ctx, 'note.added', { text });
    ctx.out.line(`note ${result.control.counters.notes} saved`);
    return 0;
  },
};
