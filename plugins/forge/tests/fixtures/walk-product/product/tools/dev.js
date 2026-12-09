'use strict';
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');

function run(folder, verb) {
  const out = process.env.FORGE_RESULTS_DIR || path.join(root, '.dev', 'results', verb);
  fs.mkdirSync(out, { recursive: true });
  const dir = path.join(root, folder);
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.check.js')).sort().map((name) => path.join(dir, name));
  const result = spawnSync(process.execPath, [
    '--test', '--test-reporter=junit', `--test-reporter-destination=${path.join(out, `${folder}.xml`)}`, '--test-reporter=dot', '--test-reporter-destination=stdout', ...files,
  ], { cwd: root, stdio: 'inherit' });
  return result.status === 0 ? 0 : 1;
}

const verbs = {
  doctor: () => 0,
  check: () => run('tests', 'check'),
  test: () => run('tests', 'test'),
  e2e: () => run('e2e', 'e2e'),
  verify: () => run('tests', 'verify') || run('e2e', 'verify'),
  down: () => 0,
};
const verb = process.argv[2];
if (!verbs[verb]) {
  console.error(`usage: ./dev <${Object.keys(verbs).join('|')}>`);
  process.exit(2);
}
process.exit(verbs[verb]());
