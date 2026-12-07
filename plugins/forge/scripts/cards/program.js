'use strict';
const program = require('../lib/program');

const SHOWN = 8;

function stateText(row) {
  return `${row.id} ${row.state}${row.branch && row.state !== 'done' ? ` (${row.branch})` : ''}`;
}

function roadmapLine(rows) {
  const shown = rows.slice(0, SHOWN).map(stateText).join(', ');
  return `roadmap: ${shown}${rows.length > SHOWN ? `, +${rows.length - SHOWN} more` : ''}`;
}

function rebaseLine(ctx, found, rows, only) {
  const base = program.baseOf(found, program.roadmapOf(ctx, found)).baseBranch;
  for (const row of only || rows) {
    const on = row.stackedOn;
    if (!on || typeof on.branch !== 'string' || typeof on.tip !== 'string' || !row.branch) continue;
    const under = rows.find((other) => other.branch === on.branch);
    if (!under || under.state !== 'done') continue;
    return `${row.id} was stacked on ${on.branch}, which is merged. The user runs: git rebase --onto ${base} ${on.tip} ${row.branch}`;
  }
  return null;
}

function nextLine(rows) {
  const waiting = rows.filter((row) => row.state === 'waiting-for-merge');
  if (waiting.length > 0) return `waiting for the merge by the user: ${waiting.map((row) => `${row.id} (${row.branch})`).join(', ')}`;
  const ready = rows.filter((row) => row.state === 'ready');
  if (ready.length > 0) return `ready to start: ${ready.map((row) => row.id).join(', ')} -> forgectl guide program, step 5`;
  return null;
}

function hostName(ctx) {
  if (!ctx || ctx.feature) return null;
  const names = program.programNames(ctx);
  return names.length === 1 ? names[0] : null;
}

module.exports = {
  name: 'program',
  order: 40,
  /**
   * The roadmap items with their computed states; one more line for a merge that waits, a stacked branch or a ready item.
   * @remarks On a branch with no forge record the only program of the repository is shown (branch model host). Two or more programs give no line.
   */
  status(ctx) {
    const host = hostName(ctx);
    const options = host ? { program: host } : undefined;
    const found = program.programOf(ctx, options);
    if (!found) return [];
    const rows = program.itemStates(ctx, options);
    if (rows.length === 0) return [];
    if (host) {
      const second = nextLine(rows);
      return [`program ${host} | ${roadmapLine(rows)}`].concat(second ? [second] : []);
    }
    if (!found.own) {
      const item = ctx.feature.control.extra && ctx.feature.control.extra.roadmapItem;
      const mine = rows.filter((row) => row.id === item);
      const rebase = rebaseLine(ctx, found, rows, mine);
      return [`program ${found.name}: ${mine.length > 0 ? stateText(mine[0]) : 'no roadmap item'}`].concat(rebase ? [rebase] : []);
    }
    const second = rebaseLine(ctx, found, rows) || nextLine(rows);
    return [roadmapLine(rows)].concat(second ? [second] : []);
  },
};
