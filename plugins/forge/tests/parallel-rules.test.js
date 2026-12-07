'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const bg = require('../scripts/lib/bg');

const ROOT = path.join(__dirname, '..');
const FILE = path.join(ROOT, 'rules', 'parallel.json');
const RAW = fs.readFileSync(FILE, 'utf8');
const rules = JSON.parse(RAW);
const cat = JSON.parse(fs.readFileSync(path.join(ROOT, 'rules', 'catalogue.json'), 'utf8'));
const GUIDE = fs.readFileSync(path.join(ROOT, 'guides', 'parallel.md'), 'utf8').replace(/\r\n/g, '\n');
const GLOB = /^[A-Za-z0-9._*/-]+$/;

function gateNames() {
  return cat.gates.map((row) => (row.pattern ? 'mN' : row.name));
}

function allJobs() {
  return Object.entries(rules.gateJobs).flatMap(([gate, rows]) => rows.map((row) => Object.assign({ gate }, row)));
}

function commandLine(row) {
  return 'forgectl ' + row.argv.filter((arg) => !arg.includes('{gate}') && arg !== '--scope').join(' ');
}

test('parallel-rules: every key exists; every gate name is a gate of C7; every job names an existing command or is skipped', () => {
  assert.deepStrictEqual(Object.keys(rules), ['v', 'hot', 'protected', 'width', 'maxFailedWaves', 'minGain', 'gateJobs']);
  assert.strictEqual(rules.v, 1);
  assert.deepStrictEqual(rules.width, { perCores: 4, min: 2, max: 4 });
  assert.deepStrictEqual([rules.maxFailedWaves, rules.minGain], [2, 1.2]);
  for (const key of ['hot', 'protected']) {
    assert.ok(Array.isArray(rules[key]) && rules[key].length > 0, key);
    for (const glob of rules[key]) assert.match(glob, GLOB, `${key}: ${glob}`);
    assert.strictEqual(new Set(rules[key]).size, rules[key].length, `${key} has no double entry`);
  }
  assert.deepStrictEqual(rules.hot.filter((glob) => rules.protected.includes(glob)), []);

  const gates = gateNames();
  for (const gate of Object.keys(rules.gateJobs)) assert.ok(gates.includes(gate), `gate ${gate}`);
  for (const gate of gates.filter((name) => name !== 'adopt')) assert.ok(Array.isArray(rules.gateJobs[gate]), `the table has a row for gate ${gate}`);

  const commands = cat.commands.map((row) => row.name);
  for (const row of allJobs()) {
    assert.deepStrictEqual(Object.keys(row).filter((key) => !['needs', 'green', 'results'].includes(key)), ['gate', 'job', 'argv', 'when'], row.job);
    if (row.needs !== undefined) assert.ok(bg.NEEDS.includes(row.needs), `${row.job}: needs ${row.needs}`);
    if (row.results !== undefined) assert.ok(Object.entries(row.results).every(([code, text]) => /^[1-9][0-9]{0,2}$/.test(code) && typeof text === 'string' && text !== ''), `${row.job}: results`);
    if (row.green !== undefined) assert.ok(require('../scripts/lib/events').isValidType(row.green), `${row.job}: green ${row.green}`);
    assert.match(row.job, /^[a-z][a-z0-9-]*$/);
    assert.ok(bg.WHENS.includes(row.when), `${row.job}: when ${row.when}`);
    assert.ok(Array.isArray(row.argv) && row.argv.length > 0 && row.argv.every((arg) => typeof arg === 'string' && arg !== ''), row.job);
    assert.ok(commands.includes(row.argv[0]), `${row.job}: forgectl ${row.argv[0]} is a command of the catalogue`);
  }
  for (const rows of Object.values(rules.gateJobs)) {
    const names = rows.map((row) => row.job);
    assert.strictEqual(new Set(names).size, names.length, 'one job name once per gate');
  }
  const ctx = { pluginRoot: ROOT, repo: null };
  for (const gate of ['spec', 'design', 'm1', 'finish', 'product']) {
    for (const row of bg.pickGateJobs(ctx, gate, { facts: { targetsConfirmed: true, hasStack: true, verifyBlock: true } })) {
      const built = fs.existsSync(path.join(ROOT, 'scripts', 'commands', row.argv[0] + '.js'));
      assert.strictEqual(row.skip, built ? null : 'no-command', `${gate}: ${row.job}`);
    }
  }
});

test('parallel-rules: the job table is the table of the spec', () => {
  const table = {};
  for (const [gate, rows] of Object.entries(rules.gateJobs)) table[gate] = rows.map((row) => `${row.argv.join(' ')} (${row.when})`);
  assert.deepStrictEqual(table, {
    spec: ['facts (always)', 'targets (always)'],
    'ui-kit': [],
    'ui-flows': [],
    design: ['baseline run (targetsConfirmed)', 'stacklint (hasStack)'],
    plan: [],
    mN: ['coldstart (hasStack)', 'retro --scope {gate} (always)', 'clean --check (always)'],
    finish: ['clean --check (always)'],
    product: ['facts (always)'],
  });
  assert.deepStrictEqual(allJobs().filter((row) => row.needs !== undefined || row.green !== undefined).map((row) => [row.gate, row.job, row.needs, row.green]), [['design', 'baseline', 'verifyBlock', 'baseline.recorded']]);
  assert.deepStrictEqual(allJobs().filter((row) => row.results !== undefined).map((row) => [row.gate, row.job, row.results]), [['mN', 'clean', { 1: 'leftovers found' }], ['finish', 'clean', { 1: 'leftovers found' }]]);
  for (const glob of ['*.csproj', '**/Program.cs', '**/Migrations/**', 'package.json', 'dev', 'dev.cmd', '.github/**', 'CLAUDE.md']) assert.ok(rules.hot.includes(glob), glob);
  assert.deepStrictEqual(rules.protected, [
    '.husky/**', '.vscode/**', '.devcontainer/**', '.mcp.json', '.envrc', '.claude/**', '.idea/**', '.npmrc', '.pre-commit-config.yaml', '.gitattributes', '.gitignore',
  ]);
});

test('parallel-rules: the file is plain JSON that a CRLF checkout and a BOM do not break', () => {
  assert.ok(!/\/\/|\/\*/.test(RAW.replace(/"[^"]*"/g, '""')), 'no comment');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'forge-rules-'));
  try {
    fs.mkdirSync(path.join(dir, 'rules'));
    fs.writeFileSync(path.join(dir, 'rules', 'parallel.json'), '﻿' + RAW.replace(/\r?\n/g, '\r\n'));
    assert.deepStrictEqual(bg.loadRules(dir), rules);
    fs.writeFileSync(path.join(dir, 'rules', 'parallel.json'), '{ "v": 1 }');
    assert.throws(() => bg.loadRules(dir), { code: 'EBG_RULES' });
    fs.writeFileSync(path.join(dir, 'rules', 'parallel.json'), '{');
    assert.throws(() => bg.loadRules(dir), { code: 'EBG_RULES' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('guides/parallel.md: the head lines, the size limit and the job table of the rules file', () => {
  const lines = GUIDE.replace(/\n$/, '').split('\n');
  assert.ok(lines.length <= cat.budget.guideLines, `${lines.length} lines`);
  assert.ok(lines[0].startsWith('Used by: ') && lines[1].startsWith('Reads: ') && lines[2] === 'Exit: forgectl next');
  const steps = lines.filter((line) => /^\d+\. /.test(line)).map((line) => Number(line.split('.')[0]));
  assert.deepStrictEqual(steps, [1, 2, 3, 4, 5, 6, 7, 8]);
  for (const row of allJobs()) assert.ok(GUIDE.includes('`' + commandLine(row) + '`'), `the guide names ${commandLine(row)} (gate ${row.gate})`);
  const commands = cat.commands.map((row) => row.name);
  for (const match of GUIDE.matchAll(/\bforgectl ([a-z][a-z0-9-]*)/g)) assert.ok(commands.includes(match[1]), `forgectl ${match[1]}`);
  const agents = cat.agents.map((row) => row.name);
  for (const match of GUIDE.matchAll(/(^|[^/])forge:([a-z][a-z0-9-]*)/g)) assert.ok(['if', 'end'].includes(match[2]) || agents.includes(match[2]), `forge:${match[2]}`);
  const guides = cat.guides.map((row) => row.name);
  for (const match of GUIDE.matchAll(/forgectl guide ([a-z][a-z0-9-]*)/g)) assert.ok(guides.includes(match[1]), `guide ${match[1]}`);
  assert.ok(GUIDE.includes('ONE message') && GUIDE.includes('`run_in_background: false`'));
  assert.ok(!/[^\x00-\x7F]/.test(GUIDE), 'plain ASCII');
});

test('guides/parallel.md: the filter keeps the steps of each tier and uses no banned word', () => {
  const guides = require('../scripts/lib/guides');
  const stepsOf = (vars) => guides.filter(GUIDE, vars).filter((line) => /^\d+\. /.test(line)).map((line) => Number(line.split('.')[0]));
  assert.deepStrictEqual(stepsOf({ tier: 'S', depth: 'standard' }), [1, 2, 3]);
  assert.deepStrictEqual(stepsOf({ tier: 'M', depth: 'standard' }), [1, 2, 3, 4, 5, 7, 8]);
  assert.deepStrictEqual(stepsOf({ tier: 'L', depth: 'deep' }), [1, 2, 3, 4, 5, 6, 7, 8]);
  let wording = null;
  try {
    wording = require('../scripts/lib/wording');
  } catch (err) {
    wording = null;
  }
  if (wording && typeof wording.check === 'function') {
    assert.deepStrictEqual(wording.check(GUIDE, cat, { maxLine: 0 }).faults.filter((fault) => fault.kind === 'banned'), []);
  }
});
