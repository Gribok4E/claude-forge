'use strict';
const guides = require('../lib/guides');

const LIST_WIDTH = 200;

function listLines(label, names) {
  const lines = [];
  let line = label + ':';
  names.forEach((name, i) => {
    const part = ' ' + name + (i < names.length - 1 ? ',' : '');
    if (line.length + part.length > LIST_WIDTH) {
      lines.push(line);
      line = ' ';
    }
    line += part;
  });
  return lines.concat(line);
}

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

module.exports = {
  name: 'guide',
  summary: 'Print one guide or stack recipe after the tier and depth filter; without a name, the list of guides',
  usage: 'forgectl guide [<name>]',
  needs: { repo: false, feature: false, alive: 'armed' },
  maxLines: 150,
  run(ctx, argv) {
    const name = argv[0];
    if (argv.length === 0) {
      const names = guides.list(ctx);
      ctx.out.lines(names.length > 0 ? listLines('guides', names) : ['guides: none in this plugin version']);
      const recipes = guides.recipes(ctx);
      if (recipes.length > 0) ctx.out.lines(listLines('recipes', recipes));
      if (names.length + recipes.length > 0) ctx.out.line('Print one with: forgectl guide <name>');
      return 0;
    }
    if (argv.length !== 1 || !guides.NAME.test(name)) throw refusal(2, 'forgectl guide: usage: forgectl guide <name>');
    let guide;
    try {
      guide = guides.read(ctx, name);
    } catch (err) {
      if (err.code === 'ENOGUIDE') {
        const recipes = guides.recipes(ctx);
        throw refusal(1, `forgectl guide: no guide "${name}". Guides: ${guides.list(ctx).join(', ') || 'none'}${recipes.length > 0 ? '. Recipes: ' + recipes.join(', ') : ''}`);
      }
      if (err.code === 'EGUIDE') throw refusal(1, `forgectl guide: the guide "${name}" has a broken filter block (${err.message})`);
      throw err;
    }
    ctx.out.longLines(guide.cut ? guide.lines.slice(0, guides.MAX_LINES - 1) : guide.lines);
    if (guide.cut) ctx.out.line(`... the guide "${name}" is longer than ${guides.MAX_LINES} lines and was cut`);
    return 0;
  },
};
