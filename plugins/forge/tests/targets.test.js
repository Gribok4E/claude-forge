'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, ctxFor, envFor, isolateGit, recordDecision, SESSION } = require('./helpers/store');
const shop = require('./fixtures/11-sharing/shop');
const store = require('../scripts/lib/store');

isolateGit();

const PLUGIN = path.join(__dirname, '..');
const T = require(process.env.FORGE_TARGETS_LIB || '../scripts/lib/targets');
const command = require('../scripts/commands/targets');
const KINDS = ['unit', 'integration', 'app', 'e2e', 'attack'];

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge targets test ')));
const repos = [];
const tempRoots = new Set();
test.after(() => {
  for (const dir of tempRoots) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  for (const repo of repos) repo.cleanup();
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
});

function repoOf(files) {
  const repo = makeRepo({ files: Object.assign({ 'README.md': 'x\n' }, files) });
  repos.push(repo);
  return repo;
}

function shopRepo(extra) {
  const repo = shop.makeShop(extra);
  repos.push(repo);
  return repo;
}

let sharedShop = null;
function shopMap() {
  if (!sharedShop) sharedShop = shopRepo();
  return T.scan(sharedShop.top, {});
}

const names = (map, cls, counted = true) => map.targets.filter((t) => t.class === cls && t.counted === counted).map((t) => t.name).sort();
const openNames = (map) => map.targets.filter((t) => t.n).map((t) => t.name);

/** Run the command module in this process: { code, out, err, lines, ctx }. */
function run(repo, argv, options) {
  const opts = options || {};
  let text = '';
  const ctx = ctxFor(repo, { stream: { write(chunk) { text += chunk; return true; } }, command: 'targets', env: envFor(repo, opts.env), pluginRoot: opts.pluginRoot });
  if (ctx.tempRoot && path.basename(ctx.tempRoot).startsWith('forge-')) tempRoots.add(ctx.tempRoot);
  let code;
  let err = '';
  try {
    code = command.run(ctx, argv);
  } catch (thrown) {
    if (!Number.isInteger(thrown.exit)) throw thrown;
    code = thrown.exit;
    err = thrown.message;
  }
  ctx.out.finish();
  return { code, out: text, err, lines: text.split('\n').slice(0, -1), ctx };
}

function writeDecisions(repo, entries) {
  repo.write('docs/feat/decisions.md', '# Decisions\n\n## Log\n\n' + entries.join('\n') + '\n');
}

function decision(id, state, picked, text) {
  return [`- ${id} target ${state} 2026-12-05 round-1`, `  Q: May the tests use the shared server? A: ${text}`, `  picked: ${picked}; rec: a; basis: user; check: n/a`].join('\n');
}

function pluginWith(change) {
  const root = fs.mkdtempSync(path.join(scratch, 'plugin-'));
  fs.mkdirSync(path.join(root, 'rules'));
  const rules = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'rules', 'targets.json'), 'utf8'));
  fs.writeFileSync(path.join(root, 'rules', 'targets.json'), typeof change === 'string' ? change : JSON.stringify(Object.assign(rules, change)));
  return root;
}

test('fixture shop: every not-local and unknown target is found', () => {
  const map = shopMap();
  assert.deepEqual(names(map, 'not-local'), shop.EXPECTED.notLocal);
  assert.deepEqual(names(map, 'unknown'), shop.EXPECTED.unknown);
  assert.match(map.mapHash, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(map.notRead, []);
  assert.deepEqual(map.pins, []);
  const first = map.targets[0];
  assert.deepEqual(Object.keys(first).sort(), ['class', 'counted', 'hint', 'kind', 'layer', 'n', 'name', 'sources']);
  assert.equal(first.n, 1);
});

test('fixture shop: local targets get the right hint', () => {
  const map = shopMap();
  const hint = (name) => (map.targets.find((t) => t.name === name) || {}).hint;
  assert.equal(hint('db:5432/shop'), 'compose-service');
  assert.equal(hint('rabbit:5672'), 'compose-service');
  assert.equal(hint('localhost:14330/Shop_Dev'), 'loopback');
  assert.equal(hint('(localdb)/Reports'), 'loopback');
  assert.equal(hint('file database'), 'file');
  assert.equal(hint('10.0.0.5'), 'private-ip');
  assert.equal(hint('cache01:6379'), 'single-label');
});

test('output holds no secret value', () => {
  const repo = shopRepo();
  const home = path.join(repo.root, 'home');
  shop.writeUserSecrets(home);
  const ctx = armFixture(repo);
  const env = { HOME: home, ConnectionStrings__Extra: 'Server=sql9.corp.example;Database=Q;User ID=vaultuser;Password=' + shop.SECRETS[7] };
  const map = T.scan(repo.top, env);
  const shown = run(repo, [], { env });
  const confirmed = run(repo, ['confirm'], { env });
  assert.equal(shown.code, 1);
  assert.equal(confirmed.code, 0);
  const ledger = fs.readFileSync(ctx.feature.paths.ledger, 'utf8');
  assert.match(ledger, /targets\.scanned/);
  assert.match(ledger, /targets\.confirmed/);
  const all = [T.print(map).join('\n'), JSON.stringify(map), shown.out, confirmed.out, ledger, JSON.stringify(T.guard(shown.ctx, 'unit'))].join('\n');
  assert.ok(all.includes('vault-sql.corp.example'));
  for (const secret of shop.SECRETS) assert.ok(!all.includes(secret), secret);
});

test('deploy layer is listed but not counted', () => {
  const map = shopMap();
  assert.deepEqual(names(map, 'not-local', false), shop.EXPECTED.notCounted);
  const row = T.print(map).find((line) => line.includes('pg.prod.example.net'));
  assert.match(row, /^ {2}deploy only {3}pg\.prod\.example\.net:5432\/shop {2}\[public\] {2}\.env\.production:1 DATABASE_URL$/);
});

test('a git-ignored .env is read; node_modules and *.example are not', () => {
  const all = shopMap().targets.map((t) => t.name).join(' ');
  assert.ok(all.includes('10.0.0.5'));
  assert.ok(!all.includes('evil.example.net'));
  assert.ok(!all.includes('your-db-host'));
});

test('a launch profile that selects Production makes the deploy layer count', () => {
  const repo = repoOf({
    'appsettings.Production.json': '{ "ConnectionStrings": { "Default": "Server=sql-prod;Database=A" } }',
    'Properties/launchSettings.json': '{ "profiles": { "p": { "environmentVariables": { "ASPNETCORE_ENVIRONMENT": "Production" } } } }',
  });
  const map = T.scan(repo.top, {});
  assert.deepEqual(map.pins, [{ file: 'Properties/launchSettings.json', line: 1, name: 'ASPNETCORE_ENVIRONMENT', value: 'production' }]);
  assert.deepEqual(names(map, 'not-local'), ['sql-prod/A']);
  assert.ok(T.print(map).some((line) => /PIN BROKEN .*launchSettings\.json:1 sets ASPNETCORE_ENVIRONMENT=production/.test(line)));
});

test('an inherited NODE_ENV=production breaks the pin', () => {
  const repo = repoOf({ '.env.production': 'NODE_ENV=production\nDATABASE_URL=postgres://a:b@pg.example.net/x\n' });
  const calm = T.scan(repo.top, {});
  assert.deepEqual(calm.pins, []);
  assert.equal(T.verdict(calm, null, 'integration').ok, true);
  const broken = T.scan(repo.top, { NODE_ENV: 'production' });
  assert.equal(T.verdict(broken, null, 'integration').ok, false);
  assert.ok(T.print(broken).some((line) => line.includes('env sets NODE_ENV=production')));
  assert.equal(T.verdict(T.scan(repo.top, { NODE_ENV: 'development' }), null, 'integration').ok, true);
});

test('process environment: only listed names are read, never CLAUDE_ or proxy names', () => {
  const repo = repoOf({});
  const map = T.scan(repo.top, {
    ConnectionStrings__Main: 'Server=sql9.corp.example;Database=Q;Password=zzTOPzz',
    CLAUDE_CODE_USER_EMAIL: 'http://leak.example.net',
    ANTHROPIC_BASE_URL: 'http://leak2.example.net',
    HTTPS_PROXY: 'http://proxy.corp.example:3128',
    RANDOM_URL: 'http://other.example.net',
    E2E_BASE_URL: 'http://localhost:4173',
  });
  assert.deepEqual(map.targets.map((t) => t.name), ['sql9.corp.example/Q', 'localhost:4173']);
  assert.deepEqual(map.targets[0].sources, ['env ConnectionStrings__Main']);
  assert.ok(!JSON.stringify(map).includes('zzTOPzz'));
});

test('CRLF and BOM give the same map and the same hash', () => {
  const body = '{\n  "ConnectionStrings": {\n    "Default": "Server=sqlx.corp.example,1433;Database=A"\n  }\n}\n';
  const env = 'REDIS_URL=redis://10.0.4.17:6379\nDB_HOST=${DB_HOST}\n';
  const a = T.scan(repoOf({ 'appsettings.json': body, '.env.local': env }).top, {});
  const b = T.scan(repoOf({ 'appsettings.json': '\uFEFF' + body.replace(/\n/g, '\r\n'), '.env.local': '\uFEFF' + env.replace(/\n/g, '\r\n') }).top, {});
  assert.deepEqual(a.targets.map((t) => t.name), ['10.0.4.17:6379', 'sqlx.corp.example:1433/A', '${DB_HOST}']);
  assert.deepEqual(a.targets, b.targets);
  assert.equal(a.mapHash, b.mapHash);
});

test('verdict: all local passes every kind', () => {
  const map = T.scan(repoOf({ '.env': 'DATABASE_URL=postgres://a:b@localhost:5432/x\nREDIS_HOST=127.0.0.1\n' }).top, {});
  for (const kind of KINDS) assert.equal(T.verdict(map, null, kind).ok, true, kind);
});

test('verdict: open targets and no answer refuse every kind, also unit', () => {
  const map = shopMap();
  for (const kind of KINDS) assert.equal(T.verdict(map, null, kind).ok, false, kind);
  assert.equal(T.verdict(map, null, 'unit').reason,
    'targets: not local: 10.0.0.5 (+6 more). The user has not confirmed the map. Run forgectl targets and show it.');
});

test('verdict: a confirmation without accepted names allows unit tests only', () => {
  const map = shopMap();
  const unit = T.verdict(map, { accepted: [] }, 'unit');
  assert.equal(unit.ok, true);
  assert.equal(unit.reason, 'unit tests only');
  for (const kind of ['integration', 'app', 'e2e']) {
    const v = T.verdict(map, { accepted: [] }, kind);
    assert.equal(v.ok, false, kind);
    assert.equal(v.reason, 'targets: not accepted: 10.0.0.5 (+6 more). Only unit tests may run.');
  }
});

test('verdict: every open target accepted allows integration, app and e2e, never attack', () => {
  const map = shopMap();
  const confirmed = { accepted: openNames(map).map((name) => name.toUpperCase()) };
  for (const kind of ['unit', 'integration', 'app', 'e2e']) assert.equal(T.verdict(map, confirmed, kind).ok, true, kind);
  const attack = T.verdict(map, confirmed, 'attack');
  assert.equal(attack.ok, false);
  assert.match(attack.reason, /^targets: attack runs need all targets local\. Not local: 10\.0\.0\.5/);
  assert.deepEqual(attack.accepted, attack.open);
});

test('verdict: a new target after the answer is refused by name', () => {
  const map = shopMap();
  const confirmed = { accepted: openNames(map).filter((name) => name !== 'cache01:6379') };
  const v = T.verdict(map, confirmed, 'e2e');
  assert.equal(v.ok, false);
  assert.equal(v.reason, 'targets: not accepted: cache01:6379. Only unit tests may run.');
  assert.ok(!v.accepted.includes('cache01:6379'));
});

test('verdict: an unknown kind throws', () => {
  assert.throws(() => T.verdict(shopMap(), null, 'smoke'), { code: 'ETARGETS_KIND' });
});

test('classify: private and link-local addresses are not local', () => {
  const where = { hostname: 'Box.corp.example', services: new Set(['db']) };
  for (const host of ['10.1.2.3', '192.168.1.10', '172.16.0.1', '172.31.9.9', '169.254.1.1', 'fd12:3456::1', 'fe80::1', 'devsql01', 'db.example.net', '172.32.0.1']) {
    assert.equal(T.classify(host, where)[0], 'not-local', host);
  }
  for (const host of ['localhost', 'api.localhost', '127.0.0.1', '127.8.8.8', '::1', '0.0.0.0', '(localdb)', '(local)', '.', 'host.docker.internal', 'db', 'box', 'box.corp.example']) {
    assert.equal(T.classify(host, where)[0], 'local', host);
  }
  assert.deepEqual(T.classify('10.1.2.3', where), ['not-local', 'private-ip']);
  assert.deepEqual(T.classify('x.database.windows.net', where), ['not-local', 'cloud']);
  assert.deepEqual(T.classify('LEGACYSQL', where), ['not-local', 'single-label']);
  assert.deepEqual(T.classify('db.example.net', where), ['not-local', 'public']);
  assert.deepEqual(T.classify('', where), ['unknown', 'empty']);
  for (const host of ['${X}', '$(X)', '%X%', '{{X}}', '#{X}#', '__DB_HOST__', '<host>']) assert.deepEqual(T.classify(host, where), ['unknown', 'placeholder'], host);
});

test('splitHost: SQL Server forms', () => {
  assert.deepEqual(T.splitHost('tcp:srv.example.net,1433'), { host: 'srv.example.net', port: '1433' });
  assert.deepEqual(T.splitHost('.\\SQLEXPRESS'), { host: '.', port: '' });
  assert.deepEqual(T.splitHost('SRV01\\INST,1444'), { host: 'srv01', port: '' });
  assert.deepEqual(T.splitHost('[::1]:5432'), { host: '::1', port: '5432' });
  assert.deepEqual(T.splitHost('Db.Example.net:5432'), { host: 'db.example.net', port: '5432' });
});

test('shadowed value: not counted when every non-deploy environment file sets the key', () => {
  const map = shopMap();
  const target = map.targets.find((t) => t.name === 'shop-prod.database.windows.net:1433/Shop');
  assert.equal(target.counted, false);
  assert.equal(target.layer, 'shadowed');
  assert.ok(T.print(map).some((line) => /^ {2}shadowed {6}shop-prod\.database\.windows\.net/.test(line)));
  assert.ok(names(map, 'not-local').includes('cache01:6379'));
});

test('shadowed value: counted when one non-deploy environment file does not set the key', () => {
  const repo = repoOf({
    'appsettings.json': '{ // base\n "ConnectionStrings": { "Default": "Server=sql-shared.corp.example;Database=A" }, /* end */ }',
    'appsettings.Development.json': '{ "ConnectionStrings": { "Default": "Server=localhost;Database=A" } }',
    'appsettings.Testing.json': '{ "Logging": { "x": "y" } }',
  });
  assert.deepEqual(names(T.scan(repo.top, {}), 'not-local'), ['sql-shared.corp.example/A']);
});

test('JSON with comments and a trailing comma is parsed: its value can be shadowed', () => {
  const repo = repoOf({
    'appsettings.json': '{\n  /* base */\n  "ConnectionStrings": {\n    "Default": "Server=sql-shared.corp.example;Database=A", // shared\n  },\n}\n',
    'appsettings.Development.json': '{ "ConnectionStrings": { "Default": "Server=localhost;Database=A", }, }',
  });
  const map = T.scan(repo.top, {});
  assert.deepEqual(names(map, 'not-local'), []);
  assert.deepEqual(names(map, 'not-local', false), ['sql-shared.corp.example/A']);
  assert.deepEqual(map.targets.find((t) => !t.counted).sources, ['appsettings.json ConnectionStrings:Default']);
});

test('a broken pin also counts shadowed values', () => {
  const repo = repoOf({
    'appsettings.json': '{ "ConnectionStrings": { "Default": "Server=sql-shared.corp.example;Database=A" } }',
    'appsettings.Development.json': '{ "ConnectionStrings": { "Default": "Server=localhost;Database=A" } }',
  });
  assert.equal(T.verdict(T.scan(repo.top, {}), null, 'integration').ok, true);
  assert.equal(T.verdict(T.scan(repo.top, { ASPNETCORE_ENVIRONMENT: 'Production' }), null, 'integration').ok, false);
});

test('user secrets are read by id, host only', () => {
  const repo = shopRepo();
  const home = path.join(repo.root, 'home');
  assert.ok(!T.scan(repo.top, { HOME: home }).targets.some((t) => t.name.startsWith('vault-sql')));
  shop.writeUserSecrets(home);
  const target = T.scan(repo.top, { HOME: home }).targets.find((t) => t.name === 'vault-sql.corp.example:1433/Vault');
  assert.ok(target);
  assert.equal(target.counted, true);
  assert.deepEqual(target.sources, ['user-secrets(src/Shop.Api/Shop.Api.csproj) ConnectionStrings:Vault']);
  assert.ok(!T.scan(repo.top, {}).targets.some((t) => t.name.startsWith('vault-sql')), 'no home in the given environment: nothing is read');
});

test('user secrets: an id that is a path is not followed', () => {
  const repo = repoOf({ 'App.csproj': '<Project><PropertyGroup><UserSecretsId>../../outside</UserSecretsId></PropertyGroup></Project>\n' });
  const home = path.join(repo.root, 'home', 'deep', 'er');
  fs.mkdirSync(path.join(repo.root, 'home', 'outside'), { recursive: true });
  fs.writeFileSync(path.join(repo.root, 'home', 'outside', 'secrets.json'), '{"ConnectionStrings:X":"Server=far.corp.example"}');
  fs.mkdirSync(path.join(home, '.microsoft'), { recursive: true });
  assert.deepEqual(T.scan(repo.top, { HOME: home }).targets, []);
});

test('a file above 1 MiB gives "scan is not complete" and refuses every kind', () => {
  const repo = repoOf({ 'big.env': 'A=' + 'x'.repeat(1024 * 1024 + 10) + '\n', '.env': 'DB_HOST=localhost\n' });
  const map = T.scan(repo.top, {});
  assert.deepEqual(map.notRead, [{ file: 'big.env', reason: 'too-large' }]);
  for (const kind of KINDS) {
    const v = T.verdict(map, null, kind);
    assert.equal(v.ok, false, kind);
    assert.equal(v.reason, 'targets: scan is not complete: big.env (too-large). Nothing runs.');
  }
  assert.equal(T.verdict(map, { accepted: [] }, 'unit').ok, true, 'after the user confirmed: unit tests only');
  assert.equal(T.verdict(map, { accepted: [] }, 'integration').ok, false);
  assert.ok(T.print(map).includes('  NOT READ      big.env (too-large)'));
});

test('more config files than the limit: the rest is listed as not read', () => {
  const repo = repoOf({ 'a/.env': 'DB_HOST=localhost\n', 'b/.env': 'DB_HOST=localhost\n', 'c/.env': 'DB_HOST=far.corp.example\n' });
  const map = T.scan(repo.top, {}, { pluginRoot: pluginWith({ maxFiles: 2 }) });
  assert.equal(map.files, 2);
  assert.deepEqual(map.notRead, [{ file: '1 more files', reason: 'limit' }]);
  assert.equal(T.verdict(map, null, 'unit').ok, false);
});

test('scan throws ETARGETS_GIT outside a git repository', () => {
  const dir = fs.mkdtempSync(path.join(scratch, 'plain-'));
  assert.throws(() => T.scan(dir, {}), { code: 'ETARGETS_GIT' });
});

test('guard never throws: a broken rules/targets.json gives ok: false', () => {
  const repo = repoOf({ '.env': 'DB_HOST=localhost\n' });
  for (const text of ['{ not json', '{"files": []}', JSON.stringify({ files: 'x' })]) {
    const ctx = ctxFor(repo, { pluginRoot: pluginWith(text) });
    for (const kind of KINDS) {
      const g = T.guard(ctx, kind);
      assert.equal(g.ok, false, kind);
      assert.match(g.reason, /^targets: the check could not run: rules\/targets\.json[: ].*Nothing runs\.$/);
      assert.deepEqual([g.mapHash, g.open, g.accepted], [null, [], []]);
    }
  }
  const bad = pluginWith({ hostKeys: '(' });
  assert.equal(T.guard(ctxFor(repo, { pluginRoot: bad }), 'unit').ok, false);
  assert.equal(T.guard(ctxFor(repo), 'smoke').ok, false);
  assert.equal(T.guard({}, 'unit').ok, false);
  assert.equal(T.guard(null, 'unit').ok, false);
  assert.equal(T.guard(ctxFor(repo), 'unit').ok, true);
});

test('Windows path separators in sources are /', () => {
  const map = shopMap();
  const sources = map.targets.flatMap((t) => t.sources);
  assert.ok(sources.includes('src/Shop.Api/appsettings.Development.json ConnectionStrings:Default'));
  assert.ok(sources.includes('tests/Shop.Tests/e2e.runsettings:4 webAppUrl'));
  for (const source of sources) assert.ok(!source.includes('\\'), source);
});

test('more file kinds: web.config, .http, compose override, application.yml, a config script', () => {
  const repo = repoOf({
    'Web.config': '<configuration><connectionStrings>\n<add name="Main" connectionString="Data Source=LEGACYSQL;Initial Catalog=Old;Password=nopeNope1" />\n</connectionStrings></configuration>\n',
    'api.http': 'GET https://api.partner.example.net/v1/items?token=tokTOK99\n',
    'compose.override.yaml': 'services:\n  cache:\n    image: redis:7\n',
    'src/main/resources/application.yml': 'spring:\n  datasource:\n    url: jdbc:postgresql://cache:5432/app\n',
    'playwright.config.ts': "export default { use: { baseURL: 'https://e2e.shop.example.net' } };\n",
    'notes.txt': 'http://ignored.example.net\n',
    'local.settings.json.sample': '{ "Values": { "ServiceUrl": "https://sample.example.net" } }\n',
  });
  const map = T.scan(repo.top, {});
  assert.deepEqual(names(map, 'not-local'), ['api.partner.example.net', 'e2e.shop.example.net', 'legacysql/Old']);
  assert.deepEqual(names(map, 'local'), ['cache:5432/app']);
  const text = JSON.stringify(map);
  assert.ok(!text.includes('nopeNope1') && !text.includes('tokTOK99'));
});

test('isDisposableDb and runEnv', () => {
  for (const name of ['shop_test', 'Shop-E2E', 'forge_shop_1', 'tmp', 'x_temp_y', 'app-tests']) assert.equal(T.isDisposableDb(name), true, name);
  for (const name of ['shop', 'contest', 'Shop_Dev', 'latest', '', null]) assert.equal(T.isDisposableDb(name), false, String(name));
  assert.deepEqual(T.runEnv(shopMap() && sharedShop.top), { ASPNETCORE_ENVIRONMENT: 'Development', DOTNET_ENVIRONMENT: 'Development' });
  assert.deepEqual(T.runEnv(repoOf({ 'package.json': '{}' }).top), {});
});

test('command: plain targets prints the map, exits 1 and appends targets.scanned', () => {
  const repo = repoOf({
    '.gitignore': '.env\n',
    '.env': 'REDIS_URL=redis://:pw@10.0.4.17:6379\nQUEUE_URL=amqp://${QUEUE_HOST}\n',
    'docker-compose.yml': 'services:\n  db:\n    image: postgres\n    environment:\n      DATABASE_URL: postgres://u:p@localhost:5432/shop\n',
    'src/Shop.Api/appsettings.Development.json': '{ "ConnectionStrings": { "Default": "Server=devsql01.corp.example,1433;Database=Shop_Dev;User ID=u;Password=p" } }',
    'src/Shop.Api/appsettings.Production.json': '{ "ConnectionStrings": { "Default": "Server=prod.database.windows.net;Database=Shop" } }',
  });
  const ctx = armFixture(repo);
  const r = run(repo, []);
  assert.equal(r.code, 1);
  assert.deepEqual(r.lines, [
    'targets: 4 files read, 1 local, 2 not local, 1 unknown, 1 not counted',
    '  NOT LOCAL #1  10.0.4.17:6379  [private-ip]  .env:1 REDIS_URL',
    '  NOT LOCAL #2  devsql01.corp.example:1433/Shop_Dev  [public]  src/Shop.Api/appsettings.Development.json ConnectionStrings:Default',
    '  UNKNOWN #3    ${QUEUE_HOST}  [placeholder]  .env:2 QUEUE_URL',
    '  local         localhost:5432/shop  [loopback]  docker-compose.yml:5 DATABASE_URL',
    '  deploy only   prod.database.windows.net/Shop  [cloud]  src/Shop.Api/appsettings.Production.json ConnectionStrings:Default',
    'result: REFUSED. 3 targets are not local and not accepted. Tests and app start stay off.',
    'next: show this list to the user. Then run: forgectl targets confirm [--accept "<name>" --decision D-nnn]',
  ]);
  const events = store.events(ctx, { type: 'targets.scanned' });
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].data, {
    ok: false, tree: ctx.live.tree(), mapHash: T.scan(repo.top, {}).mapHash, files: 4, local: 1, notLocal: 2, unknown: 1, notCounted: 1, pins: 0, notRead: 0, verdict: 'refused',
  });
});

test('command: all local exits 0; it works in a repo that is not armed and writes no event', () => {
  const repo = repoOf({ '.env': 'DB_HOST=localhost\n' });
  const r = run(repo, []);
  assert.equal(r.code, 0);
  assert.deepEqual(r.lines, ['targets: 1 files read, 1 local, 0 not local, 0 unknown, 0 not counted', '  local         localhost  [loopback]  .env:1 DB_HOST', 'result: OK. All targets are local.']);
  for (const argv of [['confirm'], ['check', '--kind', 'unit']]) {
    const refused = run(repo, argv);
    assert.equal(refused.code, 1);
    assert.equal(refused.err, 'targets: no forge feature on this branch. Plain "forgectl targets" works everywhere.');
  }
});

test('command: usage errors exit 2', () => {
  const repo = repoOf({ '.env': 'DB_HOST=far.corp.example\n' });
  armFixture(repo);
  for (const argv of [['scan'], ['check'], ['check', '--kind', 'smoke'], ['check', '--kind'], ['confirm', '--accept'], ['confirm', '--nope', 'x'],
    ['confirm', '--decision', 'D-001'], ['confirm', '--accept', 'far.corp.example', '--decision', 'D1']]) {
    const r = run(repo, argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.match(r.err, /^forgectl targets: usage: /);
  }
  const noDecision = run(repo, ['confirm', '--accept', 'far.corp.example']);
  assert.equal(noDecision.code, 2);
  assert.equal(noDecision.err, "targets confirm: --accept needs --decision D-nnn (the user's answer in decisions.md).");
});

test('confirm refuses: no decision row, open decision, decided by forge, name not in the row, name not in the map', () => {
  const repo = repoOf({ '.env': 'DB_HOST=devsql01.corp.example\nREDIS_HOST=10.0.4.17\n' });
  const ctx = armFixture(repo);
  const accept = (name, id) => run(repo, ['confirm', '--accept', name, '--decision', id]);
  const mustAsk = (name, id) => `targets confirm: ${id} in decisions.md must be answered and must name "${name}". Ask the user first.`;

  let r = accept('devsql01.corp.example', 'D-007');
  assert.deepEqual([r.code, r.err], [1, mustAsk('devsql01.corp.example', 'D-007')], 'no decisions.md');
  writeDecisions(repo, [
    decision('D-006', 'open', 'other', 'accept devsql01.corp.example'),
    decision('D-007', 'decided', 'other', 'Yes, accept devsql01.corp.example for this feature.'),
    decision('D-008', 'decided', 'default', 'accept devsql01.corp.example'),
    decision('D-009', 'withdrawn', 'other', 'accept devsql01.corp.example'),
    decision('D-010', 'decided', 'other', 'accept devsql01.corp.example.net and 10.0.4.170'),
    decision('D-011', 'decided', 'source', 'accept devsql01.corp.example'),
  ]);
  for (const id of ['D-005', 'D-006', 'D-008', 'D-009', 'D-010', 'D-011']) {
    r = accept('devsql01.corp.example', id);
    assert.deepEqual([r.code, r.err], [1, mustAsk('devsql01.corp.example', id)], id);
  }
  r = accept('10.0.4.17', 'D-010');
  assert.deepEqual([r.code, r.err], [1, mustAsk('10.0.4.17', 'D-010')], 'a longer address does not name the target');
  r = run(repo, ['confirm', '--accept', 'devsql01.corp.example', '--accept', '10.0.4.17', '--decision', 'D-007']);
  assert.deepEqual([r.code, r.err], [1, mustAsk('10.0.4.17', 'D-007')], 'the row names only one of two');
  for (const name of ['other.corp.example', 'localhost']) {
    r = accept(name, 'D-007');
    assert.deepEqual([r.code, r.err], [1, `targets confirm: "${name}" is not in the current map. Run forgectl targets.`]);
  }
  r = accept('devsql01.corp.example', 'D-007');
  assert.match(r.err, /^targets confirm: D-007 is not recorded by the user\. .*: \/forge:approve D-007 [0-9a-f]{6}$/);
  assert.equal(store.lastEvent(ctx, 'targets.confirmed'), null, 'a refused confirm writes no event');
  assert.equal(T.guard(ctx, 'unit').ok, false);
});

test('confirm, check and guard: unit only, then one accepted, then all accepted', () => {
  const repo = repoOf({ '.env': 'DB_HOST=DevSql01.corp.example\nREDIS_HOST=10.0.4.17\n', 'Shop.csproj': '<Project />\n' });
  const ctx = armFixture(repo);
  const check = (kind) => run(repo, ['check', '--kind', kind]);
  const noConfirm = 'targets: not local: 10.0.4.17 (+1 more). The user has not confirmed the map. Run forgectl targets and show it.';
  assert.deepEqual([check('unit').code, check('unit').err], [1, noConfirm]);

  let r = run(repo, ['confirm']);
  assert.deepEqual([r.code, r.out], [0, 'targets confirmed: 0 accepted, 2 open -> unit tests only.\n']);
  assert.deepEqual(store.lastEvent(ctx, 'targets.confirmed').data,
    { mapHash: T.scan(repo.top, {}).mapHash, open: ['10.0.4.17', 'devsql01.corp.example'], accepted: [], decision: null, unitOnly: true });
  assert.deepEqual([check('unit').code, check('unit').out], [0, 'targets: ok for unit (unit tests only).\n']);
  assert.deepEqual([check('app').code, check('app').err], [1, 'targets: not accepted: 10.0.4.17 (+1 more). Only unit tests may run.']);
  assert.match(run(repo, []).lines.slice(-2)[0], /^result: REFUSED\. 2 targets are not local and not accepted\. Only unit tests may run\.$/);

  writeDecisions(repo, [
    decision('D-007', 'decided', 'other', 'Accept devsql01.corp.example for this feature.'),
    decision('D-008', 'decided', 'recommended', 'Accept 10.0.4.17.'),
  ]);
  for (const id of ['D-007', 'D-008']) recordDecision(ctx, id);
  r = run(repo, ['confirm', '--accept', 'DEVSQL01.corp.example', '--decision', 'D-007']);
  assert.deepEqual([r.code, r.out], [0, 'targets confirmed: 1 accepted (D-007), 1 open -> unit tests only.\n']);
  assert.deepEqual([check('integration').code, check('integration').err], [1, 'targets: not accepted: 10.0.4.17. Only unit tests may run.']);
  let g = T.guard(ctx, 'integration');
  assert.deepEqual([g.ok, g.open, g.accepted], [false, ['10.0.4.17', 'devsql01.corp.example'], ['devsql01.corp.example']]);

  r = run(repo, ['confirm', '--accept', '10.0.4.17', '--decision', 'D-008']);
  assert.deepEqual([r.code, r.out], [0, 'targets confirmed: 2 accepted (D-008). Attack runs stay off.\n']);
  assert.deepEqual(store.lastEvent(ctx, 'targets.confirmed').data.accepted, ['10.0.4.17', 'devsql01.corp.example']);
  assert.equal(store.lastEvent(ctx, 'targets.confirmed').data.unitOnly, false);
  for (const kind of ['unit', 'integration', 'app', 'e2e']) assert.equal(check(kind).code, 0, kind);
  assert.deepEqual([check('attack').code, check('attack').err], [1, 'targets: attack runs need all targets local. Not local: 10.0.4.17 (+1 more).']);
  const shown = run(repo, []);
  assert.equal(shown.code, 0);
  assert.ok(shown.lines.includes('  ACCEPTED #1   10.0.4.17  [private-ip]  .env:2 REDIS_HOST'));
  assert.equal(shown.lines.slice(-1)[0], 'result: OK. 2 targets are not local and accepted by the user. Attack runs stay off.');

  g = T.guard(ctx, 'e2e');
  assert.deepEqual(g, {
    ok: true, reason: '2 accepted', open: ['10.0.4.17', 'devsql01.corp.example'], accepted: ['10.0.4.17', 'devsql01.corp.example'],
    mapHash: T.scan(repo.top, {}).mapHash, runEnv: { ASPNETCORE_ENVIRONMENT: 'Development', DOTNET_ENVIRONMENT: 'Development' },
  });
  const last = store.events(ctx, { type: 'targets.scanned' }).pop();
  assert.equal(last.data.verdict, 'pass');
  assert.equal(last.data.ok, true, 'the done list reads ok');
  assert.match(last.data.tree, /^[0-9a-f]{40}$/);

  repo.write('.env.local', 'KAFKA_HOST=broker9.corp.example\n');
  g = T.guard(ctx, 'e2e');
  assert.deepEqual([g.ok, g.reason], [false, 'targets: not accepted: broker9.corp.example. Only unit tests may run.']);
  assert.equal(T.guard(ctx, 'unit').ok, true);
  assert.ok(store.events(ctx, { type: 'targets.scanned' }).some((e) => e.data.kind === 'attack' && e.data.verdict === 'refused' && e.data.ok === false));
});

test('confirm with only local targets prints "all local"', () => {
  const repo = repoOf({ '.env': 'DB_HOST=localhost\n' });
  armFixture(repo);
  const r = run(repo, ['confirm']);
  assert.deepEqual([r.code, r.out], [0, 'targets confirmed: all local.\n']);
  assert.equal(run(repo, ['check', '--kind', 'attack']).code, 0);
});

test('check: a file that was not read refuses, and names the file', () => {
  const repo = repoOf({ 'big.env': 'A=' + 'x'.repeat(1024 * 1024 + 10) + '\n' });
  armFixture(repo);
  const r = run(repo, ['check', '--kind', 'integration']);
  assert.deepEqual([r.code, r.err], [1, 'targets: scan is not complete: big.env (too-large). Nothing runs.']);
  const shown = run(repo, []);
  assert.equal(shown.code, 1);
  assert.match(shown.lines.slice(-2)[0], /^result: REFUSED\. The scan is not complete\./);
  assert.equal(run(repo, ['confirm']).out, 'targets confirmed: 0 accepted, 1 not read -> unit tests only.\n');
  assert.equal(run(repo, ['check', '--kind', 'unit']).code, 0);
  assert.equal(run(repo, ['check', '--kind', 'app']).code, 1);
});

test('quick mode runs only when all targets are local', () => {
  const repo = repoOf({ '.env': 'DB_HOST=far.corp.example\n' });
  const ctx = armFixture(repo, { kind: 'quick' });
  assert.equal(ctx.feature.control.kind, 'quick');
  const text = 'targets: quick mode runs only when all targets are local. Not local: far.corp.example. Use /forge:start.';
  for (const argv of [['confirm'], ['check', '--kind', 'unit']]) {
    const r = run(repo, argv);
    assert.deepEqual([r.code, r.err], [1, text], argv[0]);
  }
  assert.deepEqual([T.guard(ctx, 'unit').ok, T.guard(ctx, 'unit').reason], [false, text]);
  assert.equal(store.lastEvent(ctx, 'targets.confirmed'), null);
  assert.equal(run(repo, []).code, 1);
});

test('above 40 lines the local rows are cut and the result stays on screen', () => {
  const env = ['DB_HOST=far.corp.example'];
  for (let i = 10; i < 70; i += 1) env.push(`SVC${i}_URL=http://localhost:${5000 + i}`);
  const repo = repoOf({ '.env': env.join('\n') + '\n' });
  const r = run(repo, []);
  assert.equal(r.lines.length, 40);
  assert.equal(r.lines[1], '  NOT LOCAL #1  far.corp.example  [public]  .env:1 DB_HOST');
  assert.match(r.lines[38], /^result: REFUSED\. 1 target is not local/);
  const cut = /^ {2}\.\.\. (\d+) more local, full list: (.+)$/.exec(r.lines[37]);
  assert.ok(cut, r.lines[37]);
  assert.equal(Number(cut[1]), 60 - 35);
  const full = fs.readFileSync(cut[2], 'utf8');
  assert.ok(full.includes('localhost:5069'));
  fs.rmSync(path.dirname(cut[2]), { recursive: true, force: true });
});

test('forgectl targets through the CLI: exit codes and the text outside a git repository', () => {
  const home = fs.mkdtempSync(path.join(scratch, 'home-'));
  const env = {};
  for (const key of Object.keys(process.env)) if (!/^(GIT_|CLAUDE_|FORGE_|NODE_ENV$|ASPNETCORE_|DOTNET_)/i.test(key)) env[key] = process.env[key];
  const cli = (cwd, args, extra) => spawnSync(process.execPath, [path.join(PLUGIN, 'scripts', 'cli.js'), 'targets', ...args], {
    cwd, encoding: 'utf8', windowsHide: true, timeout: 60000,
    env: Object.assign(env, {
      HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'appdata'), TMPDIR: home, TEMP: home, TMP: home, FORGE_HOME: path.join(home, 'forge-home'),
      CLAUDE_CONFIG_DIR: path.join(home, 'claude'), CLAUDE_CODE_SESSION_ID: SESSION, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: scratch,
    }, extra),
  });
  const plain = fs.mkdtempSync(path.join(scratch, 'no repo '));
  let r = cli(plain, []);
  assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', 'targets: not a git repository.\n']);

  const repo = repoOf({ '.env': 'DB_HOST=far.corp.example\n' });
  r = cli(repo.top, []);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /NOT LOCAL #1 {2}far\.corp\.example {2}\[public\] {2}\.env:1 DB_HOST\nresult: REFUSED\. 1 target is not local/);
  r = cli(repo.top, ['check', '--kind', 'unit']);
  assert.deepEqual([r.status, r.stderr], [1, 'targets: no forge feature on this branch. Plain "forgectl targets" works everywhere.\n']);
  r = cli(repo.top, ['nope']);
  assert.equal(r.status, 2);

  const armed = repoOf({ '.env': 'DB_HOST=localhost\n' });
  armFixture(armed, { ctx: { env: { FORGE_HOME: path.join(home, 'forge-home'), CLAUDE_CODE_SESSION_ID: SESSION } } });
  r = cli(armed.top, ['check', '--kind', 'attack']);
  assert.deepEqual([r.status, r.stdout], [0, 'targets: ok for attack (all targets are local).\n'], r.stderr);
  r = cli(armed.top, [], { NODE_ENV: 'production' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /PIN BROKEN {4}env sets NODE_ENV=production: deploy settings count/);
});

test('the rules file that ships is valid and names every file kind of the spec', () => {
  const rules = T.loadRules();
  const hit = (name) => rules.files.some((source) => new RegExp(source, 'i').test(name.toLowerCase()));
  for (const name of ['appsettings.json', 'appsettings.Development.json', 'local.settings.json', 'launchSettings.json', 'secrets.json', 'web.config',
    'Web.Release.config', 'app.config', 'e2e.runsettings', '.env', '.env.local', 'prod.env', 'compose.yml', 'compose.override.yaml', 'docker-compose.yml',
    'docker-compose.dev.yaml', 'package.json', 'playwright.config.ts', 'cypress.config.js', 'vitest.config.mts', 'jest.config.cjs', 'wdio.config.js',
    'api.http', 'calls.rest', 'http-client.env.json', 'http-client.private.env.json', 'application.properties', 'application-dev.yml', 'application.yaml']) {
    assert.ok(hit(name), name);
  }
  for (const name of ['readme.md', 'package-lock.json', 'tsconfig.json', 'settings.json', 'environment.ts']) assert.ok(!hit(name), name);
  assert.equal(rules.maxFileBytes, 1048576);
  assert.equal(rules.maxFiles, 2000);
});
