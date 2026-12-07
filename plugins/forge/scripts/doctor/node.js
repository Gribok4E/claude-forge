'use strict';
const paths = require('../lib/paths');
const compat = require('../lib/compat');

const DEFAULT_MIN = 22;

function major(version) {
  const found = /^v?(\d+)\./.exec(String(version || ''));
  return found ? Number(found[1]) : null;
}

/** Pure verdict. facts: { cli: { version, path }, hook: { version, path } or null, samePath, min }. min is the lowest Node major (default 22). */
function judge(facts) {
  const MIN_MAJOR = Number.isInteger(facts.min) ? facts.min : DEFAULT_MIN;
  const tooOld = (version) => ({ status: 'fail', line: `Node ${version} is too old (need ${MIN_MAJOR})` });
  if (major(facts.cli.version) === null || major(facts.cli.version) < MIN_MAJOR) {
    return Object.assign(tooOld(facts.cli.version), { fix: `the CLI starts "${facts.cli.path}": put Node ${MIN_MAJOR} or newer first in PATH` });
  }
  if (!facts.hook || !facts.hook.version) {
    return {
      status: 'warn', line: `Node ${facts.cli.version} runs the CLI; the Node of the hooks is not known, no hook has run here yet`,
      fix: 'run /forge:doctor inside a Claude Code session in the repository',
    };
  }
  if (major(facts.hook.version) === null || major(facts.hook.version) < MIN_MAJOR) {
    return Object.assign(tooOld(facts.hook.version), { fix: `the hooks start "${facts.hook.path}": put Node ${MIN_MAJOR} or newer first in the PATH that Claude Code starts with` });
  }
  if (facts.hook.path && !facts.samePath) {
    return {
      status: 'warn', line: `the hooks use ${facts.hook.path} (${facts.hook.version}), the CLI uses ${facts.cli.path} (${facts.cli.version})`,
      fix: `nothing to do while both are ${MIN_MAJOR} or newer; one Node first in PATH keeps them the same`,
    };
  }
  return { status: 'ok', line: `Node ${facts.cli.version} for the CLI and the hooks`, fix: '' };
}

function run(ctx) {
  const info = ctx.alive && ctx.alive.info ? ctx.alive.info : null;
  const hook = info && typeof info.node === 'string' ? { version: info.node, path: typeof info.nodePath === 'string' ? info.nodePath : '' } : null;
  const cli = { version: process.version, path: process.execPath };
  return judge({ cli, hook, samePath: Boolean(hook && hook.path && paths.same(hook.path, cli.path)), min: compat.minNode(ctx.pluginRoot) });
}

module.exports = { name: 'node', quick: true, run, judge };
