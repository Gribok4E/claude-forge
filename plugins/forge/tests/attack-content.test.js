'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const rules = require('../scripts/lib/rules');
const attack = require('../scripts/lib/attack');
const brief = require('../scripts/briefs/attacker');

const ROOT = path.join(__dirname, '..');
const read = (...rel) => fs.readFileSync(path.join(ROOT, ...rel), 'utf8');
const STACKS = {
  'ts-node-react': { guard: 'guard.ts', matrix: 'matrix.test.ts', race: 'race.ts', probes: 'probes.test.ts', routes: 'routes.test.ts', more: ['harness.ts', 'attack.sample.json'] },
  'dotnet-sqlserver': { guard: 'attack-guard.cs', matrix: 'matrix-tests.cs', race: 'race-helper.cs', probes: 'probe-tests.cs', routes: 'route-dump-tests.cs', more: ['attack-harness.cs', 'attack.sample.json'] },
};

test('probes.json: about 40 fixed values with unique ids and the three expectations', () => {
  const probes = JSON.parse(read('templates', 'probes.json'));
  assert.strictEqual(probes.forge, 1);
  const count = probes.strings.length + probes.numbers.length + probes.extraFields.length;
  assert.ok(count >= 36 && count <= 44, String(count));
  const ids = probes.strings.concat(probes.numbers).map((item) => item.id);
  assert.strictEqual(new Set(ids).size, ids.length);
  for (const kind of ['sql', 'html', 'path', 'template', 'extreme', 'date']) assert.ok(probes.strings.some((item) => item.kind === kind), kind);
  for (const item of probes.strings) assert.ok(typeof item.value === 'string' || (typeof item.repeat === 'string' && Number.isInteger(item.times)), item.id);
  assert.strictEqual(probes.strings.find((item) => item.id === 'long-1mb').times, 1048576);
  assert.deepStrictEqual(probes.extraFields.map((item) => item.name), ['id', 'role', 'tenantId', 'isAdmin', 'createdBy', 'price']);
  assert.deepStrictEqual([probes.expect.no5xx, probes.expect.serverSetUnchanged], [true, true]);
});

test('probes.json: every pattern compiles, finds its sample and is fast on a long line', () => {
  const patterns = JSON.parse(read('templates', 'probes.json')).expect.noInternals.map((text) => new RegExp(text, 'i'));
  const samples = [
    'at Orders.Refund(Refund.cs:58)', '   at Api.Orders.Get() in C:\\src\\Orders.cs:line 41', 'StackTrace: ...', 'Microsoft.Data.SqlClient.SqlException (0x80131904)',
    'ERROR: syntax error at or near "FROM"', 'Unclosed quotation mark after the character string', 'ORA-00933: SQL command not properly ended',
    'at next (/app/node_modules/express/lib/router/index.js:275:10)', 'select id from orders where total > 5',
  ];
  for (const sample of samples) assert.ok(patterns.some((pattern) => pattern.test(sample)), sample);
  for (const clean of ['{"error":"total must be 0 or more"}', 'Not found', 'The order was updated.']) {
    assert.ok(!patterns.some((pattern) => pattern.test(clean)), clean);
  }
  const long = 'at select from '.repeat(270).slice(0, 4000);
  for (const pattern of patterns) {
    const started = process.hrtime.bigint();
    pattern.test(long);
    assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 50, pattern.source);
  }
});

test('harness sources: both stacks hold guard, matrix test, race helper, probe runner and route dump test', () => {
  for (const [stack, files] of Object.entries(STACKS)) {
    const dir = path.join(ROOT, 'recipes', stack, 'attack');
    const wanted = [files.guard, files.matrix, files.race, files.probes, files.routes, ...files.more].sort();
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), wanted, stack);
    const guard = read('recipes', stack, 'attack', files.guard);
    for (const name of ['ATTACK_BASE_URL', 'ATTACK_DB_NAME', 'ATTACK_DISPOSABLE_DB', 'ATTACK_LOCAL_MODE']) assert.ok(guard.includes(name), `${stack} guard: ${name}`);
    assert.match(guard, /is not local\. The run is stopped\./);
    assert.match(read('recipes', stack, 'attack', files.matrix), /MATRIX \$\{operation\.name\} x \$\{role\}|MATRIX \{operation\.Name\} x \{role\}/);
    assert.match(read('recipes', stack, 'attack', files.race), /RACE-\$?\{operation\}/);
    assert.match(read('recipes', stack, 'attack', files.probes), /PROBE-\$?\{operation\.[nN]ame\}/);
    assert.match(read('recipes', stack, 'attack', files.routes), /ATTACK_ROUTE_DUMP/);
    const sample = JSON.parse(read('recipes', stack, 'attack', 'attack.sample.json'));
    assert.ok(sample.roles.anonymous && sample.operations.length > 0);
    for (const operation of sample.operations) {
      for (const cell of Object.values(operation.cells)) assert.ok(['allow', 'deny', 'own', 'tenant'].includes(cell));
    }
  }
});

test('harness sources: no comment lines, no tabs, LF only, no machine detail', () => {
  for (const [stack, files] of Object.entries(STACKS)) {
    for (const name of fs.readdirSync(path.join(ROOT, 'recipes', stack, 'attack'))) {
      const text = read('recipes', stack, 'attack', name);
      assert.ok(!text.includes('\r') && !text.includes('\t'), `${stack}/${name}`);
      assert.ok(!/^\s*(\/\/|\/\*)/m.test(text), `${stack}/${name}: comment`);
      assert.ok(!/\/Users\/|\/home\/|C:\\Users/i.test(text), `${stack}/${name}: path`);
    }
    assert.ok(files.guard);
  }
});

test('the TypeScript harness parses after its types are stripped', (t) => {
  const mod = require('node:module');
  if (typeof mod.stripTypeScriptTypes !== 'function') return t.skip('this Node version cannot strip types');
  const warn = process.emitWarning;
  process.emitWarning = () => {};
  t.after(() => { process.emitWarning = warn; });
  const vm = require('node:vm');
  for (const name of fs.readdirSync(path.join(ROOT, 'recipes', 'ts-node-react', 'attack')).filter((file) => file.endsWith('.ts'))) {
    const code = mod.stripTypeScriptTypes(read('recipes', 'ts-node-react', 'attack', name));
    const body = code.replace(/^import .*$/gm, '').replace(/^export /gm, '');
    assert.doesNotThrow(() => new vm.Script(`(async () => {${body}\n})`, { filename: name }), name);
  }
  return undefined;
});

test('the guard of the TypeScript harness agrees with attack.isLocalHost', (t) => {
  const mod = require('node:module');
  if (typeof mod.stripTypeScriptTypes !== 'function') return t.skip('this Node version cannot strip types');
  const warn = process.emitWarning;
  process.emitWarning = () => {};
  t.after(() => { process.emitWarning = warn; });
  const code = mod.stripTypeScriptTypes(read('recipes', 'ts-node-react', 'attack', 'guard.ts')).replace(/^import .*$/gm, '').replace(/^export /gm, '');
  const isLocalHost = new Function('isIP', code + '\nreturn isLocalHost;')(require('node:net').isIP);
  for (const host of ['localhost', '127.0.0.1', '127.9.9.9', '::1', '[::1]', 'api', 'db-1', 'example.com', '10.0.0.5', '0.0.0.0', '2130706433', '0x7f000001', 'fe80::1', 'a.b']) {
    assert.strictEqual(isLocalHost(host), attack.isLocalHost(host), host);
  }
  return undefined;
});

test('guides: the two guides of this group name their commands, files and limits', () => {
  const byExample = read('guides', 'rules-by-example.md');
  const guide = read('guides', 'attack.md');
  for (const text of [byExample, guide]) {
    const lines = text.split('\n');
    assert.ok(lines.length <= 150);
    assert.ok(lines[0].startsWith('Used by: ') && lines[1].startsWith('Reads: ') && lines[2].startsWith('Exit: forgectl '));
    assert.ok(!/[^\x00-\x7F]/.test(text), 'plain ASCII');
  }
  for (const part of ['forgectl rules lint --draft', 'templates/parts/spec-rules.md', 'no table: BR-nnn (reason)', 'property BR-nnn.90', 'forgectl rules export', 'forgectl brief attacker --gate spec', 'sensitive: yes']) {
    assert.ok(byExample.includes(part), part);
  }
  for (const tag of ['money', 'permissions', 'state', 'personal-data']) assert.ok(byExample.includes('`' + tag + '`'), tag);
  for (const actor of rules.ACTORS) assert.ok(byExample.includes('`' + actor + '`'), actor);
  assert.ok(byExample.includes(`At most ${rules.MAX_ROWS} rows`));
  for (const part of ['forgectl rules routes', '--baseline', 'forgectl review-check add <file> --source attack', 'forgectl targets', 'attack-tests:', 'route-dump:', 'disposable-db:',
    'templates/probes.json', 'recipes/<stack>/attack/', '(planned M<n>)', 'scope: changed', '"findings": []', 'After the last code change add it again.', `at most ${brief.MAX_ROWS} rows`, `at most ${attack.MAX_ROUNDS} rounds`, 'No denial of service']) {
    assert.ok(guide.includes(part), part);
  }
  for (const mode of ['paper']) assert.ok(brief.MODES.includes(mode) && guide.includes('`' + mode + '`'));
  assert.ok(guide.includes('Run `forgectl brief attacker` and start `forge:attacker` with the printed text'));
});

test('guide attack: the paper attack command of the guide works on a branch with no feature (real CLI)', (t) => {
  const { spawnSync } = require('node:child_process');
  const { makeRepo } = require('./helpers/repo');
  require('./helpers/store').isolateGit();
  const repo = makeRepo({ files: { 'README.md': 'x\n' } });
  t.after(() => repo.cleanup());
  const run = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'cli.js'), 'brief', 'attacker'], { cwd: repo.top, encoding: 'utf8' });
  assert.strictEqual(run.status, 0, run.stderr);
  assert.match(run.stdout, /^brief attacker-paper \| \d+ lines \| not stored \(no feature\)\n/);
  assert.match(run.stdout, /Role: attacker\. Mode: paper\./);
});
