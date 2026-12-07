'use strict';
const fs = require('node:fs');
const path = require('node:path');
const gitdir = require('../lib/gitdir');
const config = require('../lib/config');

function run(ctx) {
  const dir = ctx.personal;
  const probe = path.join(dir, `doctor.tmp-${process.pid}-${Date.now()}`);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(probe, '');
    fs.rmSync(probe, { force: true });
  } catch (err) {
    return { status: 'fail', line: `the personal folder is not writable: ${dir}`, fix: `check the rights of ${dir} (${err.code || err.message})` };
  }
  if (fs.existsSync(path.join(dir, '.git'))) {
    return { status: 'fail', line: `the personal folder is a git repository: ${dir}`, fix: `remove ${path.join(dir, '.git')}: this folder holds personal data and is never committed` };
  }
  const loaded = config.loadInfo(dir);
  if (loaded.error) {
    return { status: 'fail', line: 'config.json is broken: forge uses the defaults', fix: `fix or delete ${path.join(dir, 'config.json')}: ${loaded.error}` };
  }
  const outer = gitdir.findRepo(dir);
  if (outer) {
    return { status: 'warn', line: `the personal folder is inside the git repository ${outer.top}`, fix: 'do not commit it: add it to the ignore file of that repository' };
  }
  const hasConfig = fs.existsSync(path.join(dir, 'config.json'));
  return { status: 'ok', line: `${dir} is writable, ${hasConfig ? 'config.json parses' : 'no config.json (defaults)'}`, fix: '' };
}

module.exports = { name: 'personal-folder', quick: true, run };
