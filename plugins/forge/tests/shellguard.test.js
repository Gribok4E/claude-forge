'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const shellguard = require('../scripts/lib/shellguard');

const PLUGIN_ROOT = path.resolve(__dirname, '..');
const SAMPLES = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', '02', 'shell-samples.json'), 'utf8'));
const RULES = shellguard.loadRules(PLUGIN_ROOT);
const PLACES = { root: '/opt/claude plugins/forge', common: '/work/my repo/.git/modules/sub', personal: '/home/someone/forge-home' };
const CTX = { armed: true, pluginRoot: PLACES.root, commonDir: PLACES.common, personalDir: PLACES.personal, rules: RULES };

function fill(command) {
  return command.split('{{root}}').join(PLACES.root).split('{{common}}').join(PLACES.common).split('{{personal}}').join(PLACES.personal);
}

function only(list, id) {
  const rule = RULES[list].find((item) => item.id === id);
  assert.ok(rule, 'no rule ' + id);
  return Object.assign({}, CTX, { rules: { v: 1, always: list === 'always' ? [rule] : [], rules: list === 'rules' ? [rule] : [], secrets: [] } });
}

test('danger.json: shape, unique ids, known decisions, a text for every rule', () => {
  assert.strictEqual(RULES.v, 1);
  const ids = RULES.always.concat(RULES.rules).map((rule) => rule.id);
  assert.strictEqual(new Set(ids).size, ids.length);
  for (const rule of RULES.always) assert.deepStrictEqual([rule.id, rule.decision, rule.where], [rule.id, 'deny', 'anywhere']);
  for (const rule of RULES.always.concat(RULES.rules)) {
    assert.ok(['guard', 'deny'].includes(rule.decision), rule.id);
    assert.ok(typeof rule.text === 'string' && rule.text.length > 10, rule.id);
    assert.ok(typeof rule.class === 'string' && rule.class !== '', rule.id);
    assert.ok(typeof rule.re === 'string' || Array.isArray(rule.whole), rule.id);
  }
  assert.deepStrictEqual(RULES.always.map((rule) => rule.id), ['typed-js', 'control-folder', 'personal-folder', 'plugin-folder']);
  const deny = RULES.rules.filter((rule) => rule.decision === 'deny').map((rule) => rule.id).sort();
  assert.deepStrictEqual(deny, ['git-add-all', 'git-add-commit', 'git-no-verify', 'git-push', 'git-push-force', 'git-push-other']);
});

test('danger.json: the exact texts of the spec', () => {
  const text = (id) => RULES.always.concat(RULES.rules).find((rule) => rule.id === id).text;
  assert.strictEqual(text('typed-js'), 'forge: typed.js runs only from a command typed by the user. Nothing changed. Do not try another way. Tell the user the exact line to type, for example: /forge:approve <gate>');
  const control = 'forge: this command names a folder of forge. Only forgectl reads and writes it. Use: forgectl status , forgectl next , forgectl note "<text>"';
  for (const id of ['control-folder', 'personal-folder', 'plugin-folder']) assert.strictEqual(text(id), control);
  assert.strictEqual(text('git-add-all'), 'stage explicit paths (git add <path> ...). This form also takes files that are not part of the task');
  assert.strictEqual(text('git-add-commit'), 'run git add and git commit as two calls. The secret scan reads the staged files before the commit');
  assert.strictEqual(text('git-branch-escape'), 'a new or renamed branch leaves the forge feature of this branch');
  const byClass = {
    destroy: 'this can delete work that is not yours',
    publish: 'forge never deploys, publishes or pushes. The user does that',
    install: 'forge installs nothing. Tools are listed at the design gate',
    weaken: 'this weakens a check of the user or of the repo',
  };
  for (const rule of RULES.rules) {
    if (byClass[rule.class]) assert.strictEqual(rule.text, byClass[rule.class], rule.id);
  }
});

test('split: separators, wrappers, env words, $( ) and backticks', () => {
  for (const item of SAMPLES.split) assert.deepStrictEqual(shellguard.split(item.command), item.segments, JSON.stringify(item.command));
  assert.deepStrictEqual(shellguard.split(undefined), []);
});

test('the fixture has at least 2 hits and 2 misses for every rule, and no sample for a rule that does not exist', () => {
  for (const list of ['always', 'rules']) {
    const ids = RULES[list].map((rule) => rule.id).sort();
    assert.deepStrictEqual(Object.keys(SAMPLES[list]).sort(), ids);
    for (const id of ids) {
      assert.ok(SAMPLES[list][id].hit.length >= 2, id + ' hits');
      assert.ok(SAMPLES[list][id].miss.length >= 2, id + ' misses');
    }
  }
});

for (const list of ['always', 'rules']) {
  for (const id of Object.keys(SAMPLES[list])) {
    test(`rule ${id}: hits and misses`, () => {
      const ctx = only(list, id);
      for (const sample of SAMPLES[list][id].hit) {
        const hit = shellguard.check(fill(sample), ctx).hit;
        assert.ok(hit, 'no hit: ' + sample);
        assert.strictEqual(hit.id, id);
        assert.ok(hit.segment.length > 0 && hit.segment.length <= 120);
      }
      for (const sample of SAMPLES[list][id].miss) assert.strictEqual(shellguard.check(fill(sample), ctx).hit, null, 'wrong hit: ' + sample);
    });
  }
}

test('check: daily commands hit no rule; a deny wins over a guard; the hit names class, decision, text and segment', () => {
  for (const command of SAMPLES.quiet) assert.strictEqual(shellguard.check(command, CTX).hit, null, command);
  for (const item of SAMPLES['deny-wins']) {
    const hit = shellguard.check(item.command, CTX).hit;
    assert.deepStrictEqual([hit.id, hit.decision], [item.id, 'deny'], item.command);
  }
  const hit = shellguard.check('cd x && git -C x clean -fd', CTX).hit;
  assert.deepStrictEqual(hit, { id: 'git-clean', class: 'destroy', decision: 'guard', text: 'this can delete work that is not yours', segment: 'git -C x clean -fd' });
});

test('check: the rules list runs only when armed; the always list runs everywhere; only limits the lists', () => {
  const free = Object.assign({}, CTX, { armed: false });
  assert.strictEqual(shellguard.check('git clean -fd', free).hit, null);
  assert.strictEqual(shellguard.check('cat .git/forge/registry.json', free).hit.id, 'control-folder');
  assert.strictEqual(shellguard.check('cat .git/forge/registry.json', Object.assign({}, CTX, { only: 'rules' })).hit, null);
  assert.strictEqual(shellguard.check('git clean -fd', Object.assign({}, CTX, { only: 'always' })).hit, null);
  assert.strictEqual(shellguard.check('git clean -fd && cat .git/forge/x', CTX).hit.id, 'control-folder');
});

test('check: a missing folder in ctx matches nothing; a long segment is cut; rules load from the plugin root', () => {
  const bare = { armed: true, rules: RULES };
  assert.strictEqual(shellguard.check('ls /', bare).hit, null);
  assert.strictEqual(shellguard.check('ls /anything/else', bare).hit, null);
  const long = shellguard.check('git clean -fd ' + 'x'.repeat(400), CTX).hit;
  assert.strictEqual(long.segment.length, 120);
  assert.ok(long.segment.endsWith('...'));
  assert.strictEqual(shellguard.check('git stash', { armed: true, pluginRoot: PLUGIN_ROOT }).hit.id, 'git-stash');
  assert.throws(() => shellguard.loadRules(path.join(PLUGIN_ROOT, 'no such folder')), { code: 'ERULES' });
  assert.throws(() => shellguard.check('ls', { armed: true, rules: { always: [{ id: 'x', re: '(', decision: 'deny', text: 't' }], rules: [] } }), { code: 'ERULES' });
});

test('check: a plugin root with regex characters and Windows separators is matched as text', () => {
  const ctx = Object.assign({}, CTX, { pluginRoot: 'C:\\Users\\dev\\plugins (x86)\\forge+1' });
  assert.strictEqual(shellguard.check('type "C:\\Users\\dev\\plugins (x86)\\forge+1\\rules\\danger.json"', ctx).hit.id, 'plugin-folder');
  assert.strictEqual(shellguard.check('type C:/users/dev/plugins (x86)/forge+1/hooks/hooks.json', ctx).hit.id, 'plugin-folder');
  assert.strictEqual(shellguard.check('type C:\\Users\\dev\\plugins (x86)\\forge1\\x', ctx).hit, null);
});

test('isPlainForgectl: only one plain call', () => {
  for (const command of SAMPLES.plain.yes) assert.strictEqual(shellguard.isPlainForgectl(command), true, command);
  for (const command of SAMPLES.plain.no) assert.strictEqual(shellguard.isPlainForgectl(command), false, JSON.stringify(command));
  assert.strictEqual(shellguard.isPlainForgectl(null), false);
});

test('forgectlCommand and forgectlCalls', () => {
  for (const item of SAMPLES.forgectl) assert.strictEqual(shellguard.forgectlCommand(item.command), item.name, item.command);
  const calls = shellguard.forgectlCalls('forgectl status && forgectl verify --task "T 1"');
  assert.deepStrictEqual(calls.map((call) => [call.command, call.argv]), [['status', ['status']], ['verify', ['verify', '--task', 'T 1']]]);
});

test('isGitCommit and commitScope', () => {
  for (const command of SAMPLES.commit.yes) assert.strictEqual(shellguard.isGitCommit(shellguard.split(command)), true, command);
  for (const command of SAMPLES.commit.no) assert.strictEqual(shellguard.isGitCommit(shellguard.split(command)), false, command);
  assert.strictEqual(shellguard.isGitCommit(null), false);
  for (const item of SAMPLES.scope) {
    assert.deepStrictEqual(shellguard.commitScope(shellguard.split(item.command)), { all: item.all, paths: item.paths }, item.command);
  }
});

test('messages', () => {
  assert.strictEqual(shellguard.messages['S-ROLE']({ role: 'reviewer', cmd: 'verify', list: 'note, status' }), 'forge: role reviewer may not run "forgectl verify". Allowed: note, status.');
  assert.strictEqual(shellguard.messages['S-ROLE']({ role: 'scout', cmd: 'note', list: '' }), 'forge: role scout may not run "forgectl note". Allowed: none.');
  assert.ok(shellguard.messages['S-DENY']({ text: 'T', segment: 'S' }).startsWith('forge: blocked: T (S).'));
});

test('check: a rule with "project" does not hit a Compose project that forge made', () => {
  const own = Object.assign({}, CTX, { projects: ['forge-feat', 'forge.feat_2'] });
  for (const command of ['docker compose -p forge-feat down -v', 'docker-compose --project-name forge-feat down --volumes', 'docker compose --project-name=forge.feat_2 down -v', 'docker compose -p "forge-feat" down -v']) {
    assert.strictEqual(shellguard.check(command, own).hit, null, command);
    assert.strictEqual(shellguard.check(command, CTX).hit.id, 'compose-down-volumes', command);
    assert.strictEqual(shellguard.check(command, Object.assign({}, CTX, { projects: 'forge-feat' })).hit.id, 'compose-down-volumes', 'a list is needed');
  }
  for (const command of ['docker compose -p forge-feat-2 down -v', 'docker compose -p shop down -v', 'docker compose down -v', 'docker compose -f forge-feat down -v', 'docker compose -p forge-feat down -v && docker compose -p shop down -v']) {
    assert.strictEqual(shellguard.check(command, own).hit.id, 'compose-down-volumes', command);
  }
  assert.strictEqual(shellguard.check('docker volume rm forge-feat', own).hit.id, 'docker-prune', 'other rules do not read the list');
});
