'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];
const DEFAULT_TIMEOUT_MS = 10000;
const ENV_NAME = 'local';
const ENV_FILES = ['http-client.env.json', 'http-client.private.env.json'];
const RUN_KEYS = ['baseUrl', 'database', 'instance'];
const SECRET_HEADER = /auth|token|secret|password|cookie|api-?key/i;
const VARIABLE = /\{\{\s*([$\w.-]+)\s*\}\}/g;
const REQUEST_LINE = /^(?:([A-Z]+)\s+)?(\S+)(?:\s+HTTP\/[\d.]+)?$/;
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const MAX_LINES = 40;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function splitLines(text) {
  return String(text === undefined || text === null ? '' : text).replace(/^﻿/, '').split(/\r?\n/);
}

function commentText(line) {
  const match = /^\s*(?:#|\/\/)\s?(.*)$/.exec(line);
  return match ? match[1].trim() : null;
}

function parseExpect(value) {
  const text = value.trim().toLowerCase();
  if (/^[1-5]\d\d$/.test(text)) return Number(text);
  if (/^[1-5]xx$/.test(text)) return text;
  return null;
}

function newRequest(name, line) {
  return { name, method: '', url: '', headers: {}, body: '', expect: { status: null }, manual: false, line };
}

function readDirective(request, text) {
  const expect = /^expect\s*:\s*(.+)$/i.exec(text);
  if (expect) request.expect = { status: parseExpect(expect[1]) };
  if (/^manual\b/i.test(text)) request.manual = true;
}

function readRequestLine(request, line) {
  const match = REQUEST_LINE.exec(line.trim());
  if (!match) return false;
  if (match[1] && !METHODS.includes(match[1])) return false;
  request.method = match[1] || 'GET';
  request.url = match[2];
  return true;
}

function finish(request, bodyLines) {
  if (!request || !request.url) return null;
  const handler = bodyLines.findIndex((line) => /^(?:>|<>)\s/.test(line) || /^>$/.test(line));
  const kept = handler < 0 ? bodyLines : bodyLines.slice(0, handler);
  request.body = kept.join('\n').replace(/^\n+/, '').replace(/\s+$/, '');
  if (!request.name) request.name = `${request.method} ${request.url}`;
  return request;
}

/** Reads the text of a .http file into a list of requests. */
function parse(text) {
  const requests = [];
  let current = null;
  let state = 'head';
  let body = [];
  const close = () => {
    const done = finish(current, body);
    if (done) requests.push(done);
    current = null;
    body = [];
    state = 'head';
  };
  splitLines(text).forEach((line, index) => {
    if (/^###/.test(line)) {
      close();
      current = newRequest(line.replace(/^#+/, '').trim(), index + 1);
      return;
    }
    if (state === 'body') { body.push(line); return; }
    const comment = commentText(line);
    if (comment !== null) {
      if (!current) current = newRequest('', index + 1);
      readDirective(current, comment);
      return;
    }
    if (state === 'head') {
      if (line.trim() === '' || /^\s*@[\w.-]+\s*=/.test(line)) return;
      if (!current) current = newRequest('', index + 1);
      if (readRequestLine(current, line)) state = 'headers';
      return;
    }
    if (line.trim() === '') { state = 'body'; return; }
    const header = /^([^:\s]+)\s*:\s*(.*)$/.exec(line);
    if (header) current.headers[header[1]] = header[2].trim();
  });
  close();
  return requests;
}

/** Reads the `@name = value` lines of a .http file. */
function fileVars(text) {
  const vars = {};
  for (const line of splitLines(text)) {
    const match = /^\s*@([\w.-]+)\s*=\s*(.*)$/.exec(line);
    if (match) vars[match[1]] = match[2].trim();
  }
  return vars;
}

function literalHost(url) {
  if (/^\{\{/.test(url)) return null;
  const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(url);
  if (!match) return null;
  const authority = match[1].slice(match[1].lastIndexOf('@') + 1);
  if (authority.includes('{{')) return null;
  const host = authority.startsWith('[') ? authority.slice(0, authority.indexOf(']') + 1) : authority.split(':')[0];
  return host.toLowerCase();
}

/** Checks the rules of a request file without sending anything. */
function lint(text) {
  const requests = parse(text);
  const problems = [];
  if (requests.length === 0) problems.push('no request found: a request starts with a line "### <name>"');
  for (const request of requests) {
    if (!request.manual && request.expect.status === null) {
      problems.push(`${request.name}: add a line "# expect: <status>" or "# manual"`);
    }
    const host = literalHost(request.url);
    if (host !== null && !LOCAL_HOSTS.includes(host)) {
      problems.push(`${request.name}: host ${host} is not local. Use {{baseUrl}}`);
    }
    for (const name of Object.keys(request.headers)) {
      if (SECRET_HEADER.test(name) && !request.headers[name].includes('{{')) {
        problems.push(`${request.name}: header ${name} must take its value from a variable, for example {{token}}`);
      }
    }
  }
  return { ok: problems.length === 0, problems };
}

function dynamicValue(name) {
  if (name === '$uuid' || name === '$random.uuid') return crypto.randomUUID();
  if (name === '$timestamp') return String(Math.floor(Date.now() / 1000));
  if (name === '$randomInt') return String(crypto.randomInt(0, 1000));
  return null;
}

function substitute(text, vars) {
  const missing = [];
  const value = String(text).replace(VARIABLE, (whole, name) => {
    if (Object.prototype.hasOwnProperty.call(vars, name)) return String(vars[name]);
    const dynamic = dynamicValue(name);
    if (dynamic !== null) return dynamic;
    missing.push(name);
    return whole;
  });
  return { value, missing };
}

function resolve(request, vars) {
  const missing = [];
  const take = (text) => {
    const result = substitute(text, vars);
    missing.push(...result.missing);
    return result.value;
  };
  const headers = {};
  for (const name of Object.keys(request.headers || {})) headers[name] = take(request.headers[name]);
  const resolved = { method: request.method || 'GET', url: take(request.url || ''), headers, body: take(request.body || '') };
  if (missing.length > 0) throw fail('unresolved-variable: ' + missing[0], 'unresolved variable ' + missing[0]);
  return resolved;
}

function localUrl(text) {
  let url;
  try {
    url = new URL(text);
  } catch (cause) {
    throw fail('bad-url', 'the URL cannot be read');
  }
  if (!LOCAL_HOSTS.includes(url.hostname)) throw fail('not-local', 'the host is not local');
  if (url.protocol !== 'http:') throw fail('not-http', 'only http is supported');
  return url;
}

function matches(status, expected) {
  if (typeof expected === 'number') return status === expected;
  return typeof expected === 'string' && String(status)[0] === expected[0];
}

function send(url, request, timeoutMs) {
  return new Promise((resolvePromise, reject) => {
    const headers = Object.assign({}, request.headers);
    const body = request.body ? Buffer.from(request.body, 'utf8') : null;
    const hasLength = Object.keys(headers).some((name) => /^(content-length|transfer-encoding)$/i.test(name));
    if (body && !hasLength) headers['Content-Length'] = String(body.length);
    let req;
    const timer = setTimeout(() => {
      if (req) req.destroy(fail('timeout', 'no answer in time'));
    }, timeoutMs);
    const end = (error, status) => {
      clearTimeout(timer);
      if (error) reject(error); else resolvePromise(status);
    };
    try {
      req = http.request({
        agent: false,
        host: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port || 80,
        method: request.method,
        path: url.pathname + url.search,
        headers,
      }, (res) => {
        res.on('error', (error) => end(error));
        res.on('end', () => end(null, res.statusCode));
        res.resume();
      });
    } catch (cause) {
      end(fail(cause.code || 'bad-request', cause.message));
      return;
    }
    req.on('error', (error) => end(error));
    req.end(body || undefined);
  });
}

function errorCode(error) {
  if (error && typeof error.code === 'string' && error.code) return error.code;
  if (error && Array.isArray(error.errors) && error.errors[0] && error.errors[0].code) return error.errors[0].code;
  return 'request-failed';
}

async function runOne(request, vars, timeoutMs) {
  const expected = request.expect ? request.expect.status : null;
  const result = {
    name: request.name, method: request.method, url: request.url,
    status: null, expected, ok: false, error: null, manual: Boolean(request.manual), ms: 0,
  };
  if (request.manual) return Object.assign(result, { expected: null, ok: true });
  if (expected === null || expected === undefined) return Object.assign(result, { expected: null, error: 'no-expect' });
  const started = Date.now();
  try {
    const resolved = resolve(request, vars);
    const url = localUrl(resolved.url);
    result.status = await send(url, resolved, timeoutMs);
    result.ok = matches(result.status, expected);
  } catch (error) {
    result.error = errorCode(error);
  }
  result.ms = Date.now() - started;
  return result;
}

/**
 * Sends the requests one after the other. Only to 127.0.0.1, localhost and [::1], over http.
 * A result holds the URL as written in the file, so no variable value is in it.
 */
async function runAll(requests, options) {
  const opts = Object.assign({ vars: {}, timeoutMs: DEFAULT_TIMEOUT_MS }, options);
  const vars = opts.vars || {};
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const results = [];
  for (const request of requests || []) results.push(await runOne(request, vars, timeoutMs));
  return results;
}

function readJsonIfThere(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
  return JSON.parse(text.replace(/^﻿/, ''));
}

function addScalars(target, source, keys) {
  if (!source || typeof source !== 'object') return;
  for (const key of keys || Object.keys(source)) {
    const value = source[key];
    if (['string', 'number', 'boolean'].includes(typeof value)) target[key] = String(value);
  }
}

/** Variables for a run: environment `local` of the env files, then `.dev/run.json` (it wins). */
function loadVars(options) {
  const opts = options || {};
  const vars = {};
  const problems = [];
  const read = (file, use) => {
    try {
      const data = readJsonIfThere(file);
      if (data !== null) use(data);
    } catch (error) {
      problems.push(`${path.basename(file)} cannot be read: ${error.message}`);
    }
  };
  if (opts.docsDir) {
    for (const name of ENV_FILES) read(path.join(opts.docsDir, 'http', name), (data) => addScalars(vars, data[ENV_NAME]));
  }
  if (opts.top) read(path.join(opts.top, '.dev', 'run.json'), (data) => addScalars(vars, data, RUN_KEYS));
  return { vars, problems };
}

function listFiles(docsDir, only) {
  let names;
  try {
    names = fs.readdirSync(path.join(docsDir, 'http'));
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
  return names
    .filter((name) => /\.http$/i.test(name))
    .filter((name) => !only || only.includes(name))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
}

function describe(result) {
  const label = result.file ? `${result.file}: ${result.name}` : result.name;
  if (result.error) return `${label}: ${result.error}`;
  return `${label}: status ${result.status}, expected ${result.expected}`;
}

/** Short lines for a list of results: the count line first, then one line per red request. */
function formatLines(results) {
  const list = results || [];
  const manual = list.filter((r) => r.manual).length;
  const sent = list.length - manual;
  const good = list.filter((r) => !r.manual && r.ok).length;
  const lines = [`${good} of ${sent} requests as expected, ${manual} manual`];
  const red = list.filter((r) => !r.ok).map(describe);
  lines.push(...red.slice(0, MAX_LINES - 2));
  if (red.length > MAX_LINES - 2) lines.push(`and ${red.length - (MAX_LINES - 2)} more`);
  return lines;
}

/**
 * Runs every `http/*.http` file of a docs folder against the local stack.
 * Status: `skipped` (no request file), `ok`, or `red`.
 */
async function runDir(options) {
  const opts = options || {};
  if (!opts.docsDir) throw fail('EUSAGE', 'runDir needs docsDir');
  const files = listFiles(opts.docsDir, opts.only);
  if (files.length === 0) {
    return { ok: true, status: 'skipped', files, results: [], manual: [], problems: [], lines: ['no request file in http/'] };
  }
  const loaded = loadVars(opts);
  const problems = loaded.problems.slice();
  const results = [];
  for (const file of files) {
    const text = fs.readFileSync(path.join(opts.docsDir, 'http', file), 'utf8');
    const requests = parse(text);
    if (requests.length === 0) { problems.push(`${file}: no request`); continue; }
    const vars = Object.assign({}, fileVars(text), opts.vars, loaded.vars);
    const done = await runAll(requests, { vars, timeoutMs: opts.timeoutMs });
    for (const result of done) results.push(Object.assign({ file }, result));
  }
  const ok = problems.length === 0 && results.every((r) => r.ok);
  const lines = formatLines(results);
  lines.splice(1, 0, ...problems);
  return {
    ok,
    status: ok ? 'ok' : 'red',
    files,
    results,
    manual: results.filter((r) => r.manual).map((r) => `${r.file}: ${r.name}`),
    problems,
    lines: lines.slice(0, MAX_LINES),
  };
}

module.exports = { parse, fileVars, lint, loadVars, runAll, runDir, formatLines, LOCAL_HOSTS };
