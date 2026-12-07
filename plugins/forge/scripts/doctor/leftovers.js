'use strict';
const cleaner = require('../lib/cleaner');

function megabytes(bytes) {
  return bytes >= 1e6 ? Math.round(bytes / 1e6) + ' MB' : Math.round(bytes / 1e3) + ' KB';
}

/** Pure verdict. facts: { here: number of leftovers in this repo or null, goneRepos, goneBytes, otherRepos }. */
function judge(facts) {
  const parts = [];
  const fixes = [];
  if (facts.here > 0) {
    parts.push(`${facts.here} item${facts.here === 1 ? '' : 's'} in this repository`);
    fixes.push('run forgectl clean --dry-run, then forgectl clean');
  }
  if (facts.goneRepos > 0) {
    parts.push(`temp folders of ${facts.goneRepos} removed repositor${facts.goneRepos === 1 ? 'y' : 'ies'} (${megabytes(facts.goneBytes)})`);
    fixes.push('run forgectl clean --machine');
  }
  if (parts.length === 0) {
    const other = facts.otherRepos > 0 ? ` (${facts.otherRepos} other repositor${facts.otherRepos === 1 ? 'y' : 'ies'} known: forgectl clean --machine lists them)` : '';
    return { status: 'ok', line: 'no leftovers' + other, fix: '' };
  }
  return { status: 'warn', line: 'leftovers: ' + parts.join('; '), fix: fixes.join('; ') };
}

function run(ctx) {
  const rows = cleaner.machine(ctx.personal);
  const gone = rows.filter((row) => !row.exists);
  let here = null;
  if (ctx.repo) {
    try {
      here = cleaner.check(ctx, { docker: false }).leftovers.length;
    } catch (err) {
      here = null;
    }
  }
  return judge({
    here,
    goneRepos: gone.length,
    goneBytes: gone.reduce((sum, row) => sum + row.tempBytes, 0),
    otherRepos: Math.max(0, rows.filter((row) => row.exists).length - (ctx.repo ? 1 : 0)),
  });
}

module.exports = { name: 'leftovers', run, judge };
