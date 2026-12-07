'use strict';
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const launcher = require('../lib/launcher');

const DEFAULT = /\$\{([A-Za-z_][A-Za-z0-9_]*PORT[A-Za-z0-9_]*):-(\d{1,5})\}/g;
const COMPOSE = /(^|\/)(docker-)?compose[^/]*\.ya?ml$/i;
const SKIPPED = { status: 'ok', line: 'no stack file: skipped', fix: '' };

/** The `${NAME_PORT:-n}` defaults of the Compose files of a checkout: [{ name, port, file }], one row per port. */
function defaultPorts(top) {
  let files;
  try {
    files = launcher.listFiles(top).filter((rel) => COMPOSE.test(rel));
  } catch (err) {
    return null;
  }
  if (files.length === 0) return null;
  const rows = [];
  for (const rel of files) {
    let text;
    try {
      text = fs.readFileSync(path.join(top, ...rel.split('/')), 'utf8');
    } catch (err) {
      continue;
    }
    for (const m of text.matchAll(DEFAULT)) {
      const port = Number(m[2]);
      if (port > 0 && port < 65536 && !rows.some((r) => r.port === port)) rows.push({ name: m[1], port, file: rel });
    }
  }
  return rows.sort((a, b) => a.port - b.port);
}

/** True when this process can listen on 127.0.0.1:<port> now. */
function isFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

function ownPorts(top) {
  try {
    const run = launcher.readRun(top);
    return new Set(launcher.runUrls(run || {}).map(({ url }) => Number(new URL(url).port)).filter(Boolean));
  } catch (err) {
    return new Set();
  }
}

/** Pure verdict: judge(rows, taken, own) with `taken` and `own` as sets of port numbers. Never 'fail': forge works without a stack. */
function judge(rows, taken, own) {
  if (rows === null) return SKIPPED;
  if (rows.length === 0) return { status: 'ok', line: 'no default ports in the stack file', fix: '' };
  const foreign = rows.filter((r) => taken.has(r.port) && !own.has(r.port));
  if (foreign.length > 0) {
    const list = foreign.map((r) => r.port).join(', ');
    return {
      status: 'warn',
      line: `port ${list} is in use; ./dev up --isolated still works`,
      fix: `stop the program that holds port ${list}, or start the stack with ./dev up --isolated`,
    };
  }
  if (rows.some((r) => taken.has(r.port))) return { status: 'ok', line: "held by this checkout's stack", fix: '' };
  return { status: 'ok', line: `ports free: ${rows.map((r) => r.port).join(', ')}`, fix: '' };
}

async function run(ctx) {
  if (!ctx || !ctx.repo) return SKIPPED;
  const rows = defaultPorts(ctx.repo.top);
  if (rows === null || rows.length === 0) return judge(rows, new Set(), new Set());
  const taken = new Set();
  for (const row of rows) {
    if (!(await isFree(row.port))) taken.add(row.port);
  }
  return judge(rows, taken, ownPorts(ctx.repo.top));
}

module.exports = { name: 'ports', run, judge, defaultPorts, isFree };
