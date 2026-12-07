'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const catalogue = require('../scripts/lib/catalogue');
const roles = require('../scripts/lib/roles');
const rolemap = require('../scripts/doctor/rolemap');
const { createCtx } = require('../scripts/lib/ctx');
const { REAL_ROOT, shipped, parseFile } = require('./fixtures/12/plugin');

const cat = catalogue.load(REAL_ROOT);
const FIXTURES = path.join(__dirname, 'fixtures', '12');
const NAMES = cat.agents.map((row) => row.name);
const SECTIONS = /^(Steps|Rules|Limits|Check|Report only these kinds|Output.*)$/;
const NO_QUESTIONS = ['scout', 'saboteur', 'ui-reviewer'];
const OLD_NAME = /(^|[\s`(])forge (next|status|entry|propose|task|verify|guide|doctor|wt|ui|brief|sabotage|targets|incident)\b/;

function read(name) {
  return fs.readFileSync(path.join(REAL_ROOT, 'agents', name + '.md'), 'utf8').replace(/\r\n/g, '\n');
}

function words(text) {
  return text.split(/\s+/).filter(Boolean).length;
}

/** The body rules of an agent file. row: its catalogue row. Returns the faults. */
function lintAgent(text, row) {
  const faults = [];
  const file = parseFile(text);
  const tools = String(file.head.tools || '').split(', ');
  const body = file.body.join('\n');
  if (words(body) > 260) faults.push('the body has more than 260 words');
  if (!file.body.some((line) => /^Output/.test(line))) faults.push('no Output block');
  const asks = body.includes('You cannot ask the user.') || /list it under `Questions`/.test(body);
  if (!NO_QUESTIONS.includes(row.name) && !(asks && /^Questions: /m.test(body))) faults.push('no Questions rule');
  if (row.isolation === 'worktree' && !body.includes('forgectl wt sync <sha>')) faults.push('an isolated role must run forgectl wt sync first');
  if (/\bcd [^`]/.test(body) || body.includes('&&')) faults.push('cd or && in the body');
  if (OLD_NAME.test(body)) faults.push('the old CLI name forge');
  if (row.writes === 'nothing' && tools.some((tool) => tool === 'Write' || tool === 'Edit' || tool === 'NotebookEdit')) faults.push('a read-only role lists a write tool');
  if (!tools.includes('Bash') && /\bRun `forgectl/.test(body)) faults.push('a role without Bash is told to run forgectl');
  file.body.forEach((line, i) => {
    if (SECTIONS.test(line) && file.body[i - 1] !== '') faults.push(`no blank line before "${line.split(' ')[0]}"`);
  });
  return faults;
}

test('each agent file equals the head and the body of the catalogue', () => {
  assert.deepStrictEqual(fs.readdirSync(path.join(REAL_ROOT, 'agents')).filter((name) => !name.startsWith('.')).sort(), NAMES.map((name) => name + '.md').sort());
  for (const name of NAMES) {
    const text = read(name);
    assert.strictEqual(text, catalogue.renderAgent(cat, name), name);
    assert.ok(text.startsWith(catalogue.renderAgentHead(cat, name) + '\n'), name);
  }
  assert.throws(() => catalogue.renderAgentHead(cat, 'helper'), (err) => err.code === 'EUNKNOWN');
  assert.throws(() => catalogue.renderAgent(cat, 'helper'), (err) => err.code === 'EUNKNOWN');
});

test('agent texts: the designer runs ui check with --files; the test author extends an existing test file', () => {
  assert.ok(read('designer').includes('`forgectl ui check --files <your files>`'));
  assert.ok(!/forgectl ui check <[^>]+>/.test(read('designer')));
  assert.ok(read('test-author').includes('- A test file exists: add your tests to it. Do not change or remove its tests.'));
});

test('head rules: tools and maxTurns on all 9; only the scout sets a model; no hooks, permissionMode or mcpServers', () => {
  assert.strictEqual(NAMES.length, 9);
  for (const row of cat.agents) {
    const file = parseFile(read(row.name));
    const want = ['name', 'description', 'tools'].concat(row.name === 'scout' ? ['model', 'effort'] : [], ['maxTurns'], row.isolation ? ['isolation'] : []);
    assert.deepStrictEqual(file.keys, want, row.name);
    assert.strictEqual(file.head.name, row.name);
    assert.ok(file.head.description.startsWith('Forge internal. ') && file.head.description.length <= 50, row.name);
    assert.strictEqual(file.head.tools, row.tools.join(', '));
    assert.match(file.head.maxTurns, /^[1-9]\d*$/);
    assert.ok(row.tools.includes('Read') && row.tools.includes('Grep') && row.tools.includes('Glob'), row.name);
  }
  const scout = parseFile(read('scout')).head;
  assert.deepStrictEqual([scout.model, scout.effort, scout.tools, scout.maxTurns], ['haiku', 'low', 'Read, Grep, Glob', '25']);
  assert.deepStrictEqual(cat.agents.filter((row) => row.isolation).map((row) => [row.name, row.isolation]), [['test-author', 'worktree'], ['builder', 'worktree']]);
  assert.deepStrictEqual(cat.agents.filter((row) => row.tools.includes('Bash')).map((row) => row.name), ['test-author', 'builder', 'reviewer', 'designer']);
});

test('the saboteur writes only its fault file: Read, Grep, Glob, Write, 15 turns, no shell, no worktree', () => {
  const row = cat.agents.find((item) => item.name === 'saboteur');
  assert.deepStrictEqual([row.tools, row.maxTurns, row.isolation, row.mappable], [['Read', 'Grep', 'Glob', 'Write'], 15, null, false]);
  const text = read('saboteur');
  assert.ok(text.includes('You never edit code.') && text.includes('Write only the fault file. You have no shell.'));
  assert.ok(text.includes('"find":"<text>","replace":"<text>"') && !text.includes('wt sync') && !text.includes('git checkout'));
  assert.deepStrictEqual(roles.cliAllowed('saboteur'), [], 'the core gives the saboteur no CLI command');
});

test('body rules: word budget, Output block, Questions rule, wt sync for isolated roles, plain forgectl calls', () => {
  for (const row of cat.agents) assert.deepStrictEqual(lintAgent(read(row.name), row), [], row.name);
  for (const name of ['test-author', 'builder']) assert.match(read(name), /\nSteps\n1\. Run `forgectl wt sync <sha>` with the `base:` value of your prompt\./, name);
  for (const name of ['spec-checker', 'attacker', 'reviewer', 'saboteur', 'designer', 'ui-reviewer']) assert.ok(read(name).includes('no brief: answer `NO BRIEF` and stop') || read(name).includes('No brief: answer `NO BRIEF` and stop'), name);
  for (const name of NAMES) assert.ok(!/manual test guide/.test(read(name)) || /(Do not write a|No|no) manual test guide/.test(read(name)), name);
  assert.match(read('scout'), /\nOutput \(at most 40 lines, nothing else; the first line is `FACTS`\)\nFACTS\n/);
  assert.ok(read('builder').includes('Stage explicit paths (`git add -- <path>`), never all files.'));
  assert.ok(read('reviewer').includes('You never edit, build or run tests.') && read('reviewer').includes('one fenced JSON block'));
  assert.ok(read('ui-reviewer').includes('the mode (review, rank, walk, refute, compare, final or rtl)'));
  assert.ok(read('ui-reviewer').includes('- Mode final: write no file. Your answer is one JSON block.'));
  for (const name of ['designer', 'ui-reviewer']) assert.ok(read(name).includes('- The caller gives an answer form: fill it too.'), name);
  const uiBrief = require('../scripts/briefs/ui-reviewer.js');
  assert.deepStrictEqual(uiBrief.MODES.concat(uiBrief.DEEP_MODES || []), ['review', 'rank', 'walk', 'refute', 'compare', 'final', 'rtl']);
  const named = /the mode \(([^)]*)\)/.exec(read('ui-reviewer'))[1].split(/, | or /);
  assert.deepStrictEqual(named, uiBrief.MODES.concat(uiBrief.DEEP_MODES || []), 'the agent text names every mode of the brief module');
  assert.ok(read('attacker').includes('You have no shell and no network.'));
  const attackModes = require('../scripts/briefs/attacker.js').MODES;
  for (const mode of attackModes) assert.match(read('attacker'), new RegExp(`^\\s*(\\d+\\. )?Mode ${mode}: `, 'm'), `the attacker text has steps for mode ${mode}`);
  assert.ok(read('attacker').includes('Mode paper: read code and the domain file only; cite `path:line`; write nothing.'));
  assert.ok(read('attacker').includes('\nMode spec, design or paper, at most 15 rows:\n'));
});

test('sabotage: a reviewer with Edit, and a builder with the old CLI name and no Questions rule, are caught', () => {
  const reviewer = fs.readFileSync(path.join(FIXTURES, 'agent-reviewer-edit.md'), 'utf8');
  assert.deepStrictEqual(lintAgent(reviewer, cat.agents.find((row) => row.name === 'reviewer')), ['a read-only role lists a write tool']);
  const builder = fs.readFileSync(path.join(FIXTURES, 'agent-builder-old-name.md'), 'utf8');
  assert.deepStrictEqual(lintAgent(builder, cat.agents.find((row) => row.name === 'builder')), ['no Questions rule', 'an isolated role must run forgectl wt sync first', 'the old CLI name forge']);
  const scout = read('scout').replace('\nRules\n', 'Rules\n').replace('1. Read the brief', '1. Run `forgectl next`. Read the brief');
  assert.deepStrictEqual(lintAgent(scout, cat.agents[0]).sort(), ['a role without Bash is told to run forgectl', 'no blank line before "Rules"']);
});

test('roleText: the common lines plus the lines of the role, inside the 120 words of the hook', () => {
  for (const name of NAMES) {
    const text = catalogue.roleText(cat, name);
    assert.ok(text.startsWith('You cannot ask the user. '), name);
    assert.ok(text.endsWith(cat.roles[name].text), name);
    assert.ok(words(text) <= 117, `${name}: ${words(text)} words`);
    const shown = roles.text(name, REAL_ROOT);
    assert.strictEqual(shown, `forge role ${name}. ${text}`, `${name}: the hook text is not cut`);
    assert.ok(words(shown) <= 120, name);
    assert.ok(!/\bforge (next|task|wt|ui|sabotage) /.test(text), name);
  }
  assert.ok(catalogue.roleText(cat, 'reviewer').includes('End with one fenced JSON block and nothing after it.'));
  assert.ok(catalogue.roleText(cat, 'scout').includes('Do not start a line with "/".'));
  assert.ok(catalogue.roleText(cat, 'saboteur').includes('Write only the fault file of the brief.'));
  assert.throws(() => catalogue.roleText(cat, 'helper'), (err) => err.code === 'EUNKNOWN');
  const bare = shipped();
  delete bare.roles.scout;
  assert.strictEqual(catalogue.roleText(bare, 'scout'), bare.roleText.all);
});

test('agentType: the bundled agent, a mapped read-only role, a role that cannot be mapped', () => {
  assert.deepStrictEqual(catalogue.agentType(cat, 'reviewer', {}), { type: 'forge:reviewer', mapped: false });
  assert.deepStrictEqual(catalogue.agentType(cat, 'reviewer'), { type: 'forge:reviewer', mapped: false });
  assert.deepStrictEqual(catalogue.agentType(cat, 'reviewer', { roles: { reviewer: 'my-reviewer', scout: 'Explore' } }), { type: 'my-reviewer', mapped: true });
  assert.deepStrictEqual(catalogue.agentType(cat, 'scout', { roles: { scout: '  ' } }), { type: 'forge:scout', mapped: false });
  assert.deepStrictEqual(catalogue.agentType(cat, 'builder', { roles: { reviewer: 'my-reviewer' } }), { type: 'forge:builder', mapped: false });
  assert.deepStrictEqual(cat.agents.filter((row) => row.mappable).map((row) => row.name), ['scout', 'spec-checker', 'reviewer', 'ui-reviewer']);
  for (const row of cat.agents.filter((item) => item.mappable)) assert.ok(!row.tools.includes('Edit'), row.name);
  assert.throws(() => catalogue.agentType(cat, 'builder', { roles: { builder: 'my-builder' } }), (err) => {
    assert.strictEqual(err.code, 'ENOTMAPPABLE');
    assert.strictEqual(err.message, 'Role "builder" is mapped to "my-builder", but that role cannot be mapped (it writes files).');
    return true;
  });
  assert.throws(() => catalogue.agentType(cat, 'helper', {}), (err) => err.code === 'EUNKNOWN');
  assert.throws(() => catalogue.agentType(cat, 'constructor', {}), (err) => err.code === 'EUNKNOWN');
});

test('doctor rolemap: bundled agents, a mapped role, a role that cannot be mapped, an unknown role', () => {
  const file = path.join('personal', 'config.json');
  assert.deepStrictEqual(rolemap.judge(cat, {}, file), { status: 'ok', line: 'roles: bundled agents', fix: '' });
  assert.deepStrictEqual(rolemap.judge(cat, null, file), { status: 'ok', line: 'roles: bundled agents', fix: '' });
  assert.deepStrictEqual(rolemap.judge(cat, { reviewer: 'my-reviewer' }, file), { status: 'ok', line: 'roles: reviewer -> my-reviewer (not checked: does the agent exist)', fix: '' });
  assert.deepStrictEqual(rolemap.judge(cat, { scout: 'Explore', reviewer: 'my-reviewer' }, file).line, 'roles: reviewer -> my-reviewer, scout -> Explore (not checked: does the agent exist)');
  assert.deepStrictEqual(rolemap.judge(cat, { reviewer: 'my-reviewer', builder: 'my-builder' }, file), {
    status: 'fail',
    line: 'roles: Role "builder" is mapped to "my-builder", but that role cannot be mapped (it writes files).',
    fix: `remove roles.builder from ${file}`,
  });
  assert.deepStrictEqual(rolemap.judge(cat, { helper: 'x' }, file), { status: 'warn', line: 'roles: "helper" is not a forge role, the entry is ignored', fix: `remove roles.helper from ${file}` });
  assert.strictEqual(rolemap.name, 'rolemap');
});

test('doctor rolemap reads the role map of the personal config through ctx', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge rolemap ')));
  try {
    const home = path.join(dir, 'forge home');
    fs.mkdirSync(home);
    const ctxOf = () => createCtx({ cwd: dir, origin: 'test', command: 'doctor', env: { FORGE_HOME: home }, stream: { write() { return true; } } });
    assert.deepStrictEqual(rolemap.run(ctxOf()), { status: 'ok', line: 'roles: bundled agents', fix: '' });
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ roles: { 'spec-checker': 'my-checker' } }));
    assert.strictEqual(rolemap.run(ctxOf()).line, 'roles: spec-checker -> my-checker (not checked: does the agent exist)');
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ roles: { attacker: 'red-team' } }));
    const bad = rolemap.run(ctxOf());
    assert.strictEqual(bad.status, 'fail');
    assert.strictEqual(bad.fix, `remove roles.attacker from ${path.join(home, 'config.json')}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
