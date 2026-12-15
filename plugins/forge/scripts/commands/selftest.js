'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run: runProcess } = require('../lib/proc');
const { judge } = require('../lib/plugin-validate');
const selfwalk = require('../lib/selfwalk');
const compat = require('../lib/compat');

const USAGE = 'forgectl selftest [--full]';
const SHAPES = {
  commands: { strings: ['name', 'summary', 'usage'], functions: ['run'], named: true },
  doctor: { strings: ['name'], functions: ['run'], named: true },
  entries: { strings: ['name'], functions: ['run'], named: true },
  gates: { strings: [], functions: ['documents', 'lints', 'summary', 'canApprove'], named: false },
};
const PLUGIN_PATH = /\$\{CLAUDE_PLUGIN_ROOT\}[\\/]([^\s"']+)/g;

function result(status, line) {
  return { status, line };
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch (err) {
    return false;
  }
}

/** True when rel exists under root with exactly this letter case in every segment. */
function existsExact(root, rel) {
  let dir = root;
  for (const segment of rel.split(/[\\/]/).filter((s) => s !== '' && s !== '.')) {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (err) {
      return false;
    }
    if (!names.includes(segment)) return false;
    dir = path.join(dir, segment);
  }
  return true;
}

function nodeAndBin(ctx, options) {
  const version = options.nodeVersion || process.versions.node;
  const MIN_NODE = compat.minNode(ctx.pluginRoot);
  if (Number(String(version).split('.')[0]) < MIN_NODE) return result('fail', `Node ${version} is too old (need ${MIN_NODE})`);
  const bin = path.join(ctx.pluginRoot, 'bin', 'forgectl');
  if ((options.platform || process.platform) === 'win32') return result('ok', `Node ${version}; the executable bit is not used on Windows`);
  if (!isFile(bin)) return result('fail', 'bin/forgectl is missing');
  try {
    fs.accessSync(bin, fs.constants.X_OK);
  } catch (err) {
    return result('fail', 'bin/forgectl is not executable: run chmod +x on it, or install the plugin again');
  }
  return result('ok', `Node ${version}; bin/forgectl is executable`);
}

function shapeError(kind, file, mod) {
  const shape = SHAPES[kind];
  if (mod === null || typeof mod !== 'object') return 'exports no object';
  for (const key of shape.strings) {
    if (typeof mod[key] !== 'string' || mod[key] === '') return `has no "${key}"`;
  }
  for (const key of shape.functions) {
    if (typeof mod[key] !== 'function') return `has no function "${key}"`;
  }
  const base = path.basename(file, '.js');
  if ((shape.named || mod.name !== undefined) && mod.name !== base) return `has the name "${mod.name}", the file name says "${base}"`;
  return null;
}

function moduleShapes(ctx) {
  let count = 0;
  const bad = [];
  for (const kind of Object.keys(SHAPES)) {
    const dir = path.join(ctx.pluginRoot, 'scripts', kind);
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((name) => name.endsWith('.js')).sort();
    } catch (err) {
      files = [];
    }
    for (const name of files) {
      count += 1;
      let problem;
      try {
        problem = shapeError(kind, name, require(path.join(dir, name)));
      } catch (err) {
        problem = 'does not load: ' + String(err.message).split('\n')[0];
      }
      if (problem) bad.push(`scripts/${kind}/${name} ${problem}`);
    }
  }
  if (bad.length > 0) return result('fail', bad[0] + (bad.length > 1 ? ` (and ${bad.length - 1} more)` : ''));
  if (count === 0) return result('fail', 'no command module was found under scripts/commands');
  return result('ok', `${count} modules load and have the right shape`);
}

function stringsOf(value, out) {
  if (typeof value === 'string') out.push(value);
  else if (value !== null && typeof value === 'object') Object.values(value).forEach((item) => stringsOf(item, out));
  return out;
}

function hooksFile(ctx) {
  const file = path.join(ctx.pluginRoot, 'hooks', 'hooks.json');
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\ufeff/, ''));
  } catch (err) {
    return result('fail', err.code === 'ENOENT' ? 'hooks/hooks.json is missing' : 'hooks/hooks.json does not parse: ' + err.message);
  }
  const scripts = new Set();
  for (const text of stringsOf(parsed, [])) {
    for (const hit of text.matchAll(PLUGIN_PATH)) scripts.add(hit[1].replace(/\\/g, '/'));
  }
  if (scripts.size === 0) return result('fail', 'hooks/hooks.json names no script of the plugin');
  const missing = [...scripts].filter((rel) => !existsExact(ctx.pluginRoot, rel));
  if (missing.length > 0) return result('fail', `hooks/hooks.json names "${missing[0]}", which does not exist with this exact letter case`);
  return result('ok', `hooks/hooks.json parses; ${scripts.size === 1 ? '1 script path exists' : scripts.size + ' script paths exist'}`);
}

function storeWalk(ctx, options) {
  const walked = selfwalk.walk(options.work);
  const failed = walked.steps.find((step) => !step.ok);
  if (failed) return result('fail', `step "${failed.name}": ${failed.detail}`);
  return result('ok', `${walked.steps.length} steps: ${walked.steps.map((step) => step.name).join(', ')}`);
}

function gateProbe(ctx, options) {
  const entry = path.join(ctx.pluginRoot, 'scripts', 'hook-entry.js');
  if (!isFile(entry)) return result('warn', 'scripts/hook-entry.js is missing: the gate hook was not probed');
  const top = selfwalk.makeRepo(options.work, 'gate');
  selfwalk.armRepo(options.work, top);
  const input = {
    session_id: 'forge-selftest-session', cwd: top, hook_event_name: 'PreToolUse', permission_mode: 'default',
    tool_name: 'Write', tool_input: { file_path: path.join(top, 'src', 'app.js'), content: 'selftest\n' }, tool_use_id: 'forge-selftest',
  };
  const r = runProcess(process.execPath, [entry, 'PreToolUse'], {
    cwd: top, input: JSON.stringify(input), timeoutMs: 15000,
    env: { CLAUDE_PLUGIN_ROOT: ctx.pluginRoot, FORGE_HOME: path.join(options.work, 'forge-home'), CLAUDE_CODE_SESSION_ID: input.session_id },
  });
  if (r.code === 2) return result('ok', 'the gate hook denies a code edit in a locked repository (exit 2)');
  return result('fail', `the gate hook exited ${r.code} for a code edit in a locked repository, expected 2`);
}

function countOf(text, word) {
  const found = new RegExp('^(?:#|\\u2139)\\s+' + word + '\\s+(\\d+)\\s*$', 'm').exec(text);
  return found ? Number(found[1]) : null;
}

function testSuite(ctx) {
  const dir = path.join(ctx.pluginRoot, 'tests');
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((name) => name.endsWith('.test.js')).sort().map((name) => path.join(dir, name));
  } catch (err) {
    files = [];
  }
  if (files.length === 0) return result('ok', 'skipped: this copy ships no tests folder');
  const r = runProcess(process.execPath, ['--test', ...files], {
    cwd: ctx.pluginRoot, timeoutMs: 900000, env: { NODE_TEST_CONTEXT: null },
  });
  const total = countOf(r.stdout, 'tests');
  const failed = countOf(r.stdout, 'fail');
  if (r.timedOut) return result('fail', 'node --test did not end in 15 minutes');
  if (total === null || failed === null) return result('fail', `node --test exited ${r.code} and printed no counts`);
  if (r.code !== 0 || failed > 0) return result('fail', `${failed} of ${total} tests failed (exit ${r.code})`);
  if (total === 0) return result('fail', 'node --test ran 0 tests');
  return result('ok', `${total} tests run, 0 failed`);
}

function pluginValidate(ctx, options) {
  const r = runProcess(options.claude || 'claude', ['plugin', 'validate', '--strict', ctx.pluginRoot], { timeoutMs: 120000 });
  if (r.code === 127) return result('ok', 'skipped: claude was not found on PATH');
  const judged = judge(r.code, r.stdout + '\n' + r.stderr);
  if (judged.ok) return result('ok', `claude plugin validate --strict passed${judged.binWarning ? ' (accepted: the warning about bin/)' : ''}`);
  const text = (r.stdout + '\n' + r.stderr).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return result('fail', `claude plugin validate --strict exited ${r.code}: ${text[text.length - 1] || 'no output'}`);
}

const STEPS = [
  { name: 'node and bin', run: nodeAndBin },
  { name: 'modules', run: moduleShapes },
  { name: 'hooks file', run: hooksFile },
  { name: 'store walk', run: storeWalk },
  { name: 'gate probe', run: gateProbe },
  { name: 'tests', run: testSuite, full: true },
  { name: 'plugin validate', run: pluginValidate, full: true },
];

/** Run the selftest steps: [{ name, status: 'ok'|'warn'|'fail', line }]. options: { full, claude, nodeVersion, platform }. */
function runSteps(ctx, options) {
  const opts = Object.assign({}, options);
  opts.work = path.join(os.tmpdir(), 'forge-selftest-' + process.pid);
  fs.rmSync(opts.work, { recursive: true, force: true, maxRetries: 5 });
  fs.mkdirSync(opts.work, { recursive: true, mode: 0o700 });
  const results = [];
  try {
    for (const step of STEPS.filter((item) => !item.full || opts.full)) {
      let outcome;
      try {
        outcome = step.run(ctx, opts);
      } catch (err) {
        outcome = result('fail', 'the step itself failed: ' + String((err && err.message) || err).split('\n')[0]);
      }
      results.push({ name: step.name, status: outcome.status, line: outcome.line });
    }
  } finally {
    fs.rmSync(opts.work, { recursive: true, force: true, maxRetries: 5 });
  }
  return results;
}

const LABEL = { ok: 'ok  ', warn: 'warn', fail: 'FAIL' };

function run(ctx, argv, options) {
  const args = argv || [];
  if (args.some((arg) => arg !== '--full')) {
    (ctx.stderr || process.stderr).write('forgectl selftest: usage: ' + USAGE + '\n');
    return 2;
  }
  const results = runSteps(ctx, Object.assign({}, options, { full: args.includes('--full') }));
  results.forEach((item, index) => ctx.out.line(`${LABEL[item.status]} ${index + 1} ${item.name}: ${item.line}`));
  const count = (status) => results.filter((item) => item.status === status).length;
  ctx.out.line(`selftest: ${count('ok')} ok, ${count('warn')} warn, ${count('fail')} fail`);
  return count('fail') === 0 ? 0 : 1;
}

module.exports = {
  name: 'selftest',
  summary: 'Prove without a model that this installed copy of forge works',
  usage: USAGE,
  needs: { repo: false, feature: false, alive: 'never' },
  run,
  runSteps,
  existsExact,
};
