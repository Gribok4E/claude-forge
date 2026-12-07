'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const catalogue = require('../scripts/lib/catalogue');
const guides = require('../scripts/lib/guides');
const wording = require('../scripts/lib/wording');

const ROOT = path.join(__dirname, '..');
const cat = catalogue.load(ROOT);
const RECIPES = ['dotnet-sqlserver', 'ts-node-react', 'generic'];
const GUIDES = ['local-stack', 'observability'];
const HEADINGS = [
  '## 1 When to use',
  '## 2 Tools and downloads rows',
  '## 3 Files to create',
  '## 4 Verb table with exact commands',
  '## 5 Stack file',
  '## 6 Health and telemetry wiring',
  '## 7 Tests and result files',
  '## 8 Seed and privacy markers',
  '## 9 Traps',
  '## 10 Not verified',
];
const VERBS = ['doctor', 'up', 'down', 'reset', 'test', 'e2e', 'check', 'verify'];

function read(...parts) {
  return fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
}

function recipe(name) {
  return read('recipes', name, 'recipe.md');
}

function guide(name) {
  return read('guides', name + '.md');
}

function plainFaults(text) {
  const out = [];
  if (text.includes('\r')) out.push('CR found');
  if (text.includes('\t')) out.push('tab found');
  if (!/^[\x0a\x20-\x7e]*$/.test(text)) out.push('non-ASCII character');
  if (!text.endsWith('\n') || text.endsWith('\n\n')) out.push('must end with one newline');
  if (/ \n/.test(text)) out.push('trailing space');
  if (/\/Users\/|\/home\/[a-z]|C:\\Users/.test(text)) out.push('home path');
  return out;
}

function yamlBlocks(text) {
  return [...text.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]);
}

function section(text, heading) {
  const start = text.indexOf(heading + '\n');
  assert.ok(start >= 0, heading);
  const next = text.indexOf('\n## ', start + 1);
  return text.slice(start, next === -1 ? text.length : next);
}

test('recipes: the three recipes of the catalogue exist as recipes/<stack>/recipe.md', () => {
  assert.deepStrictEqual(cat.recipes.map((row) => row.name).sort(), RECIPES.slice().sort());
  for (const row of cat.recipes) assert.deepStrictEqual([row.area, row.stage], ['09a', 2], row.name);
  for (const name of RECIPES) assert.ok(fs.existsSync(path.join(ROOT, 'recipes', name, 'recipe.md')), name);
  assert.ok(!fs.existsSync(path.join(ROOT, 'recipes', 'generic.md')), 'no flat recipe file');
});

test('recipes: plain text, at most 150 lines, the same 10 headings in the same order', () => {
  for (const name of RECIPES) {
    const text = recipe(name);
    assert.deepStrictEqual(plainFaults(text), [], name);
    const lines = text.replace(/\n$/, '').split('\n');
    assert.ok(lines.length <= 150, `${name}: ${lines.length} lines`);
    assert.match(lines[0], /^# Recipe: \S/, name);
    let fenced = false;
    const found = lines.filter((line) => {
      if (line.startsWith('```')) fenced = !fenced;
      return !fenced && /^## /.test(line);
    });
    assert.deepStrictEqual(found, HEADINGS, name);
    for (const heading of HEADINGS) assert.ok(section(text, heading).split('\n').filter((line) => line.trim()).length > 1, `${name}: empty ${heading}`);
    assert.deepStrictEqual(wording.check(text, cat, { maxLine: 0 }).faults.filter((fault) => fault.kind === 'banned'), [], name);
  }
});

test('recipes: every verb of the launcher contract stands in the verb table', () => {
  for (const name of RECIPES) {
    const part = section(recipe(name), HEADINGS[3]);
    for (const verb of VERBS) assert.match(part, new RegExp('^\\| `' + verb + '[` ]', 'm'), `${name}: ${verb}`);
    assert.ok(part.includes('exits 2'), `${name}: unknown verb exits 2`);
    assert.ok(part.includes('E2E_BASE_URL') && part.includes('DEV_RUN_FILE') || name === 'ts-node-react', `${name}: control and run file`);
    assert.match(part, /3 (when the stack is not up|stack not up)/, `${name}: exit 3`);
  }
});

test('recipes: section 7 says that the product test configuration sets ATTACK_DB_NAME, not forge', () => {
  const attack = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'attack.js'), 'utf8');
  assert.doesNotMatch(attack, /ATTACK_DB_NAME\s*:/, 'attack.runEnv must not set ATTACK_DB_NAME');
  for (const name of RECIPES) {
    const part = section(recipe(name), '## 7 Tests and result files');
    assert.match(part, /test configuration of the product sets \`ATTACK_DB_NAME\` from its own connection string/, name);
    assert.match(part, /Forge and the launcher never set it/, name);
  }
  assert.doesNotMatch(read('templates', 'launcher', 'dev.mjs'), /ATTACK_DB_NAME/);
});

test('recipes: stack files publish on 127.0.0.1 with a port variable, pin every tag and hold no password', () => {
  for (const name of ['dotnet-sqlserver', 'ts-node-react']) {
    const blocks = yamlBlocks(recipe(name));
    assert.strictEqual(blocks.length, 1, name);
    const yaml = blocks[0];
    const ports = [...yaml.matchAll(/^\s+- "([^"]*:\d+)"$/gm)].map((m) => m[1]);
    assert.ok(ports.length >= 3, name);
    for (const port of ports) assert.match(port, /^127\.0\.0\.1:\$\{[A-Z_]+_PORT:-\d+\}:\d+$/, `${name}: ${port}`);
    const images = [...yaml.matchAll(/^\s+image: (.+)$/gm)].map((m) => m[1]);
    assert.ok(images.length >= 3, name);
    for (const image of images) assert.ok(/:[^:]+$/.test(image) && !/:latest$/.test(image), `${name}: ${image}`);
    for (const line of yaml.split('\n')) {
      if (/^\s+[A-Z_]*PASSWORD: /.test(line)) assert.match(line, /PASSWORD: \$\{[A-Z_]+:\?/, `${name}: ${line.trim()}`);
      const inline = /Password=([^;]*)|postgres:\/\/[^:]+:([^@]*)@/.exec(line);
      if (inline) assert.ok((inline[1] || inline[2]).startsWith('${'), `${name}: ${line.trim()}`);
    }
    assert.ok(!/privileged|network_mode|docker\.sock/.test(yaml), name);
    assert.match(yaml, /networks:\n  attack:\n    internal: true\n$/, name);
    assert.ok(yaml.includes('OTEL_METRIC_EXPORT_INTERVAL: "1000"') && yaml.includes('- ./.dev/tap:/tap'), name);
    assert.ok(yaml.includes('"127.0.0.1:${DASHBOARD_PORT:-18888}:18888"'), name);
    assert.ok(!yaml.includes('#'), `${name}: no comment in the stack file`);
  }
});

test('recipes: every image of a stack file is a row of templates/parts/tools-downloads.md', () => {
  const tools = read('templates', 'parts', 'tools-downloads.md');
  for (const name of ['dotnet-sqlserver', 'ts-node-react']) {
    for (const m of yamlBlocks(recipe(name))[0].matchAll(/^\s+image: (.+)$/gm)) {
      assert.ok(tools.includes('| ' + m[1] + ' |'), `${name}: ${m[1]}`);
    }
  }
});

test('dotnet-sqlserver: the exact commands of the spec', () => {
  const text = recipe('dotnet-sqlserver');
  for (const part of [
    'exec dotnet run --project "$(dirname "$0")/tools/Dev" --no-launch-profile -- "$@"',
    'dotnet run --project "%~dp0tools\\Dev" --no-launch-profile -- %*',
    'docker compose -p <instance> --env-file .dev/secrets/compose.env up -d --build --wait --wait-timeout 300',
    'docker compose -p <instance> down -v --remove-orphans --timeout 10',
    'docker compose -p <instance> run --rm seed --reset',
    'dotnet test --filter "Category!=Integration&Category!=E2E" --logger "trx;LogFileName=unit.trx" --results-directory .dev/results/test',
    '--logger "trx;LogFileName=e2e.trx" --results-directory .dev/results/e2e',
    'npx playwright test --retries 0 --forbid-only --reporter=junit',
    'dotnet format --verify-no-changes',
    'dotnet build --no-restore -warnaserror',
    'dotnet restore --locked-mode',
    'dotnet list package --vulnerable --include-transitive',
    'image: mcr.microsoft.com/mssql/server:2022-CU27-ubuntu-22.04',
    'platform: linux/amd64',
    'MSSQL_SA_PASSWORD: ${DB_SA_PASSWORD:?Start the stack with ./dev up}',
    '"127.0.0.1:${DB_PORT:-14330}:1433"',
    'MapHealthChecks("/health/live", new() { Predicate = _ => false })',
    'AddDbContextCheck<T>()',
    'DB_SA_PASSWORD=LOCALSECRET-<24 hex>',
    '* text=auto eol=lf',
    'not run end to end',
  ]) assert.ok(text.includes(part), part);
});

test('ts-node-react: its commands are the defaults of templates/launcher/dev.mjs', () => {
  const text = recipe('ts-node-react');
  const launcher = read('templates', 'launcher', 'dev.mjs');
  for (const command of [
    'npx vitest run --reporter=junit --outputFile=.dev/results/test/unit.xml',
    'npx playwright test --retries 0 --forbid-only --reporter=junit',
    'npx prettier --check .',
    'npx eslint . --max-warnings 0',
    'npx tsc --noEmit',
    'npm ci',
    'npm audit --audit-level=high',
  ]) {
    assert.ok(text.includes('`' + command + '`'), command);
    assert.ok(launcher.includes('[' + command.split(' ').map((word) => `'${word}'`).join(', ') + ']'), `dev.mjs: ${command}`);
  }
  assert.ok(text.includes('`PLAYWRIGHT_JUNIT_OUTPUT_NAME=.dev/results/e2e/e2e.xml`'));
  assert.ok(launcher.includes("PLAYWRIGHT_JUNIT_OUTPUT_NAME: '.dev/results/e2e/e2e.xml'"));
  assert.ok(text.includes('`--repeat-each N`') && launcher.includes("repeatFlag: '--repeat-each'"));
  assert.ok(text.includes('image: postgres:17-alpine') && text.includes('pg_isready'));
  assert.ok(text.includes('`node --import ./instrumentation.js`') && text.includes('No browser SDK.'));
});

test('ts-node-react: the sample dev.config.json parses and uses only keys that dev.mjs knows', () => {
  const found = /```json\n([\s\S]*?)```/.exec(recipe('ts-node-react'));
  assert.ok(found);
  const sample = JSON.parse(found[1]);
  const launcher = read('templates', 'launcher', 'dev.mjs');
  const defaults = launcher.slice(launcher.indexOf('const DEFAULTS = {'), launcher.indexOf('\n};'));
  for (const key of Object.keys(sample)) assert.match(defaults, new RegExp(`^  ${key}: `, 'm'), key);
  for (const key of ['test', 'e2e', 'e2eEnv', 'repeatFlag', 'check', 'verifyFirst', 'reset']) assert.match(defaults, new RegExp(`^  ${key}: `, 'm'), key);
  for (const service of Object.values(sample.services)) assert.ok(['app', 'dependency', 'fake', 'telemetry', 'monitor-ui'].includes(service.role));
  assert.deepStrictEqual(sample.tools[0].install, 'npx playwright install chromium');
});

test('generic: the contract checklist, the run.json shape, the process runner, wrapping, and the cold start order', () => {
  const text = recipe('generic');
  const run = JSON.parse(/```json\n([\s\S]*?)```/.exec(text)[1]);
  assert.deepStrictEqual(Object.keys(run), ['schema', 'instance', 'runner', 'isolated', 'startedAt', 'baseUrl', 'database', 'services', 'pids', 'tap', 'results', 'logs']);
  assert.match(run.instance, /^[a-z]+-[0-9a-f]{8}$/);
  for (const service of Object.values(run.services)) if (service.url) assert.match(service.url, /^(http|tcp):\/\/127\.0\.0\.1:\d+$/);
  assert.ok((text.match(/^- \[ \] /gm) || []).length >= 7);
  for (const part of [
    '<product>-<first 8 hex of sha1(lower-case real path of the checkout)>',
    '"127.0.0.1:${NAME_PORT:-<default>}:<inner>"',
    'LOCALSECRET-<24 hex>',
    'PIICANARY-<tenant>-<n>',
    '.dev/run.control.json',
    'Process runner without Docker',
    'Wrap an existing start command (ladder level 1 to 3) without changing it',
    'dashboard:18889',
    '/tap/otlp.jsonl',
  ]) assert.ok(text.includes(part), part);
  const order = ['`./dev doctor`', 'dead address', '`./dev up --isolated`', '`./dev test`', '`./dev reset`', '`./dev up` again', '`./dev down`', 'leak check', '(exit 3)'];
  const at = order.map((part) => text.indexOf(part, text.indexOf('What the cold start calls')));
  assert.ok(at.every((pos) => pos > 0), JSON.stringify(at));
  assert.deepStrictEqual(at.slice().sort((a, b) => a - b), at);
});

test('guides: local-stack and observability are topic guides of area 09a with the three head lines', () => {
  const exits = { 'local-stack': 'Exit: forgectl coldstart', observability: 'Exit: forgectl signals observe' };
  for (const name of GUIDES) {
    const row = cat.guides.find((item) => item.name === name);
    assert.deepStrictEqual([row.area, row.kind, row.stage], ['09a', 'topic', 2], name);
    const text = guide(name);
    assert.deepStrictEqual(plainFaults(text), [], name);
    const lines = text.split('\n');
    assert.ok(lines[0].startsWith('Used by: ') && lines[1].startsWith('Reads: '), name);
    assert.strictEqual(lines[2], exits[name]);
  }
});

test('guides: steps are numbered 1..n, each guide fits 150 lines for every size, no banned word', () => {
  const counts = { 'local-stack': 12, observability: 11 };
  const ctx = { pluginRoot: ROOT };
  for (const name of GUIDES) {
    const text = guide(name);
    const steps = text.split('\n').filter((line) => /^\d+\. /.test(line)).map((line) => Number(line.split('.')[0]));
    assert.deepStrictEqual(steps, Array.from({ length: counts[name] }, (_, i) => i + 1), name);
    assert.ok(!/forge:(if|end)/.test(text), name);
    for (const tier of ['S', 'M', 'L']) {
      const out = guides.read(ctx, name, { tier, depth: 'standard', repo: 'existing', ui: 'no' });
      assert.strictEqual(out.cut, false, `${name} ${tier}`);
    }
    assert.deepStrictEqual(wording.check(text, cat, { maxLine: 0 }).faults.filter((fault) => fault.kind === 'banned'), [], name);
  }
});

test('guides and recipes: every forgectl command and skill exists, no cd, no two commands in one span', () => {
  const commands = cat.commands.map((row) => row.name);
  const skills = cat.skills.map((row) => row.name);
  const texts = GUIDES.map((name) => [name, guide(name)]).concat(RECIPES.map((name) => [name, recipe(name)]));
  for (const [name, text] of texts) {
    for (const m of text.matchAll(/\bforgectl ([a-z][a-z0-9-]*)/g)) assert.ok(commands.includes(m[1]), `${name}: forgectl ${m[1]}`);
    for (const m of text.matchAll(/\/forge:([a-z][a-z0-9-]*)/g)) assert.ok(skills.includes(m[1]), `${name}: /forge:${m[1]}`);
    assert.ok(!/\bforge (coldstart|stacklint|signals|verify|guide)\b/.test(text), `${name}: old CLI name`);
    for (const span of text.match(/`[^`\n]+`/g) || []) {
      const command = span.slice(1, -1);
      if (!/^(forgectl|\.\/dev|docker|npm|npx|dotnet) /.test(command)) continue;
      assert.ok(!/&&|\|\||;\s*\S|^cd\s/.test(command.replace(/"[^"]*"/g, '""')), `${name}: ${span}`);
    }
  }
});

test('guides: the flags they name are the flags of the contracts file', () => {
  const stack = guide('local-stack');
  const obs = guide('observability');
  for (const span of ['`forgectl coldstart --level`', '`forgectl coldstart --if-needed`', '`forgectl stacklint tools`', '`forgectl verify --milestone`', '`forgectl guide debug`', '`forgectl guide <stack>`']) {
    assert.ok(stack.includes(span), span);
  }
  assert.ok(!stack.includes('recipes/<stack>/recipe.md'));
  for (const span of ['`forgectl signals lint --gate spec`', '`forgectl signals lint --gate design`', '`forgectl signals lint --gate plan`', '`forgectl signals observe`', '`forgectl signals drill`', '`forgectl signals trace <trace-id>`', '`/forge:change`']) {
    assert.ok(obs.includes(span), span);
  }
  for (const span of obs.match(/`forgectl trace --tests[^`]*`/g) || ['']) {
    assert.match(span, /--tests (?:--ids \S+|--all)/, span);
  }
  const flags = (stack + obs).match(/`forgectl (?:coldstart|stacklint|signals)[^`]*`/g).join(' ').match(/--[a-z-]+/g);
  for (const flag of flags) assert.ok(['--level', '--if-needed', '--gate'].includes(flag), flag);
});

test('guides: every file they name exists, and the fixed texts of the standard are there', () => {
  const stack = guide('local-stack');
  for (const file of ['local-stack.md', 'tools-downloads.md', 'gap-table.md', 'readme-run-locally.md', 'observability.md']) {
    assert.ok(fs.existsSync(path.join(ROOT, 'templates', 'parts', file)), file);
  }
  for (const file of ['dev', 'dev.cmd', 'dev.mjs', 'otelcol.yaml']) assert.ok(fs.existsSync(path.join(ROOT, 'templates', 'launcher', file)), file);
  assert.ok(!stack.includes('templates/sections/') && !guide('observability').includes('templates/sections/'));
  for (const name of RECIPES) assert.ok(stack.includes('`' + name + '`'), name);
  for (const part of [
    '`task: ./dev test`',
    '`final: ./dev verify`',
    'Fix the product, not the proof.',
    'Never add a retry, a sleep or an exception to make it green.',
    'Third red: stop and ask the user.',
    '`Bash(./dev *)`',
    '`Exception: SLnn <file>:<line> <reason>`',
    'Forge installs nothing.',
    '"launcher level <n>, not raised"',
  ]) assert.ok(stack.includes(part), part);
  for (let level = 0; level <= 5; level++) assert.match(stack, new RegExp(`^\\| ${level} \\| `, 'm'));
  const obs = guide('observability');
  for (let rule = 1; rule <= 9; rule++) assert.match(obs, new RegExp(`^\\| O${rule} \\| `, 'm'));
  for (const part of [
    '`Signals: ok=<words>; fail=<words>`',
    '`Signals: none (<reason>)`',
    'Never widen a closed list without `/forge:change`.',
    '`.dev/results/e2e/trace-probe.txt`',
    '`PIICANARY-<tenant>-<n>`',
    'never the value',
    '`OTEL_METRIC_EXPORT_INTERVAL=1000`',
    '`./dev e2e --repeat 3`',
  ]) assert.ok(obs.includes(part), part);
});
