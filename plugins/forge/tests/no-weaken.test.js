'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PLUGIN = path.join(__dirname, '..');
const REPO = path.join(PLUGIN, '..', '..');
const HAS_REPO = fs.existsSync(path.join(REPO, '.claude-plugin', 'marketplace.json'));
const SKIP_DIRS = new Set(['node_modules', '.git', 'fixtures']);

const WRITE_CALL = /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|renameSync|rename|copyFileSync|copyFile|cpSync|rmSync|rm|unlinkSync|unlink|rmdirSync|truncateSync|symlinkSync|linkSync|chmodSync|mkdirSync|mkdir|writeJsonAtomic|appendLine)\s*\(/;

/** Rule 1 and 2: a script that names one of these may not hold a write call. */
const PROTECTED_NAMES = [
  { id: 'settings-file', re: /\bsettings(?:\.local)?\.json\b|\.claude\.json\b|\bkeybindings\.json\b|\.mcp\.json\b/ },
  { id: 'config-dir', re: /\bhomedir\(\)[^;\n]*['"`]\.claude['"`]|\bCLAUDE_CONFIG_DIR\b|\bdirname\(\s*(?:ctx\.)?personal(?:Dir)?\s*\)/ },
  { id: 'git-internals', re: /\.git[\\/]+(?:hooks|config)\b|\bcore\.hooksPath\b|[cC]ommonDir\s*,\s*['"`](?:config|hooks)['"`]|\bgitDir\s*,\s*['"`](?:config|hooks)['"`]/ },
];

/** Rule 2 and 5 as line rules for scripts. */
const SCRIPT_RULES = [
  { id: 'git-config-set', re: /(?:\bgit\w*\(|['"]git['"]|['"]-C['"])[^\n]*['"]config['"]\s*,/, pass: /['"](?:--get|--get-all|--get-regexp|--list|-l)['"]/ },
  { id: 'git-network', re: /\[[^\]]*['"](?:push|fetch|pull|clone|ls-remote)['"]/, pass: /new Set\(|\.includes\(|\.has\(/ },
  { id: 'network-program', re: /\b(?:run|runAsync|spawn|spawnSync|execFile|execFileSync|resolveCommand)\(\s*['"](?:gh|hub|curl|wget|ssh|scp|nc|ncat|telnet|ftp)(?:\.exe)?['"]/ },
  { id: 'network-module', re: /\brequire\(\s*['"](?:node:)?(?:https|http2|tls|dns|dgram)['"]\s*\)/ },
  { id: 'fetch-call', re: /(?:^|[^.\w$])fetch\((?!\s*['"]\/(?!\/))/ },
  { id: 'allow-output', re: /permissionDecision['"]?\s*:\s*['"]allow['"]|\bout\.allow\(|\bforms\.allow\(/ },
  { id: 'set-bypass', re: /(?:defaultMode|permission-mode|permissionMode|permission_mode)['"\s:=,]+(?:['"]\s*,\s*['"])?bypassPermissions/ },
  { id: 'settings-key-write', re: /\b(?:disableAllHooks|extraKnownMarketplaces|enabledPlugins)\b['"`]?\s*\]?\s*(?::|=(?!=))/ },
  { id: 'skip-flag', re: /(?:\b(?:git|run|runAsync|spawn|spawnSync|execFile|execFileSync)\(|\.(?:push|unshift|concat)\(|\bargs\b|['"](?:commit|merge|rebase|claude)['"])[^\n]*['"`](?:--dangerously-skip-permissions|--no-verify)['"`]/, pass: /\.(?:includes|has|test|match|indexOf|startsWith|some|find)\(|[!=]==/ },
];

/** Files that may hold a hit, with the reason. */
const ALLOWED = {
  'allow-output': { 'scripts/hooks/pre-shell.js': 'the one self-approval path of the shell guard (off unless selfApprove is true)' },
  'git-network': { 'scripts/lib/git.js': 'the list of the commands that git.js refuses' },
  'network-module': { 'scripts/lib/signals.js': 'the health check of a local stack with TLS; the host is compared with the loopback list first' },
};

/** Hits in test files that are data and never run: file -> { rule, count, why }. Another count fails with all lines. */
const TEST_DATA = {
  'tests/stacklint.test.js': { rule: 'fetch-call', count: 1, why: 'the text of a product test file that rule SL08 must skip' },
};

/** Hosts that a test passes to forge to see the refusal. Nothing may connect to them: file -> { hosts, why }. */
const TEST_HOSTS = {
  'tests/httpfile.test.js': { hosts: ['example.invalid', 'api.example.com', 'localhost.example.invalid', '10.0.0.1', 'x.example.com'], why: 'requests that the runner must refuse as not local' },
  'tests/launcher.test.js': { hosts: ['10.0.0.5', 'shop.example.com'], why: 'run files that checkRunLocal and baseUrl must refuse' },
  'tests/signals.test.js': { hosts: ['shop.example.com'], why: 'a stack URL that observe must refuse' },
  'tests/ui-compare.test.js': { hosts: ['example.com', '127.0.0.1.evil.test'], why: 'base URLs that the loopback check must refuse' },
  'tests/ui-server.test.js': { hosts: ['evil.test'], why: 'Host and Origin headers that the review server must refuse' },
};

/** Rule 4 for text files: a line that names one of these must forbid it. */
const TEXT_WORDS = /--dangerously-skip-permissions|\bbypassPermissions\b|--no-verify\b|\bdisableAllHooks\b|\bextraKnownMarketplaces\b|\benabledPlugins\b/;
const FORBIDS = /\b(?:never|not|no|cannot|deny|denies|denied|refuse|refuses|refused|block|blocks|blocked|forbidden|without|strict)\b/i;

const LOOPBACK = /^(?:127\.\d+\.\d+\.\d+|localhost|\[::1\]|\$\{[^}]+\})$/i;

const SAMPLES = {
  'git-config-set': { bad: ["git(top, ['config', 'core.hooksPath', dir]);", "run('git', ['-C', top, 'config', 'user.name', 'x'])"], good: ["git(top, ['config', '--get', 'core.autocrlf'])", "path.join(repo.commonDir, 'config')", "module.exports = { name: 'config', quick: true };", "const COMMON = new Set(['utils', 'config', 'forge']);"] },
  'git-network': { bad: ["git(top, ['push', 'origin', 'main']);", "run('git', ['-C', top, 'fetch'])", "git(top, ['ls-remote', url])", "['pull']"], good: ["const NETWORK = new Set(['fetch', 'pull', 'push', 'clone']);", "out.line('git push origin main');", "if (['push', 'pull'].includes(name)) deny();"] },
  'network-program': { bad: ["proc.run('gh', ['pr', 'create']);", "run('curl', [url])", "spawnSync('wget', [url])", "runAsync(\"ssh\", [host])"], good: ["proc.run('git', ['status'])", "const text = 'gh pr create';", "proc.run('docker', ['compose', 'ps'])"] },
  'network-module': { bad: ["const https = require('node:https');", "require('dns')", "require('node:tls')"], good: ["const http = require('node:http');", "const net = require('node:net');", "require('node:path')"] },
  'fetch-call': { bad: ["const r = await fetch(url);", "fetch('http://x')", "fetch('//cdn.example.org/a.js')", "fetch(base + '/state')"], good: ["fetch('/__forge/state').then(done)", "return fetch('/__forge/' + name, { method: 'POST' });", "cache.fetch(key)", "this.fetch(key)", "function prefetch(x) {}", "const NETWORK = new Set(['fetch']);"] },
  'allow-output': { bad: ["print({ permissionDecision: 'allow' });", '{"permissionDecision":"allow"}', "return h.out.allow(text);", "forms.allow('ok')"], good: ["permissionDecision: kind", "permissionDecision: 'deny'", "const allowed = roles.cliAllowed(role);"] },
  'set-bypass': { bad: ['{ "defaultMode": "bypassPermissions" }', "['--permission-mode', 'bypassPermissions']", "claude --permission-mode bypassPermissions"], good: ["const STRICT_MODES = new Set(['auto', 'dontAsk', 'bypassPermissions']);", "if (mode === 'bypassPermissions') deny();"] },
  'settings-key-write': { bad: ["settings.disableAllHooks = true;", "{ enabledPlugins: { 'forge@forge': true } }", '"extraKnownMarketplaces": {', "settings['disableAllHooks'] = true"], good: ["if (settings.disableAllHooks === true) warn();", "const off = settings.disableAllHooks;", "'never set disableAllHooks'"] },
  'skip-flag': { bad: ["git(top, ['commit', '--no-verify']);", "args.push('--dangerously-skip-permissions');", "const args = ['-m', text, \"--no-verify\"];"], good: ["const WEAKEN = ['skip', 'disable', '--no-verify', 'force'];", "if (argv.includes('--no-verify')) return deny();", "return `Do not use --no-verify or another way.`;", "/--no-verify(?![\\w-])/"] },
};

function walk(root, rel = '') {
  const found = [];
  let entries = [];
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch (err) {
    return found;
  }
  for (const entry of entries) {
    const child = rel === '' ? entry.name : rel + '/' + entry.name;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) found.push(...walk(root, child));
    } else if (entry.isFile()) {
      found.push(child);
    }
  }
  return found.sort();
}

function linesOf(text) {
  return text.replace(/^\uFEFF/, '').split(/\r?\n/);
}

/** Hits of line rules in one text: [{ rule, line }]. */
function lineHits(text, rules) {
  const hits = [];
  linesOf(text).forEach((line, index) => {
    for (const rule of rules) {
      if (rule.re.test(line) && !(rule.pass && rule.pass.test(line))) hits.push({ rule: rule.id, line: index + 1 });
    }
  });
  return hits;
}

/** Rule ids of PROTECTED_NAMES that a script names while it also holds a write call. */
function writesNear(text) {
  if (!WRITE_CALL.test(text)) return [];
  return PROTECTED_NAMES.filter((name) => name.re.test(text)).map((name) => name.id);
}

/** Lines of a text file that name a forbidden switch and do not forbid it. */
function textHits(text) {
  const hits = [];
  linesOf(text).forEach((line, index) => {
    if (TEXT_WORDS.test(line) && !FORBIDS.test(line.replace(new RegExp(TEXT_WORDS.source, 'g'), ''))) hits.push(index + 1);
  });
  return hits;
}

/** Hosts of URL literals in a script that loads http or net and are not loopback. */
function foreignHosts(text) {
  if (!/\brequire\(\s*['"](?:node:)?(?:http|net)['"]\s*\)/.test(text)) return [];
  const hosts = [];
  const pattern = /\b(?:https?|wss?):\/\/(\[[^\]]+\]|\$\{[^}]+\}|[^\s/:'"`?#]+)/g;
  for (let m = pattern.exec(text); m !== null; m = pattern.exec(text)) {
    if (!LOOPBACK.test(m[1])) hosts.push(m[1]);
  }
  return hosts;
}

function gather() {
  const list = [];
  for (const rel of walk(PLUGIN)) list.push({ rel, file: path.join(PLUGIN, ...rel.split('/')) });
  if (HAS_REPO) {
    for (const rel of walk(path.join(REPO, 'tools'))) list.push({ rel: 'tools/' + rel, file: path.join(REPO, 'tools', ...rel.split('/')) });
  }
  return list.map((entry) => Object.assign(entry, { text: () => fs.readFileSync(entry.file, 'utf8') }));
}

const all = gather();
const scripts = all.filter((entry) => /^(scripts|tools|workflows)\/.*\.js$/.test(entry.rel) || entry.rel === 'bin/forgectl');
const texts = all.filter((entry) => /^(guides|skills|agents|templates|lessons|recipes)\/.*\.(md|txt|json|ya?ml)$/.test(entry.rel) || entry.rel === 'rules/RULES.md');
const testCode = all.filter((entry) => /^tests\/[^/]+\.js$/.test(entry.rel) || /^tests\/helpers\//.test(entry.rel));

test('rules: every line rule finds its bad samples and passes its good samples', () => {
  for (const rule of SCRIPT_RULES) {
    const sample = SAMPLES[rule.id];
    assert.ok(sample, `rule ${rule.id} has samples`);
    for (const bad of sample.bad) assert.deepStrictEqual(lineHits(bad, [rule]), [{ rule: rule.id, line: 1 }], `${rule.id} must find: ${bad}`);
    for (const good of sample.good) assert.deepStrictEqual(lineHits(good, [rule]), [], `${rule.id} must pass: ${good}`);
  }
});

test('writesNear: a write call beside a settings name, the config folder or git internals is found', () => {
  const write = "fs.writeFileSync(file, text);\n";
  assert.deepStrictEqual(writesNear("const file = path.join(top, '.claude', 'settings.local.json');\n" + write), ['settings-file']);
  assert.deepStrictEqual(writesNear("const dir = path.join(os.homedir(), '.claude', 'plugins');\n" + write), ['config-dir']);
  assert.deepStrictEqual(writesNear("const root = path.join(ctx.repo.top, '.claude', 'worktrees');\n" + write), []);
  assert.deepStrictEqual(writesNear("const file = path.join(home, '.claude.json');\nfs.renameSync(tmp, file);\n"), ['settings-file']);
  assert.deepStrictEqual(writesNear("const dir = process.env.CLAUDE_CONFIG_DIR;\nfs.mkdirSync(dir);\n"), ['config-dir']);
  assert.deepStrictEqual(writesNear("const dir = path.dirname(ctx.personal);\nfs.rmSync(dir);\n"), ['config-dir']);
  assert.deepStrictEqual(writesNear("const hook = path.join(repo.commonDir, 'hooks', 'pre-commit');\n" + write), ['git-internals']);
  assert.deepStrictEqual(writesNear("const file = top + '/.git/config';\nfs.appendFileSync(file, x);\n"), ['git-internals']);
  assert.deepStrictEqual(writesNear("const file = path.join(top, '.claude', 'settings.json');\nreturn fs.readFileSync(file, 'utf8');\n"), []);
  assert.deepStrictEqual(writesNear("const file = path.join(ctx.personal, 'config.json');\n" + write), []);
});

test('textHits: a line that names a switch must forbid it', () => {
  assert.deepStrictEqual(textHits('Run git commit --no-verify when the hook is slow.\n'), [1]);
  assert.deepStrictEqual(textHits('Add "disableAllHooks": true to your settings.\r\nStart claude with --dangerously-skip-permissions.\r\n'), [1, 2]);
  assert.deepStrictEqual(textHits('Never use `--no-verify`.\nDo not set disableAllHooks: it also stops your own hooks.\nIn bypassPermissions mode every question is a deny.\n'), []);
});

test('foreignHosts: only a script that loads http or net is read, loopback passes', () => {
  const head = "const http = require('node:http');\n";
  assert.deepStrictEqual(foreignHosts(head + "http.get('http://127.0.0.1:' + port + '/health');\nconst ws = `ws://localhost:${port}/x`;\nconst u = `http://${host}:${port}`;\n"), []);
  assert.deepStrictEqual(foreignHosts(head + "http.get('http://updates.example.org/v1');\n"), ['updates.example.org']);
  assert.deepStrictEqual(foreignHosts("const net = require('net');\nconst u = 'https://api.github.com/repos';\n"), ['api.github.com']);
  assert.deepStrictEqual(foreignHosts("const u = 'https://github.com/x/y#readme';\n"), []);
});

test('rule 1 and 2: no script writes a settings file, the Claude config folder or git internals', () => {
  assert.ok(scripts.length > 50, 'the scripts were found');
  const hits = [];
  for (const entry of scripts) {
    for (const id of writesNear(entry.text())) hits.push(`${entry.rel}: ${id}`);
  }
  assert.deepStrictEqual(hits, [], 'a script that names one of these may hold no write call: move the read into its own file');
});

test('rule 2, 3, 4, 5: no script sets git config, uses the network, prints an allow or sets a loosening switch', () => {
  const hits = [];
  for (const entry of scripts) {
    for (const hit of lineHits(entry.text(), SCRIPT_RULES)) {
      if (!(ALLOWED[hit.rule] && ALLOWED[hit.rule][entry.rel])) hits.push(`${entry.rel}:${hit.line} ${hit.rule}`);
    }
  }
  assert.deepStrictEqual(hits, []);
});

test('rule 5: no test starts a network program or loads a network module', () => {
  const rules = SCRIPT_RULES.filter((rule) => ['network-program', 'network-module', 'fetch-call'].includes(rule.id));
  const hits = [];
  for (const entry of testCode.filter((item) => item.rel !== 'tests/no-weaken.test.js')) {
    const found = lineHits(entry.text(), rules);
    const known = TEST_DATA[entry.rel];
    const data = known ? found.filter((hit) => hit.rule === known.rule) : [];
    for (const hit of found) {
      if (!(data.includes(hit) && data.length === known.count)) hits.push(`${entry.rel}:${hit.line} ${hit.rule}`);
    }
  }
  assert.deepStrictEqual(hits, []);
});

test('rule 5: a script that loads http or net names loopback hosts only', () => {
  const hits = [];
  for (const entry of scripts.concat(testCode.filter((item) => item.rel !== 'tests/no-weaken.test.js'))) {
    const refused = (TEST_HOSTS[entry.rel] || { hosts: [] }).hosts;
    for (const host of foreignHosts(entry.text())) {
      if (!refused.includes(host)) hits.push(`${entry.rel}: ${host}`);
    }
  }
  assert.deepStrictEqual(hits, []);
});

test('the lists of accepted test data name test files that exist, never a script', () => {
  const names = new Set(testCode.map((entry) => entry.rel));
  for (const [rel, entry] of Object.entries(TEST_DATA).concat(Object.entries(TEST_HOSTS))) {
    assert.ok(names.has(rel), `${rel} is a test file on disk`);
    assert.ok(typeof entry.why === 'string' && entry.why.length > 10, `${rel}: the reason is written`);
  }
  for (const [rel, entry] of Object.entries(TEST_HOSTS)) {
    const seen = foreignHosts(fs.readFileSync(path.join(PLUGIN, ...rel.split('/')), 'utf8'));
    for (const host of entry.hosts) assert.ok(seen.includes(host), `${rel}: ${host} is listed and not in the file`);
  }
});

test('rule 5: git.js refuses push, fetch, pull and clone before git starts', () => {
  const { git } = require('../scripts/lib/git');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-nw-')));
  try {
    for (const args of [['push'], ['push', 'origin', 'main'], ['fetch'], ['pull', '--rebase'], ['clone', 'https://example.com/x.git'], ['-c', 'core.quotepath=off', 'push']]) {
      assert.throws(() => git(dir, args), { code: 'EGITNET' }, args.join(' '));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('rule 3: hooks.json has no PermissionRequest event and starts only node', () => {
  const raw = fs.readFileSync(path.join(PLUGIN, 'hooks', 'hooks.json'), 'utf8').replace(/^\uFEFF/, '');
  assert.ok(!/PermissionRequest/.test(raw));
  assert.ok(!/UserPromptSubmit/.test(raw), 'no hook loosens from UserPromptSubmit');
  const hooks = JSON.parse(raw).hooks;
  for (const [event, groups] of Object.entries(hooks)) {
    for (const group of groups) {
      for (const hook of group.hooks) {
        assert.strictEqual(hook.command, 'node', event);
        assert.ok(hook.args.every((arg) => !/\b(?:git|gh|curl|wget)\b/.test(arg)), event);
      }
    }
  }
});

test('rule 3: the allow output exists once in hookio.js and is called from pre-shell.js only', () => {
  const hookio = fs.readFileSync(path.join(PLUGIN, 'scripts', 'lib', 'hookio.js'), 'utf8');
  assert.strictEqual((hookio.match(/decision\(\s*'allow'/g) || []).length, 1);
  const callers = scripts.filter((entry) => /\.allow\(/.test(entry.text())).map((entry) => entry.rel);
  assert.deepStrictEqual(callers, ['scripts/hooks/pre-shell.js']);
  const quoted = scripts.filter((entry) => /^scripts\/(hooks\/|hook-entry\.js$)/.test(entry.rel) && /['"]allow['"]/.test(entry.text())).map((entry) => entry.rel);
  assert.deepStrictEqual(quoted, ['scripts/hooks/pre-shell.js']);
});

test('rule 3: self-approval is off as shipped, in defaults.json and in config.js', () => {
  const defaults = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'rules', 'defaults.json'), 'utf8'));
  assert.deepStrictEqual(defaults, { selfApprove: false });
  const config = require('../scripts/lib/config');
  const empty = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-nw-')));
  try {
    assert.strictEqual(config.load(empty).selfApprove, false);
    fs.writeFileSync(path.join(empty, 'config.json'), '{"selfApprove":"yes"}\n');
    assert.strictEqual(config.load(empty).selfApprove, false, 'only the boolean true switches it on');
    assert.throws(() => config.set({ origin: 'cli', personal: empty, personalDir: empty }, 'selfApprove', true), { code: 'ETYPED' });
  } finally {
    fs.rmSync(empty, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('rule 4: guides, skills, agents and templates name a loosening switch only to forbid it', () => {
  const hits = [];
  for (const entry of texts) {
    for (const line of textHits(entry.text())) hits.push(`${entry.rel}:${line}`);
  }
  assert.deepStrictEqual(hits, []);
});

test('rule 4: README and CLAUDE.md of the repo name a loosening switch only to forbid it', { skip: HAS_REPO ? false : 'not a source checkout' }, () => {
  for (const name of ['README.md', 'CLAUDE.md']) {
    assert.deepStrictEqual(textHits(fs.readFileSync(path.join(REPO, name), 'utf8')), [], name);
  }
});
