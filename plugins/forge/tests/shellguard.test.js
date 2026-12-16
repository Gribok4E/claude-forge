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
  assert.deepStrictEqual(RULES.always.map((rule) => rule.id), ['typed-js', 'typed-dynamic', 'forgectl-lookup', 'control-folder', 'control-folder-built', 'personal-folder', 'plugin-folder']);
  const deny = RULES.rules.filter((rule) => rule.decision === 'deny').map((rule) => rule.id).sort();
  assert.deepStrictEqual(deny, ['git-add-all', 'git-add-commit', 'git-alias', 'git-commit-n', 'git-config-env', 'git-dynamic', 'git-include','git-internals', 'git-no-verify', 'git-push', 'git-push-force', 'git-push-inline', 'git-push-other', 'git-push-var', 'git-push-xargs']);
});

test('danger.json: the exact texts of the spec', () => {
  const text = (id) => RULES.always.concat(RULES.rules).find((rule) => rule.id === id).text;
  assert.strictEqual(text('typed-js'), 'forge: typed.js runs only from a command typed by the user. Nothing changed. Do not try another way. Tell the user the exact line to type, for example: /forge:approve <gate> <id>');
  const control = 'forge: this command names a folder of forge. Only forgectl reads and writes it. Use: forgectl status , forgectl next , forgectl note "<text>"';
  for (const id of ['control-folder', 'control-folder-built', 'personal-folder', 'plugin-folder']) assert.strictEqual(text(id), control);
  assert.strictEqual(text('typed-dynamic'), text('typed-js'));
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

test('plugin-folder: the deny text points to the Read tool with the full plugin path', () => {
  const hit = shellguard.check(`cat "${PLACES.root}/templates/design.md"`, CTX).hit;
  assert.strictEqual(hit.id, 'plugin-folder');
  assert.strictEqual(hit.text, `forge: the shell does not read or change the plugin files. Nothing changed. To read a plugin file, use the Read tool with its full path, for example ${PLACES.root}/templates/design.md . Guides: forgectl guide <name>`);
  assert.ok(!/control folder|Only forgectl reads/.test(hit.text));
  assert.strictEqual(shellguard.check(`ls "${PLACES.root}/"`, CTX).hit.id, 'plugin-folder');
  assert.strictEqual(shellguard.check(`echo x > "${PLACES.root}/rules/danger.json"`, CTX).hit.decision, 'deny');
  assert.strictEqual(shellguard.check(`cat "${PLACES.common}/forge/x"`, CTX).hit.text, RULES.always.find((rule) => rule.id === 'control-folder').text);
  assert.match(shellguard.messages['S-PLUGIN']({ root: '<plugin root>' }), /<plugin root>\/templates\/design\.md/);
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

test('commitCalls: the folder of each commit from a cd before it and git -C; unknown when it cannot be known', () => {
  const calls = (command) => shellguard.commitCalls(command).map((call) => [call.dirs, call.unknown, call.paths]);
  assert.deepStrictEqual(calls('git commit -m x a.cs'), [[[], false, ['a.cs']]]);
  assert.deepStrictEqual(calls('cd src && git commit -m x a.cs'), [[['src'], false, ['a.cs']]]);
  assert.deepStrictEqual(calls('cd src; cd "my dir" && git -C sub commit -m x a.cs'), [[['src', 'my dir', 'sub'], false, ['a.cs']]]);
  assert.deepStrictEqual(calls('cd src && env A=1 git commit a.cs').pop(), [['src'], false, ['a.cs']]);
  for (const command of ['cd $D && git commit a.cs', 'cd - && git commit a.cs', 'popd; git commit a.cs', 'git -C "$X" commit a.cs', 'git --work-tree=x commit a.cs']) {
    assert.ok(shellguard.commitCalls(command).some((call) => call.unknown), command);
  }
  assert.ok(shellguard.commitCalls('sh -c "cd src && git commit a.cs"').some((call) => call.unknown), 'nested cd');
  assert.deepStrictEqual(shellguard.commitCalls('git status'), []);
});

test('writeForm: a command that writes a file; reading commands give null', () => {
  for (const command of ["sed -i '' s/1/2/ app.js", 'echo x > app.js', 'echo a >> b', 'cat a | tee out.txt', 'cp a b', 'rm a.js', 'git checkout -- a.js', 'git -C x apply p.diff',
    'git stash', "node -e \"require('fs').writeFileSync('a', '1')\"", "python3 -c \"open('a','w').write('x')\"", 'find . -name x -exec rm {} \\;', 'sudo mv a b']) {
    assert.ok(shellguard.writeForm(command), command);
  }
  for (const command of ['git diff 2>/dev/null', 'git log --oneline | head', 'grep -rn "a>b" src', 'ls &> /dev/null', 'cmd 1>&2', 'git status', 'git stash list',
    'git branch --show-current', 'forgectl review-check add rows.json', 'rg foo > /dev/null', 'cat <<EOF']) {
    assert.strictEqual(shellguard.writeForm(command), null, command);
  }
});

test('messages', () => {
  assert.strictEqual(shellguard.messages['S-NOWRITE']({ role: 'reviewer', segment: 'echo x > a.js' }), 'forge: role reviewer writes no file (echo x > a.js). Put what you found into your final message for the main thread.');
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

test('round 3: write forms of the write-none roles', () => {
  for (const command of ['echo x >|src/app.cs', 'sort -o src/app.cs src/app.cs', 'curl -o src/app.cs http://x', 'awk -i inplace 1 src/app.cs', 'ex -sc "wq" src/app.cs',
    'cat a | sponge src/app.cs', 'tar -xf a.tar', 'unzip a.zip', 'git worktree add ../x', "python3 -c \"import shutil;shutil.copy('a','b')\"", "python3 -c \"import os;os.rename('a','b')\""]) {
    assert.ok(shellguard.writeForm(command), command);
  }
  for (const command of ['sort a.txt', 'curl http://x', 'tar -tf a.tar', 'git worktree list', 'awk 1 a.txt']) assert.strictEqual(shellguard.writeForm(command), null, command);
});

test('round 3: forgectlCalls sees a path, a lookup and node with cli.js; dynamicHead finds a variable or $( ) command word', () => {
  const names = (command) => shellguard.forgectlCalls(command).map((call) => call.command);
  assert.deepStrictEqual(names('bin/forgectl propose spec'), ['propose']);
  assert.deepStrictEqual(names('/x/forgectl.cmd propose spec'), ['propose']);
  assert.deepStrictEqual(names('"$(command -v forgectl)" propose spec'), ['propose']);
  assert.deepStrictEqual(names('$(which forgectl) propose spec'), ['propose']);
  assert.deepStrictEqual(names('node "$(command -v forgectl)" propose spec'), ['propose']);
  assert.deepStrictEqual(names('node /p/scripts/cli.js propose spec'), ['propose']);
  assert.deepStrictEqual(names('node cli.js test'), []);
  assert.deepStrictEqual(names('node scripts/build.js'), []);
  assert.strictEqual(shellguard.dynamicHead('$(which forgectl) propose spec'), '$(which forgectl) propose spec');
  assert.strictEqual(shellguard.dynamicHead('ls && $CMD x'), '$CMD x');
  assert.strictEqual(shellguard.dynamicHead('X=$(pwd) npm test'), null);
  assert.strictEqual(shellguard.dynamicHead('npm test'), null);
});

test('round 3: commitScope reads --pathspec-from-file and --pathspec-nul as the whole work tree', () => {
  for (const command of ['git commit -m x --pathspec-from-file=f', 'git commit -m x --pathspec-from-file f', 'git commit -m x --pathspec-nul --pathspec-from-file=f']) {
    assert.deepStrictEqual(shellguard.commitScope([command]), { all: true, paths: [] }, command);
  }
});

test('round 3: movedDirs gives cd targets in order, git -C, --git-dir and --work-tree; a variable is unknown', () => {
  const cwd = path.resolve('/w/a');
  assert.deepStrictEqual(shellguard.movedDirs('cd ../b && cd c && git status', cwd, '/h'), { dirs: [path.resolve('/w/b'), path.resolve('/w/b/c')], unknown: false });
  assert.deepStrictEqual(shellguard.movedDirs('git -C /r status; git --git-dir=/s/.git log; git --work-tree ~/t diff', cwd, '/h'), { dirs: [path.resolve('/r'), path.resolve('/s/.git'), path.resolve('/h/t')], unknown: false });
  assert.strictEqual(shellguard.movedDirs('cd "$D" && git status', cwd, '/h').unknown, true);
  assert.strictEqual(shellguard.movedDirs('git -C $(pwd) status', cwd, '/h').unknown, true);
  assert.deepStrictEqual(shellguard.movedDirs('npm test', cwd, '/h'), { dirs: [], unknown: false });
});

test('round 3: anywhere rules read the whole command, so code with ; inside quotes is seen', () => {
  const p = 'pu' + 'sh';
  for (const command of [`python3 -c "import os;os.system('git ${p}')"`, `python3 -c "import os; os.system('git ${p} origin main')"`, `node -e "const c=require('child_process');c.execSync('git ${p}')"`]) {
    const hit = shellguard.check(command, CTX).hit;
    assert.ok(hit && hit.decision === 'deny', command);
  }
  assert.ok(shellguard.wide('a; b').includes('a; b'));
});

test('round 3: startDir reads a command as if a cd to that folder came first', () => {
  const ctx = Object.assign({}, CTX, { commonDir: '/r/.git', only: 'always' });
  assert.strictEqual(shellguard.check('echo x >> forge/feat/ledger.jsonl', ctx).hit, null);
  assert.strictEqual(shellguard.check('echo x >> forge/feat/ledger.jsonl', Object.assign({}, ctx, { startDir: '/r/.git' })).hit.id, 'control-folder');
  assert.strictEqual(shellguard.check('cd forge', Object.assign({}, ctx, { startDir: '/r/.git' })).hit.id, 'control-folder');
});
