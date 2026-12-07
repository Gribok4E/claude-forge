'use strict';
const test = require('node:test');
const assert = require('node:assert');
const dockerq = require('../scripts/lib/dockerq');
const { makeFakeDocker, makeNoDocker } = require('./fixtures/09a/fake-docker');

const INFO = 'info --format {{json .}}';
const LABEL = 'label=com.docker.compose.project=shop-7be01c55';

function infoJson(extra) {
  return JSON.stringify(Object.assign({
    ServerVersion: '29.10.1', Architecture: 'aarch64', MemTotal: 8319438848,
    ClientInfo: { Version: '29.10.1', Arch: 'arm64', Plugins: [{ Name: 'buildx', Version: 'v0.39.0' }, { Name: 'compose', Version: 'v5.8.1' }] },
  }, extra)) + '\n';
}

function withFake(rules, fn) {
  const fake = makeFakeDocker(rules);
  try {
    return fn(fake);
  } finally {
    fake.cleanup();
  }
}

test('dockerInfo: no docker program gives available false and null values; it does not throw', () => {
  const none = makeNoDocker();
  try {
    assert.deepStrictEqual(dockerq.dockerInfo(none.env), { available: false, running: false, version: null, arch: null, memTotalBytes: null, composeVersion: null });
    assert.deepStrictEqual(dockerq.projectObjects('shop', none.env).containers, []);
    assert.deepStrictEqual(dockerq.projectImages('shop', none.env), []);
    assert.strictEqual(dockerq.memoryInUse(none.env), null);
    assert.strictEqual(dockerq.imagePresent('redis:7.4', none.env), false);
  } finally {
    none.cleanup();
  }
});

test('dockerInfo: a running engine is read with one call; the architecture gets the Docker name', () => {
  withFake([{ args: INFO, stdout: infoJson() }], (fake) => {
    assert.deepStrictEqual(dockerq.dockerInfo(fake.env), { available: true, running: true, version: '29.10.1', arch: 'arm64', memTotalBytes: 8319438848, composeVersion: '5.8.1' });
    assert.deepStrictEqual(fake.calls(), [['info', '--format', '{{json .}}']]);
  });
  withFake([{ args: INFO, stdout: infoJson({ Architecture: 'x86_64' }) }], (fake) => {
    assert.strictEqual(dockerq.dockerInfo(fake.env).arch, 'amd64');
  });
});

test('dockerInfo: a stopped engine is available and not running; client version and Compose are still read', () => {
  const stopped = JSON.stringify({ ServerErrors: ['Cannot connect to the Docker daemon'], ClientInfo: { Version: '29.10.1', Arch: 'arm64', Plugins: [{ Name: 'compose', Version: 'v5.8.1' }] } });
  withFake([{ args: INFO, code: 1, stdout: stopped, stderr: 'Cannot connect\n' }], (fake) => {
    assert.deepStrictEqual(dockerq.dockerInfo(fake.env), { available: true, running: false, version: '29.10.1', arch: 'arm64', memTotalBytes: null, composeVersion: '5.8.1' });
  });
  withFake([{ args: INFO, code: 1, stdout: '', stderr: 'Cannot connect\n' }, { args: 'compose version', code: 1 }], (fake) => {
    assert.deepStrictEqual(dockerq.dockerInfo(fake.env), { available: true, running: false, version: null, arch: null, memTotalBytes: null, composeVersion: null });
  });
});

test('dockerInfo: Compose is asked with a second call only when the plugin list does not hold it', () => {
  const noPlugin = infoJson({ ClientInfo: { Version: '24.0.2', Arch: 'amd64' } });
  withFake([{ args: INFO, stdout: noPlugin }, { args: 'compose version --short', stdout: 'v2.17.3\r\n' }], (fake) => {
    assert.strictEqual(dockerq.dockerInfo(fake.env).composeVersion, '2.17.3');
    assert.deepStrictEqual(fake.calls()[1], ['compose', 'version', '--short']);
  });
  withFake([{ args: INFO, stdout: noPlugin }, { args: 'compose version', code: 1, stderr: "docker: 'compose' is not a docker command.\n" }], (fake) => {
    assert.strictEqual(dockerq.dockerInfo(fake.env).composeVersion, null);
  });
});

test('dockerInfo: a docker that hangs is cut by the timeout and counts as not running', () => {
  withFake([{ args: INFO, stdout: infoJson(), sleepMs: 8000 }], (fake) => {
    const started = Date.now();
    const info = dockerq.dockerInfo(fake.env, { timeoutMs: 1500 });
    assert.ok(Date.now() - started < 6000);
    assert.strictEqual(info.available, true);
    assert.strictEqual(info.running, false);
    assert.strictEqual(fake.calls().length, 1, 'no second call after a timeout');
  });
});

test('dockerInfo: text that is not a version never reaches the result', () => {
  withFake([{ args: INFO, stdout: infoJson({ ServerVersion: '29.1\nrm -rf $HOME', ClientInfo: { Version: 'x y', Plugins: [{ Name: 'compose', Version: '<b>' }] } }) }, { args: 'compose', stdout: 'not a version\n' }], (fake) => {
    const info = dockerq.dockerInfo(fake.env);
    assert.strictEqual(info.running, false);
    assert.strictEqual(info.version, null);
    assert.strictEqual(info.composeVersion, null);
  });
});

test('infoFor: one docker run per ctx object', () => {
  withFake([{ args: INFO, stdout: infoJson() }], (fake) => {
    const ctx = { env: fake.env };
    assert.strictEqual(dockerq.infoFor(ctx).version, '29.10.1');
    assert.strictEqual(dockerq.infoFor(ctx).composeVersion, '5.8.1');
    assert.strictEqual(fake.calls().length, 1);
    dockerq.infoFor({ env: fake.env });
    assert.strictEqual(fake.calls().length, 2);
  });
});

test('projectObjects: lists containers, volumes and networks of one Compose project with read-only calls', () => {
  withFake([
    { args: 'ps -a', stdout: 'shop-7be01c55-db-1\nshop-7be01c55-app-1\n' },
    { args: 'volume ls', stdout: 'shop-7be01c55_dbdata\r\n' },
    { args: 'network ls', stdout: 'shop-7be01c55_default\nshop-7be01c55_attack\n' },
  ], (fake) => {
    assert.deepStrictEqual(dockerq.projectObjects('shop-7be01c55', fake.env), {
      containers: ['shop-7be01c55-db-1', 'shop-7be01c55-app-1'], volumes: ['shop-7be01c55_dbdata'],
      networks: ['shop-7be01c55_default', 'shop-7be01c55_attack'], error: null,
    });
    assert.deepStrictEqual(fake.calls(), [
      ['ps', '-a', '--filter', LABEL, '--format', '{{.Names}}'],
      ['volume', 'ls', '--filter', LABEL, '--format', '{{.Name}}'],
      ['network', 'ls', '--filter', LABEL, '--format', '{{.Name}}'],
    ]);
  });
});

test('projectObjects: a failed query is named in error, so an empty list is not read as "no leak"', () => {
  withFake([{ args: 'ps -a', stdout: 'a-1\n' }, { args: 'volume ls', code: 1, stderr: 'daemon down\n' }, { args: 'network ls', stdout: '' }], (fake) => {
    const found = dockerq.projectObjects('shop', fake.env);
    assert.deepStrictEqual(found.volumes, []);
    assert.match(found.error, /docker volume: exit 1/);
  });
});

test('projectObjects and projectImages: a bad instance name throws EARG and starts no docker', () => {
  withFake([], (fake) => {
    for (const bad of ['', ' ', '-x', 'a b', 'a=b', 'a,b', null, undefined, 7]) {
      assert.throws(() => dockerq.projectObjects(bad, fake.env), { code: 'EARG' });
      assert.throws(() => dockerq.projectImages(bad, fake.env), { code: 'EARG' });
    }
    assert.deepStrictEqual(fake.calls(), []);
  });
});

test('projectImages: one row per service with the image architecture; each image is inspected once', () => {
  withFake([
    { args: 'ps -a', stdout: 'db\tmcr.example/mssql/server:2022\nworker\tshop-app:dev\napp\tshop-app:dev\napp\tshop-app:dev\nseed\tgone:1\n' },
    { args: 'image inspect --format {{.Architecture}} mcr.example/mssql/server:2022', stdout: 'amd64\n' },
    { args: 'image inspect --format {{.Architecture}} shop-app:dev', stdout: 'arm64\n' },
    { args: 'image inspect --format {{.Architecture}} gone:1', code: 1, stderr: 'No such image\n' },
  ], (fake) => {
    assert.deepStrictEqual(dockerq.projectImages('shop-7be01c55', fake.env), [
      { service: 'app', image: 'shop-app:dev', arch: 'arm64' },
      { service: 'db', image: 'mcr.example/mssql/server:2022', arch: 'amd64' },
      { service: 'seed', image: 'gone:1', arch: null },
      { service: 'worker', image: 'shop-app:dev', arch: 'arm64' },
    ]);
    const calls = fake.calls();
    assert.deepStrictEqual(calls[0], ['ps', '-a', '--filter', LABEL, '--format', '{{.Label "com.docker.compose.service"}}\t{{.Image}}']);
    assert.strictEqual(calls.filter((args) => args[0] === 'image').length, 3);
  });
});

test('memoryInUse: sums the used part of each container; 0 with no container; null for an unknown text or a failure', () => {
  withFake([{ args: 'stats --no-stream', stdout: '1.5GiB / 7.748GiB\n200MiB / 7.748GiB\n512kB / 2GiB\n' }], (fake) => {
    assert.strictEqual(dockerq.memoryInUse(fake.env), 1610612736 + 209715200 + 512000);
    assert.deepStrictEqual(fake.calls(), [['stats', '--no-stream', '--format', '{{.MemUsage}}']]);
  });
  withFake([{ args: 'stats', stdout: '' }], (fake) => assert.strictEqual(dockerq.memoryInUse(fake.env), 0));
  withFake([{ args: 'stats', stdout: '-- / --\n' }], (fake) => assert.strictEqual(dockerq.memoryInUse(fake.env), null));
  withFake([{ args: 'stats', code: 1 }], (fake) => assert.strictEqual(dockerq.memoryInUse(fake.env), null));
});

test('imagePresent: true only for exit 0 of image inspect; a reference that looks like a flag starts no docker', () => {
  withFake([{ args: 'image inspect --format {{.Id}} redis:7.4', stdout: 'sha256:abc\n' }, { args: 'image inspect', code: 1 }], (fake) => {
    assert.strictEqual(dockerq.imagePresent('redis:7.4', fake.env), true);
    assert.strictEqual(dockerq.imagePresent('redis:9', fake.env), false);
    assert.strictEqual(fake.calls().length, 2);
    for (const bad of ['--help', '', 'a b', null]) assert.strictEqual(dockerq.imagePresent(bad, fake.env), false);
    assert.strictEqual(fake.calls().length, 2);
  });
});

test('every docker call is a read: no call names a verb that changes Docker', () => {
  withFake([{ args: INFO, stdout: infoJson({ ClientInfo: {} }) }, { args: '', stdout: '' }], (fake) => {
    dockerq.dockerInfo(fake.env);
    dockerq.projectObjects('shop', fake.env);
    dockerq.projectImages('shop', fake.env);
    dockerq.memoryInUse(fake.env);
    dockerq.imagePresent('redis:7.4', fake.env);
    const allowed = ['info', 'compose version', 'ps -a', 'volume ls', 'network ls', 'stats --no-stream', 'image inspect'];
    for (const args of fake.calls()) assert.ok(allowed.some((start) => args.join(' ').startsWith(start)), args.join(' '));
  });
});

test('parseBytes and normArch', () => {
  assert.strictEqual(dockerq.parseBytes('7.748GiB'), Math.round(7.748 * 1024 ** 3));
  assert.strictEqual(dockerq.parseBytes('0B'), 0);
  assert.strictEqual(dockerq.parseBytes('12 MB'), 12e6);
  assert.strictEqual(dockerq.parseBytes('12 parsecs'), null);
  assert.strictEqual(dockerq.parseBytes(''), null);
  assert.strictEqual(dockerq.normArch('AArch64'), 'arm64');
  assert.strictEqual(dockerq.normArch('riscv64'), 'riscv64');
  assert.strictEqual(dockerq.normArch(''), null);
  assert.strictEqual(dockerq.normArch('a b'), null);
});

test('dockerInfo: a server version does not mean "running" when docker exits with an error or reports server errors', () => {
  withFake([{ args: INFO, code: 1, stdout: infoJson() }], (fake) => {
    const info = dockerq.dockerInfo(fake.env);
    assert.strictEqual(info.running, false);
    assert.strictEqual(info.memTotalBytes, null);
  });
  withFake([{ args: INFO, stdout: infoJson({ ServerErrors: ['error during connect'] }) }], (fake) => {
    assert.strictEqual(dockerq.dockerInfo(fake.env).running, false);
  });
  assert.strictEqual(dockerq.parseInfo({ code: 0, timedOut: true, stdout: infoJson() }).running, false);
});
