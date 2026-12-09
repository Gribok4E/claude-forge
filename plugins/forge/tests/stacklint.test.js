'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { makeRepo } = require('./helpers/repo');
const { armFixture, approveFixture, isolateGit } = require('./helpers/store');
const store = require('../scripts/lib/store');
const approved = require('../scripts/lib/approved');
const stacklint = require('../scripts/lib/stacklint');
const command = require('../scripts/commands/stacklint');

isolateGit();

const STACK = path.join(__dirname, 'fixtures', '09a', 'stack');
const DESIGN = [
  '# Design',
  '',
  '## DS-05 Local stack',
  '',
  'Runner: compose',
  '',
  '### Exceptions',
  '',
  '<!-- One line per finding: Exception: SLnn <file>:<line> <reason> -->',
  'Exception: SL03 compose.yaml:8 fixed port for the legacy client',
  '',
  '## DS-11 Tools and downloads',
  '',
  '| Tool or image | Version (pinned) | Size | Needed for | Sends out | Licence or EULA | Install command | If declined |',
  '|---|---|---|---|---|---|---|---|',
  '| Docker engine with Compose | Compose >= 2.20 | 1 GB | all | image pulls | Apache-2.0 | installed by the user | no local stack |',
  '| postgres:17-alpine | 17-alpine | 100 MB | database | nothing | PostgreSQL Licence | docker pull postgres:17-alpine | no database proof |',
  '| otel/opentelemetry-collector:0.166.0 | 0.166.0 | 60 MB | tap | nothing | Apache-2.0 | docker pull otel/opentelemetry-collector:0.166.0 | no tap |',
  '| forge-no-such-tool | 1.0 | 1 MB | nothing | nothing | MIT | brew install forge-no-such-tool | nothing |',
  '| wiremock/wiremock:<pinned tag> | <tag> | <size> | fakes | nothing | Apache-2.0 | docker pull wiremock/wiremock:<pinned tag> | fake by hand |',
  '',
].join('\n');

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (entry.isDirectory()) copyDir(path.join(from, entry.name), path.join(to, entry.name));
    else fs.copyFileSync(path.join(from, entry.name), path.join(to, entry.name));
  }
}

function repoWith(name) {
  const repo = makeRepo();
  copyDir(path.join(STACK, name), repo.top);
  if (name === 'good') repo.write('.gitignore', '.dev/\n');
  repo.commit(name);
  return repo;
}

function capture(ctx) {
  const out = [];
  ctx.out = { line: (l) => out.push(l), lines: (l) => out.push(...l) };
  return out;
}

function approveDesign(ctx, text) {
  const rel = `${ctx.feature.docsRel}/design.md`;
  const file = path.join(approved.dir(ctx, 'design'), ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  approveFixture(ctx, 'spec', {});
  approveFixture(ctx, 'design', { [rel]: require('../scripts/lib/hash').docHash(text) });
  ctx.reload();
}

const rulesIn = (findings) => [...new Set(findings.map((f) => f.rule))].sort();
const at = (findings, rule) => findings.filter((f) => f.rule === rule).map((f) => `${f.file}:${f.line}`);

test('stacklint: each rule has a red and a green fixture', (t) => {
  const bad = repoWith('bad');
  const good = repoWith('good');
  t.after(() => bad.cleanup());
  t.after(() => good.cleanup());
  const red = stacklint.lintStack(bad.top, { approvedImages: ['postgres:17-alpine'] });
  assert.deepEqual(rulesIn(red.findings), stacklint.RULES.map((r) => r.id));
  assert.equal(red.files, 6);
  assert.deepEqual(at(red.findings, 'SL01'), ['Dockerfile:1', 'compose.yaml:3', 'compose.yaml:20']);
  assert.deepEqual(at(red.findings, 'SL02'), ['compose.yaml:8', 'compose.yaml:17', 'compose.yaml:22']);
  assert.deepEqual(at(red.findings, 'SL03'), ['compose.yaml:8', 'compose.yaml:17', 'e2e/shop.spec.ts:4']);
  assert.deepEqual(at(red.findings, 'SL04'), ['compose.yaml:6', 'compose.yaml:15']);
  assert.deepEqual(at(red.findings, 'SL05'), ['e2e/shop.spec.ts:5', 'tests/OrderTests.cs:7']);
  assert.deepEqual(at(red.findings, 'SL06'), ['e2e/shop.spec.ts:3', 'tests/OrderTests.cs:3']);
  assert.deepEqual(at(red.findings, 'SL07'), ['tests/OrderTests.cs:6']);
  assert.deepEqual(at(red.findings, 'SL08'), ['compose.yaml:14', 'compose.yaml:15', 'e2e/shop.spec.ts:6']);
  assert.deepEqual(at(red.findings, 'SL09'), ['Dockerfile:3', 'dev:2']);
  assert.deepEqual(at(red.findings, 'SL10'), ['compose.yaml:3']);
  assert.deepEqual(at(red.findings, 'SL11'), ['Dockerfile:1', 'compose.yaml:3', 'compose.yaml:20']);
  assert.deepEqual(at(red.findings, 'SL12'), ['compose.yaml:4', 'compose.yaml:10', 'compose.yaml:21']);
  assert.deepEqual(at(red.findings, 'SL13'), ['db/seed.sql:1']);
  assert.deepEqual(at(red.findings, 'SL14'), ['.gitignore:1']);
  for (const f of red.findings) assert.equal(f.level, stacklint.RULES.find((r) => r.id === f.rule).level);
  assert.ok(red.findings.every((f) => !/hunter2|Sup3rSecret/.test(f.text)), 'a finding never prints the secret value');

  const images = ['mcr.microsoft.com/mssql/server:2022-CU27-ubuntu-22.04', 'otel/opentelemetry-collector:0.166.0', 'mcr.microsoft.com/dotnet/sdk:10.0', 'mcr.microsoft.com/dotnet/aspnet:10.0'];
  const green = stacklint.lintStack(good.top, { approvedImages: images });
  assert.deepEqual(green.findings, []);
  assert.equal(green.files, 7);
});

test('stacklint: short and long port syntax', () => {
  const lint = (ports) => stacklint.lintText('compose.yaml', `services:\n  api:\n    image: api:1.0\n    ports:\n${ports}`).map((f) => f.rule);
  assert.deepEqual(lint('      - "127.0.0.1:${API_PORT:-18080}:8080"\n'), []);
  assert.deepEqual(lint('      - 127.0.0.1::8080\n'), []);
  assert.deepEqual(lint('      - "127.0.0.1:8080:8080"\n'), ['SL03']);
  assert.deepEqual(lint('      - "${API_PORT:-18080}:8080"\n'), ['SL02']);
  assert.deepEqual(lint('      - "0.0.0.0:${API_PORT:-18080}:8080/tcp"\n'), ['SL02']);
  assert.deepEqual(lint('      - 8080:8080\n'), ['SL02', 'SL03']);
  assert.deepEqual(lint('      - target: 8080\n        published: "${API_PORT:-18080}"\n        host_ip: 127.0.0.1\n'), []);
  assert.deepEqual(lint('      - target: 8080\n        host_ip: 0.0.0.0\n        published: 8080\n'), ['SL02', 'SL03']);
  assert.deepEqual(lint('    - "8080:8080"\n    - "127.0.0.1:${P:-1}:1"\n'), ['SL02', 'SL03'], 'a list at the indent of its key');
  const services = stacklint.parseCompose('services:\n  a:\n    image: x:1\n    ports: ["127.0.0.1:${P:-1}:1", "9:9"]\n  b:\n    build: .\nvolumes:\n  c:\n');
  assert.deepEqual(services.map((s) => s.name), ['a', 'b']);
  assert.deepEqual(services[0].ports.map((p) => p.short), ['127.0.0.1:${P:-1}:1', '9:9']);
});

test('stacklint: single rules on text', () => {
  const rules = (rel, text, options) => stacklint.lintText(rel, text, options).map((f) => f.rule);
  assert.deepEqual(rules('Dockerfile', 'FROM node:22-alpine AS build\nFROM build AS test\nFROM scratch\nFROM node@sha256:abc\n'), []);
  assert.deepEqual(rules('Dockerfile', 'FROM --platform=linux/amd64 node:latest\n'), ['SL01']);
  assert.deepEqual(rules('.env', 'DB_PASSWORD=\nAPI_KEY=${API_KEY}\nTOKEN_FILE=/run/x\n'), []);
  assert.deepEqual(rules('.env', 'API_KEY=abc123\n'), ['SL04']);
  assert.deepEqual(rules('appsettings.json', '{\n  "Jwt": {\n    "Secret": "abc",\n    "TokenLifetimeMinutes": 60\n  }\n}\n'), ['SL04']);
  assert.deepEqual(rules('appsettings.json', '{\n  "$schema": "https://json.schemastore.org/appsettings.json",\n  "Db": "Server=(localdb)\\\\MSSQLLocalDB;Database=shop"\n}\n'), []);
  assert.deepEqual(rules('appsettings.Development.json', '{ "Db": "Host=db.internal.example.net;Database=shop" }\n'), ['SL08']);
  assert.deepEqual(rules('tools/dev.mjs', "const env = { DB_PASSWORD: 'abc' };\n"), ['SL04']);
  assert.deepEqual(rules('tools/dev.mjs', "const secret = path.join(dev, 'secrets', 'db');\nconst token = read('x');\n// kubectl is never used here\n"), []);
  assert.deepEqual(rules('tools/dev.mjs', "run('kubectl', ['apply']);\n"), ['SL09']);
  assert.deepEqual(rules('tests/a.spec.ts', 'await new Promise((r) => setTimeout(r, 500));\n'), ['SL05']);
  assert.deepEqual(rules('tests/a.spec.ts', "const db = new Database(':memory:');\n"), ['SL07']);
  assert.deepEqual(rules('tests/a.spec.ts', "fetch('https://api.example.net/x');\n"), [], 'SL08 reads e2e tests only');
  assert.deepEqual(rules('.github/workflows/ci.yml', 'run: npx playwright test --retries 2\n'), ['SL06']);
  assert.deepEqual(rules('.github/workflows/ci.yml', 'run: npx playwright test --retries 0\n'), []);
  assert.deepEqual(rules('compose.yaml', 'services:\n  api:\n    image: api:1\n    environment:\n      DB: tcp://db:5432\n      BUS: amqp://queue.example.net\n  db:\n    image: postgres:17\n'), ['SL08']);
  const mounts = 'services:\n  x:\n    image: a:1\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n      - ../other:/data\n      - ./ops:/ops:ro\n      - type: bind\n        source: $HOME/.aws\n        target: /aws\n';
  assert.deepEqual(stacklint.lintText('compose.yaml', mounts).map((f) => `${f.rule}:${f.line}`), ['SL12:5', 'SL12:6', 'SL12:8']);
  assert.deepEqual(rules('db/seed.sql', "('a@example.org'), ('b@shop.test'), ('c@x.invalid'), ('d@sub.example.com')\n"), []);
});

test('stacklint: --changed reads only changed files and only added lines for SL07', (t) => {
  const repo = repoWith('bad');
  t.after(() => repo.cleanup());
  const base = repo.git(['rev-parse', 'HEAD']);
  assert.deepEqual(stacklint.lintStack(repo.top, { changedSince: base }), { files: 0, findings: [], allowed: [] });
  repo.write('tests/OrderTests.cs', repo.read('tests/OrderTests.cs') + '// UseInMemoryDatabase("again")\n');
  repo.write('tests/NewTests.cs', 'Thread.Sleep(1);\n');
  const found = stacklint.lintStack(repo.top, { changedSince: base });
  assert.equal(found.files, 2);
  assert.deepEqual(at(found.findings, 'SL07'), ['tests/OrderTests.cs:10']);
  assert.deepEqual(at(found.findings, 'SL05'), ['tests/NewTests.cs:1', 'tests/OrderTests.cs:7']);
});

test('stacklint: exception from the approved design is honoured and listed', (t) => {
  const repo = repoWith('bad');
  t.after(() => repo.cleanup());
  const ctx = armFixture(repo);
  const out = capture(ctx);
  repo.write('docs/feat/design.md', DESIGN);
  assert.equal(command.run(ctx, []), 1);
  assert.match(out[0], /^stacklint red {2}6 files {2}\d+ fail {2}2 warn {2}0 allowed$/, 'an exception in the working copy only is ignored');
  assert.ok(out.includes(' FAIL SL03 compose.yaml:8  fixed host port 1433 (db)'));
  assert.ok(out.length <= 40);
  assert.equal(out[out.length - 1], ` record: evidence/stacklint-${ctx.live.tree().slice(0, 8)}.json`);
  assert.equal(at(stacklint.run(ctx).findings, 'SL11').length, 0, 'no approved table: SL11 is off');

  approveDesign(ctx, DESIGN);
  out.length = 0;
  assert.equal(command.run(ctx, []), 1);
  assert.match(out[0], /1 allowed$/);
  assert.ok(out.includes(' allowed SL03 compose.yaml:8 (fixed port for the legacy client)'));
  assert.ok(!out.some((l) => l.startsWith(' FAIL SL03 compose.yaml:8')));
  assert.ok(out.some((l) => l.startsWith(' FAIL SL11 compose.yaml:3')), 'the approved table switches SL11 on');

  const event = store.lastEvent(ctx, 'stacklint.run');
  assert.equal(event.data.ok, false);
  assert.equal(event.data.result, 'red');
  assert.equal(event.data.scope, 'all');
  assert.equal(event.data.tree, ctx.live.tree());
  const record = JSON.parse(fs.readFileSync(path.join(ctx.feature.dir, ...event.data.record.split('/')), 'utf8'));
  assert.equal(record.kind, 'stacklint');
  assert.equal(record.allowed.length, 1);
  assert.equal(record.findings.filter((f) => f.level === 'fail').length, event.data.fail);
  assert.equal(fs.readdirSync(path.join(ctx.feature.dir, 'evidence')).filter((n) => n.startsWith('stacklint-')).length, 1, 'a newer record of the same tree replaces the older one');

  out.length = 0;
  assert.equal(command.run(ctx, ['--json']), 1);
  assert.equal(out.length, 1);
  assert.equal(JSON.parse(out[0]).kind, 'stacklint');
  assert.throws(() => command.run(ctx, ['--nope']), { exit: 2 });
  assert.throws(() => command.run(ctx, ['--changed']), { exit: 2 });
});

test('stacklint: run(ctx) gives ok and problems; a green repo and an empty repo', (t) => {
  const good = repoWith('good');
  t.after(() => good.cleanup());
  const ctx = armFixture(good);
  const result = stacklint.run(ctx, { scope: 'milestone' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.problems, []);
  assert.equal(result.result, 'green');
  assert.equal(store.lastEvent(ctx, 'stacklint.run').data.scope, 'milestone');
  const out = capture(ctx);
  assert.equal(command.run(ctx, []), 0);
  assert.match(out[0], /^stacklint green {2}7 files {2}0 fail {2}0 warn {2}0 allowed$/);

  const empty = makeRepo({ files: { 'readme.txt': 'x\n' } });
  t.after(() => empty.cleanup());
  const emptyCtx = armFixture(empty);
  const lines = capture(emptyCtx);
  assert.equal(command.run(emptyCtx, []), 0);
  assert.deepEqual(lines, ['stacklint: no stack, launcher or test file found. Nothing was checked (not verified).']);
  assert.equal(store.lastEvent(emptyCtx, 'stacklint.run').data.result, 'skipped');

  const bad = repoWith('bad');
  t.after(() => bad.cleanup());
  const red = stacklint.run(armFixture(bad));
  assert.equal(red.ok, false);
  assert.ok(red.problems.includes('SL02 compose.yaml:8 port published on 0.0.0.0 (no host IP) (db)'));
  assert.ok(red.problems.every((p) => !p.startsWith('SL10') && !p.startsWith('SL13')), 'warnings are not problems');
});

test('stacklint tools: prints missing rows and runs no install', (t) => {
  const repo = repoWith('good');
  t.after(() => repo.cleanup());
  const ctx = armFixture(repo);
  const out = capture(ctx);
  assert.throws(() => command.run(ctx, ['tools']), { exit: 1, message: 'stacklint tools: design.md has no "Tools and downloads" table.' });
  repo.write('docs/feat/design.md', DESIGN);
  const calls = [];
  const dockerq = { imagePresent: (ref) => calls.push(ref) && ref.startsWith('postgres') };
  const bin = path.join(repo.root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'docker.cmd' : 'docker'), '', { mode: 0o755 });
  assert.equal(command.run(ctx, ['tools'], { dockerq, env: { PATH: bin, PATHEXT: '.CMD' } }), 0);
  assert.deepEqual(calls, ['postgres:17-alpine', 'otel/opentelemetry-collector:0.166.0']);
  assert.equal(out[0], 'stacklint tools: 5 rows, 2 missing, 1 not checked. Forge installs nothing.');
  assert.ok(out.includes(' missing otel/opentelemetry-collector:0.166.0  install: docker pull otel/opentelemetry-collector:0.166.0'));
  assert.ok(out.includes(' missing forge-no-such-tool  install: brew install forge-no-such-tool'));
  assert.ok(out.some((l) => l.startsWith(' not checked: wiremock/wiremock:<pinned tag>')));
  assert.throws(() => command.run(ctx, ['tools', 'x']), { exit: 2 });
});

test('stacklint: readExceptions and readTools', () => {
  assert.deepEqual(stacklint.readExceptions(DESIGN), [{ rule: 'SL03', file: 'compose.yaml', line: 8, reason: 'fixed port for the legacy client' }]);
  assert.deepEqual(stacklint.readExceptions('# no section\nException: SL03 a:1 x\n'), []);
  const tools = stacklint.readTools(DESIGN);
  assert.equal(tools.length, 5);
  assert.deepEqual(tools[1], {
    name: 'postgres:17-alpine', version: '17-alpine', size: '100 MB', neededFor: 'database', sendsOut: 'nothing',
    licence: 'PostgreSQL Licence', install: 'docker pull postgres:17-alpine', ifDeclined: 'no database proof',
  });
  assert.deepEqual(tools.map(stacklint.imageRef), [null, 'postgres:17-alpine', 'otel/opentelemetry-collector:0.166.0', null, null]);
  assert.deepEqual(stacklint.readTools('# nothing'), []);
  const old = '## DS-11 Tools and downloads\n\n| Name | Version | Size | Needed for | Sends out | Licence | Install command | If declined |\n|---|---|---|---|---|---|---|---|\n| postgres:17-alpine | 17-alpine | 100 MB | database | nothing | PostgreSQL Licence | docker pull postgres:17-alpine | no database proof |\n';
  assert.deepEqual(stacklint.readTools(old).map((row) => [row.name, row.neededFor]), [['postgres:17-alpine', 'database']]);
  assert.equal(stacklint.RULES.length, 14);
});

test('stacklint: run(ctx, { scope, changed }) as the verify step of area 05 calls it; a base limits the check to changed files', (t) => {
  const steps = require('../scripts/lib/steps');
  const call = (ctx, changed) => steps.mapResult('stacklint', stacklint.run(ctx, { scope: 'milestone', changed }));
  const repo = repoWith('bad');
  t.after(() => repo.cleanup());
  const small = armFixture(repo, { tier: 'S' });
  const first = call(small, true);
  assert.equal(first.status, 'green', JSON.stringify(first));
  const event = store.lastEvent(small, 'stacklint.run').data;
  assert.deepEqual([event.ok, event.result, event.scope, event.fail], [true, 'green', 'milestone', 0]);
  const record = JSON.parse(fs.readFileSync(path.join(small.feature.dir, ...event.record.split('/')), 'utf8'));
  assert.equal(record.files, 0);
  assert.equal(record.since, small.feature.control.base.sha);

  repo.write('compose.yaml', repo.read('compose.yaml') + '\n');
  const second = call(small, small.feature.control.base.sha);
  assert.equal(second.status, 'red');
  assert.ok(second.reasons.includes('SL02 compose.yaml:8 port published on 0.0.0.0 (no host IP) (db)'), second.reasons.join(' | '));
  assert.equal(JSON.parse(fs.readFileSync(path.join(small.feature.dir, ...store.lastEvent(small, 'stacklint.run').data.record.split('/')), 'utf8')).files, 1);

  const other = repoWith('bad');
  t.after(() => other.cleanup());
  const medium = armFixture(other);
  const all = call(medium, null);
  assert.equal(all.status, 'red');
  assert.equal(store.lastEvent(medium, 'stacklint.run').data.scope, 'milestone');
  assert.ok(all.reasons.length > 1);

  const good = repoWith('good');
  t.after(() => good.cleanup());
  assert.equal(call(armFixture(good), false).status, 'green');
});
