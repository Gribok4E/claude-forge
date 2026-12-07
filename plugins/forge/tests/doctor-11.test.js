'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { ctxFor, envFor, isolateGit } = require('./helpers/store');

isolateGit();

const check = (name) => require('../scripts/doctor/' + name);
const NAMES = ['install', 'push-block', 'kube-context', 'cloud-profile'];
const PLUGIN = path.join(__dirname, '..');
const SECRET = 'S3cr3t-Value-0451';
const SUPPORT = {
  osNames: { darwin: 'macOS', win32: 'Windows', linux: 'Linux' },
  rows: [
    { os: 'darwin', session: 'cli', state: 'tested' },
    { os: 'darwin', session: 'claude-desktop', state: 'not-tested', note: 'run the guide' },
    { os: 'linux', session: 'cli', state: 'script-tests' },
    { os: '*', session: 'cloud', state: 'not-supported', note: 'no user plugins' },
  ],
};

function sandbox(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-doctor11-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const home = path.join(root, 'home');
  const config = path.join(root, 'config');
  fs.mkdirSync(home);
  fs.mkdirSync(config);
  const put = (file, content) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
    return file;
  };
  return { root, home, config, put, env: { CLAUDE_CONFIG_DIR: config } };
}

function cachedPlugin(box, version, market) {
  const root = path.join(box.config, 'plugins', 'cache', market || 'forge', 'forge', version);
  box.put(path.join(root, '.claude-plugin', 'plugin.json'), { name: 'forge', version });
  return root;
}

function installed(box, root, version, market) {
  box.put(path.join(box.config, 'plugins', 'installed_plugins.json'), {
    version: 2, plugins: { [`forge@${market || 'forge'}`]: [{ scope: 'user', installPath: root, version, gitCommitSha: SECRET }] },
  });
}

function pinned(box, ref, market) {
  const source = { source: 'git', url: `https://user:${SECRET}@git.example.com/forge.git` };
  if (ref) source.ref = ref;
  box.put(path.join(box.config, 'plugins', 'known_marketplaces.json'), { [market || 'forge']: { source, installLocation: 'x' } });
}

test('the four checks exist, are named like their file and are not quick', () => {
  for (const name of NAMES) {
    const mod = check(name);
    assert.strictEqual(mod.name, name);
    assert.strictEqual(typeof mod.run, 'function');
    assert.notStrictEqual(mod.quick, true, name);
  }
});

test('install: a pinned marketplace install on a tested pair is ok', (t) => {
  const box = sandbox(t);
  const root = cachedPlugin(box, '1.0.0');
  installed(box, root, '1.0.0');
  pinned(box, 'forge--v1.0.0');
  const r = check('install').inspect({ pluginRoot: root, version: '1.0.0', env: box.env, home: box.home, platform: 'darwin', support: SUPPORT });
  assert.deepStrictEqual(r, { status: 'ok', line: 'forge 1.0.0, installed from a marketplace, pinned to forge--v1.0.0; macOS + cli: tested', fix: '' });
});

test('install: the marketplace name comes from installed_plugins.json, the pin from known_marketplaces.json', (t) => {
  const box = sandbox(t);
  const root = cachedPlugin(box, '0.2.0', 'team');
  installed(box, root, '0.2.0', 'team');
  pinned(box, 'forge--v0.2.0', 'team');
  const install = check('install');
  assert.deepStrictEqual(install.installFacts(root, box.config), { kind: 'marketplace', pin: 'forge--v0.2.0', alsoInstalled: false });
  fs.rmSync(path.join(box.config, 'plugins', 'installed_plugins.json'));
  assert.strictEqual(install.installFacts(root, box.config).pin, 'forge--v0.2.0', 'fallback: the folder name of the cache');
});

test('install: a marketplace install with no pin is a warning', (t) => {
  const box = sandbox(t);
  const root = cachedPlugin(box, '1.0.0');
  installed(box, root, '1.0.0');
  pinned(box, null);
  const r = check('install').inspect({ pluginRoot: root, version: '1.0.0', env: box.env, home: box.home, platform: 'darwin', support: SUPPORT });
  assert.strictEqual(r.status, 'warn');
  assert.strictEqual(r.line, 'forge 1.0.0, installed from a marketplace, not pinned to a tag; macOS + cli: tested');
  assert.match(r.fix, /release tag/);
});

test('install: a dev copy warns; with an installed release beside it the line says so', (t) => {
  const box = sandbox(t);
  const dev = path.join(box.root, 'dev', 'plugins', 'forge');
  box.put(path.join(dev, '.claude-plugin', 'plugin.json'), { name: 'forge', version: '0.1.0' });
  const install = check('install');
  const options = { pluginRoot: dev, version: '0.1.0', env: box.env, home: box.home, platform: 'darwin', support: SUPPORT };
  const alone = install.inspect(options);
  assert.strictEqual(alone.status, 'warn');
  assert.strictEqual(alone.line, 'forge 0.1.0, dev copy loaded with --plugin-dir: use it only for tests; macOS + cli: tested');
  installed(box, cachedPlugin(box, '0.1.0'), '0.1.0');
  assert.strictEqual(install.inspect(options).line, 'forge 0.1.0, dev copy loaded with --plugin-dir, and a forge release is installed too: use it only for tests; macOS + cli: tested');
});

test('install: the support row of this machine decides: not tested and script tests warn, not supported fails', (t) => {
  const box = sandbox(t);
  const root = cachedPlugin(box, '1.0.0');
  installed(box, root, '1.0.0');
  pinned(box, 'forge--v1.0.0');
  const install = check('install');
  const run = (platform, env) => install.inspect({ pluginRoot: root, version: '1.0.0', env: Object.assign({}, box.env, env), home: box.home, platform, support: SUPPORT });
  const head = 'forge 1.0.0, installed from a marketplace, pinned to forge--v1.0.0; ';
  const desktop = run('darwin', { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' });
  assert.strictEqual(desktop.status, 'warn');
  assert.strictEqual(desktop.line, head + 'macOS + claude-desktop: not tested here. Run: forgectl guide machine-check');
  assert.match(desktop.fix, /forgectl guide machine-check/);
  assert.strictEqual(run('linux', {}).line, head + 'Linux + cli: script tests only here. Run: forgectl guide machine-check');
  assert.strictEqual(run('linux', {}).status, 'warn');
  assert.strictEqual(run('win32', {}).line, head + 'Windows + cli: not tested here. Run: forgectl guide machine-check', 'no row = not tested');
  assert.strictEqual(run('freebsd', {}).line, head + 'freebsd + cli: not tested here. Run: forgectl guide machine-check');
  const cloud = run('linux', { CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_ENTRYPOINT: 'cli' });
  assert.strictEqual(cloud.status, 'fail');
  assert.strictEqual(cloud.line, head + 'Linux + cloud: not supported (no user plugins)');
  assert.notStrictEqual(cloud.fix, '');
});

test('install: session type and support row helpers', () => {
  const install = check('install');
  assert.strictEqual(install.sessionOf({}), 'cli');
  assert.strictEqual(install.sessionOf({ CLAUDE_CODE_ENTRYPOINT: 'Claude-Desktop' }), 'claude-desktop');
  assert.strictEqual(install.sessionOf({ CLAUDE_CODE_ENTRYPOINT: 'a b; rm' }), 'cli', 'a strange value is not printed');
  assert.strictEqual(install.supportRow(SUPPORT, 'darwin', 'cli').state, 'tested');
  assert.strictEqual(install.supportRow(SUPPORT, 'win32', 'cloud').state, 'not-supported');
  assert.strictEqual(install.supportRow(SUPPORT, 'win32', 'cli'), null);
  assert.strictEqual(install.supportRow(null, 'darwin', 'cli'), null);
});

test('install: run(ctx) reads the shipped support table and the config folder of the environment', (t) => {
  const box = sandbox(t);
  const repo = makeRepo({ files: { 'a.txt': 'a\n' } });
  t.after(() => repo.cleanup());
  const ctx = ctxFor(repo, { env: envFor(repo, Object.assign({ HOME: box.home, USERPROFILE: box.home }, box.env)) });
  const r = check('install').run(ctx);
  assert.match(r.line, new RegExp(`^forge ${ctx.version.replace(/\./g, '\\.')}, dev copy loaded with --plugin-dir: use it only for tests; `));
  assert.strictEqual(r.status === 'warn' || r.status === 'fail', true);
  const support = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'rules', 'support.json'), 'utf8'));
  assert.ok(Array.isArray(support.rows) && support.rows.length > 0);
});

test('push-block: a deny rule in the user settings is found', (t) => {
  const box = sandbox(t);
  box.put(path.join(box.config, 'settings.json'), { permissions: { deny: ['Read(./.env)', 'Bash(git push:*)'] }, env: { TOKEN: SECRET } });
  const r = check('push-block').inspect({ top: null, env: box.env, home: box.home });
  assert.deepStrictEqual(r, { status: 'ok', line: 'push by Claude: blocked by your deny rule (user settings). Forge only prints the push command.', fix: '' });
});

test('push-block: a deny rule in the project and in the local settings is found, with a BOM too', (t) => {
  const box = sandbox(t);
  const top = path.join(box.root, 'repo');
  const pushBlock = check('push-block');
  box.put(path.join(top, '.claude', 'settings.local.json'), '\ufeff' + JSON.stringify({ permissions: { deny: ['Bash(git push *)'] } }) + '\r\n');
  assert.strictEqual(pushBlock.inspect({ top, env: box.env, home: box.home }).line, 'push by Claude: blocked by your deny rule (local settings). Forge only prints the push command.');
  box.put(path.join(top, '.claude', 'settings.json'), { permissions: { deny: ['Bash(git:*)'] } });
  assert.strictEqual(pushBlock.inspect({ top, env: box.env, home: box.home }).line, 'push by Claude: blocked by your deny rule (project settings). Forge only prints the push command.');
});

test('push-block: no rule, an allow rule, a broken file: "no deny rule found", never a warning', (t) => {
  const box = sandbox(t);
  const top = path.join(box.root, 'repo');
  const pushBlock = check('push-block');
  const none = { status: 'ok', line: 'push by Claude: no deny rule found. Forge only prints the push command.', fix: '' };
  assert.deepStrictEqual(pushBlock.inspect({ top, env: box.env, home: box.home }), none);
  box.put(path.join(box.config, 'settings.json'), { permissions: { allow: ['Bash(git push:*)'], deny: ['Bash(git pull:*)', 7, null] } });
  box.put(path.join(top, '.claude', 'settings.json'), '{ broken');
  box.put(path.join(top, '.claude', 'settings.local.json'), { permissions: { deny: 'Bash(git push:*)' } });
  assert.deepStrictEqual(pushBlock.inspect({ top, env: box.env, home: box.home }), none);
});

test('push-block: without CLAUDE_CONFIG_DIR the user settings are under <home>/.claude', (t) => {
  const box = sandbox(t);
  box.put(path.join(box.home, '.claude', 'settings.json'), { permissions: { deny: ['Bash'] } });
  assert.match(check('push-block').inspect({ top: null, env: {}, home: box.home }).line, /blocked by your deny rule \(user settings\)/);
});

test('push-block: which rules stop a push', () => {
  const { blocksPush } = check('push-block');
  for (const rule of ['Bash', 'Bash(*)', 'Bash(git push)', 'Bash(git push:*)', 'Bash(git push *)', 'Bash(git push*)', 'Bash(git:*)', 'Bash(git *)', 'Bash(git push origin main)', 'Bash(* push *)']) {
    assert.strictEqual(blocksPush(rule), true, rule);
  }
  for (const rule of ['Bash(git pull:*)', 'Bash(git push --force:*)', 'Bash(git pushx:*)', 'Bash(gi:*)', 'Bash(git pus:*)', 'Bash(gi *)', 'Read(git push)', 'Edit', 'Bash(npm publish:*)', 'Bash(gitk:*)', '']) {
    assert.strictEqual(blocksPush(rule), false, rule);
  }
});

test('push-block: the check never starts a program and never writes', () => {
  const text = fs.readFileSync(path.join(PLUGIN, 'scripts', 'doctor', 'push-block.js'), 'utf8');
  assert.ok(!/child_process|lib\/proc|lib\/git|writeFile|appendFile|mkdir|rmSync|rename/.test(text));
});

test('kube-context: no file is "none"; a local name is ok', (t) => {
  const box = sandbox(t);
  const kube = check('kube-context');
  assert.deepStrictEqual(kube.inspect({ env: {}, home: box.home }), { status: 'ok', line: 'kube context: none', fix: '' });
  box.put(path.join(box.home, '.kube', 'config'), `apiVersion: v1\r\ncurrent-context: docker-desktop\r\nusers:\r\n- name: a\r\n  user:\r\n    token: ${SECRET}\r\n`);
  assert.deepStrictEqual(kube.inspect({ env: {}, home: box.home }), { status: 'ok', line: 'kube context: docker-desktop (local)', fix: '' });
  for (const name of ['minikube', 'kind-dev', 'k3d-lab', 'rancher-desktop', 'colima', 'colima-arm', 'orbstack']) assert.strictEqual(kube.isLocal(name), true, name);
  for (const name of ['prod', 'kindergarten', 'my-minikube', 'aks-shop-dev']) assert.strictEqual(kube.isLocal(name), false, name);
});

test('kube-context: a remote name warns by name; the first file of KUBECONFIG wins', (t) => {
  const box = sandbox(t);
  const kube = check('kube-context');
  box.put(path.join(box.home, '.kube', 'config'), 'current-context: minikube\n');
  const first = box.put(path.join(box.root, 'k one', 'config.yml'), '\ufeffkind: Config\ncurrent-context: "aks-shop-prod"  # live\n');
  const second = box.put(path.join(box.root, 'k2.yml'), 'current-context: kind-dev\n');
  const r = kube.inspect({ env: { KUBECONFIG: [first, second].join(path.delimiter) }, home: box.home });
  assert.strictEqual(r.status, 'warn');
  assert.strictEqual(r.line, 'kube context: aks-shop-prod is not a local cluster. The shell guard asks before kubectl and helm.');
  assert.notStrictEqual(r.fix, '');
  assert.strictEqual(kube.inspect({ env: { KUBECONFIG: second }, home: box.home }).line, 'kube context: kind-dev (local)');
});

test('kube-context: an empty value is "none"; a strange value is cleaned and cut', () => {
  const kube = check('kube-context');
  assert.strictEqual(kube.currentContext('current-context: ""\n'), '');
  assert.strictEqual(kube.currentContext('contexts: []\n'), '');
  assert.strictEqual(kube.currentContext("current-context: 'arn:aws:eks:eu-west-1:000000000000:cluster/shop'\n"), 'arn:aws:eks:eu-west-1:000000000000:cluster/shop');
  assert.strictEqual(kube.currentContext('current-context: a b`c$(x)\n'), 'abcx');
  assert.strictEqual(kube.currentContext('current-context: ' + 'x'.repeat(200) + '\n').length, 80);
  assert.strictEqual(kube.currentContext('  current-context: nested\n'), '', 'only the top-level key');
});

test('cloud-profile: nothing found is ok', (t) => {
  const box = sandbox(t);
  assert.deepStrictEqual(check('cloud-profile').inspect({ env: {}, home: box.home, platform: 'linux' }), { status: 'ok', line: 'cloud logins: none found', fix: '' });
});

test('cloud-profile: AWS profile by name, or "default" when a credentials file exists', (t) => {
  const box = sandbox(t);
  const cloud = check('cloud-profile');
  assert.strictEqual(cloud.inspect({ env: { AWS_PROFILE: 'shop-dev' }, home: box.home, platform: 'linux' }).line, 'cloud logins: aws profile shop-dev. The shell guard asks before aws, az, gcloud, terraform.');
  box.put(path.join(box.home, '.aws', 'credentials'), `[default]\naws_access_key_id = AKIA${SECRET}\naws_secret_access_key = ${SECRET}\n`);
  const r = cloud.inspect({ env: {}, home: box.home, platform: 'linux' });
  assert.strictEqual(r.status, 'warn');
  assert.strictEqual(r.line, 'cloud logins: aws profile default. The shell guard asks before aws, az, gcloud, terraform.');
});

test('cloud-profile: Azure profile with a BOM gives the name of the default subscription only', (t) => {
  const box = sandbox(t);
  const profile = {
    installationId: SECRET,
    subscriptions: [
      { id: '00000000-0000-4000-8000-000000000001', name: 'Old Sub', isDefault: false, tenantId: SECRET, user: { name: 'someone@corp.example', type: 'user' } },
      { id: '00000000-0000-4000-8000-000000000002', name: 'Shop Dev', isDefault: true, tenantId: SECRET, user: { name: 'someone@corp.example', type: 'user' } },
    ],
  };
  box.put(path.join(box.home, '.azure', 'azureProfile.json'), '\ufeff' + JSON.stringify(profile));
  const r = check('cloud-profile').inspect({ env: {}, home: box.home, platform: 'linux' });
  assert.strictEqual(r.line, 'cloud logins: azure subscription Shop Dev. The shell guard asks before aws, az, gcloud, terraform.');
  for (const hidden of [SECRET, '000000000002', 'someone@', 'Old Sub']) assert.ok(!r.line.includes(hidden), hidden);
});

test('cloud-profile: gcloud active config, on Windows under APPDATA; all three in one line', (t) => {
  const box = sandbox(t);
  const cloud = check('cloud-profile');
  box.put(path.join(box.home, '.config', 'gcloud', 'active_config'), 'shop-lab\n');
  assert.strictEqual(cloud.inspect({ env: {}, home: box.home, platform: 'linux' }).line, 'cloud logins: gcloud config shop-lab. The shell guard asks before aws, az, gcloud, terraform.');
  const appdata = path.join(box.root, 'App Data');
  box.put(path.join(appdata, 'gcloud', 'active_config'), 'win-lab\r\n');
  assert.match(cloud.inspect({ env: { APPDATA: appdata }, home: box.home, platform: 'win32' }).line, /gcloud config win-lab\./);
  box.put(path.join(box.home, '.azure', 'azureProfile.json'), { subscriptions: [{ name: 'Shop Dev', isDefault: true }] });
  const all = cloud.inspect({ env: { AWS_PROFILE: 'p1' }, home: box.home, platform: 'linux' });
  assert.strictEqual(all.line, 'cloud logins: aws profile p1, azure subscription Shop Dev, gcloud config shop-lab. The shell guard asks before aws, az, gcloud, terraform.');
});

test('cloud-profile: a broken Azure file and an Azure file with no default give no entry', (t) => {
  const box = sandbox(t);
  const cloud = check('cloud-profile');
  const file = box.put(path.join(box.home, '.azure', 'azureProfile.json'), '{ broken');
  assert.strictEqual(cloud.inspect({ env: {}, home: box.home, platform: 'linux' }).status, 'ok');
  fs.writeFileSync(file, JSON.stringify({ subscriptions: [{ name: 'A', isDefault: false }] }));
  assert.strictEqual(cloud.inspect({ env: {}, home: box.home, platform: 'linux' }).status, 'ok');
});

test('no value of a secret is in any line, and run(ctx) reads the home of the environment', (t) => {
  const box = sandbox(t);
  const repo = makeRepo({ files: { 'a.txt': 'a\n' } });
  t.after(() => repo.cleanup());
  box.put(path.join(box.config, 'settings.json'), { permissions: { deny: ['Bash(git push:*)'] }, env: { API_TOKEN: SECRET } });
  box.put(path.join(repo.top, '.claude', 'settings.local.json'), { permissions: { deny: [`Bash(curl -H ${SECRET}:*)`] } });
  box.put(path.join(box.home, '.kube', 'config'), `current-context: aks-live\nusers:\n- user:\n    token: ${SECRET}\n`);
  box.put(path.join(box.home, '.aws', 'credentials'), `[default]\naws_secret_access_key = ${SECRET}\n`);
  box.put(path.join(box.home, '.azure', 'azureProfile.json'), { subscriptions: [{ id: SECRET, name: 'Shop Dev', isDefault: true, tenantId: SECRET }] });
  installed(box, cachedPlugin(box, '0.1.0'), '0.1.0');
  pinned(box, 'forge--v0.1.0');
  const env = envFor(repo, Object.assign({ HOME: box.home, USERPROFILE: box.home, APPDATA: path.join(box.home, 'appdata') }, box.env));
  const ctx = ctxFor(repo, { env });
  const results = NAMES.map((name) => Object.assign({ name }, check(name).run(ctx)));
  for (const r of results) {
    assert.ok(['ok', 'warn', 'fail'].includes(r.status), r.name);
    assert.ok(typeof r.line === 'string' && r.line.length > 0 && r.line.length < 300, r.name);
    assert.ok(!(r.line + r.fix).includes(SECRET), `${r.name} prints a secret`);
    assert.ok(!/\r|\n/.test(r.line + r.fix), r.name);
  }
  const by = Object.fromEntries(results.map((r) => [r.name, r.line]));
  assert.match(by['push-block'], /blocked by your deny rule \(user settings\)/);
  assert.match(by['kube-context'], /^kube context: aks-live is not a local cluster/);
  assert.match(by['cloud-profile'], /aws profile default, azure subscription Shop Dev/);
  assert.match(by.install, /a forge release is installed too/);
});

test('the doctor library runs the four checks with the other checks of the folder', async (t) => {
  const box = sandbox(t);
  const repo = makeRepo({ files: { 'a.txt': 'a\n' } });
  t.after(() => repo.cleanup());
  const dir = path.join(box.root, 'checks');
  fs.mkdirSync(dir);
  for (const name of NAMES) {
    fs.writeFileSync(path.join(dir, name + '.js'), `module.exports = require(${JSON.stringify(path.join(PLUGIN, 'scripts', 'doctor', name + '.js'))});\n`);
  }
  const ctx = ctxFor(repo, { env: envFor(repo, Object.assign({ HOME: box.home, USERPROFILE: box.home }, box.env)) });
  const results = await require('../scripts/lib/doctor').runAll(ctx, { dir });
  assert.deepStrictEqual(results.map((r) => r.name), NAMES.slice().sort());
  assert.ok(results.every((r) => !r.line.startsWith('the check itself failed')), JSON.stringify(results));
  assert.strictEqual(results.find((r) => r.name === 'push-block').status, 'ok');
});
