'use strict';
const dockerq = require('../lib/dockerq');
const proc = require('../lib/proc');

const MIN_MEM_BYTES = 4e9;
const CALL_TIMEOUT_MS = 4000;
const LOST = 'cold start, e2e, drill and tap will be "not verified"';
const BLOCKED = /operation not permitted|permission denied/i;
const SOCKET = /unix:\/\/(\/[^\s"':]*[^\s"':.])/;
const DEFAULT_SOCKET = '/var/run/docker.sock';

function gb(bytes) {
  return (bytes / 1e9).toFixed(1) + ' GB';
}

/** Pure reader of a failed docker call: { blocked, socket }. blocked is true when the socket exists but this process may not use it. */
function reachOf(text) {
  const value = String(text || '');
  const found = SOCKET.exec(value);
  return { blocked: BLOCKED.test(value), socket: found ? found[1] : DEFAULT_SOCKET };
}

function blockedVerdict(reach) {
  const setting = `"sandbox": { "network": { "allowUnixSockets": ["${reach.socket}"] } }`;
  return {
    status: 'warn',
    line: `Docker cannot be reached from here (the sandbox may block its socket ${reach.socket}): ${LOST}`,
    fix: `when the Claude Code sandbox is on, add this to .claude/settings.json yourself (forge edits no settings): ${setting}. No sandbox: give your user access to ${reach.socket}. Then run /forge:doctor again`,
  };
}

/** Pure verdict for the dockerInfo shape and the optional reach of a failed call. Never 'fail': forge works without Docker. */
function judge(info, reach) {
  if (!info || !info.available) {
    return { status: 'warn', line: `Docker not found: ${LOST}`, fix: 'install Docker Desktop or Docker Engine with Compose 2.20 or newer, then run /forge:doctor again' };
  }
  if (!info.running) {
    if (reach && reach.blocked) return blockedVerdict(reach);
    return { status: 'warn', line: `Docker is not running: ${LOST}`, fix: 'start Docker Desktop or the Docker service, then run /forge:doctor again' };
  }
  const head = ['Docker', info.version, info.arch].filter(Boolean).join(' ');
  if (info.memTotalBytes !== null && info.memTotalBytes < MIN_MEM_BYTES) {
    return { status: 'warn', line: `${head}, ${gb(info.memTotalBytes)}: Docker has less than 4 GB of memory`, fix: 'give Docker 4 GB or more (Docker Desktop: Settings, Resources, Memory)' };
  }
  const note = info.arch === 'arm64' ? '; amd64 images (SQL Server) run under emulation' : '';
  return { status: 'ok', line: head + (info.memTotalBytes === null ? '' : ', ' + gb(info.memTotalBytes)) + note, fix: '' };
}

function probe(ctx) {
  try {
    const r = proc.run('docker', ['version', '--format', '{{.Server.Version}}'], { env: ctx && ctx.env, timeoutMs: CALL_TIMEOUT_MS });
    return reachOf(`${r.stderr || ''}\n${r.stdout || ''}`);
  } catch (err) {
    return reachOf('');
  }
}

function run(ctx) {
  const info = dockerq.infoFor(ctx, { timeoutMs: CALL_TIMEOUT_MS });
  return judge(info, info && info.available && !info.running ? probe(ctx) : null);
}

module.exports = { name: 'docker', run, judge, reachOf, MIN_MEM_BYTES, CALL_TIMEOUT_MS };
