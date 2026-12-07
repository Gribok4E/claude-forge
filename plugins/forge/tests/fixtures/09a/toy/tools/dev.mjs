import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXIT = { ok: 0, fail: 1, usage: 2, notUp: 3 };
const root = fs.realpathSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const dev = path.join(root, '.dev');
const runFile = path.join(dev, 'run.json');
const args = process.argv.slice(3);
const isolated = args.includes('--isolated');
const instance = 'toy-' + crypto.createHash('sha1').update(root.toLowerCase()).digest('hex').slice(0, 8);

function readRun() {
  try {
    return JSON.parse(fs.readFileSync(runFile, 'utf8'));
  } catch {
    return null;
  }
}

async function ready(run) {
  try {
    const response = await fetch(run.services.app.url + run.services.app.ready, { signal: AbortSignal.timeout(2000) });
    return response.status === 200;
  } catch {
    return false;
  }
}

async function waitFor(check, ms, child) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    if (child && child.exitCode !== null) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

function portOf(file) {
  try {
    const text = fs.readFileSync(file, 'utf8').trim();
    return /^\d+$/.test(text) ? text : null;
  } catch {
    return null;
  }
}

function notUp() {
  console.error('The stack is not up. Run: ./dev up');
  return EXIT.notUp;
}

async function up() {
  fs.mkdirSync(path.join(dev, 'secrets'), { recursive: true });
  const existing = readRun();
  if (existing && await ready(existing)) return EXIT.ok;
  fs.mkdirSync(path.join(dev, 'logs'), { recursive: true });
  const secret = path.join(dev, 'secrets', 'db');
  if (!fs.existsSync(secret)) fs.writeFileSync(secret, 'LOCALSECRET-' + crypto.randomBytes(12).toString('hex'), { mode: 0o600 });
  const portFile = path.join(dev, 'app.port');
  fs.rmSync(portFile, { force: true });
  const log = fs.openSync(path.join(dev, 'logs', 'stack.log'), 'a');
  const port = isolated ? '0' : (process.env.APP_PORT || '47900');
  const child = spawn(process.execPath, [path.join(root, 'tools', 'app.mjs')], {
    cwd: root, detached: true, stdio: ['ignore', log, log], env: { ...process.env, APP_PORT_FILE: portFile, PORT: port },
  });
  child.unref();
  if (!await waitFor(() => portOf(portFile) !== null, 30000, child)) {
    console.error('FAIL: the app did not start');
    return EXIT.fail;
  }
  const url = `http://127.0.0.1:${portOf(portFile)}`;
  const service = { url, role: 'app', live: '/health/live', ready: '/health/ready' };
  const run = { schema: 1, instance, runner: 'process', isolated, startedAt: new Date().toISOString(), baseUrl: url, services: { app: service }, pids: [child.pid], results: '.dev/results', logs: '.dev/logs' };
  if (!await waitFor(() => ready(run), 30000, child)) {
    console.error('FAIL: the app is not ready');
    return EXIT.fail;
  }
  fs.writeFileSync(runFile, JSON.stringify(run, null, 2));
  console.log(`up: ${instance} ${url}`);
  return EXIT.ok;
}

function stopPids(run) {
  for (const pid of run.pids || []) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ }
  }
}

function down() {
  const run = readRun();
  if (run) stopPids(run);
  for (const name of ['run.json', 'secrets', 'app.port', 'run.control.json']) fs.rmSync(path.join(dev, name), { recursive: true, force: true });
  return EXIT.ok;
}

function nodeTest(dir, verb, env) {
  const out = path.join(dev, 'results', verb);
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.check.mjs')).map((name) => path.join(dir, name));
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=junit', `--test-reporter-destination=${path.join(out, 'junit.xml')}`, ...files], {
    cwd: root, stdio: 'inherit', env: { ...process.env, ...env },
  });
  return result.status === 0 ? EXIT.ok : EXIT.fail;
}

async function e2e() {
  let runPath = runFile;
  if (process.env.E2E_BASE_URL) {
    const dead = process.env.E2E_BASE_URL;
    fs.mkdirSync(dev, { recursive: true });
    runPath = path.join(dev, 'run.control.json');
    fs.writeFileSync(runPath, JSON.stringify({ schema: 1, instance, control: true, baseUrl: dead, services: { app: { url: dead, role: 'app' } } }));
  } else {
    const run = readRun();
    if (!run || !await ready(run)) return notUp();
  }
  return nodeTest(path.join(root, 'e2e'), 'e2e', { DEV_RUN_FILE: runPath });
}

async function reset() {
  const run = readRun();
  if (!run || !await ready(run)) return notUp();
  return (await fetch(run.baseUrl + '/reset', { method: 'POST' })).status === 200 ? EXIT.ok : EXIT.fail;
}

function unit() {
  return nodeTest(path.join(root, 'tests'), 'test', {});
}

async function verify() {
  const was = readRun();
  let code = await up();
  if (code === 0) code = unit();
  if (code === 0) code = await e2e();
  if (!was) down();
  return code;
}

const verbs = { doctor: () => EXIT.ok, up, down, reset, test: unit, e2e, check: unit, verify };
const verb = process.argv[2];
if (!verbs[verb]) {
  console.error(`usage: ./dev <${Object.keys(verbs).join('|')}>`);
  process.exit(EXIT.usage);
}
process.exit(await verbs[verb]());
