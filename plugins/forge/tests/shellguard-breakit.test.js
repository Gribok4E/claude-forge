'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const shellguard = require('../scripts/lib/shellguard');

const PLUGIN_ROOT = path.resolve(__dirname, '..');
const RULES = shellguard.loadRules(PLUGIN_ROOT);
const HOME = '/Users/dev';
const ROOT = '/Users/dev/Repos/claude-forge/plugins/forge';
const PERSONAL = '/private/tmp/sg/home';
const CTX = { armed: true, pluginRoot: ROOT, commonDir: '/w/repo/.git', personalDir: PERSONAL, rules: RULES, home: HOME };
const TYPED = 'typed' + '.js';
const PUSH = 'git ' + 'push';

function id(command, ctx) {
  const hit = shellguard.check(command, ctx || CTX).hit;
  return hit ? `${hit.id}:${hit.decision}` : null;
}

test('BK-016: a command word with a folder, quotes or a backslash is read as the bare word', () => {
  assert.deepStrictEqual(shellguard.split('/bin/rm -rf ~'), ['rm -rf ~']);
  assert.deepStrictEqual(shellguard.split('"rm" -rf ~'), ['rm -rf ~']);
  assert.deepStrictEqual(shellguard.split('r\\m -rf ~'), ['rm -rf ~']);
  assert.deepStrictEqual(shellguard.split('/usr/bin/env rm -rf ~'), ['env rm -rf ~', 'rm -rf ~']);
  for (const command of ['/bin/rm -rf ~', '"rm" -rf ~', 'r\\m -rf ~']) assert.strictEqual(id(command), 'rm-recursive:guard', command);
  assert.strictEqual(id('/usr/local/bin/kubectl apply -f x.yaml'), 'kube:guard');
  assert.strictEqual(id('/usr/local/bin/terraform destroy'), 'terraform:guard');
  assert.strictEqual(id('/usr/bin/sudo whoami'), 'install:guard');
  assert.strictEqual(id('C:\\tools\\kubectl.exe apply -f a.yml'), 'kube:guard');
  assert.strictEqual(shellguard.dynamicHead('"$(which git)" push'), '"$(which git)" push');
  assert.deepStrictEqual(shellguard.forgectlCalls('/x/bin/forgectl status').map((call) => call.command), ['status']);
  for (const command of ['./dev test', 'bin/build.sh', '"./my tool" --x']) assert.strictEqual(id(command), null, command);
});

test('BK-017: git config from env, --config-env and include files is denied', () => {
  for (const command of ['GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0=push git p', 'git --config-env=alias.p=PUSHV p']) {
    assert.strictEqual(id(command), 'git-config-env:deny', command);
  }
  assert.strictEqual(id('git config include.path /tmp/a.cfg'), 'git-include:deny');
  assert.strictEqual(id('git -c include.path=/tmp/a.cfg p origin HEAD'), 'git-include:deny');
  assert.strictEqual(id("printf '[alias]\\n\\tp = push\\n' >> ~/.gitconfig"), 'git-config-env:deny');
  assert.strictEqual(id('GIT_CONFIG_NOSYSTEM=1 git status'), null);
  assert.strictEqual(id('git config --get include.path'), null);
});

test('BK-018: $( ) or backticks as the git word before push is denied in the main session', () => {
  assert.strictEqual(id(`$(which git) ${PUSH.split(' ')[1]}`), 'git-push-var:deny');
  assert.strictEqual(id('`which git` ' + PUSH.split(' ')[1]), 'git-push-var:deny');
  assert.strictEqual(id('$(which git) status'), null);
});

test('BK-019: plugin and personal folders spelled with ~, $HOME, ${HOME}, /tmp for /private/tmp, a glob or a real path', () => {
  const hook = `${ROOT.replace(HOME, '~')}/scripts/hooks/pre-shell.js`;
  for (const command of [`echo x > ${hook}`, `cat ${hook}`, `cat $HOME/Repos/claude-forge/plugins/forge/rules/danger.json`, `cat "\${HOME}/Repos/claude-forge/plugins/forge/rules/danger.json"`,
    'cat /Users/*/Repos/claude-forge/plugins/f?rge/rules/danger.json']) {
    assert.strictEqual(id(command), 'plugin-folder:deny', command);
  }
  for (const command of ['echo x > /tmp/sg/home/config.json', 'echo x > /private/tmp/sg/hom?/config.json', 'echo x > /tmp/s[g]/home/config.json']) {
    assert.strictEqual(id(command), 'personal-folder:deny', command);
  }
  for (const command of ['cat ~/Repos/claude-forge/README.md', 'cat /Users/*/Repos/other/x', 'ls /tmp/sg/homework', 'echo $HOME']) assert.strictEqual(id(command), null, command);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-'));
  try {
    fs.mkdirSync(path.join(base, 'real'));
    fs.symlinkSync(path.join(base, 'real'), path.join(base, 'link'));
    const ctx = Object.assign({}, CTX, { personalDir: path.join(base, 'link') });
    assert.strictEqual(id(`echo x > ${fs.realpathSync(path.join(base, 'real'))}/config.json`, ctx), 'personal-folder:deny');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('BK-019: with ctx.cwd a relative path to a folder of forge is seen', () => {
  const ctx = Object.assign({}, CTX, { cwd: '/private/tmp/sg/repo' });
  assert.strictEqual(id('echo x > ../home/config.json', ctx), 'personal-folder:deny');
  assert.strictEqual(id('cd .. && echo x > home/config.json', ctx), 'personal-folder:deny');
  assert.strictEqual(id('echo x > ../homework/a.txt', ctx), null);
});

test('BK-070: movedDirs reads GIT_DIR= and GIT_WORK_TREE= as a folder the command works in', () => {
  const cwd = path.resolve('/w/a');
  assert.deepStrictEqual(shellguard.movedDirs(`GIT_DIR=/r/.git ${PUSH}`, cwd, '/h').dirs, [path.resolve('/r/.git')]);
  assert.deepStrictEqual(shellguard.movedDirs(`export GIT_DIR=/r/.git; ${PUSH}`, cwd, '/h').dirs, [path.resolve('/r/.git')]);
  assert.deepStrictEqual(shellguard.movedDirs(`env GIT_WORK_TREE="~/t" ${PUSH}`, cwd, '/h').dirs, [path.resolve('/h/t')]);
  assert.deepStrictEqual(shellguard.movedDirs(`cd ../b && GIT_DIR=.git ${PUSH}`, cwd, '/h').dirs, [path.resolve('/w/b'), path.resolve('/w/b/.git')]);
  assert.strictEqual(shellguard.movedDirs(`GIT_DIR=$X ${PUSH}`, cwd, '/h').unknown, true);
  assert.deepStrictEqual(shellguard.movedDirs('MY_GIT_DIR=/r npm test', cwd, '/h'), { dirs: [], unknown: false });
});

test('BK-071: gh publish actions with global flags and more verbs', () => {
  for (const command of ['gh -R o/r pr create --fill', 'gh --repo o/r pr create --fill', 'gh pr --repo o/r create', 'gh pr review 1 --approve', 'gh issue create --title x', 'gh gist create f', 'gh secret set X']) {
    assert.strictEqual(id(command), 'publish:guard', command);
  }
  for (const command of ['gh -R o/r pr view 1', 'gh issue list', 'gh pr checks 1']) assert.strictEqual(id(command), null, command);
});

test('BK-073: db-remote reads every host, conninfo host= and PGHOST', () => {
  assert.strictEqual(id('psql -h localhost -h prod-db.corp.example -c "drop table x"'), 'db-remote:guard');
  assert.strictEqual(id('psql "host=prod-db.corp.example dbname=app" -c "select 1"'), 'db-remote:guard');
  assert.strictEqual(id('sqlcmd -S localhost -S prod-db.corp.example -Q "select 1"'), 'db-remote:guard');
  assert.strictEqual(id('PGHOST=prod-db.corp.example psql -c "select 1"'), 'db-remote-env:guard');
  assert.strictEqual(id('PGHOST=localhost psql -c "select 1"'), null);
});

test('BK-074: SQL Server LocalDB and the other loopback names are local', () => {
  for (const command of ['sqlcmd -S "(localdb)\\MSSQLLocalDB" -Q "select 1"', 'sqlcmd -S (localdb)\\MSSQLLocalDB -Q "select 1"', 'sqlcmd -S (LocalDB)\\v11.0 -E',
    'psql -h 0.0.0.0', 'psql -h 127.0.0.2', 'psql -h api.localhost', 'psql -h host.docker.internal', 'sqlcmd -S localhost\\SQLEXPRESS -E']) {
    assert.strictEqual(id(command), null, command);
  }
});

test('BK-115: git push as text after node or in a .sh name is not a push', () => {
  for (const command of [`node build.js && echo "next: ${PUSH}"`, `cat deploy.sh | grep "${PUSH}"`, `python3 tool.py; echo '${PUSH}'`]) assert.strictEqual(id(command), null, command);
  for (const command of [`python3 -c "import os;os.system('${PUSH}')"`, `node -e "require('child_process').execSync('${PUSH}')"`, `bash -c "echo hi && ${PUSH}"`,
    `python3 <<EOF\nimport os\nos.system('${PUSH}')\nEOF`, `/usr/bin/python3 -c "import os;os.system('${PUSH}')"`]) {
    assert.match(id(command) || '', /^git-push(?:-inline)?:deny$/, command);
  }
});

test('a script text that names TypeError or typeof after a backtick is not the approval file; a lookup of it still is', () => {
  for (const command of ['node -e "const t=[\'\\`TypeError: expects a string\\`\',\'\\`typeof x\\`\'];console.log(t)"', 'node -e "console.log(`TypeScript 5`)"']) {
    assert.strictEqual(id(command), null, command);
  }
  for (const command of ['node $(ls scripts/typ*) approve', 'node `find . -name typ\\*` approve', 'node -e "`TypeError`" $(echo scripts/typed) approve']) {
    assert.strictEqual(id(command), 'typed-dynamic:deny', command);
  }
});

test('BK-116: a project file scripts/typed.js is not the plugin file', () => {
  for (const command of [`node scripts/${TYPED}`, `cat src/scripts/${TYPED}`]) assert.strictEqual(id(command), null, command);
  for (const command of [`node ${ROOT}/scripts/${TYPED} approve`, `node "$CLAUDE_PLUGIN_ROOT/scripts/${TYPED}" pause`, `node ~/.claude/plugins/cache/forge/forge/1.0.0/scripts/${TYPED} pause`,
    `node ${TYPED} approve`, `node "$D"/scripts/${TYPED} approve`]) {
    assert.ok(/^typed-(?:js|dynamic):deny$/.test(id(command)), command);
  }
});
