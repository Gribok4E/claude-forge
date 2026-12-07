'use strict';
const fs = require('node:fs');
const path = require('node:path');
const cdp = require('../lib/ui-cdp');

const AXE_FILE = path.join(__dirname, '..', '..', 'vendor', 'axe', 'axe.min.js');
const PROBE_MS = 3000;
const LOST = 'browser checks of the UI track will be "not run"; only source rules run';

/** The version in the header of the shipped axe file, or null when the file is missing. */
function axeVersion(file) {
  try {
    const fd = fs.openSync(file || AXE_FILE, 'r');
    const buffer = Buffer.alloc(400);
    const read = fs.readSync(fd, buffer, 0, 400, 0);
    fs.closeSync(fd);
    const match = /axe v(\d+\.\d+\.\d+)/.exec(buffer.subarray(0, read).toString('utf8'));
    return match ? match[1] : 'unknown version';
  } catch (err) {
    return null;
  }
}

/** Pure verdict. found: [{ name, path }]; results: probeBrowser answers in the same order. Never 'fail': forge works without a browser. */
function judge(found, results, axe) {
  if (found.length === 0) {
    return { status: 'warn', line: 'no Chrome-family browser found: ' + LOST, fix: 'install Chrome, Chromium or Edge, or set FORGE_UI_BROWSER to the browser file, then run /forge:doctor again' };
  }
  const at = results.findIndex((result) => result && result.ok);
  if (at === -1) {
    const why = found.map((entry, index) => `${entry.name}: ${(results[index] && results[index].reason) || 'no answer'}`).join('; ');
    return { status: 'warn', line: `${found.length} browser(s) found, none started in 3 seconds (${why}): ${LOST}`, fix: 'a company policy or the sandbox can block a headless start. Try another browser with FORGE_UI_BROWSER, then run /forge:doctor again' };
  }
  const head = `${found[at].name} ${results[at].version} (pipe ok)`;
  return { status: 'ok', line: axe ? `${head}, axe ${axe}` : `${head}; axe file missing: the accessibility scan (B04) will be "not run"`, fix: '' };
}

function save(ctx, browser, axe) {
  try {
    require('../lib/cache').update(ctx, 'ui-capability', (stored) => Object.assign({}, stored, { browser, axe }));
  } catch (err) {
    return false;
  }
  return true;
}

async function run(ctx, options) {
  const opts = Object.assign({ probe: cdp.probeBrowser, find: cdp.findBrowsers, axeFile: AXE_FILE }, options);
  const found = opts.find((ctx && ctx.env) || process.env);
  const results = await Promise.all(found.map((entry) => opts.probe(entry.path, { timeoutMs: PROBE_MS })));
  const axe = axeVersion(opts.axeFile);
  const at = results.findIndex((result) => result && result.ok);
  const now = ctx && typeof ctx.now === 'function' ? ctx.now() : new Date();
  save(ctx, at === -1 ? null : { path: found[at].path, name: found[at].name, version: results[at].version, pipe: true, probedAt: now.toISOString() }, axe);
  return judge(found, results, axe);
}

module.exports = { name: 'ui-browser', run, judge, axeVersion, PROBE_MS };
