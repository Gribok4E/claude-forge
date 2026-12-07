'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('../../helpers/repo');
const store = require('../../../scripts/lib/store');
const harness = require('./harness');

const BUILDER = 'forge:builder';

function fakeRepo(dir) {
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
}

function trySymlink(target, link) {
  try {
    fs.symlinkSync(target, link, 'dir');
    return true;
  } catch (err) {
    return false;
  }
}

function side(options) {
  return harness.armedRepo(options);
}

/**
 * The truth table of the gate as data. One main repo moves through the phases
 * 'locked' -> 'open' -> 'changed'; other repos hold the states that do not move.
 * Returns { main, personal, env, cases, enter(phase), cleanup }.
 */
function build() {
  const main = harness.armedRepo();
  const top = main.top;
  const p = (...parts) => path.join(top, ...parts);
  const made = [main];
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge outside ')));

  main.repo.write('docs/feat/ui/kit.html', '<p>kit</p>\n');
  fs.mkdirSync(p('vendor', 'lib', 'src'), { recursive: true });
  fakeRepo(p('vendor', 'lib'));
  const hasLink = trySymlink(p('src'), p('docs', 'feat', 'link'));
  const taskTop = path.join(main.repo.root, 'wt task');
  main.repo.git(['worktree', 'add', '-q', '-b', 'forge/feat/t-001', taskTop]);
  const agentTop = p('.claude', 'worktrees', 'agent-a1');
  main.repo.git(['worktree', 'add', '-q', '-b', 'worktree-agent-a1', agentTop]);
  const waveTop = p('.claude', 'worktrees', 'agent-b2');
  main.repo.git(['worktree', 'add', '-q', '-b', 'worktree-agent-b2', waveTop]);
  store.addChild(main.ctx, 'worktree-agent-b2');

  const plain = makeRepo({ files: { 'src/app.cs': 'class App {}\n' } });
  const paused = side();
  store.setState(paused.ctx, 'paused');
  const program = side({ kind: 'program', tier: 'L' });
  const quick = side({ kind: 'quick' });
  const broken = side();
  fs.writeFileSync(path.join(broken.top, '.git', 'forge', 'registry.json'), '{ "v": 1, "branches": ');
  const damaged = side();
  fs.rmSync(path.join(damaged.top, '.git', 'forge', 'feat', 'ledger.jsonl'));
  fs.rmSync(path.join(damaged.top, '.git', 'forge', 'feat', 'control.json'), { force: true });
  const rebase = side();
  const sha = rebase.repo.git(['rev-parse', 'HEAD']);
  rebase.repo.git(['checkout', '-q', '--detach', sha]);
  fs.mkdirSync(path.join(rebase.top, '.git', 'rebase-merge'));
  fs.writeFileSync(path.join(rebase.top, '.git', 'rebase-merge', 'head-name'), 'refs/heads/main\n');
  made.push(paused, program, quick, broken, damaged, rebase);

  const sub = (agent) => ({ agent, sub: true });
  const cases = [
    { id: 'row 1: plugin file', phase: 'any', path: path.join(harness.PLUGIN_ROOT, 'scripts', 'lib', 'x.js'), expect: 'G-PROTECTED' },
    { id: 'row 1: personal folder', phase: 'any', path: path.join(main.personal, 'lessons.md'), expect: 'G-PROTECTED' },
    { id: 'row 1: control folder', phase: 'any', path: p('.git', 'forge', 'registry.json'), expect: 'G-PROTECTED' },
    { id: 'row 1: control folder of a repo without forge', phase: 'any', path: path.join(plain.top, '.git', 'forge', 'x.json'), cwd: plain.top, expect: 'G-PROTECTED' },
    { id: 'row 2: repo without forge', phase: 'any', path: path.join(plain.top, 'src', 'app.cs'), cwd: plain.top, expect: 'pass' },
    { id: 'row 2: plan file outside any repo', phase: 'locked', path: path.join(temp, '.claude', 'plans', 'plan.md'), expect: 'pass' },
    { id: 'row 2: other repo, cwd in the armed repo', phase: 'locked', path: path.join(plain.top, 'src', 'app.cs'), expect: 'pass' },
    { id: 'row 2: nested repo is judged by the outer record', phase: 'locked', path: p('vendor', 'lib', 'src', 'a.cs'), expect: 'G-LOCKED' },
    { id: 'row 2: nested repo, cwd inside it', phase: 'locked', path: p('vendor', 'lib', 'src', 'a.cs'), cwd: p('vendor', 'lib'), expect: 'G-LOCKED' },
    { id: 'row 3: paused', phase: 'any', path: path.join(paused.top, 'src', 'app.cs'), cwd: paused.top, expect: 'pass' },
    { id: 'row 3: program', phase: 'any', path: path.join(program.top, 'src', 'app.cs'), cwd: program.top, expect: 'pass' },
    { id: 'row 3: quick', phase: 'any', path: path.join(quick.top, 'src', 'app.cs'), cwd: quick.top, expect: 'pass' },
    { id: 'row 4: forge agent in a worktree that is not registered', phase: 'any', path: path.join(agentTop, 'src', 'app.cs'), cwd: agentTop, ...sub(BUILDER), expect: 'G-WORKTREE' },
    { id: 'row 4: docs in a worktree that is not registered', phase: 'any', path: path.join(agentTop, 'docs', 'feat', 'spec.md'), cwd: agentTop, ...sub('forge:designer'), expect: 'G-WORKTREE' },
    { id: 'other agent in a worktree that is not registered: the lock of the feature', phase: 'locked', path: path.join(agentTop, 'src', 'app.cs'), cwd: agentTop, ...sub('general-purpose'), expect: 'G-LOCKED' },
    { id: 'row 5: subagent and .vscode', phase: 'open', path: p('.vscode', 'settings.json'), ...sub('general-purpose'), expect: 'G-ROLE' },
    { id: 'row 5: subagent and .mcp.json', phase: 'open', path: p('.mcp.json'), ...sub(BUILDER), expect: 'G-ROLE' },
    { id: 'row 5: subagent and .claude', phase: 'open', path: p('.claude', 'settings.json'), ...sub('general-purpose'), expect: 'G-ROLE' },
    { id: 'row 5: the main thread may write .vscode when code is open', phase: 'open', path: p('.vscode', 'settings.json'), expect: 'pass' },
    { id: 'row 6: reviewer writes nothing', phase: 'open', path: p('docs', 'feat', 'review.md'), ...sub('forge:reviewer'), expect: 'G-ROLE' },
    { id: 'row 6: scout writes nothing', phase: 'open', path: p('src', 'app.cs'), ...sub('forge:scout'), expect: 'G-ROLE' },
    { id: 'row 6: spec-checker writes nothing', phase: 'locked', path: p('docs', 'feat', 'spec.md'), ...sub('forge:spec-checker'), expect: 'G-ROLE' },
    { id: 'row 7: designer outside ui', phase: 'open', path: p('src', 'app.cs'), ...sub('forge:designer'), expect: 'G-ROLE' },
    { id: 'row 7: designer in the docs folder but not in ui', phase: 'open', path: p('docs', 'feat', 'spec.md'), ...sub('forge:ui-reviewer'), expect: 'G-ROLE' },
    { id: 'row 7: designer inside ui', phase: 'locked', path: p('docs', 'feat', 'ui', 'kit.html'), ...sub('forge:designer'), expect: 'pass' },
    { id: 'row 7: test author in the main checkout', phase: 'open', path: p('tests', 'new.test.cs'), ...sub('forge:test-author'), expect: 'G-ROLE' },
    { id: 'row 7: attacker without an attack folder', phase: 'open', path: p('tests', 'attack', 'a.cs'), ...sub('forge:attacker'), expect: 'G-ROLE', starts: 'forge: the attacker writes no file before the plan is approved.' },
    { id: 'row 7: wave builder in its worktree', phase: 'open', path: path.join(waveTop, 'src', 'app.cs'), cwd: waveTop, ...sub(BUILDER), expect: 'pass' },
    { id: 'row 7: wave builder writes the main checkout', phase: 'open', path: p('src', 'app.cs'), cwd: waveTop, ...sub(BUILDER), expect: 'G-ROLE' },
    { id: 'row 8: verify.md', phase: 'any', path: p('docs', 'feat', 'verify.md'), expect: 'G-VERIFY' },
    { id: 'row 9: builder writes a document', phase: 'open', path: p('docs', 'feat', 'spec.md'), ...sub(BUILDER), expect: 'G-ROLE' },
    { id: 'row 10: document', phase: 'locked', path: p('docs', 'feat', 'spec.md'), expect: 'pass' },
    { id: 'row 10: domain.md', phase: 'locked', path: p('docs', 'domain.md'), expect: 'pass' },
    { id: 'row 10: http file', phase: 'locked', path: p('docs', 'feat', 'http', 'orders.http'), expect: 'pass' },
    { id: 'row 10: html under ui', phase: 'locked', path: p('docs', 'feat', 'ui', 'flows', 'a.html'), expect: 'pass' },
    { id: 'row 10: html outside ui is code', phase: 'locked', path: p('docs', 'feat', 'page.html'), expect: 'G-LOCKED' },
    { id: 'row 10: new file in a new folder', phase: 'locked', path: p('docs', 'feat', 'new', 'deep', 'note.md'), expect: 'pass' },
    { id: 'row 10: upper-case path', phase: 'locked', path: p('DOCS', 'FEAT', 'SPEC.MD'), expect: 'pass' },
    { id: 'row 10: NFD name', phase: 'locked', path: p('docs', 'feat', 'café.md'), expect: 'pass' },
    { id: 'row 10: document in a task worktree', phase: 'locked', path: path.join(taskTop, 'docs', 'feat', 'design.md'), cwd: taskTop, expect: 'pass' },
    { id: '.cs under docs is code', phase: 'locked', path: p('docs', 'feat', 'Sample.cs'), expect: 'G-LOCKED' },
    { id: 'row 11: frozen test', phase: 'open', path: p('tests', 'app.test.cs'), expect: 'G-FROZEN' },
    { id: 'row 11: frozen test, upper case', phase: 'open', path: p('Tests', 'APP.test.cs'), expect: 'G-FROZEN' },
    { id: 'row 12: code while a gate is missing', phase: 'locked', path: p('src', 'app.cs'), expect: 'G-LOCKED' },
    { id: 'row 12: new code file in a new folder', phase: 'locked', path: p('src', 'new', 'deep', 'a.cs'), expect: 'G-LOCKED' },
    { id: 'row 12: code in a task worktree', phase: 'locked', path: path.join(taskTop, 'src', 'app.cs'), cwd: taskTop, expect: 'G-LOCKED' },
    { id: 'row 12: detached HEAD in a rebase', phase: 'any', path: path.join(rebase.top, 'src', 'app.cs'), cwd: rebase.top, expect: 'G-LOCKED' },
    { id: 'row 12: relative path', phase: 'locked', path: 'src/app.cs', expect: 'G-LOCKED' },
    { id: 'row 12: Windows separators', phase: 'locked', path: 'src\\app.cs', expect: 'G-LOCKED' },
    { id: 'row 13: code after an approved document changed', phase: 'changed', path: p('src', 'app.cs'), expect: 'G-CHANGED' },
    { id: 'row 13: the document itself can be fixed', phase: 'changed', path: p('docs', 'feat', 'design.md'), expect: 'pass' },
    { id: 'row 14: no path while locked', phase: 'locked', path: null, tool: 'mcp__serena__replace_symbol_body', expect: 'G-NOPATH' },
    { id: 'row 14: no path while open', phase: 'open', path: null, tool: 'mcp__serena__replace_symbol_body', expect: 'pass' },
    { id: 'row 14: no path, reviewer', phase: 'open', path: null, tool: 'mcp__serena__replace_symbol_body', ...sub('forge:reviewer'), expect: 'G-ROLE' },
    { id: 'row 15: code while open', phase: 'open', path: p('src', 'app.cs'), expect: 'pass' },
    { id: 'row 15: CRLF document does not close the gate', phase: 'open', path: p('src', 'new.cs'), expect: 'pass' },
    { id: 'row 15: builder writes code', phase: 'open', path: p('src', 'app.cs'), ...sub(BUILDER), expect: 'pass' },
    { id: 'row 15: code in a task worktree', phase: 'open', path: path.join(taskTop, 'src', 'app.cs'), cwd: taskTop, expect: 'pass' },
    { id: 'row 16: broken registry', phase: 'any', path: path.join(broken.top, 'src', 'app.cs'), cwd: broken.top, expect: 'G-ERROR' },
    { id: 'row 16: damaged control record', phase: 'any', path: path.join(damaged.top, 'src', 'app.cs'), cwd: damaged.top, expect: 'G-ERROR' },
  ];
  if (hasLink) {
    cases.push({ id: 'symlinked folder in docs points at code', phase: 'locked', path: p('docs', 'feat', 'link', 'a.md'), expect: 'G-LOCKED' });
  }
  for (const item of cases) {
    item.n = cases.indexOf(item);
    if (!item.cwd) item.cwd = top;
    if (!item.tool) item.tool = 'Write';
  }

  function enter(phase) {
    if (phase === 'open') {
      main.approveAll();
      harness.freeze(main, 'tests/app.test.cs');
      main.repo.write('docs/feat/spec.md', '# Spec\n\nR-001 one rule\n');
    }
    if (phase === 'changed') main.repo.write('docs/feat/design.md', '# Design\n\nchanged after the approval\n');
  }

  function cleanup() {
    for (const item of made) item.cleanup();
    plain.cleanup();
    fs.rmSync(temp, { recursive: true, force: true });
  }

  return { main, top, personal: main.personal, env: main.env, cases, enter, cleanup, taskTop, agentTop, waveTop, plain };
}

/** The hook input of a case. */
function inputOf(item) {
  const input = { session_id: 's-1', prompt_id: 'p-' + item.n, cwd: item.cwd, hook_event_name: 'PreToolUse', permission_mode: 'default', tool_name: item.tool };
  input.tool_input = item.path === null ? { name_path: 'App/Run', body: 'x' } : { file_path: item.path, content: 'x' };
  if (item.agent) input.agent_type = item.agent;
  if (item.sub) input.agent_id = 'agent-' + item.agent;
  return input;
}

module.exports = { build, inputOf, PHASES: ['locked', 'open', 'changed'] };
