'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SELF = __filename;

/**
 * A fake `docker` program in a temp folder: makeFakeDocker(rules) -> { dir, env, calls(), setRules(rules), cleanup() }.
 * rules: [{ args, code, stdout, stderr, sleepMs }]. The first rule whose `args` text starts the argument line wins. No rule: exit 1.
 * env.PATH holds only the temp folder, so the real docker is never started.
 */
function makeFakeDocker(rules) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge fake docker-')));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(bin, 'docker.cmd'), `@"${process.execPath}" "${SELF}" "${dir}" %*\r\n`);
  } else {
    fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\nexec "${process.execPath}" "${SELF}" "${dir}" "$@"\n`, { mode: 0o755 });
  }
  const setRules = (list) => fs.writeFileSync(path.join(dir, 'rules.json'), JSON.stringify(list || []));
  setRules(rules);
  return {
    dir,
    env: { PATH: bin },
    setRules,
    calls() {
      try {
        return fs.readFileSync(path.join(dir, 'calls.log'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
      } catch (err) {
        return [];
      }
    },
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** An env whose PATH holds one empty folder: no docker program at all. { env, cleanup() }. */
function makeNoDocker() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge no docker-')));
  return { env: { PATH: dir }, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function main(dir, args) {
  const line = args.join(' ');
  fs.appendFileSync(path.join(dir, 'calls.log'), JSON.stringify(args) + '\n');
  const rules = JSON.parse(fs.readFileSync(path.join(dir, 'rules.json'), 'utf8'));
  const rule = rules.find((item) => line.startsWith(item.args));
  if (!rule) {
    process.stderr.write(`fake docker: no rule for: ${line}\n`);
    process.exit(1);
  }
  if (rule.sleepMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, rule.sleepMs);
  if (rule.stdout) process.stdout.write(rule.stdout);
  if (rule.stderr) process.stderr.write(rule.stderr);
  process.exit(rule.code || 0);
}

if (require.main === module && process.argv.length > 2) main(process.argv[2], process.argv.slice(3));

module.exports = { makeFakeDocker, makeNoDocker };
