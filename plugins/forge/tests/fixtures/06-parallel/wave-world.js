'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeWorld } = require('./world');
const { approveFixture } = require('../../helpers/store');
const store = require('../../../scripts/lib/store');
const wtsync = require('../../../scripts/lib/wtsync');

const CHECK = [
  "'use strict';",
  "const fs = require('node:fs');",
  "const both = fs.existsSync('src/a/boom.txt') && fs.existsSync('src/c/boom.txt');",
  "const bad = ['a', 'b', 'c'].some((dir) => fs.existsSync('src/' + dir + '/bad.txt'));",
  "process.exit(both || bad || fs.existsSync('RED') ? 1 : 0);",
  '',
].join('\n');

function task(id, title, extra) {
  const card = Object.assign({ milestone: 'M1', covers: 'AC-001.1', files: 'src/x/**', tests: 'a test', size: 'M', risk: 'low', 'parallel-safe': 'yes' }, extra);
  return [`### ${id} ${title}`].concat(Object.keys(card).map((key) => `- ${key}: ${card[key]}`), '').join('\n');
}

/** A plan with a verify block, one contracts task and three independent tasks (a, b, c). */
function planText(options) {
  const opts = Object.assign({ tasks: null, rows: ['| AC-001.1, AC-001.2, AC-002.1 | unit | |'] }, options);
  const tasks = opts.tasks || [
    task('T-001', 'Contracts', { files: 'src/contracts/**', size: 'S', 'parallel-safe': 'no' }),
    task('T-002', 'Part a', { files: 'src/a/**' }),
    task('T-003', 'Part b', { files: 'src/b/**', covers: 'AC-001.2' }),
    task('T-004', 'Part c', { files: 'src/c/**', covers: 'AC-002.1' }),
  ];
  return [
    '# Plan', '', '## Verify', '', '```forge-verify', 'task: node check.js', 'milestone: node check.js', 'final: node check.js',
    'results: out/**/*.xml junit', 'local-setup: .env', '```', '', '## Milestones', '', '### M1 Rules', '- demo: via cli, run the check', '',
    '| covers | level | note |', '|---|---|---|',
  ].concat(opts.rows, ['', '<!-- forge:tasks -->', ''], tasks).join('\n');
}

function deadPid() {
  return spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' }).pid;
}

/**
 * A temp repo in the build phase of milestone 1 with an approved plan and the contracts task done.
 * world.builder(task, name, files) plays an agent: worktree, wt sync, commit, wt.ready.
 */
function makeWaveWorld(t, options) {
  const opts = Object.assign({ contractsDone: true, plan: null }, options);
  const w = makeWorld(t, Object.assign({ agent: null, brief: false }, opts.world));
  w.repo.write('check.js', CHECK);
  w.repo.write('src/contracts/api.txt', 'contract\n');
  const plan = opts.plan === null ? planText() : opts.plan;
  w.repo.write('docs/feat/spec.md', '# Spec\n');
  w.repo.write('docs/feat/design.md', '# Design\n');
  w.repo.write('docs/feat/plan.md', plan);
  w.start = w.repo.commit('contracts');
  const copy = path.join(w.main.feature.paths.approved, 'plan', 'docs', 'feat', 'plan.md');
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.writeFileSync(copy, plan);
  approveFixture(w.main, 'spec', ['docs/feat/spec.md'], { ui: false });
  if (w.main.feature.control.tier !== 'S') {
    approveFixture(w.main, 'design', ['docs/feat/design.md']);
    approveFixture(w.main, 'plan', ['docs/feat/plan.md#contract'], { milestones: 2 });
  }
  if (opts.contractsDone) {
    store.append(w.main, 'task.started', { task: 'T-001', milestone: 1, enabling: null, checkout: '.' });
    store.append(w.main, 'task.committed', { task: 'T-001', commit: w.start, tree: 'x' });
  }
  w.mainCtx = (more) => w.ctxAt(w.repo.top, Object.assign({ command: 'wave' }, more));
  w.lines = (ctx) => {
    ctx.out.finish();
    return ctx.printed;
  };
  w.lock = (dir, pid) => w.git(w.repo.top, ['worktree', 'lock', '--reason', `claude agent ${path.basename(dir)} (pid ${pid})`, dir]);
  w.sync = (name) => {
    const dir = w.addWorktree('agent-' + name);
    const record = require('../../../scripts/lib/wavestore').openWave(w.mainCtx());
    const result = wtsync.sync(w.ctxAt(dir), record.base);
    return { dir, branch: result.branch, agentBranch: result.agentBranch, rel: '.claude/worktrees/agent-' + name };
  };
  w.builder = (id, name, files, extra) => {
    const more = Object.assign({ commits: 1, ready: true }, extra);
    const agent = w.sync(name);
    store.append(w.ctxAt(agent.dir), 'task.started', { task: id, milestone: 1, enabling: null, checkout: agent.rel });
    const names = Object.keys(files);
    for (let n = 0; n < more.commits; n += 1) {
      for (const rel of names) {
        const file = path.join(agent.dir, ...rel.split('/'));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, files[rel] + (n === 0 ? '' : `round ${n}\n`));
      }
      w.git(agent.dir, ['add', '--'].concat(names));
      w.git(agent.dir, ['commit', '-q', '-m', `${id}: work ${n + 1} of ${more.commits}`]);
    }
    agent.head = w.git(agent.dir, ['rev-parse', 'HEAD']);
    if (more.ready) {
      store.append(w.ctxAt(agent.dir), 'wt.ready', { task: id, branch: agent.branch, head: agent.head, files: names.length, extra: [], outOfScope: [] });
    }
    return agent;
  };
  w.branches = () => w.git(w.repo.top, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split(/\r?\n/).filter(Boolean);
  w.head = () => w.git(w.repo.top, ['rev-parse', 'HEAD']);
  return w;
}

module.exports = { makeWaveWorld, planText, task, deadPid, CHECK };
