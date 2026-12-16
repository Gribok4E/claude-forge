'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { targets } = require('../scripts/lib/shellwrites');

const HOME = path.resolve('/srv/people/dev');
let top;

test.before(() => {
  top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge writes ')));
  for (const dir of ['src', 'docs/feat/ui', '.git']) fs.mkdirSync(path.join(top, dir), { recursive: true });
  fs.writeFileSync(path.join(top, '.git', 'HEAD'), 'ref: refs/heads/main\n');
});

test.after(() => fs.rmSync(top, { recursive: true, force: true }));

function seen(command, more) {
  return targets(command, Object.assign({ cwd: top, home: HOME }, more)).map((item) => path.relative(top, item.path).split(path.sep).join('/'));
}

function same(command, list, more) {
  assert.deepStrictEqual(seen(command, more), list, command);
}

test('redirects and heredocs name their file', () => {
  same('echo hi > src/app.cs', ['src/app.cs']);
  same('echo hi >> src/app.cs', ['src/app.cs']);
  same('echo hi>src/app.cs', ['src/app.cs']);
  same('echo hi >| src/app.cs', ['src/app.cs']);
  same('dotnet test &> src/out.txt', ['src/out.txt']);
  same('dotnet test >& src/out.txt', ['src/out.txt']);
  same('dotnet test 2> err.txt 1> out.txt', ['err.txt', 'out.txt']);
  same('cat > src/app.cs <<EOF\nclass A { int x => 1 > 0; }\nEOF', ['src/app.cs']);
  same("cat <<'EOF' > 'src/my app.cs'\nit's > not-a-file\nEOF\necho x > b.cs", ['src/my app.cs', 'b.cs']);
  same('cat <<-E > a.cs\n\tx > y\n\tE\necho z > c.cs', ['a.cs', 'c.cs']);
  same('{ echo a; echo b; } > src/a.cs', ['src/a.cs']);
  same('for f in 1 2; do echo $f; done > a.cs', ['a.cs']);
  same('echo "$(echo x > a.cs)"', ['a.cs']);
  same('echo `echo x > a.cs`', ['a.cs']);
  same('bash -c "echo x > a.cs"', ['a.cs']);
  same("eval 'echo x > a.cs'", ['a.cs']);
  same('> src/app.cs', ['src/app.cs']);
});

test('tee, sed -i, cp and mv name their files', () => {
  same('echo hi | tee src/app.cs', ['src/app.cs']);
  same('echo hi | sudo tee -a src/a.cs src/b.cs > /dev/null', ['src/a.cs', 'src/b.cs']);
  same("sed -i '' s/App/Bad/ src/app.cs", ['src/app.cs']);
  same("sed -i.bak 's/a/b/' src/app.cs", ['src/app.cs']);
  same("sed -i .bak 's/a/b/' src/app.cs", ['src/app.cs']);
  same("sed -E -i 's/a/b/' src/a.cs src/b.cs", ['src/a.cs', 'src/b.cs']);
  same("sed -ni -e 's/a/b/' src/a.cs", ['src/a.cs']);
  same("sed --in-place=.b --expression='s/a/b/' src/a.cs", ['src/a.cs']);
  same('/bin/cp /tmp/x src/app.cs', ['src/app.cs']);
  same('cp -R -- /tmp/a.cs /tmp/b.cs src', ['src/a.cs', 'src/b.cs']);
  same('cp -t src /tmp/a.cs', ['src/a.cs']);
  same('mv /tmp/x src/app.cs', ['src/app.cs']);
  same('FOO=1 command mv -f /tmp/x.cs src/', ['src/x.cs']);
  same('if true; then mv /tmp/x a.cs; fi', ['a.cs']);
  same('find src -name "*.cs" -exec sed -i s/a/b/ {} +', ['src/*.cs']);
  same('ls | xargs -I{} cp {} src/', ['src/x.md']);
});

test('a cd, a subshell, ~, $PWD and $HOME are followed', () => {
  same('cd src && echo x > a.cs', ['src/a.cs']);
  same('(cd src; echo x > a.cs); echo y > b.cs', ['src/a.cs', 'b.cs']);
  same('echo x > $PWD/a.cs', ['a.cs']);
  same('cd "$D" && echo x > a.cs', []);
  const first = (command) => targets(command, { cwd: top, home: HOME })[0].path;
  assert.strictEqual(first('cd "$D"; cd /x && echo x > a.cs'), path.resolve('/x/a.cs'));
  assert.strictEqual(first('echo x > ~/a.txt'), path.join(HOME, 'a.txt'));
  assert.strictEqual(first('echo x > "${HOME}/a.txt"'), path.join(HOME, 'a.txt'));
});

test('a name that is not known: skipped, or judged by its folder', () => {
  for (const command of ['echo x > $F', 'echo x > "$(mktemp)"', 'cp a.cs "$T"', 'sed -i s/a/b/ "$f"', 'echo x > $TMPX/a.cs']) same(command, []);
  same('echo x > src/$n.cs', ['src/$n.cs']);
  same('echo x > docs/feat/$n', ['docs/feat/x.md']);
  same('echo x > out$n', ['x.md']);
  same('cp /tmp/* docs/feat/', ['docs/feat/x.md']);
  same('cp -r src docs/feat/ui', ['docs/feat/ui/x.md']);
});

test('git apply: the files of the patch, else the whole repo', () => {
  const patch = path.join(top, 'p.diff');
  fs.writeFileSync(patch, 'diff --git a/docs/feat/spec.md b/docs/feat/spec.md\n--- a/docs/feat/spec.md\n+++ b/docs/feat/spec.md\n@@ -1 +1 @@\n-a\n+b\n--- a/src/old.cs\n+++ /dev/null\n');
  same('git apply p.diff', ['docs/feat/spec.md', 'src/old.cs']);
  same('cd src && git apply -v ../p.diff', ['docs/feat/spec.md', 'src/old.cs']);
  same('git apply --check p.diff', []);
  same('git apply --stat p.diff', []);
  same('git apply --stat --apply p.diff', ['docs/feat/spec.md', 'src/old.cs']);
  same('git apply /no/such.diff', ['']);
  same('git diff HEAD~1 | git apply -R', ['']);
  same('git -C src apply <<EOF\n+++ b/x\nEOF', ['']);
  same('cat > p.diff <<EOF\nx\nEOF\ngit apply p.diff', ['p.diff', '']);
});

test('reading commands and text are no write', () => {
  for (const command of [
    'ls 2>/dev/null', 'ls > /dev/null 2>&1', 'ls &>/dev/null', 'ls 2>&1 | head', 'ls >&2', 'echo x 1>&2', 'cat < src/app.cs', 'cat <<< "a > b"',
    'grep -n "a > b" src/app.cs', "awk '$1 > 5' a.txt", 'echo "x > y.cs"', "echo 'tee a.cs'", 'echo a \\> b', 'ls # > a.cs', '[[ 2 > 1 ]] && ls', 'if [[ a > b ]]; then ls; fi',
    '(( 2 > 1 )) && ls', 'echo $((2 > 1))', "sed -n '1,5p' src/app.cs", "sed 's/a/b/' src/app.cs", 'sed -e s/a/i/ a.cs', 'cp', 'cp a.cs', 'cp --help', 'git commit -m "cp a > b"',
    'git commit -m "$(cat <<\'EOF\'\nIt\'s a > b\nEOF\n)"', 'git diff > /dev/null', 'git apply --numstat p.diff', 'diff <(ls a) <(ls b)', 'which tee cp mv', 'man sed', 'git log --grep=apply',
    'echo "${X:->a}"', '', 'ls | tee /dev/stderr',
  ]) same(command, []);
});

test('PowerShell: a backslash is a separator', () => {
  same('"x" > docs\\feat\\spec.md', ['docs/feat/spec.md'], { powershell: true });
  same('ls 2>$null > $null', [], { powershell: true });
});

test('broken and deep input ends without an error', () => {
  for (const command of ['echo "x > a', "echo 'x", 'echo $(', 'echo `', 'cat <<EOF', 'x >', 'x > ;', ')))', '((', '[[', '${', 'echo ${a', '$('.repeat(5000), '('.repeat(5000), '"$('.repeat(3000), undefined, null]) {
    assert.ok(Array.isArray(targets(command, { cwd: top, home: HOME })), String(command).slice(0, 20));
  }
  assert.ok(targets(Array.from({ length: 500 }, (x, i) => `echo > f${i}`).join('\n'), { cwd: top }).length <= 50);
});
