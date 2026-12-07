'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cdp = require('../scripts/lib/ui-cdp');
const { fakeBrowser, realBrowsers } = require('./helpers/ui-browser');

function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge ui cdp-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('ui-cdp: find reads env, system paths and the Playwright cache, in this order', () => {
  const home = path.join('/h', 'me');
  const play = path.join(home, 'Library', 'Caches', 'ms-playwright');
  const files = new Set([
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    path.join(home, 'Applications', 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'),
    '/custom/chrome',
  ]);
  const found = cdp.findBrowsers({ HOME: home, FORGE_UI_BROWSER: '/custom/chrome', CHROME_PATH: '/missing' },
    { platform: 'darwin', exists: (file) => files.has(file) });
  assert.deepStrictEqual(found.map((entry) => entry.path), ['/custom/chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    path.join(home, 'Applications', 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge')]);
  assert.strictEqual(found[1].name, 'Chrome');
  assert.strictEqual(found[2].name, 'Edge');
  assert.ok(!found.some((entry) => entry.path.startsWith(play)));
});

test('ui-cdp: find on linux walks PATH, on windows the program folders; none gives an empty list', () => {
  const linux = cdp.findBrowsers({ PATH: ['/usr/bin', '/opt/x'].join(path.delimiter) },
    { platform: 'linux', exists: (file) => file === path.join('/opt/x', 'chromium') });
  assert.deepStrictEqual(linux, [{ name: 'Chromium', path: path.join('/opt/x', 'chromium') }]);
  const edge = path.join('C:\\PF', 'Microsoft', 'Edge', 'Application', 'msedge.exe');
  const win = cdp.findBrowsers({ PROGRAMFILES: 'C:\\PF' }, { platform: 'win32', exists: (file) => file === edge });
  assert.deepStrictEqual(win, [{ name: 'Edge', path: edge }]);
  assert.deepStrictEqual(cdp.findBrowsers({}, { platform: 'linux', exists: () => false }), []);
});

test('ui-cdp: find sees a Playwright browser in the cache folder of a temp home', (t) => {
  const home = tempDir(t);
  const tail = { darwin: ['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'], win32: ['chrome-win', 'chrome.exe'] }[process.platform] || ['chrome-linux', 'chrome'];
  const env = { HOME: home, USERPROFILE: home, LOCALAPPDATA: home, PATH: '' };
  const root = process.platform === 'darwin' ? path.join(home, 'Library', 'Caches', 'ms-playwright')
    : process.platform === 'win32' ? path.join(home, 'ms-playwright') : path.join(home, '.cache', 'ms-playwright');
  const file = path.join(root, 'chromium-1200', ...tail);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  const found = cdp.findBrowsers(env).filter((entry) => entry.path.startsWith(home));
  assert.deepStrictEqual(found, [{ name: 'Chromium (Playwright)', path: file }]);
});

test('ui-cdp: launch over the pipe sends, waits for an event and closes', async (t) => {
  const dir = tempDir(t);
  const browser = fakeBrowser(dir, { evaluate: [{ match: '1+1', value: 2 }] });
  const profileDir = path.join(dir, 'profile dir');
  fs.mkdirSync(profileDir);
  const session = await cdp.launch(browser, { profileDir });
  const seen = [];
  session.on((message) => seen.push(message.method));
  assert.strictEqual((await session.send('Browser.getVersion')).product, 'HeadlessChrome/158.0.0.0');
  const loaded = session.waitFor('Page.loadEventFired', 2000, 'S1');
  await session.send('Page.navigate', { url: 'file:///x.html' }, 'S1');
  await loaded;
  assert.deepStrictEqual(seen, ['Page.loadEventFired']);
  assert.strictEqual((await session.send('Runtime.evaluate', { expression: '1+1' }, 'S1')).result.value, 2);
  await session.close();
  assert.ok(fs.existsSync(profileDir), 'a profile folder of the caller stays');
  await assert.rejects(session.send('Browser.getVersion'), { code: 'EUIBROWSER' });
});

test('ui-cdp: no browser at the path throws EUIBROWSER', async (t) => {
  const dir = tempDir(t);
  await assert.rejects(cdp.launch(path.join(dir, 'none')), { code: 'EUIBROWSER' });
  await assert.rejects(cdp.launch(''), { code: 'EUIBROWSER' });
});

test('ui-cdp: a browser that exits or never answers fails with EUIBROWSER and a reason', async (t) => {
  const dir = tempDir(t);
  const dead = await cdp.launch(fakeBrowser(dir, { exit: 3 }, 'dead.js'));
  await assert.rejects(dead.send('Browser.getVersion'), (err) => err.code === 'EUIBROWSER' && /exit code 3|pipe closed/.test(err.reason));
  await dead.close();
  assert.ok(!fs.existsSync(dead.profileDir), 'an own profile folder is removed');
  const slow = await cdp.launch(fakeBrowser(dir, { hang: true }, 'hang.js'), { timeoutMs: 150 });
  await assert.rejects(slow.send('Browser.getVersion'), (err) => err.code === 'EUIBROWSER' && err.reason === 'timeout');
  await assert.rejects(slow.waitFor('Page.loadEventFired', 50), { code: 'EUIBROWSER' });
  await slow.close();
});

test('ui-cdp: probeBrowser reports name and version, or a reason, and never throws', async (t) => {
  const dir = tempDir(t);
  const ok = await cdp.probeBrowser(fakeBrowser(dir, { product: 'HeadlessChrome/158.0.7000.1' }, 'ok.js'));
  assert.deepStrictEqual({ ok: ok.ok, name: ok.name, version: ok.version, reason: ok.reason }, { ok: true, name: 'Chrome', version: '158', reason: '' });
  const hang = await cdp.probeBrowser(fakeBrowser(dir, { hang: true }, 'hang.js'), { timeoutMs: 200 });
  assert.deepStrictEqual({ ok: hang.ok, reason: hang.reason }, { ok: false, reason: 'timeout' });
  const browser = fakeBrowser(dir, { noLoad: ['127.0.0.1:9'] }, 'reach.js');
  const reached = await cdp.probeBrowser(browser, { url: 'http://127.0.0.1:8/_cells/SC-001' });
  assert.deepStrictEqual([reached.ok, reached.reach, reached.reachReason], [true, true, '']);
  const blocked = await cdp.probeBrowser(browser, { url: 'http://127.0.0.1:9/_cells/SC-001', reachMs: 200 });
  assert.deepStrictEqual([blocked.ok, blocked.reach], [true, false], 'the browser starts, the address gives no page');
  assert.match(blocked.reachReason, /^the browser cannot open http:\/\/127\.0\.0\.1:9\/_cells\/SC-001 \(timeout\)$/);
  assert.strictEqual(ok.reach, undefined, 'no address asked, no reach answer');
  const none = await cdp.probeBrowser(path.join(dir, 'none'));
  assert.deepStrictEqual({ ok: none.ok, reason: none.reason }, { ok: false, reason: 'browser file not found' });
  assert.deepStrictEqual(cdp.versionOf('Edg/131.0.1'), { name: 'Edg', version: '131' });
});

test('ui-cdp: a real browser answers over the pipe', async (t) => {
  const home = tempDir(t);
  const found = realBrowsers();
  if (found.length === 0) return t.skip('no Chrome-family browser on this machine');
  const profileDir = path.join(home, 'profile');
  fs.mkdirSync(profileDir);
  const result = await cdp.probeBrowser(found[0].path, { profileDir, timeoutMs: 8000 });
  if (!result.ok) return t.skip('the browser did not start here: ' + result.reason);
  assert.match(result.version, /^\d+$/);
  return undefined;
});
