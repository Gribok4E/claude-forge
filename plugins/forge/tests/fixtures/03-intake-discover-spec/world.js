'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('../../helpers/repo');
const { ctxFor, touchAlive, recordDecision } = require('../../helpers/store');
const store = require('../../../scripts/lib/store');
const live = require('../../../scripts/lib/live');
const mutations = require('./mutations');

function sampleFiles(tier) {
  const texts = mutations.base();
  const code = fs.readFileSync(path.join(mutations.SAMPLE, 'src', 'Reports', 'ReportBuilder.cs'), 'utf8');
  const files = { 'src/Reports/ReportBuilder.cs': code, 'docs/domain.md': texts.domain };
  if (tier === 'S') {
    files[`docs/${mutations.FEATURE}/spec.md`] = fs.readFileSync(path.join(__dirname, 'sample-s', 'spec.md'), 'utf8');
  } else {
    files[`docs/${mutations.FEATURE}/spec.md`] = texts.spec;
    files[`docs/${mutations.FEATURE}/decisions.md`] = texts.decisions;
  }
  return files;
}

/** A temp repo with the sample documents and an armed feature: { repo, ctx, docs(name), write(rel, text) }. options: { tier, files, sources, ticket, repoType, ctx, recorded }. recorded: false leaves the risk decision D-007 without the record of the user. */
function makeWorld(options) {
  const opts = Object.assign({ tier: 'M', ticket: 'FIN-1234', repoType: 'existing' }, options);
  const repo = makeRepo({ files: Object.assign(sampleFiles(opts.tier), opts.files) });
  const ctx = ctxFor(repo, opts.ctx);
  const extra = opts.sources ? { sources: opts.sources } : {};
  store.arm(ctx, {
    feature: mutations.FEATURE, branch: ctx.branch, kind: 'feature', program: null, tier: opts.tier, depth: 'standard',
    repoType: opts.repoType, docsPath: 'docs/' + mutations.FEATURE, domainPath: 'docs/domain.md', base: { ref: null, sha: live.head(ctx.repo) },
    dirtyAtIntake: [], idea: 'fixture feature', ticket: opts.ticket, extra,
  });
  touchAlive(repo);
  ctx.reload();
  if (opts.recorded !== false && /risk D-007/.test(repo.read(`docs/${mutations.FEATURE}/spec.md`)) && require('../../../scripts/lib/decisions').find(ctx, 'D-007')) recordDecision(ctx, 'D-007');
  const docPath = (name) => (name === 'domain' ? 'docs/domain.md' : `docs/${mutations.FEATURE}/${name}.md`);
  return {
    repo,
    ctx,
    docPath,
    edit(name, from, to) {
      const text = repo.read(docPath(name));
      if (!text.includes(from)) throw new Error('edit target not found: ' + from);
      repo.write(docPath(name), text.replace(from, to));
    },
  };
}

/** Run a command module in this process with a fresh ctx: { code, lines, err }. A refusal gives its exit code and its text in err. */
function runCommand(world, name, argv) {
  const chunks = [];
  const ctx = ctxFor(world.repo, { command: name, origin: 'cli', stream: { write(text) { chunks.push(String(text)); return true; } } });
  let code;
  let err = '';
  try {
    code = require(path.join(__dirname, '..', '..', '..', 'scripts', 'commands', name + '.js')).run(ctx, argv || []);
    if (!Number.isInteger(code)) code = 0;
  } catch (cause) {
    if (!Number.isInteger(cause.exit)) throw cause;
    code = cause.exit;
    err = cause.message;
  }
  ctx.out.finish();
  return { code, err, lines: chunks.join('').split('\n').slice(0, -1), ctx };
}

/** Run the real CLI in a child process against the world: { code, out, err, lines }. */
function forgectl(world, args) {
  const { spawnSync } = require('node:child_process');
  const os = require('node:os');
  const env = {};
  for (const key of Object.keys(process.env)) if (!/^(GIT_|CLAUDE_|FORGE_)/i.test(key)) env[key] = process.env[key];
  const home = path.join(world.repo.root, 'home');
  const tmp = path.join(world.repo.root, 'tmp');
  fs.mkdirSync(tmp, { recursive: true });
  Object.assign(env, {
    HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp, FORGE_HOME: path.join(world.repo.root, 'forge-home'),
    CLAUDE_CONFIG_DIR: path.join(world.repo.root, 'claude'), CLAUDE_CODE_SESSION_ID: 'test-session-0001',
    GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  });
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', '..', '..', 'scripts', 'cli.js'), ...args], {
    cwd: world.repo.top, env, encoding: 'utf8', windowsHide: true, timeout: 60000,
  });
  return { code: result.status, out: result.stdout, err: result.stderr, lines: result.stdout.split('\n').slice(0, -1) };
}

module.exports = { makeWorld, sampleFiles, runCommand, forgectl };
