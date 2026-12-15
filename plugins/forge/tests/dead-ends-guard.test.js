'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const shellguard = require('../scripts/lib/shellguard');

const PLUGIN_ROOT = path.resolve(__dirname, '..');
const ROOT = '/Users/example/Repos/claude-forge/plugins/forge';
const CTX = {
  armed: true, pluginRoot: ROOT, commonDir: '/w/repo/.git', personalDir: '/private/tmp/sg/home', home: '/Users/example',
  rules: shellguard.loadRules(PLUGIN_ROOT),
};
const CONTROL = '.git/' + 'forge';

function id(command) {
  const hit = shellguard.check(command, CTX).hit;
  return hit ? `${hit.id}:${hit.decision}` : null;
}

test('a commit message or a grep pattern that only names a forge folder is no hit', () => {
  for (const command of [
    `git commit -m "Keep ${CONTROL} out of the backup"`,
    `git commit -q -m 'Never read ${CONTROL}/x' -m "second part" src/a.js`,
    `git commit --amend -m "Docs: ${CONTROL}"`,
    `grep -rn "${CONTROL}" docs src`,
    `grep -n '${ROOT}' README.md`,
  ]) assert.strictEqual(id(command), null, command);
});

test('every command that reads, writes or runs something in a forge folder is still denied', () => {
  for (const command of [
    `grep x ${CONTROL}/registry.json`,
    `grep -rn "x" ${CONTROL}`,
    `grep -rn "x" "${CONTROL}/a"`,
    `grep -n "x" .git/fo""rge/registry.json`,
    `grep -f "${CONTROL}/x" README.md`,
    `grep "x" README.md -f ${CONTROL}/x`,
    `grep "x" README.md --file=${CONTROL}/x`,
    `grep -rn "x" README.md > ${CONTROL}/x`,
    `git commit -F ${CONTROL}/x`,
    `git commit -m "a" -F "${CONTROL}/x"`,
    `git commit -m "a" "${CONTROL}/x"`,
    `git commit -m "$(cat ${CONTROL}/x)"`,
    `git commit -m "\`cat ${CONTROL}/x\`"`,
    `git commit -m "a"; rm -rf "${CONTROL}"`,
    `git commit -m "a" && cat "${CONTROL}/x"`,
    `git commit -m "a" | tee "${CONTROL}/x"`,
    `git commit # -m 'x\nrm -rf ${CONTROL}\n'`,
    `git commit -m "a\\" ; cat ${CONTROL}/x ; \\""`,
    `git commit -m “a” -m "x" "${CONTROL}/x"`,
    `git -C ${CONTROL} commit -m "x"`,
    `echo "x" > ${CONTROL}/y`,
    `bash -c "cat ${CONTROL}/x"`,
    `node -e "require('fs').rmSync('${CONTROL}')"`,
    `cat "${CONTROL}/registry.json"`,
  ]) assert.match(String(id(command)), /:deny$/, command);
});

test('a quoted text hides nothing from the other rules', () => {
  assert.strictEqual(id('git commit --no-verify -m "x"'), 'git-no-verify:deny');
});

test('the deny text of a rule with an allowed way says so; a rule without one still says stop', () => {
  const say = (command) => {
    const hit = shellguard.check(command, CTX).hit;
    return shellguard.messages['S-DENY']({ text: hit.text, segment: hit.segment, route: hit.route });
  };
  for (const command of ['git add a.js && git commit -m "x"', 'git add -A']) {
    assert.match(say(command), /Nothing ran\. Do it now the way this text says\.$/, command);
    assert.doesNotMatch(say(command), /Do not try another command/, command);
  }
  assert.match(say('git ' + 'push origin HEAD'), /Do not try another command for the same effect\. Tell the user\.$/);
});
