#!/usr/bin/env node
'use strict';
const fs = require('node:fs');

const GOOD = 0;
const BAD = 1;
const ABORT = 128;

/** Test step of "git bisect run": node wave-step.js <wave file>. Runs the wave test in the current folder. Exit 0 green, 1 red, 128 when it cannot run. */
async function main(argv) {
  const file = argv[0];
  if (typeof file !== 'string' || file === '') return ABORT;
  const record = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  if (!record || typeof record.main !== 'string') return ABORT;
  const { createCtx } = require('./lib/ctx');
  const ctx = createCtx({ cwd: record.main, origin: 'cli', command: 'wave-step', stream: { write() { return true; } } });
  if (!ctx.feature || ctx.feature.name !== record.feature) return ABORT;
  const result = await require('./lib/wavemerge').waveTest(ctx, process.cwd());
  return result.status === 'green' ? GOOD : BAD;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, (err) => {
    process.stderr.write(`wave-step: ${err && err.message ? err.message : err}\n`);
    process.exitCode = ABORT;
  });
}

module.exports = { main };
