'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const SCRIPT = `'use strict';
const fs = require('node:fs');
const rules = JSON.parse(fs.readFileSync(__filename + '.json', 'utf8'));
if (rules.exit !== undefined) process.exit(rules.exit);
const net = require('node:net');
const input = new net.Socket({ fd: 3, readable: true, writable: false });
const output = new net.Socket({ fd: 4, readable: false, writable: true });
let buffer = Buffer.alloc(0);
let url = 'about:blank';
const out = (message) => output.write(JSON.stringify(message) + '\\0');
const event = (method, params, sessionId) => out({ method, params: params || {}, sessionId });
function go(next, sessionId) {
  url = next;
  for (const entry of rules.console || []) {
    if (url.includes(entry.url)) event('Runtime.consoleAPICalled', { type: 'error', args: [{ value: entry.text }] }, sessionId);
  }
  if ((rules.noLoad || []).some((part) => url.includes(part))) return;
  event('Page.loadEventFired', { timestamp: 1 }, sessionId);
}
function answer(message) {
  const { method, params, sessionId } = message;
  if (method === 'Browser.getVersion') return { product: rules.product || 'HeadlessChrome/158.0.0.0' };
  if (method === 'Target.createTarget') return { targetId: 'T1' };
  if (method === 'Target.attachToTarget') return { sessionId: 'S1' };
  if (method === 'Page.captureScreenshot') return { data: rules.png || '${PNG_1X1}' };
  if (method === 'Page.navigate') { setImmediate(() => go(params.url, sessionId)); return { frameId: 'F1' }; }
  if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
    const click = (rules.clicks || []).find((entry) => url.includes(entry.url));
    if (click) setImmediate(() => go(click.to, sessionId));
    return {};
  }
  if (method === 'Runtime.evaluate') {
    const rule = (rules.evaluate || []).find((entry) => params.expression.includes(entry.match) && (!entry.url || url.includes(entry.url)));
    const value = rule ? rule.value : null;
    return { result: { value: rule && rule.json ? JSON.stringify(value) : value } };
  }
  return {};
}
input.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (let end = buffer.indexOf(0); end !== -1; end = buffer.indexOf(0)) {
    const message = JSON.parse(buffer.subarray(0, end).toString('utf8'));
    buffer = buffer.subarray(end + 1);
    if (rules.hang) continue;
    if ((rules.errors || {})[message.method]) { out({ id: message.id, error: { code: -32000, message: rules.errors[message.method] } }); continue; }
    out({ id: message.id, result: answer(message) });
    if (message.method === 'Browser.close') setTimeout(() => process.exit(0), 10);
  }
});
input.on('end', () => process.exit(0));
`;

/**
 * Write a stand-in browser (a Node script that speaks the pipe protocol) and return its path.
 * rules: { product, exit, hang, png, noLoad: [url part], console: [{ url, text }], clicks: [{ url, to }], evaluate: [{ match, url, value, json }], errors: { method: message } }.
 */
function fakeBrowser(dir, rules, name) {
  const file = path.join(dir, name || 'fake-browser.js');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, SCRIPT);
  fs.writeFileSync(file + '.json', JSON.stringify(rules || {}));
  return file;
}

/** Real Chrome-family browsers of this machine, found without reading the home folder of the user. */
function realBrowsers() {
  const none = path.join(os.tmpdir(), 'forge-no-home');
  return require('../../scripts/lib/ui-cdp').findBrowsers(Object.assign({}, process.env, { HOME: none, USERPROFILE: none, LOCALAPPDATA: process.env.LOCALAPPDATA || none, XDG_CACHE_HOME: none, PLAYWRIGHT_BROWSERS_PATH: '' }));
}

module.exports = { fakeBrowser, realBrowsers, PNG_1X1 };
