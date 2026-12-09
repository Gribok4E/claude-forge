'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const helper = require('./helpers/store');
const harness = require('./fixtures/02/harness');
const gate = require('../scripts/lib/gate');
const check = require('../scripts/lib/check');
const ledger = require('../scripts/lib/ledger');
const store = require('../scripts/lib/store');
const propose = require('../scripts/commands/propose');
const approve = require('../scripts/typed/approve');
const controlFolder = require('../scripts/doctor/control-folder');

helper.isolateGit();

const cleanups = [];
test.after(() => cleanups.forEach((fn) => fn()));

function armed(options) {
  const item = harness.armedRepo(options);
  cleanups.push(item.cleanup);
  return item;
}

function repoWith(files, branch) {
  const repo = makeRepo({ files, branch: branch || 'main' });
  cleanups.push(repo.cleanup);
  return repo;
}

function shellInput(cwd, command) {
  return { session_id: 's-1', prompt_id: 'p-1', cwd, permission_mode: 'default', tool_name: 'Bash', tool_input: { command } };
}

function writeInput(cwd, tool, input) {
  return { session_id: 's-1', prompt_id: 'p-1', cwd, permission_mode: 'default', tool_name: tool, tool_input: input };
}

function cutLine(file, index, keep) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines[index] = lines[index].slice(0, keep);
  fs.writeFileSync(file, lines.join('\n'));
}

async function runPropose(repo, args) {
  const out = [];
  const stream = { write(text) { out.push(String(text)); return true; } };
  const ctx = helper.ctxFor(repo, { origin: 'cli', command: 'propose', stream });
  let code;
  let message = null;
  try {
    code = await propose.runWith(ctx, ['adopt'].concat(args || []), null);
  } catch (err) {
    if (!Number.isInteger(err.exit)) throw err;
    code = err.exit;
    message = err.message;
  }
  ctx.out.finish();
  return { code, message, text: out.join('') };
}

function runApprove(repo) {
  return approve.run(helper.ctxFor(repo, { origin: 'typed', command: 'approve' }), ['adopt'], { ticket: { prompt_id: 'p-test' }, loadLib: () => null });
}

test('BK-054: a damaged registry lets the plain repair call through pre-shell, and every other command stays denied', () => {
  const item = armed();
  fs.writeFileSync(path.join(item.ctx.controlRoot, 'registry.json'), '');
  const run = (command) => harness.runHook('pre-shell', shellInput(item.top, command), { env: item.env });
  for (const command of ['forgectl doctor --repair', 'forgectl doctor --quick --repair']) {
    assert.deepStrictEqual([run(command).status, run(command).stderr], [0, ''], command);
  }
  for (const command of ['ls', 'forgectl doctor', 'forgectl doctor --repair && rm -rf src', 'forgectl doctor --repair; ls', 'forgectl status --repair']) {
    const result = run(command);
    assert.strictEqual(result.status, 2, command);
    assert.match(result.stderr, /^forge gate internal error: the registry cannot be read: /, command);
    assert.ok(result.stderr.includes('Run exactly: forgectl doctor --repair (forge lets this one command through).'), command);
    assert.ok(!result.stderr.includes('/forge:pause'), command);
  }
  const write = harness.runHook('pre-write', writeInput(item.top, 'Write', { file_path: path.join(item.top, 'src', 'app.cs'), content: 'x' }), { env: item.env });
  assert.strictEqual(write.status, 2);
  assert.ok(write.stderr.includes('forgectl doctor --repair'), write.stderr);
  assert.strictEqual(gate.decide({ tool: 'Write', targets: [path.join(item.top, 'src', 'app.cs')], cwd: item.top }, {
    pluginRoot: harness.PLUGIN_ROOT || path.resolve(__dirname, '..'), personalDir: item.personal, check: require('../scripts/lib/armed').check, loadState: () => null,
  }).message, gate.messages['G-REGISTRY']({ message: 'registry.json cannot be parsed: Unexpected end of JSON input' }));
});

test('BK-048: a relative path of an MCP write tool is judged in the armed repo below a cwd that is in no repo', () => {
  const item = armed();
  const parent = item.repo.root;
  const run = (cwd, tool, input) => harness.runHook('pre-write', writeInput(cwd, tool, input), { env: item.env });
  const calls = [
    ['mcp__jetbrains__replace_text_in_file', { pathInProject: 'src/app.cs', oldText: 'App', newText: 'Bad' }],
    ['mcp__serena__replace_symbol_body', { relative_path: 'src/app.cs', name_path: 'App', body: 'class Bad {}' }],
    ['mcp__serena__create_text_file', { relative_path: 'src/new.cs', content: 'class New {}' }],
  ];
  for (const [tool, input] of calls) {
    const result = run(parent, tool, input);
    assert.strictEqual(result.status, 2, tool + ': ' + result.stderr);
    assert.match(result.stderr, /^forge: code is locked\./, tool);
  }
  const sub = path.join(item.top, 'docs');
  const fromSub = run(sub, 'mcp__jetbrains__replace_text_in_file', { pathInProject: 'src/app.cs', oldText: 'a', newText: 'b' });
  assert.strictEqual(fromSub.status, 2, 'a cwd inside the repo: the path is also read from the repo top');
  item.approveAll();
  assert.strictEqual(run(parent, 'mcp__jetbrains__replace_text_in_file', { pathInProject: 'src/app.cs', oldText: 'a', newText: 'b' }).status, 0, 'open lock: pass');
});

test('BK-048: targetPaths keeps one path for built-in tools, absolute paths and a cwd without armed repos', () => {
  const plain = repoWith({ 'src/app.cs': 'class App {}\n' });
  const check = require('../scripts/lib/armed').check;
  const parent = plain.root;
  assert.deepStrictEqual(gate.targetPaths('src/app.cs', 'Write', parent, check), [path.join(parent, 'src', 'app.cs')]);
  assert.deepStrictEqual(gate.targetPaths('src/app.cs', 'mcp__serena__create_text_file', parent, check), [path.join(parent, 'src', 'app.cs')]);
  assert.deepStrictEqual(gate.targetPaths(path.join(plain.top, 'a.cs'), 'mcp__x__write_file', parent, check), [path.join(plain.top, 'a.cs')]);
  assert.deepStrictEqual(gate.targetPaths('src/app.cs', 'mcp__x__write_file', path.join(plain.top, 'src'), check),
    [path.join(plain.top, 'src', 'src', 'app.cs'), path.join(plain.top, 'src', 'app.cs')]);
});

test('BK-109: the deny texts offer change revert only for spec.md, design.md and plan.md', () => {
  for (const file of ['docs/x/spec.md', 'docs/x/design.md', 'docs/x/plan.md']) {
    assert.ok(gate.messages['G-CHANGED']({ file, gate: 'spec' }).endsWith('To undo an edit made by mistake: forgectl change revert <file>.'), file);
    assert.ok(gate.messages['G-CHANGE-OPEN']({ id: 'C-1', file, gate: 'spec' }).endsWith('forgectl change revert <file>.'), file);
  }
  for (const file of ['docs/domain.md', 'docs/domain.md#BR-001', 'docs/x/ui/screens.md', 'a document']) {
    for (const text of [gate.messages['G-CHANGED']({ file, gate: 'spec' }), gate.messages['G-CHANGE-OPEN']({ id: 'C-1', file, gate: 'spec' })]) {
      assert.ok(!text.includes('forgectl change revert <file>.'), file);
      assert.ok(text.endsWith('To undo an edit made by mistake: undo it with Edit (forgectl change revert works only for spec.md, design.md and plan.md).'), file);
    }
  }
});

test('BK-109: K03 for a changed domain.md says to undo with Edit and names no forge folder', () => {
  const spec = 'docs/feat/spec.md';
  const repo = repoWith({ [spec]: '# Spec\n', 'docs/domain.md': '# Domain\n\nBR-001 rule\n' }, 'feature/feat');
  const ctx = helper.armFixture(repo, { feature: 'feat', tier: 'S', ui: false });
  helper.approveFixture(ctx, 'spec', [spec, 'docs/domain.md']);
  repo.write('docs/domain.md', '# Domain\n\nBR-001 other rule\n');
  const list = check.run(helper.ctxFor(repo, { origin: 'cli', command: 'status' }));
  const k03 = list.find((entry) => entry.code === 'K03');
  assert.ok(k03, JSON.stringify(list));
  assert.strictEqual(k03.line, 'docs/domain.md changed after the approval of gate spec. Code is locked. Undo the edit (undo it with Edit) or the user types /forge:change <text>');
  assert.ok(!/\.git[\\/]/.test(k03.line));
});

test('BK-106: a v:2 line that names this forge version is plain damage (K02, adopt), not a newer record', () => {
  const repo = repoWith({ 'docs/feat/spec.md': '# Spec\n' }, 'feature/feat');
  const ctx = helper.armFixture(repo, { feature: 'feat', tier: 'S' });
  const file = ctx.feature.paths.ledger;
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  const last = JSON.parse(lines[lines.length - 1]);
  fs.appendFileSync(file, JSON.stringify(Object.assign({}, last, { v: 2, seq: last.seq + 1, forge: ctx.version })) + '\n');
  const read = ledger.read(file);
  assert.ok(read.damage, 'the line is damage');
  assert.notStrictEqual(read.damage.code, 'newer');
  const list = check.run(helper.ctxFor(repo, { origin: 'cli', command: 'status' }));
  assert.deepStrictEqual(list.map((entry) => entry.code), ['K02']);
  assert.ok(!list[0].line.includes('claude plugin update'), list[0].line);
  fs.appendFileSync(file, '');
  const higher = path.join(path.dirname(file), 'higher.jsonl');
  fs.writeFileSync(higher, lines.join('\n') + '\n' + JSON.stringify(Object.assign({}, last, { v: 2, seq: last.seq + 1, forge: '99.0.0' })) + '\n');
  assert.strictEqual(ledger.read(higher).damage.code, 'newer', 'a higher forge version stays "newer"');
});

test('BK-055: a damaged ledger of a feature armed with --stay on main is recovered by propose adopt and the typed approval', async () => {
  const repo = repoWith({ 'README.md': '# shop\n', 'docs/vat/spec.md': '# Spec: vat\n\n## Goals\n- R-001 Round VAT.\n' }, 'main');
  const ctx = helper.armFixture(repo, { feature: 'vat', tier: 'S', docsPath: 'docs/vat' });
  store.append(ctx, 'note.added', { text: 'one' });
  store.append(ctx, 'note.added', { text: 'two' });
  cutLine(ctx.feature.paths.ledger, 2, 40);
  assert.ok(helper.ctxFor(repo).feature.control.damaged, 'the record is damaged');
  const shown = await runPropose(repo, []);
  assert.strictEqual(shown.code, 0, shown.message || shown.text);
  assert.doesNotMatch(shown.text, /protected branch/);
  const result = await runApprove(repo);
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  const after = helper.ctxFor(repo);
  assert.strictEqual(after.feature.name, 'vat');
  assert.strictEqual(after.feature.control.damaged, null);
  assert.strictEqual(after.feature.control.tier, 'S');
});

test('BK-055: a protected branch without the damaged feature is still refused', async () => {
  const repo = repoWith({ 'README.md': '# shop\n', 'docs/vat/spec.md': '# Spec\n' }, 'main');
  const shown = await runPropose(repo, ['vat', '--base', 'main', '--tier', 'S', '--depth', 'standard']);
  assert.strictEqual(shown.code, 1);
  assert.strictEqual(shown.message, 'adopt: main is a protected branch. Switch to the feature branch first.');
});

test('BK-104: K02 names the spec.md that must be committed; propose adopt takes tier, depth and base from the damaged record', async () => {
  const repo = repoWith({ 'README.md': '# shop\n' }, 'main');
  repo.git(['checkout', '-q', '-b', 'feature/vat']);
  const ctx = helper.armFixture(repo, { feature: 'vat', tier: 'M', docsPath: 'docs/vat' });
  store.append(ctx, 'note.added', { text: 'one' });
  store.append(ctx, 'note.added', { text: 'two' });
  cutLine(ctx.feature.paths.ledger, 1, 30);
  const list = check.run(helper.ctxFor(repo, { origin: 'cli', command: 'status' }));
  const k02 = list.find((entry) => entry.code === 'K02');
  assert.ok(k02, JSON.stringify(list));
  assert.ok(k02.line.includes('docs/vat/spec.md must exist and be committed. Then run: forgectl propose adopt vat. Then the user types: /forge:approve adopt'), k02.line);
  repo.write('docs/vat/spec.md', '# Spec: vat\n\n## Goals\n- R-001 Round VAT.\n');
  repo.commit('docs: spec');
  const shown = await runPropose(repo, ['vat']);
  assert.strictEqual(shown.code, 0, shown.message || shown.text);
  assert.match(shown.text, /tier M/);
});

test('BK-104: K02 adds the flags when the damaged record has no run facts', () => {
  const repo = repoWith({ 'README.md': '# shop\n' }, 'feature/vat');
  const ctx = helper.armFixture(repo, { feature: 'vat', tier: 'M', docsPath: 'docs/vat' });
  cutLine(ctx.feature.paths.ledger, 0, 20);
  fs.rmSync(ctx.feature.paths.control, { force: true });
  const list = check.run(helper.ctxFor(repo, { origin: 'cli', command: 'status' }));
  const k02 = list.find((entry) => entry.code === 'K02');
  assert.ok(k02, JSON.stringify(list));
  assert.ok(k02.line.includes('forgectl propose adopt vat --base <branch> --tier <S|M|L> --depth <standard|deep>.'), k02.line);
});

test('BK-107: doctor control-folder fails for an empty ledger when registry.json is gone', () => {
  const repo = repoWith({ 'README.md': '# shop\n' }, 'feature/vat');
  const ctx = helper.armFixture(repo, { feature: 'vat', tier: 'S' });
  fs.rmSync(path.join(ctx.controlRoot, 'registry.json'));
  fs.writeFileSync(ctx.feature.paths.ledger, '');
  const result = controlFolder.run(helper.ctxFor(repo));
  assert.strictEqual(result.status, 'fail', JSON.stringify(result));
  assert.match(result.line, /^feature "vat": /);
  assert.doesNotMatch(result.line, /and \d+ more/);
  assert.match(result.fix, /\/forge:approve adopt$/);
});

test('BK-107: without a protected store row, doctor still fails for the empty ledger of a feature folder on disk', () => {
  const repo = repoWith({ 'README.md': '# shop\n' }, 'feature/vat');
  const ctx = helper.armFixture(repo, { feature: 'vat', tier: 'S' });
  fs.rmSync(path.join(ctx.controlRoot, 'registry.json'));
  fs.rmSync(path.join(ctx.controlRoot, 'approvals', '_features.jsonl'), { force: true });
  fs.writeFileSync(ctx.feature.paths.ledger, '');
  const result = controlFolder.run(helper.ctxFor(repo));
  assert.strictEqual(result.status, 'fail', JSON.stringify(result));
  assert.strictEqual(result.line, 'feature "vat": the ledger is missing or empty');
  assert.strictEqual(result.fix, 'the user types: /forge:approve adopt');
});
