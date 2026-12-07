'use strict';
const { execFile } = require('node:child_process');
const http = require('node:http');

const FETCH_MS = 2500;
const SETTINGS_LINE = '"sandbox": { "network": { "allowLocalBinding": true } }';
const FETCH_SCRIPT = "require('node:http').get({ host: '127.0.0.1', port: Number(process.argv[1]), path: '/', agent: false }, (r) => { let t = ''; r.on('data', (c) => { t += c; }); r.on('end', () => process.exit(t === 'forge-ui-port' ? 0 : 3)); }).on('error', (e) => { process.stderr.write(String(e.code || e.message)); process.exit(4); });";

/** Bind a loopback port with a one-line answer: { server, port }. Rejects with the bind error. */
function bind() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((request, response) => response.end('forge-ui-port'));
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

/** Fetch the port from a second Node process: { ok, reason }. */
function fetchFromChild(port) {
  return new Promise((resolve) => {
    execFile(process.execPath, ['-e', FETCH_SCRIPT, String(port)], { timeout: FETCH_MS, windowsHide: true }, (err, stdout, stderr) => {
      if (!err) return resolve({ ok: true, reason: '' });
      return resolve({ ok: false, reason: err.killed ? 'no answer in 2.5 seconds' : (String(stderr).trim() || 'exit ' + err.code) });
    });
  });
}

/** Pure verdict. Never 'fail': the review page also opens as a file. */
function judge(result) {
  if (result.ok) return { status: 'ok', line: 'port 127.0.0.1 ok (bound, and reached from a second process)', fix: '' };
  const what = result.step === 'bind' ? `cannot bind a loopback port (${result.reason})` : `a second process cannot reach the loopback port (${result.reason})`;
  return { status: 'warn', line: `${what}: the review page will open as a file, with feedback by "Copy feedback"`,
    fix: `when the Claude Code sandbox is on, add this to .claude/settings.json yourself (forge edits no settings): ${SETTINGS_LINE}` };
}

function save(ctx, port) {
  try {
    require('../lib/cache').update(ctx, 'ui-capability', (stored) => Object.assign({}, stored, { port }));
  } catch (err) {
    return false;
  }
  return true;
}

async function check(options) {
  const opts = Object.assign({ bind, fetch: fetchFromChild }, options);
  let bound;
  try {
    bound = await opts.bind();
  } catch (err) {
    return { ok: false, step: 'bind', reason: err.code || String(err.message).split('\n')[0] };
  }
  try {
    const got = await opts.fetch(bound.port);
    return got.ok ? { ok: true } : { ok: false, step: 'fetch', reason: got.reason };
  } finally {
    if (bound.server) {
      if (bound.server.closeAllConnections) bound.server.closeAllConnections();
      bound.server.close();
    }
  }
}

async function run(ctx, options) {
  const result = await check(options);
  save(ctx, result.ok);
  return judge(result);
}

module.exports = { name: 'ui-port', run, judge, check, SETTINGS_LINE };
