'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const USAGE = 'usage: node tests/run.js [part of a file name]...';

/** Names of the test files of a folder, sorted. filters: keep a name that holds one of the parts. */
function listTests(dir, filters = []) {
  let names = [];
  try {
    names = fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
  } catch (err) {
    return [];
  }
  return names
    .filter((name) => name.endsWith('.test.js'))
    .filter((name) => filters.length === 0 || filters.some((part) => name.includes(part)))
    .sort();
}

function countOf(text, word) {
  const found = new RegExp('^(?:#|\\u2139)\\s+' + word + '\\s+(\\d+)\\s*$', 'm').exec(text);
  return found ? Number(found[1]) : null;
}

/** Totals from the output of node --test (spec or TAP form): { tests, pass, fail, skipped } or null. */
function counts(text) {
  const result = { tests: countOf(text, 'tests'), pass: countOf(text, 'pass'), fail: countOf(text, 'fail'), skipped: countOf(text, 'skipped') };
  return Object.values(result).some((value) => value === null) ? null : result;
}

function childEnv() {
  const env = Object.assign({}, process.env);
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function startTests(dir, files, out) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--test', ...files], { cwd: dir, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let tail = '';
    const take = (chunk) => {
      const text = chunk.toString('utf8');
      tail = (tail + text).slice(-4000);
      out.write(text);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', (chunk) => out.write(chunk.toString('utf8')));
    child.on('error', (err) => resolve({ code: 127, tail: tail + '\n' + err.message }));
    child.on('close', (code) => resolve({ code: code === null ? 1 : code, tail }));
  });
}

/** Start node --test with the file list of a folder: { code, files, counts }. code: 0 green, 1 red, 2 no file. */
async function run(options = {}) {
  const dir = options.dir || __dirname;
  const out = options.out || process.stdout;
  const files = listTests(dir, options.filters || []);
  if (files.length === 0) {
    out.write(`tests: no test file found in ${dir}\n`);
    return { code: 2, files, counts: null };
  }
  const ended = await startTests(dir, files, out);
  const totals = counts(ended.tail);
  if (totals === null) {
    out.write(`tests: node --test exited ${ended.code} and printed no counts\n`);
    return { code: 1, files, counts: null };
  }
  out.write(`tests: ${totals.pass} pass, ${totals.fail} fail, ${totals.skipped} skipped (${files.length} files)\n`);
  const green = ended.code === 0 && totals.fail === 0 && totals.tests > 0;
  return { code: green ? 0 : 1, files, counts: totals };
}

async function main(argv, options = {}) {
  const out = options.out || process.stdout;
  if (argv.includes('--help') || argv.includes('-h')) {
    out.write(USAGE + '\n');
    return 0;
  }
  const result = await run({ dir: options.dir, out, filters: argv });
  return result.code;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

module.exports = { listTests, counts, run, main };
