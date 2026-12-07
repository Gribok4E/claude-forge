'use strict';
const dockerq = require('../lib/dockerq');

const MIN = [2, 20];
const CALL_TIMEOUT_MS = 4000;
const NEED = `need ${MIN.join('.')} for up --wait`;

function parse(text) {
  const found = /^(\d+)\.(\d+)/.exec(String(text || ''));
  return found ? [Number(found[1]), Number(found[2])] : null;
}

/** Pure verdict for the dockerInfo shape. Never 'fail': forge works without Docker. */
function judge(info) {
  const text = info && info.available ? info.composeVersion : null;
  const version = parse(text);
  if (!version) {
    return { status: 'warn', line: `Compose not found: ${NEED}`, fix: 'install Docker Desktop, or the package docker-compose-plugin, then run /forge:doctor again' };
  }
  if (version[0] < MIN[0] || (version[0] === MIN[0] && version[1] < MIN[1])) {
    return { status: 'warn', line: `Compose ${text} is too old: ${NEED}`, fix: 'update Docker Desktop, or the package docker-compose-plugin' };
  }
  return { status: 'ok', line: `Compose ${text}`, fix: '' };
}

function run(ctx) {
  return judge(dockerq.infoFor(ctx, { timeoutMs: CALL_TIMEOUT_MS }));
}

module.exports = { name: 'compose', run, judge, MIN, CALL_TIMEOUT_MS };
