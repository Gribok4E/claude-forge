import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULTS = {
  product: 'app',
  composeFile: 'compose.yaml',
  database: 'app_dev',
  minComposeVersion: '2.20',
  minDockerMemoryGb: 4,
  upTimeoutSeconds: 300,
  readyTimeoutSeconds: 120,
  services: {
    app: { role: 'app', inner: 8080, portVar: 'APP_PORT', scheme: 'http', live: '/health/live', ready: '/health/ready' },
    db: { role: 'dependency', inner: 5432, portVar: 'DB_PORT', scheme: 'tcp' },
    otelcol: { role: 'telemetry' },
    dashboard: { role: 'monitor-ui', inner: 18888, portVar: 'DASHBOARD_PORT', scheme: 'http' },
  },
  secrets: ['DB_PASSWORD'],
  tools: [],
  test: [['npx', 'vitest', 'run', '--reporter=junit', '--outputFile=.dev/results/test/unit.xml']],
  e2e: [['npx', 'playwright', 'test', '--retries', '0', '--forbid-only', '--reporter=junit']],
  e2eEnv: { PLAYWRIGHT_JUNIT_OUTPUT_NAME: '.dev/results/e2e/e2e.xml' },
  repeatFlag: '--repeat-each',
  check: [['npx', 'prettier', '--check', '.'], ['npx', 'eslint', '.', '--max-warnings', '0'], ['npx', 'tsc', '--noEmit']],
  verifyFirst: [['npm', 'ci'], ['npm', 'audit', '--audit-level=high']],
  reset: ['run', '--rm', 'seed', '--reset'],
};

const EXIT = { ok: 0, fail: 1, usage: 2, notUp: 3 };
const VERBS = ['doctor', 'up', 'down', 'reset', 'test', 'e2e', 'check', 'verify'];
const WINDOWS = process.platform === 'win32';
const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.realpathSync(path.join(here, '..'));
const dev = path.join(root, '.dev');
const runFile = path.join(dev, 'run.json');
const controlFile = path.join(dev, 'run.control.json');
const secretsDir = path.join(dev, 'secrets');
const envFile = path.join(secretsDir, 'compose.env');
const madeFile = path.join(dev, '.forge-made');
const WRITERS = ['up', 'reset', 'test', 'e2e', 'check', 'verify'];
const config = loadConfig();
const instance = `${config.product}-${crypto.createHash('sha1').update(root.toLowerCase()).digest('hex').slice(0, 8)}`;

function loadConfig() {
  const file = path.join(here, 'dev.config.json');
  if (!fs.existsSync(file)) return DEFAULTS;
  return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) };
}

function say(text) {
  process.stdout.write(text + '\n');
}

function warn(text) {
  process.stderr.write(text + '\n');
}

function quote(arg) {
  return /[\s"&|<>^%]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg;
}

function run(command, options = {}) {
  const [name, ...args] = command.map(String);
  const useShell = WINDOWS && !path.isAbsolute(name);
  const result = spawnSync(useShell ? quote(name) : name, useShell ? args.map(quote) : args, {
    cwd: root,
    env: { ...process.env, ...(options.env || {}) },
    stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    shell: useShell,
    windowsHide: true,
  });
  return { code: result.error ? 127 : result.status === null ? 1 : result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function placeholderSecrets() {
  const env = {};
  if (!fs.existsSync(envFile)) for (const name of config.secrets) env[name] = 'unset';
  return env;
}

function compose(args, options = {}) {
  const base = ['docker', 'compose', '-p', instance, '-f', config.composeFile];
  if (fs.existsSync(envFile)) base.push('--env-file', path.relative(root, envFile));
  return run([...base, ...args], { ...options, env: { ...placeholderSecrets(), ...(options.env || {}) } });
}

function readRun() {
  try {
    return JSON.parse(fs.readFileSync(runFile, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n');
  fs.renameSync(temp, file);
}

function emptyDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

function httpServices(runData) {
  return Object.values(runData.services || {}).filter((service) => service.url && service.ready);
}

async function isReady(service) {
  try {
    const response = await fetch(service.url + service.ready, { signal: AbortSignal.timeout(2000) });
    return response.status === 200;
  } catch {
    return false;
  }
}

async function stackReady(runData) {
  if (!runData) return false;
  const answers = await Promise.all(httpServices(runData).map(isReady));
  return answers.every(Boolean);
}

async function waitReady(runData, seconds) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    if (await stackReady(runData)) return true;
    if (Date.now() >= end) return false;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

function writeSecrets() {
  fs.mkdirSync(secretsDir, { recursive: true });
  if (fs.existsSync(envFile)) return;
  const lines = config.secrets.map((name) => `${name}=LOCALSECRET-${crypto.randomBytes(12).toString('hex')}`);
  lines.push(`DEV_UID=${process.getuid ? process.getuid() : 1000}`, `DEV_GID=${process.getgid ? process.getgid() : 1000}`);
  fs.writeFileSync(envFile, lines.join('\n') + '\n', { mode: 0o600 });
}

function publishedUrl(name, service) {
  const result = compose(['port', name, String(service.inner)], { capture: true });
  const found = /:(\d+)\s*$/.exec(result.stdout.trim().split(/\r?\n/)[0] || '');
  if (result.code !== 0 || !found || found[1] === '0') return null;
  return `${service.scheme || 'http'}://127.0.0.1:${found[1]}`;
}

function describeServices() {
  const services = {};
  for (const [name, service] of Object.entries(config.services)) {
    const entry = { role: service.role };
    if (service.inner) {
      entry.url = publishedUrl(name, service);
      if (!entry.url) return { error: `up: no published port for ${name}:${service.inner}` };
    }
    if (service.live) entry.live = service.live;
    if (service.ready) entry.ready = service.ready;
    services[name] = entry;
  }
  return { services };
}

async function up(args) {
  const isolated = args.includes('--isolated');
  const existing = readRun();
  if (existing && await stackReady(existing)) {
    say(`up: already running ${existing.baseUrl}`);
    return EXIT.ok;
  }
  for (const name of ['logs', 'tap', 'results']) fs.mkdirSync(path.join(dev, name), { recursive: true });
  writeSecrets();
  const env = {};
  if (isolated) for (const service of Object.values(config.services)) if (service.portVar) env[service.portVar] = '0';
  const started = compose(['up', '-d', '--build', '--wait', '--wait-timeout', String(config.upTimeoutSeconds)], { env });
  if (started.code !== 0) {
    warn(`up: docker compose up failed (exit ${started.code}). Logs: docker compose -p ${instance} logs`);
    return EXIT.fail;
  }
  const described = describeServices();
  if (described.error) {
    warn(described.error);
    return EXIT.fail;
  }
  const app = Object.values(described.services).find((service) => service.role === 'app' && service.url);
  const runData = {
    schema: 1,
    instance,
    runner: 'compose',
    isolated,
    startedAt: new Date().toISOString(),
    baseUrl: app ? app.url : null,
    database: `${config.database}_${instance.slice(-8)}`,
    services: described.services,
    pids: [],
    tap: '.dev/tap/otlp.jsonl',
    results: '.dev/results',
    logs: '.dev/logs',
  };
  if (!await waitReady(runData, config.readyTimeoutSeconds)) {
    warn(`up: a service is not ready after ${config.readyTimeoutSeconds} s. Logs: docker compose -p ${instance} logs`);
    return EXIT.fail;
  }
  writeJson(runFile, runData);
  say(`up: ${instance} ${runData.baseUrl}`);
  return EXIT.ok;
}

function down() {
  const stopped = compose(['down', '-v', '--remove-orphans', '--timeout', '10']);
  if (stopped.code !== 0) {
    warn(`down: docker compose down failed (exit ${stopped.code})`);
    return EXIT.fail;
  }
  fs.rmSync(runFile, { force: true });
  fs.rmSync(controlFile, { force: true });
  fs.rmSync(secretsDir, { recursive: true, force: true });
  return EXIT.ok;
}

async function needStack() {
  const runData = readRun();
  if (runData && await stackReady(runData)) return runData;
  warn('The stack is not up. Run: ./dev up');
  return null;
}

async function reset() {
  if (!await needStack()) return EXIT.notUp;
  return compose(config.reset).code === 0 ? EXIT.ok : EXIT.fail;
}

function runAll(commands, extra, env) {
  for (const command of commands) {
    if (run([...command, ...extra], { env }).code !== 0) return EXIT.fail;
  }
  return EXIT.ok;
}

function test() {
  emptyDir(path.join(dev, 'results', 'test'));
  return runAll(config.test, [], { DEV_RUN_FILE: runFile });
}

function e2eOptions(args) {
  const extra = [];
  const at = args.indexOf('--repeat');
  if (at !== -1) {
    const count = Number(args[at + 1]);
    if (!Number.isInteger(count) || count < 1) return null;
    extra.push(config.repeatFlag, String(count));
  }
  const only = args.indexOf('--only');
  if (only !== -1) extra.push(...args.slice(only + 1).filter((arg) => !arg.startsWith('--')));
  return extra;
}

function writeControl(url) {
  const services = {};
  for (const [name, service] of Object.entries(config.services)) {
    services[name] = { role: service.role, url };
    if (service.live) services[name].live = service.live;
    if (service.ready) services[name].ready = service.ready;
  }
  writeJson(controlFile, { schema: 1, instance, runner: 'compose', control: true, baseUrl: url, services, pids: [] });
}

async function e2e(args) {
  const extra = e2eOptions(args);
  if (!extra) return usage();
  let target = runFile;
  if (process.env.E2E_BASE_URL) {
    writeControl(process.env.E2E_BASE_URL);
    target = controlFile;
  } else if (!await needStack()) {
    return EXIT.notUp;
  }
  emptyDir(path.join(dev, 'results', 'e2e'));
  return runAll(config.e2e, extra, { ...config.e2eEnv, DEV_RUN_FILE: target });
}

function check() {
  const code = runAll(config.check, [], {});
  return code === EXIT.ok ? test() : code;
}

async function verify() {
  const wasUp = await stackReady(readRun());
  let code = runAll(config.verifyFirst, [], {});
  if (code === EXIT.ok) code = check();
  const runUp = code === EXIT.ok;
  if (runUp) code = await up([]);
  if (code === EXIT.ok) code = await e2e([]);
  if (runUp && !wasUp && down() !== EXIT.ok && code === EXIT.ok) code = EXIT.fail;
  return code;
}

function newer(have, need) {
  const a = String(have).replace(/^v/, '').split('.').map((part) => parseInt(part, 10) || 0);
  const b = String(need).split('.').map((part) => parseInt(part, 10) || 0);
  for (let i = 0; i < b.length; i++) {
    if ((a[i] || 0) !== b[i]) return (a[i] || 0) > b[i];
  }
  return true;
}

function doctor() {
  const missing = [];
  const engine = run(['docker', 'info', '--format', '{{.MemTotal}}'], { capture: true });
  if (engine.code !== 0) {
    missing.push('Docker engine is missing or not running. Install Docker Desktop or the Docker engine, then start it.');
  } else {
    const gb = Number(engine.stdout.trim()) / 1024 ** 3;
    if (gb < config.minDockerMemoryGb) missing.push(`Docker has ${gb.toFixed(1)} GB of memory, the stack needs ${config.minDockerMemoryGb} GB. Raise the memory limit in the Docker settings.`);
    const version = run(['docker', 'compose', 'version', '--short'], { capture: true });
    if (version.code !== 0 || !newer(version.stdout.trim(), config.minComposeVersion)) missing.push(`Docker Compose >= ${config.minComposeVersion} is missing. Update Docker.`);
  }
  for (const tool of config.tools) {
    if (run(tool.command, { capture: true }).code !== 0) missing.push(`${tool.name} is missing. Install: ${tool.install}`);
  }
  for (const line of missing) say(`missing: ${line}`);
  if (missing.length === 0) say('doctor: ok');
  return missing.length === 0 ? EXIT.ok : EXIT.fail;
}

function markDev() {
  if (fs.existsSync(dev)) return;
  fs.mkdirSync(dev, { recursive: true });
  fs.writeFileSync(madeFile, JSON.stringify({ schema: 1, by: 'dev.mjs', at: new Date().toISOString() }) + '\n');
}

function usage() {
  warn(`usage: ./dev <${VERBS.join('|')}> [--isolated] [--repeat N] [--only <path>...]`);
  return EXIT.usage;
}

const actions = { doctor, up, down, reset, test, e2e, check, verify };
const verb = process.argv[2];
if (WRITERS.includes(verb)) markDev();
const code = VERBS.includes(verb) ? await actions[verb](process.argv.slice(3)) : usage();
process.exit(code);
