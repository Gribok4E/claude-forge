'use strict';
const fs = require('node:fs');
const path = require('node:path');
const resume = require('../lib/resume');

const ENV_KEYS = ['v', 'node', 'nodeVersion', 'platform', 'pluginVersion'];

function readVersion(pluginRoot) {
  try {
    const manifest = require('../lib/jsonfile').readJson(path.join(pluginRoot, '.claude-plugin', 'plugin.json'));
    return manifest && typeof manifest.version === 'string' ? manifest.version : '0.0.0';
  } catch (err) {
    return '0.0.0';
  }
}

/** Write <personal>/cache/hook-env.json when a value changed: true when it was written. Never throws. */
function writeHookEnv(personalDir, pluginVersion, now) {
  try {
    const { readJson, writeJsonAtomic } = require('../lib/jsonfile');
    const file = path.join(personalDir, 'cache', 'hook-env.json');
    const next = { v: 1, node: process.execPath, nodeVersion: process.version, platform: process.platform, pluginVersion, time: now };
    let old = null;
    try {
      old = readJson(file);
    } catch (err) {
      old = null;
    }
    if (old !== null && typeof old === 'object' && ENV_KEYS.every((key) => old[key] === next[key])) return false;
    writeJsonAtomic(file, next);
    return true;
  } catch (err) {
    return false;
  }
}

/** The warning of a branch without a record whose repository holds feature documents (docs/<name>/verify.md), or ''. Never throws. */
function lostDocsText(h) {
  try {
    const repo = h.armed && h.armed.repo;
    if (!repo || !repo.top || !fs.existsSync(path.join(repo.top, 'docs'))) return '';
    const lines = require('../lib/card').resumeLines(resume.ctxOf(h, 'session-start'), { bound: false });
    return Array.isArray(lines) ? lines.join('\n') : '';
  } catch (err) {
    return '';
  }
}

/** SessionStart: write hook-env.json, print the resume card. Without a feature: only the lost-documents warning, if any. */
function run(h) {
  const version = readVersion(h.pluginRoot);
  if (h.personalDir) writeHookEnv(h.personalDir, version, h.now);
  if (h.armed && h.armed.state === 'none') {
    const warning = lostDocsText(h);
    return warning === '' ? h.out.pass() : h.out.text(warning);
  }
  if (!h.armed || h.armed.state === 'broken') return h.out.pass();
  const ctx = resume.ctxOf(h, 'session-start');
  const text = resume.card(ctx, {
    source: String(h.input.source || 'startup'),
    sessionId: h.input.session_id,
    alive: { nodeVersion: process.version, pluginVersion: ctx.version },
  });
  return text === '' ? h.out.pass() : h.out.text(text);
}

module.exports = { blocking: false, scope: 'always', run, writeHookEnv };
