'use strict';
const guides = require('../lib/guides');

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

module.exports = {
  name: 'guide',
  summary: 'Print one guide after the tier and depth filter; without a name, the list of guides',
  usage: 'forgectl guide [<name>]',
  needs: { repo: false, feature: false, alive: 'armed' },
  maxLines: 150,
  run(ctx, argv) {
    const name = argv[0];
    if (argv.length === 0) {
      const names = guides.list(ctx);
      ctx.out.line(names.length > 0 ? 'guides: ' + names.join(', ') : 'guides: none in this plugin version');
      if (names.length > 0) ctx.out.line('Print one with: forgectl guide <name>');
      return 0;
    }
    if (argv.length !== 1 || !guides.NAME.test(name)) throw refusal(2, 'forgectl guide: usage: forgectl guide <name>');
    let guide;
    try {
      guide = guides.read(ctx, name);
    } catch (err) {
      if (err.code === 'ENOGUIDE') throw refusal(1, `forgectl guide: no guide "${name}". Guides: ${guides.list(ctx).join(', ') || 'none'}`);
      if (err.code === 'EGUIDE') throw refusal(1, `forgectl guide: the guide "${name}" has a broken filter block (${err.message})`);
      throw err;
    }
    ctx.out.lines(guide.cut ? guide.lines.slice(0, guides.MAX_LINES - 1) : guide.lines);
    if (guide.cut) ctx.out.line(`... the guide "${name}" is longer than ${guides.MAX_LINES} lines and was cut`);
    return 0;
  },
};
