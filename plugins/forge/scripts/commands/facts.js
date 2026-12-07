'use strict';
const fs = require('node:fs');
const path = require('node:path');
const cache = require('../lib/cache');
const manifest = require('../lib/manifest');
const paths = require('../lib/paths');

const USAGE = 'forgectl facts [show | get <key> | set <key> <value> | clear]';
const SECRET = /(password|pwd|secret|token|apikey)\s*[=:]/i;
const MAX_VALUE = 300;

function refuse(ctx, text, code) {
  (ctx.stderr || process.stderr).write(text + '\n');
  return code;
}

function usage(ctx) {
  return refuse(ctx, 'forgectl facts: usage: ' + USAGE, 2);
}

function unknownKey(ctx, key) {
  return refuse(ctx, `forgectl facts: unknown key "${key}". Keys: ${cache.FACT_KEYS.join(' ')}`, 2);
}

function isKey(key, withTime) {
  if (cache.FACT_KEYS.includes(key)) return true;
  return withTime && typeof key === 'string' && key.startsWith('time.') && cache.FACT_KEYS.includes(key.slice(5));
}

function cacheName(ctx) {
  return 'facts-' + paths.repoHash(ctx.repo);
}

function mtimeMs(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch (err) {
    return null;
  }
}

/** The first manifest file that explains a changed manifest hash, or null. */
function changedFile(top, stored, now, sinceMs) {
  const before = new Set(Array.isArray(stored.files) ? stored.files : []);
  const after = new Set(now.files);
  const moved = [...now.files.filter((f) => !before.has(f)), ...[...before].filter((f) => !after.has(f))].sort();
  if (moved.length > 0) return moved[0];
  const newer = now.files.filter((rel) => {
    const at = mtimeMs(path.join(top, ...rel.split('/')));
    return at !== null && sinceMs !== null && at > sinceMs;
  });
  return newer.length > 0 ? newer[0] : null;
}

function seconds(ms) {
  return typeof ms === 'number' && ms >= 0 ? `(${Math.round(ms / 1000)} s)` : '';
}

function durationOf(facts, key) {
  if (typeof facts[key].ms === 'number') return facts[key].ms;
  const timed = facts['time.' + key];
  return timed && typeof timed.value === 'number' ? timed.value : null;
}

function show(ctx) {
  const now = manifest.compute(ctx.repo.top);
  const stored = cache.get(ctx, cacheName(ctx)) || {};
  const facts = stored.facts && typeof stored.facts === 'object' ? stored.facts : {};
  const valid = (stored.manifest || null) === now.hash;
  const keys = cache.FACT_KEYS.filter((key) => facts[key]);
  const count = now.files.length;
  ctx.out.line(`facts for this repo (manifest ${now.hash.slice(7, 13)}, ${count} file${count === 1 ? '' : 's'})`);
  if (keys.length === 0) ctx.out.line('no facts yet');
  const width = Math.max(0, ...keys.map((key) => String(facts[key].value).length));
  for (const key of keys) {
    const fact = facts[key];
    if (valid) {
      ctx.out.line(`${key.padEnd(7)} valid  ${String(fact.value).padEnd(width)}  ${seconds(durationOf(facts, key))}`.trimEnd());
    } else {
      const file = changedFile(ctx.repo.top, stored, now, Date.parse(fact.t) || null);
      ctx.out.line(`${key.padEnd(7)} stale  (manifest changed${file ? ': ' + file : ''})`);
    }
  }
  return 0;
}

function get(ctx, key) {
  if (!isKey(key, true)) return key === undefined ? usage(ctx) : unknownKey(ctx, key);
  const fact = cache.getFact(ctx, key);
  if (!fact) {
    ctx.out.line('missing');
    return 1;
  }
  if (!fact.valid) {
    ctx.out.line('stale');
    return 1;
  }
  ctx.out.line(String(fact.value));
  return 0;
}

function set(ctx, key, words) {
  if (key === undefined) return usage(ctx);
  if (!isKey(key, false)) return unknownKey(ctx, key);
  const value = words.join(' ').replace(/\s*\r?\n\s*/g, ' ').trim();
  if (value === '') return usage(ctx);
  if (value.length > MAX_VALUE || SECRET.test(value)) {
    return refuse(ctx, 'forgectl facts: this value looks like a secret or is too long. Facts hold commands only.', 1);
  }
  cache.putFact(ctx, key, value);
  ctx.out.line(`fact ${key} saved`);
  return 0;
}

function clear(ctx) {
  const now = manifest.compute(ctx.repo.top);
  cache.put(ctx, cacheName(ctx), { v: 1, manifest: now.hash, files: now.files, facts: {} });
  ctx.out.line('facts cleared');
  return 0;
}

function run(ctx, argv) {
  const args = argv || [];
  const sub = args[0] === undefined ? 'show' : args[0];
  if (!ctx.repo) return refuse(ctx, 'forgectl: not inside a git repository', 3);
  if (sub === 'show' && args.length <= 1) return show(ctx);
  if (sub === 'get' && args.length <= 2) return get(ctx, args[1]);
  if (sub === 'set') return set(ctx, args[1], args.slice(2));
  if (sub === 'clear' && args.length === 1) return clear(ctx);
  return usage(ctx);
}

module.exports = {
  name: 'facts',
  summary: 'Show or set the cached commands of this repository (build, test, start ...)',
  usage: USAGE,
  needs: { repo: true, feature: false, alive: 'armed' },
  run,
};
