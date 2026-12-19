'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { execFile, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { makeFakeDocker, makeNoDocker } = require('./fixtures/09a/fake-docker');

const DIR = path.join(__dirname, '..', 'templates', 'launcher');
const WINDOWS = process.platform === 'win32';
const ENV_FILE = path.join('.dev', 'secrets', 'compose.env');
const OUTWARD = ['git push', 'gh ', 'kubectl', 'helm', 'terraform', 'az ', 'aws ', 'gcloud', 'docker push', 'npm publish', 'nuget push'];

function raw(name) {
  return fs.readFileSync(path.join(DIR, name), 'utf8');
}

function writeFake(top) {
  const script = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    'const [verb, ...rest] = process.argv.slice(2);',
    "const out = path.join('.dev', 'results', verb);",
    'const before = fs.existsSync(out) ? fs.readdirSync(out) : null;',
    'fs.mkdirSync(out, { recursive: true });',
    "fs.writeFileSync(path.join(out, 'r.xml'), '<testsuite tests=\"1\"><testcase name=\"t\"/></testsuite>');",
    "fs.writeFileSync(path.join('.dev', 'last-' + verb + '.json'), JSON.stringify({ rest, before, runFile: process.env.DEV_RUN_FILE || null, junit: process.env.JUNIT_NAME || null }));",
    "process.exit(fs.existsSync('fail-' + verb) ? 1 : 0);",
  ].join('\n');
  fs.writeFileSync(path.join(top, 'tools', 'fake-test.js'), script);
}

/** A temp product with the template launcher, a fake docker and a health server: { top, instance, run, calls, last, setReady, close }. */
async function makeProduct(options) {
  const opts = Object.assign({ docker: true }, options);
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge launcher ')));
  const top = path.join(base, 'my product');
  fs.mkdirSync(path.join(top, 'tools'), { recursive: true });
  for (const name of ['dev', 'dev.cmd']) fs.copyFileSync(path.join(DIR, name), path.join(top, name));
  fs.chmodSync(path.join(top, 'dev'), 0o755);
  fs.copyFileSync(path.join(DIR, 'dev.mjs'), path.join(top, 'tools', 'dev.mjs'));
  fs.writeFileSync(path.join(top, 'compose.yaml'), 'services: {}\n');
  writeFake(top);
  const node = process.execPath;
  fs.writeFileSync(path.join(top, 'tools', 'dev.config.json'), JSON.stringify({
    product: 'shop',
    database: 'shop_dev',
    readyTimeoutSeconds: 2,
    services: {
      app: { role: 'app', inner: 8080, portVar: 'APP_PORT', scheme: 'http', live: '/health/live', ready: '/health/ready' },
      db: { role: 'dependency', inner: 5432, portVar: 'DB_PORT', scheme: 'tcp' },
      otelcol: { role: 'telemetry' },
    },
    test: [[node, 'tools/fake-test.js', 'test']],
    e2e: [[node, 'tools/fake-test.js', 'e2e']],
    e2eEnv: { JUNIT_NAME: '.dev/results/e2e/e2e.xml' },
    check: [[node, '-e', '']],
    verifyFirst: [[node, '-e', '']],
  }));
  const instance = 'shop-' + crypto.createHash('sha1').update(top.toLowerCase()).digest('hex').slice(0, 8);
  let ready = true;
  const server = http.createServer((req, res) => {
    res.statusCode = req.url === '/health/ready' && ready ? 200 : 503;
    res.end();
  });
  if (opts.health !== false) await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.listening ? server.address().port : 0;
  const plain = `compose -p ${instance} -f compose.yaml`;
  const withEnv = `${plain} --env-file ${ENV_FILE}`;
  const rules = [
    { args: 'info --format', stdout: '8589934592\n' },
    { args: 'compose version --short', stdout: '2.29.1\n' },
    { args: `${withEnv} up -d` },
    { args: `${withEnv} port app 8080`, stdout: `127.0.0.1:${port}\n` },
    { args: `${withEnv} port db 5432`, stdout: '127.0.0.1:54329\n' },
    { args: `${withEnv} run --rm seed --reset` },
    { args: `${withEnv} down` },
    { args: `${plain} down` },
  ];
  const fake = opts.docker ? makeFakeDocker(rules) : makeNoDocker();
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const env = { PATH: fake.env.PATH, HOME: home, USERPROFILE: home, LANG: 'C' };
  if (WINDOWS) Object.assign(env, { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT });

  function run(args, extraEnv) {
    return new Promise((resolve) => {
      execFile(node, [path.join(top, 'tools', 'dev.mjs'), ...args], { cwd: top, env: Object.assign({}, env, extraEnv), timeout: 60000, windowsHide: true },
        (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout, stderr }));
    });
  }

  return {
    top,
    base,
    env,
    instance,
    port,
    run,
    plain,
    withEnv,
    calls: () => (fake.calls ? fake.calls().map((args) => args.join(' ')) : []),
    last: (verb) => JSON.parse(fs.readFileSync(path.join(top, '.dev', `last-${verb}.json`), 'utf8')),
    readRun: () => JSON.parse(fs.readFileSync(path.join(top, '.dev', 'run.json'), 'utf8')),
    setReady: (value) => { ready = value; },
    async close() {
      if (server.listening) await new Promise((resolve) => server.close(resolve));
      fake.cleanup();
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}

test('shims: two lines each, dev is LF and executable, dev.cmd is CRLF', () => {
  assert.strictEqual(raw('dev'), '#!/bin/sh\nexec node "$(dirname "$0")/tools/dev.mjs" "$@"\n');
  assert.strictEqual(raw('dev.cmd'), '@echo off\r\nnode "%~dp0tools\\dev.mjs" %*\r\n');
  if (!WINDOWS) assert.ok(fs.statSync(path.join(DIR, 'dev')).mode & 0o100, 'dev must be executable');
});

test('otelcol.yaml: OTLP in, file tap and dashboard out, three pipelines with both exporters', () => {
  const text = raw('otelcol.yaml');
  assert.ok(/^[\x0a\x20-\x7e]*$/.test(text) && !text.includes('#'), 'plain ASCII, LF, no comment');
  for (const part of ['endpoint: 0.0.0.0:4317', 'endpoint: 0.0.0.0:4318', 'path: /tap/otlp.jsonl', 'endpoint: dashboard:18889', 'insecure: true']) {
    assert.ok(text.includes(part), part);
  }
  for (const kind of ['traces', 'metrics', 'logs']) {
    assert.match(text, new RegExp(`    ${kind}:\\n      receivers: \\[otlp\\]\\n      exporters: \\[file, otlp\\]\\n`), kind);
  }
});

test('dev.mjs: built-in modules only, no outward command, no retry, no literal secret, no comment', () => {
  const text = raw('dev.mjs');
  const imports = [...text.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
  assert.ok(imports.length > 0 && imports.every((name) => name.startsWith('node:')), imports.join(' '));
  for (const word of OUTWARD) assert.ok(!text.includes(word), `outward command: ${word}`);
  assert.ok(!/--retries',\s*'[1-9]/.test(text));
  assert.ok(text.includes("'--retries', '0'") && text.includes("'--forbid-only'"));
  assert.ok(!/https?:\/\/(?!127\.0\.0\.1)[a-z0-9]/i.test(text), 'only loopback URLs');
  assert.ok(!/\/Users\/|\/home\/|C:\\\\Users/.test(text));
  assert.ok(!/(PASSWORD|SECRET|TOKEN|API_?KEY)\s*[:=]\s*['"][^'"$]/.test(text), 'no literal secret value');
  assert.ok(!/^\s*\/\//m.test(text), 'no comment line');
  assert.ok(/^[\x0a\x20-\x7e]*$/.test(text), 'ASCII and LF only');
});

test('unknown verb and no verb: usage text, exit 2, no docker call', async () => {
  const p = await makeProduct();
  try {
    for (const args of [['bogus'], []]) {
      const result = await p.run(args);
      assert.strictEqual(result.code, 2);
      assert.match(result.stderr, /^usage: \.\/dev <doctor\|up\|down\|reset\|test\|e2e\|check\|verify>/);
    }
    assert.deepStrictEqual(p.calls(), []);
  } finally {
    await p.close();
  }
});

test('doctor: ok with Docker and Compose; one "missing" line and exit 1 without Docker; installs nothing', async () => {
  const p = await makeProduct();
  const none = await makeProduct({ docker: false });
  try {
    const ok = await p.run(['doctor']);
    assert.deepStrictEqual([ok.code, ok.stdout.trim()], [0, 'doctor: ok']);
    assert.ok(p.calls().length === 2 && p.calls().every((line) => /^(info|compose version)/.test(line)), p.calls().join('\n'));
    const bad = await none.run(['doctor']);
    assert.strictEqual(bad.code, 1);
    assert.match(bad.stdout, /^missing: Docker engine is missing or not running\./);
  } finally {
    await p.close();
    await none.close();
  }
});

test('doctor: an old Compose, low Docker memory and a missing tool are one line each', async () => {
  const p = await makeProduct();
  try {
    const file = path.join(p.top, 'tools', 'dev.config.json');
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    config.minDockerMemoryGb = 16;
    config.minComposeVersion = '2.40';
    config.tools = [{ name: 'Chromium', command: [process.execPath, '-e', 'process.exit(1)'], install: 'npx playwright install chromium' }];
    fs.writeFileSync(file, JSON.stringify(config));
    const result = await p.run(['doctor']);
    assert.strictEqual(result.code, 1);
    const lines = result.stdout.trim().split('\n');
    assert.strictEqual(lines.length, 3, result.stdout);
    assert.match(lines[0], /^missing: Docker has 8\.0 GB of memory, the stack needs 16 GB\./);
    assert.match(lines[1], /^missing: Docker Compose >= 2\.40 is missing\./);
    assert.strictEqual(lines[2], 'missing: Chromium is missing. Install: npx playwright install chromium');
  } finally {
    await p.close();
  }
});

test('up --isolated writes run.json and local secrets; a second up changes nothing', async () => {
  const p = await makeProduct();
  try {
    const before = fs.readdirSync(p.top).sort();
    const first = await p.run(['up', '--isolated']);
    assert.strictEqual(first.code, 0, first.stderr);
    const run = p.readRun();
    assert.deepStrictEqual([run.schema, run.instance, run.runner, run.isolated], [1, p.instance, 'compose', true]);
    assert.match(run.instance, /^shop-[0-9a-f]{8}$/);
    assert.strictEqual(run.baseUrl, `http://127.0.0.1:${p.port}`);
    assert.strictEqual(run.database, 'shop_dev_' + p.instance.slice(-8));
    assert.deepStrictEqual(run.services, {
      app: { role: 'app', url: `http://127.0.0.1:${p.port}`, live: '/health/live', ready: '/health/ready' },
      db: { role: 'dependency', url: 'tcp://127.0.0.1:54329' },
      otelcol: { role: 'telemetry' },
    });
    assert.deepStrictEqual([run.pids, run.tap, run.results, run.logs], [[], '.dev/tap/otlp.jsonl', '.dev/results', '.dev/logs']);
    const secrets = fs.readFileSync(path.join(p.top, ENV_FILE), 'utf8');
    assert.match(secrets, /^DB_PASSWORD=LOCALSECRET-[0-9a-f]{24}\nDEV_UID=\d+\nDEV_GID=\d+\n$/);
    if (!WINDOWS) assert.strictEqual(fs.statSync(path.join(p.top, ENV_FILE)).mode & 0o777, 0o600);
    assert.ok(p.calls().includes(`${p.withEnv} up -d --build --wait --wait-timeout 300`), p.calls().join('\n'));
    assert.deepStrictEqual(fs.readdirSync(p.top).sort(), [...before, '.dev'].sort(), 'only .dev is new in the checkout');
    assert.deepStrictEqual(fs.readdirSync(path.join(p.base, 'home')), [], 'nothing is written to the home folder');

    const count = p.calls().length;
    const second = await p.run(['up']);
    assert.strictEqual(second.code, 0);
    assert.match(second.stdout, /^up: already running /);
    assert.deepStrictEqual(p.readRun(), run);
    assert.strictEqual(p.calls().length, count, 'no docker call on a healthy stack');
  } finally {
    await p.close();
  }
});

test('up: exit 1 and no run.json when a service never gets ready', async () => {
  const p = await makeProduct();
  try {
    p.setReady(false);
    const result = await p.run(['up']);
    assert.strictEqual(result.code, 1);
    assert.match(result.stderr, /not ready after 2 s/);
    assert.ok(!fs.existsSync(path.join(p.top, '.dev', 'run.json')));
  } finally {
    await p.close();
  }
});

test('e2e and reset: exit 3 when the stack is not up', async () => {
  const p = await makeProduct();
  try {
    for (const verb of ['e2e', 'reset']) {
      const result = await p.run([verb]);
      assert.strictEqual(result.code, 3, verb);
      assert.match(result.stderr, /The stack is not up\. Run: \.\/dev up/);
    }
    await p.run(['up']);
    p.setReady(false);
    assert.strictEqual((await p.run(['e2e'])).code, 3, 'a run file of a dead stack does not count');
  } finally {
    await p.close();
  }
});

test('e2e: empties its result folder, passes DEV_RUN_FILE, maps --repeat and --only, fails with the test command', async () => {
  const p = await makeProduct();
  try {
    await p.run(['up']);
    const old = path.join(p.top, '.dev', 'results', 'e2e', 'old.xml');
    fs.mkdirSync(path.dirname(old), { recursive: true });
    fs.writeFileSync(old, 'x');
    const result = await p.run(['e2e', '--repeat', '3', '--only', 'e2e/a.spec.ts', 'e2e/b.spec.ts']);
    assert.strictEqual(result.code, 0, result.stderr);
    const last = p.last('e2e');
    assert.deepStrictEqual(last.rest, ['--repeat-each', '3', 'e2e/a.spec.ts', 'e2e/b.spec.ts']);
    assert.deepStrictEqual(last.before, []);
    assert.strictEqual(last.runFile, path.join(p.top, '.dev', 'run.json'));
    assert.strictEqual(last.junit, '.dev/results/e2e/e2e.xml');
    assert.ok(!fs.existsSync(old));
    assert.strictEqual((await p.run(['e2e', '--repeat', '0'])).code, 2);
    fs.writeFileSync(path.join(p.top, 'fail-e2e'), '');
    assert.strictEqual((await p.run(['e2e'])).code, 1);
  } finally {
    await p.close();
  }
});

test('e2e control: E2E_BASE_URL skips the "is it up" check and points every service at that address', async () => {
  const p = await makeProduct();
  try {
    const dead = 'http://127.0.0.1:9';
    const result = await p.run(['e2e'], { E2E_BASE_URL: dead });
    assert.strictEqual(result.code, 0, result.stderr);
    const control = path.join(p.top, '.dev', 'run.control.json');
    assert.strictEqual(p.last('e2e').runFile, control);
    const data = JSON.parse(fs.readFileSync(control, 'utf8'));
    assert.deepStrictEqual([data.schema, data.control, data.baseUrl], [1, true, dead]);
    assert.deepStrictEqual(Object.values(data.services).map((service) => service.url), [dead, dead, dead]);
    assert.ok(!fs.existsSync(path.join(p.top, '.dev', 'run.json')));
    assert.deepStrictEqual(p.calls(), []);
  } finally {
    await p.close();
  }
});

test('test and check need no stack and no container', async () => {
  const p = await makeProduct({ docker: false });
  try {
    assert.strictEqual((await p.run(['test'])).code, 0);
    assert.deepStrictEqual(fs.readdirSync(path.join(p.top, '.dev', 'results', 'test')), ['r.xml']);
    assert.strictEqual((await p.run(['check'])).code, 0);
    fs.writeFileSync(path.join(p.top, 'fail-test'), '');
    assert.strictEqual((await p.run(['test'])).code, 1);
    assert.strictEqual((await p.run(['check'])).code, 1);
  } finally {
    await p.close();
  }
});

test('.dev/.forge-made: written only when the launcher makes .dev, never in a .dev the user had', async () => {
  const p = await makeProduct({ docker: false });
  const marker = path.join(p.top, '.dev', '.forge-made');
  try {
    await p.run(['doctor']);
    assert.strictEqual(fs.existsSync(path.join(p.top, '.dev')), false, 'doctor makes no .dev');
    assert.strictEqual((await p.run(['test'])).code, 0);
    assert.strictEqual(JSON.parse(fs.readFileSync(marker, 'utf8')).by, 'dev.mjs');
    fs.rmSync(path.join(p.top, '.dev'), { recursive: true, force: true });
    fs.mkdirSync(path.join(p.top, '.dev'));
    fs.writeFileSync(path.join(p.top, '.dev', 'mine.txt'), 'user data');
    assert.strictEqual((await p.run(['test'])).code, 0);
    assert.strictEqual(fs.existsSync(marker), false, 'a user .dev gets no marker');
  } finally {
    await p.close();
  }
});

test('reset runs the seed; down removes the instance, run.json and the secrets, and works when nothing runs', async () => {
  const p = await makeProduct();
  try {
    assert.strictEqual((await p.run(['down'])).code, 0, 'down with nothing running');
    assert.ok(p.calls().includes(`${p.plain} down -v --remove-orphans --timeout 10`), p.calls().join('\n'));
    await p.run(['up']);
    assert.strictEqual((await p.run(['reset'])).code, 0);
    assert.ok(p.calls().includes(`${p.withEnv} run --rm seed --reset`));
    await p.run(['e2e'], { E2E_BASE_URL: 'http://127.0.0.1:9' });
    assert.strictEqual((await p.run(['down'])).code, 0);
    assert.ok(p.calls().includes(`${p.withEnv} down -v --remove-orphans --timeout 10`));
    for (const name of ['run.json', 'run.control.json', 'secrets']) assert.ok(!fs.existsSync(path.join(p.top, '.dev', name)), name);
  } finally {
    await p.close();
  }
});

test('verify: failed checks never tear down a stack before up', async () => {
  const p = await makeProduct({ health: false });
  try {
    fs.writeFileSync(path.join(p.top, 'fail-test'), '');
    assert.strictEqual((await p.run(['verify'])).code, 1);
    assert.deepStrictEqual(p.calls(), []);
  } finally {
    await p.close();
  }
});

test('down: failed teardown leaves the run files and secrets for retry', async () => {
  const p = await makeProduct({ docker: false, health: false });
  try {
    fs.mkdirSync(path.join(p.top, '.dev', 'secrets'), { recursive: true });
    const files = ['.dev/run.json', '.dev/run.control.json', ENV_FILE].map((name) => path.join(p.top, name));
    for (const file of files) fs.writeFileSync(file, '{}');
    assert.strictEqual((await p.run(['down'])).code, 1);
    for (const file of files) assert.strictEqual(fs.readFileSync(file, 'utf8'), '{}');
  } finally {
    await p.close();
  }
});

test('verify: check, up, e2e, and the stack is left as it was found', async () => {
  const p = await makeProduct();
  try {
    const cold = await p.run(['verify']);
    assert.strictEqual(cold.code, 0, cold.stderr);
    const calls = p.calls();
    assert.ok(calls.findIndex((line) => line.includes(' up -d')) < calls.findIndex((line) => line.includes(' down -v')));
    assert.ok(!fs.existsSync(path.join(p.top, '.dev', 'run.json')), 'it was down, so it is down again');
    assert.ok(fs.existsSync(path.join(p.top, '.dev', 'last-test.json')) && fs.existsSync(path.join(p.top, '.dev', 'last-e2e.json')));

    await p.run(['up']);
    const downs = p.calls().filter((line) => line.includes(' down -v')).length;
    assert.strictEqual((await p.run(['verify'])).code, 0);
    assert.strictEqual(p.calls().filter((line) => line.includes(' down -v')).length, downs, 'it was up, so it stays up');
    assert.ok(fs.existsSync(path.join(p.top, '.dev', 'run.json')));

    fs.writeFileSync(path.join(p.top, 'fail-test'), '');
    assert.strictEqual((await p.run(['verify'])).code, 1);
  } finally {
    await p.close();
  }
});

test('the dev shim starts the launcher from a path with a space', { skip: WINDOWS ? 'sh shim; dev.cmd is checked by its text' : false }, async () => {
  const p = await makeProduct();
  try {
    const env = Object.assign({}, p.env, { PATH: [p.env.PATH, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter) });
    const result = spawnSync(path.join(p.top, 'dev'), ['bogus'], { cwd: os.tmpdir(), env, encoding: 'utf8' });
    assert.strictEqual(result.status, 2, result.stderr);
    assert.match(result.stderr, /^usage: \.\/dev </);
  } finally {
    await p.close();
  }
});

const IMAGE = process.env.FORGE_DOCKER_TEST_IMAGE || 'postgres:17-alpine';

function dockerTestSkip() {
  if (process.env.FORGE_DOCKER_TESTS === '0') return 'skipped: FORGE_DOCKER_TESTS=0';
  try {
    require.resolve('../scripts/lib/coldstart');
  } catch (err) {
    return 'skipped: scripts/lib/coldstart.js is not built yet';
  }
  const info = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8', timeout: 10000 });
  if (info.status !== 0) return 'skipped: Docker is not running';
  const image = spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}', IMAGE], { encoding: 'utf8', timeout: 10000 });
  return image.status === 0 ? false : `skipped: the image ${IMAGE} is not on this machine (the test pulls nothing)`;
}

const TOY_TEST = [
  "import fs from 'node:fs';",
  "import net from 'node:net';",
  'const verb = process.argv[2];',
  "let ok = verb === 'test';",
  'if (!ok) {',
  "  const run = JSON.parse(fs.readFileSync(process.env.DEV_RUN_FILE, 'utf8'));",
  '  const target = new URL(run.baseUrl);',
  '  ok = await new Promise((resolve) => {',
  '    const socket = net.connect({ host: target.hostname, port: Number(target.port), timeout: 3000 });',
  "    socket.on('connect', () => { socket.destroy(); resolve(true); });",
  "    socket.on('error', () => resolve(false));",
  "    socket.on('timeout', () => { socket.destroy(); resolve(false); });",
  '  });',
  '}',
  'fs.mkdirSync(`.dev/results/${verb}`, { recursive: true });',
  "fs.writeFileSync(`.dev/results/${verb}/r.xml`, `<testsuite name=\"toy\" tests=\"1\" failures=\"${ok ? 0 : 1}\"><testcase classname=\"toy\" name=\"reaches the stack\">${ok ? '' : '<failure message=\"no connection\"/>'}</testcase></testsuite>`);",
  'process.exit(ok ? 0 : 1);',
  '',
].join('\n');

const TOY_COMPOSE = [
  'services:',
  '  db:',
  `    image: ${IMAGE}`,
  '    environment:',
  '      POSTGRES_PASSWORD: ${DB_PASSWORD:?Start the stack with ./dev up}',
  '    ports:',
  '      - "127.0.0.1:${DB_PORT:-15432}:5432"',
  '    healthcheck:',
  '      test: ["CMD-SHELL", "pg_isready -U postgres"]',
  '      interval: 1s',
  '      retries: 60',
  '',
].join('\n');

test('launcher-template: dev.mjs passes the cold start', { skip: dockerTestSkip(), timeout: 600000 }, async () => {
  const coldstart = require('../scripts/lib/coldstart');
  const { makeRepo } = require('./helpers/repo');
  const { armFixture, isolateGit } = require('./helpers/store');
  isolateGit();
  const repo = makeRepo({
    files: {
      dev: raw('dev'),
      'dev.cmd': raw('dev.cmd'),
      'tools/dev.mjs': raw('dev.mjs'),
      'tools/t.mjs': TOY_TEST,
      'tools/dev.config.json': JSON.stringify({
        product: 'forgetoy',
        minDockerMemoryGb: 1,
        services: { db: { role: 'app', inner: 5432, portVar: 'DB_PORT', scheme: 'tcp' } },
        secrets: ['DB_PASSWORD'],
        test: [['node', 'tools/t.mjs', 'test']],
        e2e: [['node', 'tools/t.mjs', 'e2e']],
        e2eEnv: {},
        check: [],
        verifyFirst: [],
        reset: ['exec', '-T', 'db', 'true'],
      }),
      'compose.yaml': TOY_COMPOSE,
      '.gitignore': '.dev/\n',
    },
  });
  try {
    fs.chmodSync(path.join(repo.top, 'dev'), 0o755);
    repo.git(['update-index', '--chmod=+x', 'dev']);
    repo.commit('executable launcher');
    const ctx = armFixture(repo);
    const record = await coldstart.runColdstart(ctx, { mode: 'full', workDir: path.join(repo.root, 'work'), targets: { guard: () => ({ ok: true }) } });
    assert.strictEqual(record.result, 'green', JSON.stringify(record.steps.filter((step) => !step.ok)) + JSON.stringify(record.leaks));
    assert.strictEqual(record.level, 5);
  } finally {
    repo.cleanup();
  }
});
