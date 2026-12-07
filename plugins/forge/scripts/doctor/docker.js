'use strict';
const dockerq = require('../lib/dockerq');

const MIN_MEM_BYTES = 4e9;
const CALL_TIMEOUT_MS = 4000;
const LOST = 'cold start, e2e, drill and tap will be "not verified"';

function gb(bytes) {
  return (bytes / 1e9).toFixed(1) + ' GB';
}

/** Pure verdict for the dockerInfo shape. Never 'fail': forge works without Docker. */
function judge(info) {
  if (!info || !info.available) {
    return { status: 'warn', line: `Docker not found: ${LOST}`, fix: 'install Docker Desktop or Docker Engine with Compose 2.20 or newer, then run /forge:doctor again' };
  }
  if (!info.running) {
    return { status: 'warn', line: `Docker is not running: ${LOST}`, fix: 'start Docker Desktop or the Docker service, then run /forge:doctor again' };
  }
  const head = ['Docker', info.version, info.arch].filter(Boolean).join(' ');
  if (info.memTotalBytes !== null && info.memTotalBytes < MIN_MEM_BYTES) {
    return { status: 'warn', line: `${head}, ${gb(info.memTotalBytes)}: Docker has less than 4 GB of memory`, fix: 'give Docker 4 GB or more (Docker Desktop: Settings, Resources, Memory)' };
  }
  const note = info.arch === 'arm64' ? '; amd64 images (SQL Server) run under emulation' : '';
  return { status: 'ok', line: head + (info.memTotalBytes === null ? '' : ', ' + gb(info.memTotalBytes)) + note, fix: '' };
}

function run(ctx) {
  return judge(dockerq.infoFor(ctx, { timeoutMs: CALL_TIMEOUT_MS }));
}

module.exports = { name: 'docker', run, judge, MIN_MEM_BYTES, CALL_TIMEOUT_MS };
