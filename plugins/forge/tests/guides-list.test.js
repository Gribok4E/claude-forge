'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const catalogue = require('../scripts/lib/catalogue');
const wording = require('../scripts/lib/wording');

const ROOT = path.join(__dirname, '..');
const GUIDES = path.join(ROOT, 'guides');
const STRICT = process.env.FORGE_STAGE_CHECK === '1';
const cat = catalogue.load(ROOT);
const OWN = ['asking', 'agents', 'companions'];

function onDisk() {
  return fs.readdirSync(GUIDES).filter((file) => file.endsWith('.md')).map((file) => file.slice(0, -3)).sort();
}

function textOf(name) {
  return fs.readFileSync(path.join(GUIDES, name + '.md'), 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n');
}

/** The command texts of a guide: code spans and the lines of fenced blocks. */
function commandTexts(text) {
  const found = [];
  let fenced = false;
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) fenced = !fenced;
    else if (fenced) found.push(line.trim());
    else for (const span of line.match(/`[^`]+`/g) || []) found.push(span.slice(1, -1));
  }
  return found;
}

const MARKS = ['if', 'end', 'tasks'];

/** The faults of one guide text against the rules of the guide list. list: { commands, agents, skills, maxLines }. */
function faults(text, list) {
  const out = [];
  const lines = text.replace(/\n$/, '').split('\n');
  if (lines.length > list.maxLines) out.push(`${lines.length} lines, limit ${list.maxLines}`);
  ['Used by: ', 'Reads: ', 'Exit: '].forEach((head, i) => {
    if (!(lines[i] || '').startsWith(head) || lines[i].length <= head.length) out.push(`line ${i + 1} must start with "${head}"`);
  });
  const exit = /^Exit: (?:forgectl ([a-z][a-z0-9-]*)|none\b)/.exec(lines[2] || '');
  if ((lines[2] || '').startsWith('Exit: ') && !exit) out.push('the Exit line must name a forgectl command, or "none"');
  if (!lines.some((line) => /^1\. \S/.test(line))) out.push('no numbered step "1. "');
  for (const command of commandTexts(text)) {
    if (!/^(forgectl|git|node|\.\/dev|docker|npm|dotnet|curl)\b/.test(command)) continue;
    if (/&&|\|\||;\s*\S/.test(command)) out.push(`two commands in one: ${command}`);
    if (/(^|\s)\d?>{1,2}\s*[^\s>]/.test(command.replace(/<[^<>\s]*>/g, 'X'))) out.push(`redirect in a command: ${command}`);
  }
  if (commandTexts(text).some((command) => /^cd\s/.test(command) || /\bcd\s+\S+\s*(&&|;)/.test(command))) out.push('a command uses cd');
  for (const command of commandTexts(text)) {
    const old = /^forge ([a-z][a-z0-9-]*)\b/.exec(command);
    if (old && list.commands.includes(old[1])) out.push(`old CLI name: forge ${old[1]}`);
  }
  for (const match of text.matchAll(/\bforgectl ([a-z][a-z0-9-]*)/g)) {
    if (!list.commands.includes(match[1])) out.push(`unknown command: forgectl ${match[1]}`);
  }
  for (const match of text.matchAll(/(\/?)forge:([a-z][a-z0-9-]*)/g)) {
    if (match[1] === '' && MARKS.includes(match[2])) continue;
    const known = match[1] === '/' ? list.skills : list.agents;
    if (!known.includes(match[2])) out.push(`unknown ${match[1] === '/' ? 'skill' : 'agent'}: ${match[1]}forge:${match[2]}`);
  }
  return out;
}

const LIST = {
  commands: cat.commands.map((row) => row.name),
  agents: cat.agents.map((row) => row.name),
  skills: cat.skills.map((row) => row.name),
  maxLines: cat.budget.guideLines,
};

const GOOD = 'Used by: build\nReads: plan.md\nExit: forgectl status\n\n1. Run `forgectl next`.\n2. Start `forge:reviewer`. The user types `/forge:approve m1`.\n';

test('the checker passes a good guide and names each fault of a bad one', () => {
  assert.deepStrictEqual(faults(GOOD, LIST), []);
  const bad = (from, to) => faults(GOOD.replace(from, to), LIST);
  assert.deepStrictEqual(bad('Reads: plan.md\n', ''), ['line 2 must start with "Reads: "', 'line 3 must start with "Exit: "']);
  assert.deepStrictEqual(bad('Exit: forgectl status', 'Exit: when it is done'), ['the Exit line must name a forgectl command, or "none"']);
  assert.deepStrictEqual(bad('1. Run', '- Run').slice(0, 1), ['no numbered step "1. "']);
  assert.deepStrictEqual(bad('`forgectl next`', '`forgectl nosuch`'), ['unknown command: forgectl nosuch']);
  assert.deepStrictEqual(bad('`forgectl next`', '`forgectl next && forgectl status`'), ['two commands in one: forgectl next && forgectl status']);
  assert.deepStrictEqual(bad('`forgectl next`', '`forgectl status > out.txt`'), ['redirect in a command: forgectl status > out.txt']);
  assert.deepStrictEqual(bad('`forgectl next`', '`cd src`'), ['a command uses cd']);
  assert.deepStrictEqual(bad('`forgectl next`', '`forge next`'), ['old CLI name: forge next']);
  assert.deepStrictEqual(bad('forge:reviewer', 'forge:helper'), ['unknown agent: forge:helper']);
  assert.deepStrictEqual(bad('/forge:approve', '/forge:accept'), ['unknown skill: /forge:accept']);
  assert.deepStrictEqual(faults(GOOD + '<!-- forge:if tier=M,L -->\nMore.\n<!-- forge:end -->\nThe line `<!-- forge:tasks -->` ends the contract.\n', LIST), []);
  assert.deepStrictEqual(bad('/forge:approve', '/forge:if'), ['unknown skill: /forge:if']);
  assert.deepStrictEqual(faults(GOOD + 'x\n'.repeat(150), LIST), ['156 lines, limit 150']);
  assert.deepStrictEqual(faults(GOOD + 'Run `forgectl spike end <name> --result "<answer>"` and `git log a..b`.\n', LIST), []);
});

test('every guide file is in the catalogue list, once', () => {
  const listed = cat.guides.map((row) => row.name);
  assert.deepStrictEqual(listed.filter((name, i) => listed.indexOf(name) !== i), []);
  assert.deepStrictEqual(onDisk().filter((name) => !listed.includes(name)), []);
  for (const row of cat.guides) assert.match(row.name, /^[a-z][a-z0-9-]*$/);
});

test('every guide of the list up to the stage of plugin.json has its file (strict with FORGE_STAGE_CHECK=1)', (t) => {
  const stage = catalogue.pluginStage(ROOT);
  const have = onDisk();
  const open = cat.guides.filter((row) => row.stage <= stage && !have.includes(row.name)).map((row) => `${row.name} (area ${row.area})`);
  if (STRICT) assert.deepStrictEqual(open, [], `stage ${stage} is not complete`);
  else if (open.length > 0) t.diagnostic(`stage ${stage}: guides not built yet: ${open.join(', ')}`);
  for (const name of OWN) assert.ok(have.includes(name), `guides/${name}.md`);
});

test('every guide on disk keeps the rules of the guide list', () => {
  for (const name of onDisk()) assert.deepStrictEqual(faults(textOf(name), LIST), [], `guides/${name}.md`);
});

test('the guides of this area use no banned word and do not repeat RULES.md', () => {
  const rules = fs.readFileSync(path.join(ROOT, 'rules', 'RULES.md'), 'utf8').split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 40);
  for (const name of OWN) {
    const text = textOf(name);
    assert.deepStrictEqual(wording.check(text, cat, { maxLine: 0 }).faults.filter((fault) => fault.kind === 'banned'), [], `guides/${name}.md`);
    for (const line of text.split('\n')) assert.ok(!rules.includes(line.trim()), `guides/${name}.md repeats a rule line`);
  }
});

test('asking: 11 steps and the round limits of the catalogue', () => {
  const text = textOf('asking');
  const steps = text.split('\n').filter((line) => /^\d+\. /.test(line)).map((line) => Number(line.split('.')[0]));
  assert.deepStrictEqual(steps, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.ok(text.includes(`tier S ${cat.tiers.S.rounds} round, tier M ${cat.tiers.M.rounds}, tier L ${cat.tiers.L.rounds}`));
  assert.ok(text.includes('Answer like: 1a 2c 3: your own text. "rec" takes every recommended answer.'));
  assert.ok(text.includes('Up to 4 questions: one question card'));
});

test('agents: 7 steps; the isolated roles are those of the catalogue up to this stage', () => {
  const text = textOf('agents');
  assert.strictEqual(text.split('\n').filter((line) => /^\d+\. /.test(line)).length, 7);
  const line = text.split('\n').find((item) => item.startsWith('3. '));
  for (const row of cat.agents) {
    assert.strictEqual(line.includes('`forge:' + row.name + '`'), row.isolation === 'worktree', row.name);
  }
  assert.ok(line.includes('forgectl wt sync <sha>'));
});

test('companions: the table has a row for every key of the catalogue and no other key', () => {
  const text = textOf('companions');
  const rows = text.split('\n').filter((line) => /^\| `/.test(line));
  const keys = rows.flatMap((row) => (row.split('|')[1].match(/`([^`]+)`/g) || []).map((key) => key.slice(1, -1)));
  assert.deepStrictEqual(keys.slice().sort(), cat.companions.map((row) => row.key).sort());
  for (const row of rows) assert.strictEqual(row.split('|').length, 6, row);
  const sample = /forgectl companions set ([^`]+)`/.exec(text)[1].split(' ');
  for (const pair of sample) {
    const [key, value] = pair.split('=');
    const found = cat.companions.find((row) => row.key === key);
    assert.ok(found && found.detect === 'session', `${key} is a key the session reports`);
    assert.match(value, /^(yes|no)$/);
  }
});
