'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const browserCheck = require('../scripts/doctor/ui-browser');
const portCheck = require('../scripts/doctor/ui-port');
const cache = require('../scripts/lib/cache');
const { fakeBrowser } = require('./helpers/ui-browser');

function fakeCtx(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge doctor ui-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const personal = path.join(dir, 'forge-home');
  return { dir, ctx: { env: { FORGE_UI_BROWSER: 'none' }, personal, personalDir: personal, now: () => new Date('2026-12-07T10:00:00Z') } };
}

test('doctor-ui: both checks have the shape the doctor loads', () => {
  for (const mod of [browserCheck, portCheck]) {
    assert.strictEqual(typeof mod.run, 'function');
    assert.match(mod.name, /^ui-(browser|port)$/);
  }
});

test('doctor-ui: browser found and probed: ok line with version, capability saved', async (t) => {
  const { dir, ctx } = fakeCtx(t);
  const file = fakeBrowser(dir, { product: 'HeadlessChrome/158.0.1.2' });
  const axeFile = path.join(dir, 'axe.min.js');
  fs.writeFileSync(axeFile, '/*! axe v4.14.1\n * Copyright */\nvar axe = {};');
  const result = await browserCheck.run(ctx, { find: () => [{ name: 'Chrome', path: file }], axeFile });
  assert.deepStrictEqual(result, { status: 'ok', line: 'Chrome 158 (pipe ok), axe 4.14.1', fix: '' });
  assert.deepStrictEqual(cache.get(ctx, 'ui-capability'), { browser: { path: file, name: 'Chrome', version: '158', pipe: true, probedAt: '2026-12-07T10:00:00.000Z' }, axe: '4.14.1' });
  const noAxe = await browserCheck.run(ctx, { find: () => [{ name: 'Chrome', path: file }], axeFile: path.join(dir, 'none.js') });
  assert.deepStrictEqual(noAxe, { status: 'ok', line: 'Chrome 158 (pipe ok); axe file missing: the accessibility scan (B04) will be "not run"', fix: '' });
});

test('doctor-ui: no browser, and a browser that does not start, are warnings with a fix', async (t) => {
  const { dir, ctx } = fakeCtx(t);
  const none = await browserCheck.run(ctx, {});
  assert.strictEqual(none.status, 'warn');
  assert.strictEqual(none.line, 'no Chrome-family browser found: browser checks of the UI track will be "not run"; only source rules run');
  assert.match(none.fix, /FORGE_UI_BROWSER/);
  assert.strictEqual(cache.get(ctx, 'ui-capability').browser, null);
  const dead = fakeBrowser(dir, { exit: 1 }, 'dead.js');
  const good = fakeBrowser(dir, { product: 'HeadlessChrome/131.0' }, 'good.js');
  const blocked = await browserCheck.run(ctx, { find: () => [{ name: 'Edge', path: dead }] });
  assert.strictEqual(blocked.status, 'warn');
  assert.match(blocked.line, /^1 browser\(s\) found, none started in 3 seconds \(Edge: (exit code 1|pipe closed)\): browser checks/);
  const second = await browserCheck.run(ctx, { find: () => [{ name: 'Edge', path: dead }, { name: 'Chromium', path: good }] });
  assert.strictEqual(second.status, 'ok');
  assert.match(second.line, /^Chromium 131 \(pipe ok\)/);
  assert.strictEqual(cache.get(ctx, 'ui-capability').browser.path, good);
});

test('doctor-ui: port ok when a second process reaches it', async (t) => {
  const { ctx } = fakeCtx(t);
  const result = await portCheck.run(ctx);
  if (result.status !== 'ok') return t.skip('this machine blocks loopback ports: ' + result.line);
  assert.deepStrictEqual(result, { status: 'ok', line: 'port 127.0.0.1 ok (bound, and reached from a second process)', fix: '' });
  assert.strictEqual(cache.get(ctx, 'ui-capability').port, true);
  return undefined;
});

test('doctor-ui: port blocked: a warning with the exact settings line; nothing is edited', async (t) => {
  const { ctx } = fakeCtx(t);
  cache.put(ctx, 'ui-capability', { browser: { path: '/b', pipe: true }, axe: null });
  const denied = Object.assign(new Error('listen EPERM: operation not permitted 127.0.0.1'), { code: 'EPERM' });
  const blocked = await portCheck.run(ctx, { bind: () => Promise.reject(denied) });
  assert.strictEqual(blocked.status, 'warn');
  assert.strictEqual(blocked.line, 'cannot bind a loopback port (EPERM): the review page will open as a file, with feedback by "Copy feedback"');
  assert.ok(blocked.fix.includes('"sandbox": { "network": { "allowLocalBinding": true } }') && blocked.fix.includes('forge edits no settings'));
  assert.deepStrictEqual(cache.get(ctx, 'ui-capability'), { browser: { path: '/b', pipe: true }, axe: null, port: false });
  const unreachable = await portCheck.run(ctx, { bind: () => Promise.resolve({ server: null, port: 1 }), fetch: () => Promise.resolve({ ok: false, reason: 'ECONNREFUSED' }) });
  assert.strictEqual(unreachable.line, 'a second process cannot reach the loopback port (ECONNREFUSED): the review page will open as a file, with feedback by "Copy feedback"');
});
