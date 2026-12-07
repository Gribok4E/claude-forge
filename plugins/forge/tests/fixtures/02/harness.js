'use strict';
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('../../helpers/repo');
const helper = require('../../helpers/store');
const store = require('../../../scripts/lib/store');
const hash = require('../../../scripts/lib/hash');

const PLUGIN_ROOT = path.resolve(__dirname, '../../..');
const ENTRY = path.join(PLUGIN_ROOT, 'scripts', 'hook-entry.js');
const FILES = {
  'src/app.cs': 'class App {}\n',
  'tests/app.test.cs': 'class AppTest {}\n',
  'docs/feat/spec.md': '# Spec\r\n\r\nR-001 one rule\r\n',
  'docs/feat/design.md': '# Design\n',
  'docs/feat/plan.md': '# Plan\n',
  'docs/domain.md': '# Domain\n',
  '.gitignore': '.claude/\nvendor/\n',
};

/** Environment of a hook process: the personal folder is a temp folder, no variable of the real session. */
function hookEnv(personal, extra) {
  const env = {};
  for (const key of Object.keys(process.env)) {
    if (!/^(GIT_|CLAUDE_|FORGE_)/i.test(key)) env[key] = process.env[key];
  }
  const home = path.dirname(personal);
  return Object.assign(env, { FORGE_HOME: personal, HOME: home, USERPROFILE: home, FORGE_BG: 'off' }, extra);
}

/** Run hook-entry.js with a JSON input on stdin: { status, stdout, stderr, ms }. */
function runHook(event, input, options) {
  const opts = options || {};
  const started = process.hrtime.bigint();
  const result = spawnSync(process.execPath, [opts.entry || ENTRY, event], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    env: opts.env,
    cwd: opts.cwd || os.tmpdir(),
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, ms: Number(process.hrtime.bigint() - started) / 1e6 };
}

/** A sample of pre-write-inputs.json with {{top}} filled in. */
function sample(name, top) {
  const all = JSON.parse(fs.readFileSync(path.join(__dirname, 'pre-write-inputs.json'), 'utf8'));
  if (!all[name]) throw new Error('no sample ' + name);
  return JSON.parse(JSON.stringify(all[name]).split('{{top}}').join(top.replace(/\\/g, '/')));
}

/** An armed temp repo: { repo, top, ctx, personal, env, approveAll, cleanup }. */
function armedRepo(options) {
  helper.isolateGit();
  const repo = makeRepo({ files: Object.assign({}, FILES, options && options.files), branch: (options && options.branch) || 'main' });
  const ctx = helper.armFixture(repo, Object.assign({ feature: 'feat', tier: 'M' }, options));
  const personal = ctx.personal;
  fs.mkdirSync(personal, { recursive: true });
  function approveAll() {
    for (const gate of ['spec', 'design', 'plan']) helper.approveFixture(ctx, gate, [`docs/feat/${gate}.md`]);
  }
  return { repo, top: repo.top, ctx, personal, env: hookEnv(personal), approveAll, cleanup: repo.cleanup };
}

/** Freeze a test file of the repo as task T-001 does after its red run. */
function freeze(item, rel) {
  store.append(item.ctx, 'task.started', { task: 'T-001', milestone: 1 });
  store.append(item.ctx, 'task.red', { task: 'T-001', milestone: 1, tests: { [rel]: hash.fileDocHash(path.join(item.top, rel)) } });
}

/** A copy of the plugin scripts and rules in a temp folder, with fixture handlers: { root, entry, cleanup }. */
function pluginCopy(handlers) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge plugin ')));
  fs.cpSync(path.join(PLUGIN_ROOT, 'scripts'), path.join(root, 'scripts'), { recursive: true });
  fs.cpSync(path.join(PLUGIN_ROOT, 'rules'), path.join(root, 'rules'), { recursive: true });
  const manifest = path.join(PLUGIN_ROOT, '.claude-plugin');
  if (fs.existsSync(manifest)) fs.cpSync(manifest, path.join(root, '.claude-plugin'), { recursive: true });
  for (const event of Object.keys(handlers || {})) {
    const target = path.join(root, 'scripts', 'hooks', event + '.js');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (handlers[event] === null) fs.rmSync(target, { force: true });
    else fs.copyFileSync(path.join(__dirname, 'handlers', handlers[event] + '.js'), target);
  }
  return { root, entry: path.join(root, 'scripts', 'hook-entry.js'), cleanup: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }) };
}

module.exports = { PLUGIN_ROOT, ENTRY, FILES, hookEnv, runHook, sample, armedRepo, freeze, pluginCopy };
