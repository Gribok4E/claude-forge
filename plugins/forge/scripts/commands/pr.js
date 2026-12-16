'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { statusPorcelain } = require('../lib/git');
const store = require('../lib/store');
const paths = require('../lib/paths');
const prtext = require('../lib/prtext');

const USAGE = 'forgectl pr [--push-only | --update | --body]';
const MODES = { '--push-only': 'push-only', '--update': 'update', '--body': 'body' };
const PUSH_HEAD = 'push (run it yourself, forge never pushes):';
const CI_LINE = 'CI was not seen by forge. If it fails, people comment, or a bug comes back: /forge:fix ci | comments | bug';

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function parse(argv) {
  if (argv.length > 1 || (argv.length === 1 && !MODES[argv[0]])) throw refusal(2, 'forgectl pr: usage: ' + USAGE);
  return argv.length === 0 ? 'full' : MODES[argv[0]];
}

function uncommitted(ctx) {
  const known = new Set(ctx.feature.control.dirtyAtIntake || []);
  return statusPorcelain(ctx.repo.top).filter((entry) => !known.has(entry.path));
}

function checkReady(ctx) {
  const fix = openFix(ctx);
  if (fix !== null) throw refusal(1, `pr: fix F${fix} is open. Finish it: forgectl propose finish; then the user types the line that it prints.`);
  const finish = ctx.feature.control.gates.finish;
  if (!finish || !finish.approved) {
    throw refusal(1, 'pr: the gate finish is not approved. Run forgectl propose finish; then the user types the line that it prints.');
  }
  const final = store.evidenceState(ctx, { final: true });
  if (final === 'none') throw refusal(1, 'pr: no final evidence on this machine. Run forgectl verify --final.');
  if (final !== 'fresh') {
    throw refusal(1, 'pr: the code changed after the final verify. The user types /forge:fix, or run forgectl verify --final.');
  }
  const dirty = uncommitted(ctx);
  if (dirty.length > 0) {
    throw refusal(1, `pr: ${dirty.length} file${dirty.length === 1 ? ' is' : 's are'} not committed (first: ${dirty[0].path}). Commit them first.`);
  }
}

function openFix(ctx) {
  const events = store.events(ctx, { type: ['fix.opened', 'fix.closed'] });
  const last = events[events.length - 1];
  return last && last.type === 'fix.opened' ? last.data.n : null;
}

function problem(built, code) {
  return built.problems.find((item) => item.code === code) || null;
}

function refuseFor(built, codes) {
  for (const code of codes) {
    const found = problem(built, code);
    if (found) throw refusal(1, found.text);
  }
}

function writeText(ctx, built) {
  const file = path.join(ctx.feature.dir, 'pr.md');
  const temp = file + '.tmp';
  fs.writeFileSync(temp, prtext.fileText(built));
  fs.renameSync(temp, file);
  return file;
}

function shownPath(ctx, file) {
  return paths.isInside(file, ctx.repo.top) ? path.relative(ctx.repo.top, file).split(path.sep).join('/') : file;
}

function sizeLine(ctx, stats) {
  const docs = ctx.feature.docsRel ? `, +${stats.docLines} lines in ${ctx.feature.docsRel}/` : '';
  return `size: ${stats.commits} commit${stats.commits === 1 ? '' : 's'}, ${stats.files} file${stats.files === 1 ? '' : 's'}, +${stats.added} -${stats.removed} code lines${docs}`;
}

function readyLine(ctx) {
  return `ready: gate finish approved, final verify green for tree ${String(ctx.live.tree() || '').slice(0, 7)}`;
}

function textLine(ctx, built, file) {
  return `PR text: ${built.body.length} lines. Print it: forgectl pr --body   (copy: ${shownPath(ctx, file)})`;
}

function replyLines(ctx) {
  const rows = prtext.reply(ctx);
  if (rows.length === 0) return ['reply table: no comment of a person was recorded in the last fix.'];
  return ['reply table (post it yourself, forge never posts a comment):'].concat(rows.map((row) => '  ' + row));
}

/** Put the line "sandbox off" first under "Not verified" of the PR text when the sandbox does not protect the approvals. */
function withSandbox(ctx, built) {
  const item = require('../lib/protected-sandbox').weakenedItem(ctx);
  if (!item) return built;
  const at = built.body.findIndex((line) => /^##\s+Not verified\s*$/.test(line));
  const row = '- Weakened: ' + item;
  const body = at < 0 ? built.body.concat('', row) : built.body.slice(0, at + 1).concat(row, built.body.slice(at + 1));
  return Object.assign({}, built, { body });
}

function record(ctx, mode, built) {
  ctx.append('pr.printed', { mode, tree: ctx.live.tree(), commits: built.stats.commits, files: built.stats.files });
}

function runPushOnly(ctx, built) {
  refuseFor(built, ['no-commit', 'detached', 'diverged', 'no-remote']);
  record(ctx, 'push-only', built);
  const finish = ctx.feature.control.gates.finish;
  if (!(finish && finish.approved)) ctx.out.line('push only: the gate finish is not approved. This early push only tests the rules of the server.');
  ctx.out.lines([PUSH_HEAD, '  ' + built.pushCommand, sizeLine(ctx, built.stats)]);
  return 0;
}

module.exports = {
  name: 'pr',
  summary: 'Print the push command and write the pull request text; forge never pushes and never opens the pull request',
  usage: USAGE,
  needs: { repo: true, feature: true, alive: 'armed' },
  run(ctx, argv) {
    const mode = parse(argv);
    if (mode !== 'push-only') checkReady(ctx);
    const built = withSandbox(ctx, prtext.build(ctx));
    if (mode === 'push-only') return runPushOnly(ctx, built);
    refuseFor(built, ['no-commit', 'detached', 'secret', 'diverged']);
    const file = writeText(ctx, built);
    record(ctx, mode, built);
    if (mode === 'body') {
      ctx.out.lines(built.body);
      return 0;
    }
    const noRemote = problem(built, 'no-remote');
    if (noRemote) throw refusal(1, noRemote.text);
    ctx.out.lines([readyLine(ctx), PUSH_HEAD, '  ' + built.pushCommand]);
    if (mode === 'update') ctx.out.lines(replyLines(ctx));
    else ctx.out.line('PR title: ' + built.title);
    ctx.out.lines([textLine(ctx, built, file), sizeLine(ctx, built.stats), CI_LINE]);
    return 0;
  },
};
