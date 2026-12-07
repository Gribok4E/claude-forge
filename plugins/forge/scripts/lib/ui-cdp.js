'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SEND_TIMEOUT_MS = 15000;
const PROBE_TIMEOUT_MS = 3000;
const ARGS = ['--headless', '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check', '--hide-scrollbars',
  '--disable-extensions', '--disable-background-networking', '--disable-sync', '--mute-audio'];
const MAC_APPS = [
  ['Chrome', 'Google Chrome.app/Contents/MacOS/Google Chrome'],
  ['Chromium', 'Chromium.app/Contents/MacOS/Chromium'],
  ['Edge', 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
  ['Brave', 'Brave Browser.app/Contents/MacOS/Brave Browser'],
];
const LINUX_BINS = [['Chrome', 'google-chrome'], ['Chrome', 'google-chrome-stable'], ['Chromium', 'chromium'],
  ['Chromium', 'chromium-browser'], ['Edge', 'microsoft-edge'], ['Edge', 'microsoft-edge-stable'], ['Brave', 'brave-browser']];
const WIN_APPS = [['Chrome', ['Google', 'Chrome', 'Application', 'chrome.exe']], ['Edge', ['Microsoft', 'Edge', 'Application', 'msedge.exe']],
  ['Chromium', ['Chromium', 'Application', 'chrome.exe']], ['Brave', ['BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe']]];
const PLAYWRIGHT_TAILS = {
  darwin: [['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'], ['chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
    ['chrome-mac-x64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium']],
  linux: [['chrome-linux', 'chrome'], ['chrome-linux64', 'chrome']],
  win32: [['chrome-win', 'chrome.exe'], ['chrome-win64', 'chrome.exe']],
};

function fail(message, reason) {
  const err = new Error(message);
  err.code = 'EUIBROWSER';
  err.reason = reason || message;
  return err;
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch (err) {
    return false;
  }
}

function listDir(dir) {
  try {
    return fs.readdirSync(dir).sort();
  } catch (err) {
    return [];
  }
}

function homeOf(env) {
  return env.HOME || env.USERPROFILE || '';
}

function playwrightRoots(env, platform) {
  const home = homeOf(env);
  const roots = [];
  if (env.PLAYWRIGHT_BROWSERS_PATH && env.PLAYWRIGHT_BROWSERS_PATH !== '0') roots.push(env.PLAYWRIGHT_BROWSERS_PATH);
  if (platform === 'darwin' && home) roots.push(path.join(home, 'Library', 'Caches', 'ms-playwright'));
  if (platform === 'linux' && home) roots.push(path.join(env.XDG_CACHE_HOME || path.join(home, '.cache'), 'ms-playwright'));
  if (platform === 'win32' && env.LOCALAPPDATA) roots.push(path.join(env.LOCALAPPDATA, 'ms-playwright'));
  return roots;
}

function playwrightCandidates(env, platform) {
  const found = [];
  for (const root of playwrightRoots(env, platform)) {
    for (const name of listDir(root).filter((entry) => /^chromium-\d+$/.test(entry)).reverse()) {
      for (const tail of PLAYWRIGHT_TAILS[platform] || []) found.push({ name: 'Chromium (Playwright)', path: path.join(root, name, ...tail) });
    }
  }
  return found;
}

function systemCandidates(env, platform) {
  const home = homeOf(env);
  if (platform === 'darwin') {
    const roots = ['/Applications'].concat(home ? [path.join(home, 'Applications')] : []);
    return roots.flatMap((root) => MAC_APPS.map(([name, rel]) => ({ name, path: path.join(root, ...rel.split('/')) })));
  }
  if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean);
    return roots.flatMap((root) => WIN_APPS.map(([name, parts]) => ({ name, path: path.join(root, ...parts) })));
  }
  const dirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  return LINUX_BINS.flatMap(([name, bin]) => dirs.map((dir) => ({ name, path: path.join(dir, bin) })));
}

/** Chrome-family browsers on this machine, best first: [{ name, path }]. Reads only env and the file system. FORGE_UI_BROWSER=none gives none. */
function findBrowsers(env, options) {
  const vars = env || process.env;
  const opts = Object.assign({ platform: process.platform, exists: isFile }, options);
  if (vars.FORGE_UI_BROWSER === 'none') return [];
  const named = ['FORGE_UI_BROWSER', 'CHROME_PATH', 'PUPPETEER_EXECUTABLE_PATH']
    .filter((key) => vars[key]).map((key) => ({ name: 'Browser (' + key + ')', path: vars[key] }));
  const all = named.concat(systemCandidates(vars, opts.platform), playwrightCandidates(vars, opts.platform));
  const seen = new Set();
  return all.filter((entry) => {
    if (seen.has(entry.path) || !opts.exists(entry.path)) return false;
    seen.add(entry.path);
    return true;
  });
}

function spawnBrowser(browserPath, profileDir, extraArgs) {
  const args = ARGS.concat(extraArgs || [], ['--user-data-dir=' + profileDir, 'about:blank']);
  const viaNode = /\.[cm]?js$/i.test(browserPath);
  return spawn(viaNode ? process.execPath : browserPath, viaNode ? [browserPath].concat(args) : args,
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true });
}

/**
 * Start a browser with the pipe transport: { send, waitFor, on, close, pid, profileDir }.
 * Throws EUIBROWSER. A path that ends in .js runs under Node (a stand-in browser for tests).
 */
async function launch(browserPath, options) {
  const opts = Object.assign({ profileDir: null, timeoutMs: SEND_TIMEOUT_MS, args: [] }, options);
  if (!(opts.timeoutMs > 0)) opts.timeoutMs = SEND_TIMEOUT_MS;
  if (!browserPath || !isFile(browserPath)) throw fail('no browser at this path: ' + browserPath, 'browser file not found');
  const ownProfile = !opts.profileDir;
  const profileDir = opts.profileDir || fs.mkdtempSync(path.join(os.tmpdir(), 'forge-ui-profile-'));
  let child;
  try {
    child = spawnBrowser(browserPath, profileDir, opts.args);
  } catch (err) {
    throw fail('the browser did not start: ' + err.message, 'start failed');
  }
  const pending = new Map();
  const waiters = [];
  const listeners = [];
  let buffer = Buffer.alloc(0);
  let nextId = 0;
  let dead = null;

  function die(reason) {
    if (dead) return;
    dead = reason;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(fail('the browser stopped: ' + reason, reason));
    }
    pending.clear();
    for (const waiter of waiters.splice(0)) waiter.reject(fail('the browser stopped: ' + reason, reason));
  }

  function onMessage(message) {
    if (message.id !== undefined && pending.has(message.id)) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(fail(`${entry.method}: ${message.error.message}`, 'protocol error'));
      else entry.resolve(message.result || {});
      return;
    }
    if (!message.method) return;
    for (const listener of listeners) listener(message);
    const index = waiters.findIndex((waiter) => waiter.method === message.method && (!waiter.sessionId || waiter.sessionId === message.sessionId));
    if (index !== -1) waiters.splice(index, 1)[0].resolve(message.params || {});
  }

  child.on('error', (err) => die(err.code === 'ENOENT' ? 'browser file not found' : 'start failed: ' + err.message));
  child.on('exit', (code) => die('exit code ' + code));
  child.stdio[3].on('error', () => die('pipe closed'));
  child.stdio[4].on('error', () => die('pipe closed'));
  child.stdio[4].on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (let end = buffer.indexOf(0); end !== -1; end = buffer.indexOf(0)) {
      const text = buffer.subarray(0, end).toString('utf8');
      buffer = buffer.subarray(end + 1);
      try {
        onMessage(JSON.parse(text));
      } catch (err) {
        die('bad protocol message');
      }
    }
  });

  function send(method, params, sessionId) {
    if (dead) return Promise.reject(fail('the browser stopped: ' + dead, dead));
    const id = ++nextId;
    const message = { id, method, params: params || {} };
    if (sessionId) message.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(fail(`no answer to ${method} in ${opts.timeoutMs} ms`, 'timeout'));
      }, opts.timeoutMs);
      pending.set(id, { resolve, reject, timer, method });
      child.stdio[3].write(JSON.stringify(message) + '\0');
    });
  }

  function waitFor(method, ms, sessionId) {
    return new Promise((resolve, reject) => {
      const waiter = { method, sessionId };
      const timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index !== -1) waiters.splice(index, 1);
        reject(fail(`no ${method} in ${ms || 10000} ms`, 'timeout'));
      }, ms || 10000);
      waiter.resolve = (params) => { clearTimeout(timer); resolve(params); };
      waiter.reject = (err) => { clearTimeout(timer); reject(err); };
      waiters.push(waiter);
    });
  }

  async function close(how) {
    const force = Boolean(how && how.force);
    const gone = new Promise((resolve) => (child.exitCode !== null || dead ? resolve() : child.once('exit', resolve)));
    if (!dead && !force) send('Browser.close').catch(() => {});
    let timer = null;
    await Promise.race([gone, new Promise((resolve) => { timer = setTimeout(resolve, force ? 0 : 2000); })]);
    clearTimeout(timer);
    if (child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch (err) { /* already gone */ }
    }
    die('closed');
    if (ownProfile) fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 3 });
  }

  return { send, waitFor, on: (listener) => listeners.push(listener), close, pid: child.pid, profileDir };
}

function versionOf(product) {
  const match = /^([^/]+)\/(\d+)/.exec(String(product || ''));
  if (!match) return { name: null, version: null };
  return { name: match[1].replace(/^Headless/, ''), version: match[2] };
}

/** Open one address in a new page of a launched browser. Throws when no load event comes within `ms`. */
async function reach(cdp, url, ms) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Page.enable', {}, sessionId);
  const loaded = cdp.waitFor('Page.loadEventFired', ms, sessionId);
  loaded.catch(() => {});
  const answer = await cdp.send('Page.navigate', { url }, sessionId);
  if (answer.errorText) throw fail(`cannot open ${url}: ${answer.errorText}`, answer.errorText);
  await loaded;
}

/**
 * A real start of one browser within 3 seconds: { ok, name, version, product, reason }. Never throws.
 * @remarks With the option `url` the browser also opens that address: the answer gets `reach` (true or false) and `reachReason`. `ok` tells only that the browser starts. The page gets `reachMs` to load (default: `timeoutMs`).
 */
async function probeBrowser(browserPath, options) {
  const opts = Object.assign({ timeoutMs: PROBE_TIMEOUT_MS }, options);
  if (!(opts.timeoutMs > 0)) opts.timeoutMs = PROBE_TIMEOUT_MS;
  let cdp = null;
  let force = false;
  try {
    cdp = await launch(browserPath, { timeoutMs: opts.timeoutMs, profileDir: opts.profileDir });
    const info = await cdp.send('Browser.getVersion');
    const { name, version } = versionOf(info.product);
    if (!version) return { ok: false, name: null, version: null, product: info.product || null, reason: 'the browser gave no version' };
    const out = { ok: true, name, version, product: info.product, reason: '' };
    if (opts.url) {
      try {
        await reach(cdp, String(opts.url), opts.reachMs > 0 ? opts.reachMs : opts.timeoutMs);
        Object.assign(out, { reach: true, reachReason: '' });
      } catch (err) {
        force = true;
        Object.assign(out, { reach: false, reachReason: 'the browser cannot open ' + opts.url + ' (' + (err.reason || String(err.message)) + ')' });
      }
    }
    return out;
  } catch (err) {
    force = true;
    return { ok: false, name: null, version: null, product: null, reason: err.reason || String(err.message) };
  } finally {
    if (cdp) await cdp.close({ force }).catch(() => {});
  }
}

module.exports = { findBrowsers, launch, probeBrowser, versionOf, ARGS, PROBE_TIMEOUT_MS };
