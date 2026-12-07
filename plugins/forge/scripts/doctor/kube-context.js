'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LOCAL = [/^docker-desktop$/, /^docker-for-desktop$/, /^minikube$/, /^kind-/, /^k3d-/, /^rancher-desktop$/, /^colima/, /^orbstack$/];
const MAX_NAME = 80;

function homeOf(env) {
  return (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || os.homedir();
}

function configFile(env, home, platform) {
  const listed = String(env.KUBECONFIG || '').split((platform || process.platform) === 'win32' ? ';' : ':').map((item) => item.trim()).filter(Boolean);
  return listed.length > 0 ? path.resolve(listed[0]) : path.join(home || homeOf(env), '.kube', 'config');
}

/** The name after "current-context:" of a kubeconfig text, or '' when there is none. */
function currentContext(text) {
  for (const line of String(text).replace(/^\ufeff/, '').split(/\r?\n/)) {
    const found = /^current-context:\s*(.*)$/.exec(line);
    if (!found) continue;
    const value = found[1].replace(/\s+#.*$/, '').trim().replace(/^(['"])(.*)\1$/, '$2');
    return value.replace(/[^\w.:@/+=\-]/g, '').slice(0, MAX_NAME);
  }
  return '';
}

function isLocal(name) {
  return LOCAL.some((pattern) => pattern.test(name));
}

/** Verdict. options: { env, home, platform }. It reads one file and calls no program. */
function inspect(options) {
  const opts = options || {};
  let text = '';
  try {
    text = fs.readFileSync(configFile(opts.env || {}, opts.home, opts.platform), 'utf8');
  } catch (err) {
    text = '';
  }
  const name = currentContext(text);
  if (name === '') return { status: 'ok', line: 'kube context: none', fix: '' };
  if (isLocal(name)) return { status: 'ok', line: `kube context: ${name} (local)`, fix: '' };
  return {
    status: 'warn',
    line: `kube context: ${name} is not a local cluster. The shell guard asks before kubectl and helm.`,
    fix: 'nothing to do when you want this context. Forge calls no kubectl or helm command by itself',
  };
}

function run(ctx) {
  return inspect({ env: ctx.env || process.env });
}

module.exports = { name: 'kube-context', run, inspect, currentContext, isLocal };
