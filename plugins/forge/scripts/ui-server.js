#!/usr/bin/env node
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const proc = require('./lib/proc');

const IDLE_MS = 12 * 60 * 60 * 1000;
const BODY_MAX = 1024 * 1024;
const START_WAIT_MS = 4000;
const HOME_PAGE = '/review/index.html';
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.woff': 'font/woff',
};
const COMMENT_KEYS = ['n', 'cell', 'target', 'anchor', 'region', 'step', 'box', 'kind', 'scope', 'weight', 'text', 'english', 'axis', 'prefer', 'width', 'theme'];

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return null;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1) + '\n');
  fs.renameSync(tmp, file);
}

function files(stateDir) {
  return { server: path.join(stateDir, 'server.json'), error: path.join(stateDir, 'server-error.json'),
    feedback: path.join(stateDir, 'feedback.json'), seen: path.join(stateDir, 'seen.json') };
}

/** The saved server record of a feature, or null. */
function info(stateDir) {
  const data = readJson(files(stateDir).server);
  return data && Number.isInteger(data.port) && typeof data.token === 'string' ? data : null;
}

/** The link the user opens. The token is in the link once; the server answers with a cookie. */
function urlOf(record, page) {
  return `http://127.0.0.1:${record.port}${page || HOME_PAGE}?t=${record.token}`;
}

function cleanComment(raw, round, n) {
  const out = {};
  for (const key of COMMENT_KEYS) if (raw[key] !== undefined && raw[key] !== null) out[key] = raw[key];
  for (const key of ['text', 'english', 'cell', 'anchor', 'kind', 'scope', 'weight', 'target']) {
    if (out[key] !== undefined) out[key] = String(out[key]).slice(0, 500);
  }
  out.n = Number.isInteger(out.n) ? out.n : n;
  out.round = round;
  out.via = 'page';
  out.state = 'open';
  return out;
}

/** Merge what the page sent into feedback.json. Comments that already have an FD id stay as they are. */
function saveFeedback(stateDir, round, body, sent) {
  const file = files(stateDir).feedback;
  const stored = readJson(file) || {};
  const kept = (Array.isArray(stored.comments) ? stored.comments : []).filter((item) => item && item.fd);
  const list = (Array.isArray(body.comments) ? body.comments : []).filter((item) => item && typeof item === 'object' && !item.fd && String(item.text || '').trim() !== '');
  const comments = kept.concat(list.slice(0, 500).map((item, index) => cleanComment(item, round, index + 1)));
  const next = Object.assign({}, stored, { round, sent, comments, pick: body.pick && typeof body.pick === 'object' ? body.pick : stored.pick || null });
  writeJson(file, next);
  return next;
}

function cookieOf(request, name) {
  for (const part of String(request.headers.cookie || '').split(';')) {
    const at = part.indexOf('=');
    if (at !== -1 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}

function sameToken(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_MAX) { reject(fail('EBODY', 'too large')); request.destroy(); } else chunks.push(chunk);
    });
    request.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text.trim() === '' ? {} : JSON.parse(text));
      } catch (err) {
        reject(fail('EBODY', 'invalid JSON'));
      }
    });
    request.on('error', reject);
  });
}

function staticFile(root, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch (err) {
    return { status: 400 };
  }
  if (rel.split('/').some((part) => part.startsWith('.') || part.includes('\\') || part.includes('\0'))) return { status: 404 };
  let real;
  try {
    real = fs.realpathSync(path.join(root, ...rel.split('/').filter(Boolean)));
  } catch (err) {
    return { status: 404 };
  }
  if (real !== root && !real.startsWith(root + path.sep)) return { status: 403 };
  if (!fs.statSync(real).isFile()) return { status: 404 };
  return { status: 200, file: real };
}

/**
 * The review server of one feature: { listen(), close(), server }. It serves `root` (the ui folder) on 127.0.0.1 only
 * and keeps server.json, feedback.json and seen.json in `stateDir`.
 */
function createServer(options) {
  const opts = Object.assign({ round: 1, gate: null, idleMs: IDLE_MS, onStop: null }, options);
  const root = fs.realpathSync(opts.root);
  const paths = files(opts.stateDir);
  const saved = info(opts.stateDir);
  const token = opts.token || (saved && saved.token) || crypto.randomBytes(16).toString('hex');
  let port = null;
  let idle = null;
  let lastSeen = Date.now();

  function send(response, status, body, headers) {
    const json = typeof body === 'object';
    response.writeHead(status, Object.assign({ 'content-type': json ? TYPES['.json'] : TYPES['.txt'], 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }, headers));
    response.end(json ? JSON.stringify(body) : String(body));
  }

  function touch() {
    lastSeen = Date.now();
    clearTimeout(idle);
    idle = setTimeout(() => stop('idle'), opts.idleMs);
    if (idle.unref && opts.keepAlive !== true) idle.unref();
  }

  function stop(reason) {
    clearTimeout(idle);
    const record = info(opts.stateDir);
    if (record && record.port === port) writeJson(paths.server, Object.assign({}, record, { pid: null, stopped: new Date().toISOString(), reason }));
    server.close();
    if (server.closeAllConnections) server.closeAllConnections();
    if (typeof opts.onStop === 'function') opts.onStop(reason);
  }

  async function api(request, response, url) {
    const name = url.pathname.slice('/__forge/'.length);
    if (request.method === 'GET' && name === 'ping') return send(response, 200, { ok: true, round: opts.round, gate: opts.gate });
    if (request.method === 'GET' && name === 'state') {
      const feedback = readJson(paths.feedback) || { round: opts.round, sent: false, comments: [], pick: null };
      return send(response, 200, { round: opts.round, gate: opts.gate, feedback, seen: readJson(paths.seen), locked: feedback.sent === true && feedback.round === opts.round, lastSeen });
    }
    if (request.method !== 'POST') return send(response, 405, 'method not allowed');
    if (name === 'stop') {
      send(response, 200, { stopped: true });
      return setImmediate(() => stop('asked'));
    }
    let body;
    try {
      body = await readBody(request);
    } catch (err) {
      return send(response, err.message === 'too large' ? 413 : 400, err.message);
    }
    if (name === 'draft' || name === 'send') {
      const stored = readJson(paths.feedback);
      if (stored && stored.sent === true && stored.round === opts.round) return send(response, 409, { saved: false, locked: true });
      const next = saveFeedback(opts.stateDir, opts.round, body, name === 'send');
      return send(response, 200, { saved: true, sent: next.sent, comments: next.comments.filter((item) => !item.fd).length });
    }
    if (name === 'seen') {
      const opened = (Array.isArray(body.opened) ? body.opened : []).filter((item) => typeof item === 'string').slice(0, 2000);
      writeJson(paths.seen, { round: opts.round, opened, acceptedRest: body.acceptedRest === true, minutes: Number(body.minutes) > 0 ? Math.round(Number(body.minutes)) : 0 });
      return send(response, 200, { saved: true });
    }
    return send(response, 404, 'not found');
  }

  const server = http.createServer((request, response) => {
    const host = request.headers.host || '';
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(response, 403, 'bad host');
    const origin = request.headers.origin;
    if (origin && origin !== `http://${host}`) return send(response, 403, 'bad origin');
    if (request.method !== 'GET' && !origin && request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin') return send(response, 403, 'bad origin');
    const url = new URL(request.url, `http://${host}`);
    const cookie = `forge_ui_${port}`;
    const byLink = sameToken(url.searchParams.get('t'), token);
    if (!byLink && !sameToken(cookieOf(request, cookie), token)) return send(response, 403, 'forbidden: open the link that "forgectl ui page" printed');
    touch();
    if (byLink && request.method === 'GET') {
      url.searchParams.delete('t');
      return send(response, 302, '', { location: url.pathname + url.search, 'set-cookie': `${cookie}=${token}; Path=/; HttpOnly; SameSite=Strict` });
    }
    if (url.pathname.startsWith('/__forge/')) {
      return api(request, response, url).catch(() => { if (!response.headersSent) send(response, 500, 'error'); });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') return send(response, 405, 'method not allowed');
    if (url.pathname === '/') return send(response, 302, '', { location: HOME_PAGE });
    const found = staticFile(root, url.pathname);
    if (found.status !== 200) return send(response, found.status, found.status === 403 ? 'outside the ui folder' : 'not found');
    response.writeHead(200, { 'content-type': TYPES[path.extname(found.file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    if (request.method === 'HEAD') return response.end();
    return fs.createReadStream(found.file).pipe(response);
  });

  function bind(wanted) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(wanted, '127.0.0.1', () => { server.removeListener('error', reject); resolve(server.address().port); });
    });
  }

  /** Bind the saved port (else a free one) and write server.json: { port, token, pid }. */
  async function listen() {
    const wanted = Number.isInteger(opts.port) ? opts.port : (saved ? saved.port : 0);
    try {
      port = await bind(wanted);
    } catch (err) {
      if (wanted === 0 || err.code !== 'EADDRINUSE') throw err;
      port = await bind(0);
    }
    const record = { pid: process.pid, port, token, started: new Date().toISOString(), round: opts.round, gate: opts.gate };
    writeJson(paths.server, record);
    fs.rmSync(paths.error, { force: true });
    touch();
    return record;
  }

  return { server, listen, close: () => stop('closed') };
}

function request(record, method, pathname, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: record.port, method, path: pathname, timeout: timeoutMs || 1500, agent: false,
      headers: { cookie: `forge_ui_${record.port}=${record.token}`, 'content-length': 0 } }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve({ status: 0, body: '' }));
    req.end();
  });
}

/** True when the saved server answers on its port with its token. */
async function alive(stateDir) {
  const record = info(stateDir);
  if (!record || !record.pid) return false;
  return (await request(record, 'GET', '/__forge/ping')).status === 200;
}

/** Ask the running server to stop: { stopped }. */
async function stop(stateDir) {
  const record = info(stateDir);
  if (!record || !record.pid) return { stopped: false };
  return { stopped: (await request(record, 'POST', '/__forge/stop')).status === 200 };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Start the server detached and wait for server.json: { pid, port, token, url, reused }.
 * A running server of another round is stopped first; its port and token are used again.
 * Throws EUIPORT with the bind error when no loopback port can be bound.
 */
async function start(options) {
  const opts = Object.assign({ round: 1, gate: null, waitMs: START_WAIT_MS }, options);
  const paths = files(opts.stateDir);
  const before = info(opts.stateDir);
  if (before && before.pid && await alive(opts.stateDir)) {
    if (before.round === opts.round && before.gate === opts.gate) return Object.assign({}, before, { url: urlOf(before), reused: true });
    await stop(opts.stateDir);
    await sleep(150);
  }
  fs.mkdirSync(opts.stateDir, { recursive: true });
  fs.rmSync(paths.error, { force: true });
  const args = [__filename, '--root', opts.root, '--state', opts.stateDir, '--round', String(opts.round)];
  if (opts.gate) args.push('--gate', String(opts.gate));
  if (opts.idleMs) args.push('--idle-ms', String(opts.idleMs));
  let child;
  try {
    child = proc.startDetached(process.execPath, args);
  } catch (err) {
    throw fail('EUIPORT', 'the server did not start: ' + String(err.message).split('\n')[0]);
  }
  const until = Date.now() + opts.waitMs;
  while (Date.now() < until) {
    const record = info(opts.stateDir);
    if (record && record.pid === child.pid) return Object.assign({}, record, { url: urlOf(record), reused: false });
    const problem = readJson(paths.error);
    if (problem) throw fail('EUIPORT', problem.error || 'bind failed');
    await sleep(50);
  }
  try { process.kill(child.pid); } catch (err) { /* already gone */ }
  throw fail('EUIPORT', 'the server did not start in time');
}

function argOf(argv, name) {
  const at = argv.indexOf(name);
  return at === -1 ? null : argv[at + 1];
}

async function main(argv) {
  const root = argOf(argv, '--root');
  const stateDir = argOf(argv, '--state');
  if (!root || !stateDir) {
    process.stderr.write('usage: ui-server.js --root <ui folder> --state <control ui folder> [--round <n>] [--gate <gate>]\n');
    process.exit(2);
  }
  const idleMs = Number(argOf(argv, '--idle-ms')) || IDLE_MS;
  const app = createServer({ root, stateDir, round: Number(argOf(argv, '--round')) || 1, gate: argOf(argv, '--gate'), idleMs, keepAlive: true, onStop: () => setTimeout(() => process.exit(0), 50) });
  try {
    await app.listen();
  } catch (err) {
    writeJson(files(stateDir).error, { error: `${err.code || 'ERROR'}: ${String(err.message).split('\n')[0]}` });
    process.exit(1);
  }
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { createServer, start, stop, alive, info, urlOf, saveFeedback, IDLE_MS, HOME_PAGE };
