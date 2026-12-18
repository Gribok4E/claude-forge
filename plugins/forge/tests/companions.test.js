'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, ctxFor, envFor, touchAlive, isolateGit, SESSION } = require('./helpers/store');
const store = require('../scripts/lib/store');
const catalogue = require('../scripts/lib/catalogue');
const companions = require('../scripts/lib/companions');
const doctorCheck = require('../scripts/doctor/companions');

isolateGit();

const REAL = path.join(__dirname, '..');
const cat = catalogue.load(REAL);
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge companions test ')));
const repos = [];
test.after(() => {
  for (const repo of repos) repo.cleanup();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const SESSION_KEYS = ['frontend-design', 'atlassian', 'playwright-mcp', 'browser-pane', 'rider'];
const SCRIPT_KEYS = ['own-agents', 'review-skills', 'playwright', 'postman'];

function newRepo(files) {
  const repo = makeRepo({ files: files || { 'src/a.js': 'let a = 1;\n' } });
  repos.push(repo);
  return repo;
}

function binDir(name, programs) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const program of programs) {
    const file = path.join(dir, process.platform === 'win32' ? program + '.cmd' : program);
    fs.writeFileSync(file, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n');
    if (process.platform !== 'win32') fs.chmodSync(file, 0o755);
  }
  return dir;
}

const WITH_POSTMAN = binDir('bin with postman', ['postman']);
const EMPTY_BIN = binDir('bin empty', []);

function ctxOf(repo, extra, options) {
  return ctxFor(repo, Object.assign({ env: envFor(repo, Object.assign({ PATH: EMPTY_BIN }, extra)) }, options));
}

function childEnv(repo, extra) {
  const env = {};
  for (const key of Object.keys(process.env)) {
    if (!/^(GIT_|CLAUDE_|FORGE_)/i.test(key)) env[key] = process.env[key];
  }
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(tmp, { recursive: true });
  return Object.assign(env, {
    HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp, FORGE_HOME: envFor(repo).FORGE_HOME,
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CLAUDE_CODE_SESSION_ID: SESSION,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  }, extra);
}

function forgectl(repo, args, extra) {
  const result = spawnSync(process.execPath, [path.join(REAL, 'scripts', 'cli.js'), ...args], {
    cwd: repo.top, env: childEnv(repo, extra), encoding: 'utf8', windowsHide: true, timeout: 60000,
  });
  return { code: result.status, out: result.stdout, err: result.stderr, lines: result.stdout.split('\n').slice(0, -1) };
}

function stateOf(lines) {
  const out = {};
  for (const line of lines.filter((item) => item.includes(' | '))) out[line.split(' | ')[0]] = line.split(' | ')[1];
  return out;
}

test('companions: the catalogue splits the keys into session keys and script keys', () => {
  assert.deepStrictEqual(companions.sessionKeys(cat), SESSION_KEYS);
  assert.deepStrictEqual(companions.scriptKeys(cat), SCRIPT_KEYS);
});

test('companions: detect finds postman only when the program is on PATH', () => {
  const repo = newRepo();
  assert.strictEqual(companions.detect(ctxOf(repo, { PATH: WITH_POSTMAN })).postman, 'yes');
  assert.strictEqual(companions.detect(ctxOf(repo, { PATH: [EMPTY_BIN, WITH_POSTMAN].join(path.delimiter) })).postman, 'yes');
  assert.strictEqual(companions.detect(ctxOf(repo, { PATH: EMPTY_BIN })).postman, 'no');
  assert.strictEqual(companions.detect(ctxOf(repo, { PATH: '' })).postman, 'no');
  const folder = path.join(root, 'bin with a folder');
  fs.mkdirSync(path.join(folder, 'postman'), { recursive: true });
  assert.strictEqual(companions.detect(ctxOf(repo, { PATH: folder })).postman, 'no', 'a folder named postman is not the program');
  assert.strictEqual(companions.onPath('postman', { PATH: 'relative/bin' }), false, 'a relative PATH entry is skipped');
});

test('companions: detect finds playwright from a package.json of the repo', () => {
  const none = newRepo({ 'package.json': '{"devDependencies":{"jest":"^29"}}\n' });
  assert.strictEqual(companions.detect(ctxOf(none)).playwright, 'no');
  const top = newRepo({ 'package.json': '{"devDependencies":{"@playwright/test":"^1.50.0"}}\n' });
  assert.strictEqual(companions.detect(ctxOf(top)).playwright, 'yes');
  const nested = newRepo({ 'src/web app/package.json': '{"dependencies":{"@playwright/test":"1.50.0"}}\r\n', 'package.json': '{ broken' });
  assert.strictEqual(companions.detect(ctxOf(nested)).playwright, 'yes');
  const vendored = newRepo({ 'a.txt': 'a\n' });
  vendored.write('node_modules/x/package.json', '{"dependencies":{"@playwright/test":"1.50.0"}}');
  vendored.write('docs/package.json', '{"name":"@playwright/test","scripts":{"e2e":"@playwright/test"}}');
  vendored.write('a/b/c/d/package.json', '{"dependencies":{"@playwright/test":"1.50.0"}}');
  assert.strictEqual(companions.detect(ctxOf(vendored)).playwright, 'no', 'node_modules, other keys and deep folders do not count');
  assert.strictEqual(companions.detect(ctxFor(newRepo(), { cwd: os.tmpdir(), env: envFor(vendored, { PATH: EMPTY_BIN }) })).playwright, 'no');
});

test('companions: review-skills is always yes and own-agents follows the role map', () => {
  const repo = newRepo();
  const plain = companions.detect(ctxOf(repo));
  assert.deepStrictEqual(Object.keys(plain).sort(), ['own-agents', 'playwright', 'postman', 'review-skills']);
  assert.strictEqual(plain['review-skills'], 'yes');
  assert.strictEqual(plain['own-agents'], 'no');
  fs.mkdirSync(envFor(repo).FORGE_HOME, { recursive: true });
  fs.writeFileSync(path.join(envFor(repo).FORGE_HOME, 'config.json'), '{"v":1,"roles":{"reviewer":"my-reviewer"}}\n');
  assert.strictEqual(companions.detect(ctxOf(repo))['own-agents'], 'yes');
});

test('companions: a session tool is unknown until it is recorded; a record merges with the earlier one', () => {
  const repo = newRepo();
  const ctx = armFixture(repo, { ctx: { env: envFor(repo, { PATH: EMPTY_BIN }) } });
  const before = companions.current(ctx, cat);
  for (const key of SESSION_KEYS) assert.strictEqual(before[key], 'unknown');
  for (const key of SCRIPT_KEYS) assert.match(before[key], /^(yes|no)$/);
  assert.deepStrictEqual(companions.record(ctx, { atlassian: 'yes', rider: 'no' }), { atlassian: 'yes', rider: 'no' });
  assert.deepStrictEqual(companions.record(ctx, { rider: 'yes', 'browser-pane': 'no', bogus: 'maybe' }), { atlassian: 'yes', rider: 'yes', 'browser-pane': 'no' });
  const after = companions.current(ctx, cat);
  assert.strictEqual(after.atlassian, 'yes');
  assert.strictEqual(after.rider, 'yes');
  assert.strictEqual(after['browser-pane'], 'no');
  assert.strictEqual(companions.has(ctx, 'atlassian', cat), true);
  assert.strictEqual(companions.has(ctx, 'browser-pane'), false);
  assert.strictEqual(companions.has(ctx, 'frontend-design'), false, 'unknown is not yes');
  assert.strictEqual(companions.has(ctx, 'review-skills'), true, 'a script key');
  assert.strictEqual(companions.has(ctx, 'nosuch'), false);
  assert.strictEqual(after['frontend-design'], 'unknown');
  ctx.reload();
  const events = store.events(ctx, { type: 'companions.recorded' });
  assert.strictEqual(events.length, 2);
  assert.deepStrictEqual(events[1].data, { seen: { atlassian: 'yes', rider: 'yes', 'browser-pane': 'no' } });
  const other = ctxOf(repo, { CLAUDE_CODE_SESSION_ID: 'another-session-0002' });
  assert.strictEqual(companions.current(other, cat).atlassian, 'unknown', 'another session starts with unknown');
});

test('companions: the ledger event alone gives the state back when the cache file is lost', () => {
  const repo = newRepo();
  const ctx = armFixture(repo, { ctx: { env: envFor(repo, { PATH: EMPTY_BIN }) } });
  companions.record(ctx, { atlassian: 'no' });
  fs.rmSync(path.join(ctx.personal, 'cache', 'companions.json'));
  ctx.reload();
  assert.strictEqual(companions.current(ctx, cat).atlassian, 'no');
});

test('companions: without a feature the record lives in the personal cache and keeps only 20 sessions', () => {
  const repo = newRepo();
  const ctx = ctxOf(repo);
  assert.strictEqual(ctx.feature, null);
  companions.record(ctx, { 'playwright-mcp': 'yes' });
  assert.strictEqual(companions.current(ctxOf(repo), cat)['playwright-mcp'], 'yes');
  for (let i = 0; i < 25; i += 1) {
    const day = String(i + 1).padStart(2, '0');
    companions.record(ctxOf(repo, { CLAUDE_CODE_SESSION_ID: 'session-' + i }, { now: new Date(`2030-01-${day}T00:00:00Z`) }), { rider: 'yes' });
  }
  const stored = JSON.parse(fs.readFileSync(path.join(ctx.personal, 'cache', 'companions.json'), 'utf8'));
  assert.strictEqual(Object.keys(stored.sessions).length, 20);
  assert.ok(stored.sessions['session-24'] && !stored.sessions['session-0'], 'the newest sessions are kept');
  assert.ok(!JSON.stringify(stored).includes(repo.top), 'no path in the cache file');
});

test('companions: rows print key, state, use and fallback, at most 12 lines', () => {
  const lines = companions.rows(cat, { postman: 'yes', atlassian: 'no' });
  assert.ok(lines.length > 0 && lines.length <= 12);
  assert.strictEqual(lines.length, cat.companions.length);
  for (const line of lines) assert.strictEqual(line.split(' | ').length, 4, line);
  assert.ok(lines.includes('postman | yes | runs a collection that the repo already has, as a verify command | .http files and curl lines in the test guide'));
  assert.ok(lines.some((line) => line.startsWith('atlassian | no | ')));
  assert.ok(lines.some((line) => line.startsWith('rider | unknown | ')));
  const many = { companions: Array.from({ length: 30 }, (unused, i) => ({ key: 'k' + i, detect: 'session', use: 'u', fallback: 'f' })) };
  assert.strictEqual(companions.rows(many, {}).length, 12);
});

test('companions: parsePairs refuses an unknown key, a script key and a bad value', () => {
  assert.deepStrictEqual(companions.parsePairs(cat, ['atlassian=yes', 'rider=no']), { atlassian: 'yes', rider: 'no' });
  assert.throws(() => companions.parsePairs(cat, ['nosuch=yes']), (err) => err.code === 'EKEY' && err.message === `Unknown tool "nosuch". Keys: ${SESSION_KEYS.join(', ')}`);
  assert.throws(() => companions.parsePairs(cat, ['postman=yes']), (err) => err.code === 'EKEY' && /Forge finds "postman" itself/.test(err.message));
  for (const word of ['atlassian', 'atlassian=', 'atlassian=maybe', 'atlassian=YES', 'atlassian=yes=no']) {
    assert.throws(() => companions.parsePairs(cat, [word]), (err) => err.code === 'EVALUE', word);
  }
});

test('companions: the doctor check prints one ok line and never fails', () => {
  assert.strictEqual(doctorCheck.name, 'companions');
  assert.deepStrictEqual(doctorCheck.judge({ postman: 'yes', playwright: 'no' }), {
    status: 'ok', line: 'tools: postman yes, playwright no; session tools: run forgectl companions', fix: '',
  });
  const repo = newRepo({ 'package.json': '{"devDependencies":{"@playwright/test":"^1.50.0"}}\n' });
  const result = doctorCheck.run(ctxOf(repo, { PATH: EMPTY_BIN }));
  assert.strictEqual(result.status, 'ok');
  assert.strictEqual(result.line, 'tools: postman no, playwright yes; session tools: run forgectl companions');
});

test('companions: the CLI prints the table in a repo that is not armed', () => {
  const repo = newRepo();
  const result = forgectl(repo, ['companions'], { PATH: WITH_POSTMAN });
  assert.strictEqual(result.code, 0, result.err);
  assert.ok(result.lines.length <= 12);
  const state = stateOf(result.lines);
  assert.deepStrictEqual(Object.keys(state).sort(), SESSION_KEYS.concat(SCRIPT_KEYS).sort());
  assert.strictEqual(state.postman, 'yes');
  assert.strictEqual(state['review-skills'], 'yes');
  assert.strictEqual(state.atlassian, 'unknown');
  assert.match(result.lines[result.lines.length - 1], /^Not recorded in this session: .*forgectl companions set <key>=<yes\|no>$/);
});

test('companions: set records the session tools and appends one event', () => {
  const repo = newRepo();
  const ctx = armFixture(repo);
  const before = store.events(ctx).length;
  const set = forgectl(repo, ['companions', 'set', 'atlassian=yes', 'browser-pane=no', 'rider=no', 'playwright-mcp=no', 'frontend-design=yes'], { PATH: EMPTY_BIN });
  assert.strictEqual(set.code, 0, set.err);
  assert.strictEqual(set.lines.length, cat.companions.length, 'all recorded: no hint line');
  const state = stateOf(set.lines);
  assert.strictEqual(state.atlassian, 'yes');
  assert.strictEqual(state['browser-pane'], 'no');
  assert.strictEqual(state.postman, 'no');
  ctx.reload();
  const events = store.events(ctx);
  assert.strictEqual(events.length, before + 1, 'one event, no extra cmd.run');
  assert.strictEqual(events[events.length - 1].type, 'companions.recorded');
  assert.deepStrictEqual(events[events.length - 1].data.seen, {
    atlassian: 'yes', 'browser-pane': 'no', rider: 'no', 'playwright-mcp': 'no', 'frontend-design': 'yes',
  });
  touchAlive(repo);
  assert.strictEqual(stateOf(forgectl(repo, ['companions'], { PATH: EMPTY_BIN }).lines)['frontend-design'], 'yes', 'a later call of the session sees it');
});

test('companions: usage errors are exit 2 and record nothing', () => {
  const repo = newRepo();
  const cases = [
    [['set', 'nosuch=yes'], /^forgectl companions: Unknown tool "nosuch"\. Keys: frontend-design, atlassian, playwright-mcp, browser-pane, rider\n$/],
    [['set', 'postman=yes'], /Forge finds "postman" itself/],
    [['set', 'atlassian=maybe'], /The value of "atlassian" must be yes or no\./],
    [['set', 'atlassian=yes', 'nosuch=no'], /Unknown tool "nosuch"/],
    [['set'], /usage: forgectl companions/],
    [['list'], /usage: forgectl companions/],
  ];
  for (const [args, pattern] of cases) {
    const result = forgectl(repo, ['companions', ...args], { PATH: EMPTY_BIN });
    assert.strictEqual(result.code, 2, args.join(' '));
    assert.match(result.err, pattern);
    assert.strictEqual(result.out, '');
  }
  assert.ok(!fs.existsSync(path.join(envFor(repo).FORGE_HOME, 'cache', 'companions.json')), 'a refused set writes nothing');
});
