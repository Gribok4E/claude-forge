'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const uiServer = require('../scripts/ui-server');

function folders(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge ui server-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const root = path.join(dir, 'docs', 'feat', 'ui');
  const stateDir = path.join(dir, 'control', 'feat', 'ui');
  fs.mkdirSync(path.join(root, 'review'), { recursive: true });
  fs.mkdirSync(path.join(root, 'screens'));
  fs.writeFileSync(path.join(root, 'review', 'index.html'), '<!doctype html><title>review</title>');
  fs.writeFileSync(path.join(root, 'screens', 'SC-001 list.html'), '<p>cell</p>');
  fs.writeFileSync(path.join(root, 'review', '.gitignore'), '*\n');
  fs.writeFileSync(path.join(dir, 'secret.txt'), 'secret');
  return { dir, root, stateDir };
}

async function up(t, f, extra) {
  const app = uiServer.createServer(Object.assign({ root: f.root, stateDir: f.stateDir, round: 2, gate: 'ui-flows' }, extra));
  let record;
  try {
    record = await app.listen();
  } catch (err) {
    t.skip('cannot bind a loopback port here: ' + err.code);
    return null;
  }
  t.after(() => { if (app.server.listening) app.close(); });
  return { app, record };
}

function call(record, method, pathname, options) {
  const opts = options || {};
  const body = opts.body === undefined ? '' : JSON.stringify(opts.body);
  const headers = Object.assign({ host: `127.0.0.1:${record.port}`, 'content-length': Buffer.byteLength(body) }, opts.headers);
  if (opts.cookie !== false && !headers.cookie) headers.cookie = `forge_ui_${record.port}=${opts.token || record.token}`;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: record.port, method, path: pathname, headers, agent: false }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('ui-server: token: no token is 403, the link sets a cookie, the cookie opens files', async (t) => {
  const f = folders(t);
  const live = await up(t, f);
  if (!live) return;
  const { record } = live;
  assert.match(record.token, /^[0-9a-f]{32}$/);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(f.stateDir, 'server.json'), 'utf8')), record);
  assert.deepStrictEqual([record.round, record.gate, record.pid], [2, 'ui-flows', process.pid]);
  assert.strictEqual((await call(record, 'GET', '/review/index.html', { cookie: false })).status, 403);
  assert.strictEqual((await call(record, 'GET', '/review/index.html?t=' + '0'.repeat(32), { cookie: false })).status, 403);
  assert.strictEqual((await call(record, 'GET', '/review/index.html', { token: 'wrong' })).status, 403);
  assert.strictEqual((await call(record, 'POST', '/__forge/draft', { cookie: false, body: { comments: [] } })).status, 403);
  const first = await call(record, 'GET', '/review/index.html?t=' + record.token + '&x=1', { cookie: false });
  assert.strictEqual(first.status, 302);
  assert.strictEqual(first.headers.location, '/review/index.html?x=1');
  assert.match(first.headers['set-cookie'][0], new RegExp(`^forge_ui_${record.port}=${record.token}; Path=/; HttpOnly; SameSite=Strict$`));
  assert.strictEqual(uiServer.urlOf(record), `http://127.0.0.1:${record.port}/review/index.html?t=${record.token}`);
  const page = await call(record, 'GET', '/review/index.html');
  assert.deepStrictEqual([page.status, page.text, page.headers['cache-control']], [200, '<!doctype html><title>review</title>', 'no-store']);
  assert.strictEqual((await call(record, 'GET', '/screens/SC-001%20list.html?state=empty')).text, '<p>cell</p>');
  assert.strictEqual((await call(record, 'GET', '/')).headers.location, '/review/index.html');
});

test('ui-server: Host and Origin are checked; only files of the ui folder are served', async (t) => {
  const f = folders(t);
  const live = await up(t, f);
  if (!live) return;
  const { record } = live;
  assert.strictEqual((await call(record, 'GET', '/review/index.html', { headers: { host: 'evil.test' } })).status, 403);
  assert.strictEqual((await call(record, 'GET', '/review/index.html', { headers: { host: `evil.test:${record.port}` } })).status, 403);
  assert.strictEqual((await call(record, 'GET', '/review/index.html', { headers: { host: `localhost:${record.port}` } })).status, 200);
  const cross = await call(record, 'POST', '/__forge/draft', { body: { comments: [{ text: 'x' }] }, headers: { origin: 'http://evil.test' } });
  assert.strictEqual(cross.status, 403);
  assert.strictEqual((await call(record, 'POST', '/__forge/draft', { body: {}, headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.ok(!fs.existsSync(path.join(f.stateDir, 'feedback.json')));
  for (const bad of ['/../../../secret.txt', '/%2e%2e/%2e%2e/%2e%2e/secret.txt', '/review/.gitignore', '/screens', '/none.html', '/..%5csecret.txt']) {
    const got = await call(record, 'GET', bad);
    assert.ok([403, 404].includes(got.status) && !got.text.includes('secret'), bad + ' -> ' + got.status);
  }
  assert.strictEqual((await call(record, 'PUT', '/review/index.html')).status, 405);
});

test('ui-server: a draft is saved at once and survives a restart on the same port with the same token', async (t) => {
  const f = folders(t);
  fs.mkdirSync(f.stateDir, { recursive: true });
  fs.writeFileSync(path.join(f.stateDir, 'feedback.json'), JSON.stringify({ round: 1, sent: true, applied: { look: 'a' },
    comments: [{ n: 1, fd: 'FD-001', text: 'old', state: 'fixed', via: 'page', round: 1 }] }));
  const live = await up(t, f);
  if (!live) return;
  const { app, record } = live;
  const origin = `http://127.0.0.1:${record.port}`;
  const comment = { cell: 'SC-014?state=default', target: 'element', anchor: 'total', kind: 'content', scope: 'cell', weight: 'must', text: 'Total must show the currency', evil: 'x', fd: undefined };
  const saved = await call(record, 'POST', '/__forge/draft', { body: { comments: [comment, { text: '  ' }], pick: { look: 'b' } }, headers: { origin } });
  assert.deepStrictEqual([saved.status, JSON.parse(saved.text)], [200, { saved: true, sent: false, comments: 1 }]);
  const stored = JSON.parse(fs.readFileSync(path.join(f.stateDir, 'feedback.json'), 'utf8'));
  assert.deepStrictEqual([stored.round, stored.sent, stored.pick, stored.applied, stored.comments.length], [2, false, { look: 'b' }, { look: 'a' }, 2]);
  assert.strictEqual(stored.comments[0].fd, 'FD-001');
  assert.deepStrictEqual(stored.comments[1], { n: 1, cell: 'SC-014?state=default', target: 'element', anchor: 'total', kind: 'content', scope: 'cell', weight: 'must',
    text: 'Total must show the currency', round: 2, via: 'page', state: 'open' });
  app.close();
  const stopped = JSON.parse(fs.readFileSync(path.join(f.stateDir, 'server.json'), 'utf8'));
  assert.deepStrictEqual([stopped.pid, stopped.port, stopped.reason], [null, record.port, 'closed']);
  const again = await up(t, f);
  if (!again) return;
  assert.deepStrictEqual([again.record.port, again.record.token], [record.port, record.token]);
  const state = JSON.parse((await call(again.record, 'GET', '/__forge/state')).text);
  assert.deepStrictEqual([state.round, state.gate, state.locked, state.feedback.comments.length, state.feedback.comments[1].text], [2, 'ui-flows', false, 2, 'Total must show the currency']);
  const sent = await call(again.record, 'POST', '/__forge/send', { body: { comments: [comment] }, headers: { origin } });
  assert.deepStrictEqual(JSON.parse(sent.text), { saved: true, sent: true, comments: 1 });
  const late = await call(again.record, 'POST', '/__forge/draft', { body: { comments: [] }, headers: { origin } });
  assert.deepStrictEqual([late.status, JSON.parse(late.text)], [409, { saved: false, locked: true }]);
  assert.strictEqual(JSON.parse((await call(again.record, 'GET', '/__forge/state')).text).locked, true);
  await call(again.record, 'POST', '/__forge/seen', { body: { opened: ['SC-012?state=default', 7], acceptedRest: true, minutes: 26.6 } });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(f.stateDir, 'seen.json'), 'utf8')), { round: 2, opened: ['SC-012?state=default'], acceptedRest: true, minutes: 27 });
  const bad = await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: again.record.port, method: 'POST', path: '/__forge/seen', agent: false, headers: { cookie: `forge_ui_${again.record.port}=${record.token}` } },
      (response) => { response.resume(); resolve(response.statusCode); });
    req.end('{not json');
  });
  assert.strictEqual(bad, 400);
});

test('ui-server: stop by request, and by itself when nobody asks for a while', async (t) => {
  const f = folders(t);
  const live = await up(t, f);
  if (!live) return;
  let reason = null;
  const second = uiServer.createServer({ root: f.root, stateDir: path.join(f.dir, 'other'), idleMs: 80, onStop: (why) => { reason = why; } });
  const other = await second.listen();
  assert.notStrictEqual(other.port, live.record.port);
  assert.strictEqual(await uiServer.alive(f.stateDir), true);
  assert.deepStrictEqual(await uiServer.stop(f.stateDir), { stopped: true });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.strictEqual(live.app.server.listening, false);
  assert.strictEqual(await uiServer.alive(f.stateDir), false);
  assert.deepStrictEqual(await uiServer.stop(f.stateDir), { stopped: false });
  assert.strictEqual(reason, 'idle');
  assert.strictEqual(second.server.listening, false);
  assert.strictEqual(uiServer.info(path.join(f.dir, 'none')), null);
});

test('ui-server: start runs it detached, a second start reuses it, a new round restarts it on the same port', async (t) => {
  const f = folders(t);
  let first;
  try {
    first = await uiServer.start({ root: f.root, stateDir: f.stateDir, round: 1, gate: 'ui-kit', idleMs: 20000 });
  } catch (err) {
    return t.skip('cannot start the detached server here: ' + err.message);
  }
  t.after(async () => { await uiServer.stop(f.stateDir); });
  assert.notStrictEqual(first.pid, process.pid);
  assert.deepStrictEqual([first.reused, first.url], [false, uiServer.urlOf(first)]);
  assert.strictEqual((await call(first, 'GET', '/review/index.html')).status, 200);
  const same = await uiServer.start({ root: f.root, stateDir: f.stateDir, round: 1, gate: 'ui-kit' });
  assert.deepStrictEqual([same.reused, same.pid, same.port], [true, first.pid, first.port]);
  const next = await uiServer.start({ root: f.root, stateDir: f.stateDir, round: 2, gate: 'ui-kit', idleMs: 20000 });
  assert.deepStrictEqual([next.reused, next.port, next.token, next.round], [false, first.port, first.token, 2]);
  assert.notStrictEqual(next.pid, first.pid);
  assert.deepStrictEqual(await uiServer.stop(f.stateDir), { stopped: true });
  return undefined;
});
