'use strict';

/** Fixture of the typed lessons entry of area 08: it records its calls in ctx.calls. */
module.exports = {
  run(ctx, argv) {
    (ctx.calls = ctx.calls || []).push(argv.slice());
    if (argv[0] === 'accept' && argv.includes('99')) return { code: 1, lines: ['unknown id 99'] };
    if (argv[0] === 'bogus') return { code: 2, lines: ['lessons: unknown sub-command bogus'] };
    if (argv.length === 0 || argv[0] === 'list') return { code: 0, lines: Array.from({ length: 20 }, (_, i) => `lesson line ${i + 1}`) };
    return { code: 0, lines: argv.slice(1).map((id) => `${argv[0]} ${id}: ok`) };
  },
};
