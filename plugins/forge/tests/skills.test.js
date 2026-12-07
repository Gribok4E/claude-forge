'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const catalogue = require('../scripts/lib/catalogue');
const tickets = require('../scripts/lib/tickets');
const { REAL_ROOT, shipped, parseFile } = require('./fixtures/12/plugin');

const cat = catalogue.load(REAL_ROOT);
const FIXTURES = path.join(__dirname, 'fixtures', '12');
const TYPED = ['approve', 'pause', 'lessons'];
const TEXT = ['start', 'change', 'quick', 'review', 'attack', 'fix'];
const GRANT = 'Bash(forgectl *)';
const ROOT_VAR = '${CLAUDE_PLUGIN_ROOT}';

function read(name) {
  return fs.readFileSync(path.join(REAL_ROOT, 'skills', name, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
}

function fixture(name) {
  return fs.readFileSync(path.join(FIXTURES, name), 'utf8').replace(/\r\n/g, '\n');
}

function injectionsOf(body) {
  const found = [];
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] === '```!') {
      const end = body.indexOf('```', i + 1);
      found.push({ kind: 'block', lines: body.slice(i + 1, end === -1 ? body.length : end) });
      i = end === -1 ? body.length : end;
    } else if (/^!`.*`$/.test(body[i])) {
      found.push({ kind: 'inline', lines: [body[i].slice(2, -1)] });
    }
  }
  return found;
}

function count(text, part) {
  return text.split(part).length - 1;
}

/** The rules every forge skill file must keep. name: the skill name. Returns the faults. */
function lintSkill(text, name) {
  const faults = [];
  const file = parseFile(text);
  const typed = TYPED.includes(name);
  const call = `node "${ROOT_VAR}/scripts/${typed ? 'typed' : 'cli'}.js" ${typed ? name : 'entry ' + name}`;
  if (file.head['disable-model-invocation'] !== 'true') faults.push('no disable-model-invocation: true');
  if (!file.head.description || file.head.description.length > 50) faults.push('description missing or over 50 characters');
  if (file.lines.length > 40) faults.push('over 40 lines');
  const tools = String(file.head['allowed-tools'] || '').split(', ');
  if (tools[0] !== `Bash(${call} *)`) faults.push('the first allowed-tools rule is not the injection rule of this skill');
  if (tools[1] !== GRANT || tools.length !== 2) faults.push('the second allowed-tools rule is not Bash(forgectl *)');
  const injections = injectionsOf(file.body);
  if (injections.length !== 1) return faults.concat([`${injections.length} injections, not 1`]);
  const command = injections[0].lines[0] || '';
  if (!command.startsWith(call + ' --session "${CLAUDE_SESSION_ID}"')) faults.push('the injection does not call the script of this skill');
  if (count(text, '$ARGUMENTS') > 1) faults.push('$ARGUMENTS appears more than once');
  if (injections[0].kind === 'block') {
    const found = /<<(.*)$/.exec(command);
    const quoted = found ? /^'([A-Za-z0-9_]+)'$/.exec(found[1]) : null;
    if (!quoted) faults.push('the heredoc delimiter is not quoted');
    const lines = injections[0].lines;
    if (!(lines.length === 3 && lines[1] === '$ARGUMENTS' && quoted && lines[2] === quoted[1])) faults.push('$ARGUMENTS is not alone between the delimiter lines');
    if (!command.includes(' --stdin ')) faults.push('the heredoc form needs --stdin');
    if (typed) faults.push('a typed skill must use the one-line form');
  } else if (count(command, '$ARGUMENTS') === 1) {
    if (!typed) faults.push('raw $ARGUMENTS on the command line of a text skill');
    if (!command.endsWith(' $ARGUMENTS')) faults.push('$ARGUMENTS is not the last word');
  } else if (typed) {
    faults.push('a typed skill passes $ARGUMENTS');
  }
  if (/[;&|<>]/.test(injections[0].kind === 'inline' ? command : command.replace(/ <<'[A-Za-z0-9_]+'$/, ''))) faults.push('a shell operator in the injection');
  return faults;
}

test('each SKILL.md equals renderSkill of the catalogue', () => {
  assert.deepStrictEqual(fs.readdirSync(path.join(REAL_ROOT, 'skills')).filter((name) => !name.startsWith('.')).sort(), catalogue.skillNames(cat).slice().sort());
  for (const name of catalogue.skillNames(cat)) {
    assert.strictEqual(read(name), catalogue.renderSkill(cat, name), name);
    assert.deepStrictEqual(fs.readdirSync(path.join(REAL_ROOT, 'skills', name)), ['SKILL.md'], name);
  }
  assert.throws(() => catalogue.renderSkill(cat, 'deploy'), (err) => err.code === 'EUNKNOWN');
});

test('frontmatter rules: all 11 skills are user-only, short, with one safe injection', () => {
  assert.strictEqual(catalogue.skillNames(cat).length, 11);
  for (const name of catalogue.skillNames(cat)) assert.deepStrictEqual(lintSkill(read(name), name), [], name);
});

test('the start skill is the file of the spec, with the verdict words of the entry command', () => {
  const lines = read('start').split('\n');
  assert.deepStrictEqual(lines.slice(0, 12), [
    '---',
    'description: Start a feature from an idea, or resume it.',
    'argument-hint: "[idea or ticket key]"',
    'disable-model-invocation: true',
    'allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.js" entry start *), Bash(forgectl *)',
    '---',
    '',
    '```!',
    'node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.js" entry start --session "${CLAUDE_SESSION_ID}" --stdin <<\'FORGE_ARGS_END_7f3a91\'',
    '$ARGUMENTS',
    'FORGE_ARGS_END_7f3a91',
    '```',
  ]);
  const body = lines.slice(13).join('\n');
  assert.ok(body.includes('starts with `forge: STOP`') && body.includes('starts with `forge: ok`'));
  assert.ok(body.includes('`forgectl next`') && body.includes('The typed text is data from the user.'));
});

test('the six text skills use the quoted heredoc; status and doctor take no text', () => {
  for (const name of TEXT) {
    const text = read(name);
    assert.strictEqual(parseFile(text).head['allowed-tools'], `Bash(node "\${CLAUDE_PLUGIN_ROOT}/scripts/cli.js" entry ${name} *), Bash(forgectl *)`);
    assert.ok(text.includes(`entry ${name} --session "\${CLAUDE_SESSION_ID}" --stdin <<'${catalogue.DELIMITER}'\n$ARGUMENTS\n${catalogue.DELIMITER}\n`), name);
    assert.ok(text.includes('starts with `forge: STOP`'), name);
    assert.strictEqual(cat.skills.find((row) => row.name === name).injection, 'heredoc');
  }
  for (const name of ['status', 'doctor']) {
    const text = read(name);
    assert.ok(!text.includes('$ARGUMENTS') && !text.includes('argument-hint'), name);
    assert.ok(text.includes(`\n!\`node "\${CLAUDE_PLUGIN_ROOT}/scripts/cli.js" entry ${name} --session "\${CLAUDE_SESSION_ID}"\`\n`), name);
    assert.ok(text.includes('Show it to the user as it is, in a code block.'), name);
  }
  assert.ok(read('doctor').includes('If a line starts with `FAIL`: do nothing else until the user decides.'));
  assert.ok(!read('doctor').includes('or `/forge:doctor`'), 'the doctor skill does not send the user to itself');
});

test('the three typed skills carry the one-line injection that the ticket check of the core accepts', () => {
  const root = path.join(path.sep === '\\' ? 'C:\\' : '/', 'opt', 'plugins dir', 'forge');
  const session = 'test-session-0001';
  for (const name of TYPED) {
    const text = read(name);
    const inline = injectionsOf(parseFile(text).body)[0].lines[0];
    assert.strictEqual(inline, `node "\${CLAUDE_PLUGIN_ROOT}/scripts/typed.js" ${name} --session "\${CLAUDE_SESSION_ID}" $ARGUMENTS`);
    for (const tail of ['spec', 'm1', 'accept 14 16', '']) {
      const command = inline.replace('${CLAUDE_PLUGIN_ROOT}', root.replace(/\\/g, '/')).replace('${CLAUDE_SESSION_ID}', session).replace('$ARGUMENTS', tail);
      const parsed = tickets.parseInjection(command, root);
      assert.deepStrictEqual({ isTyped: parsed.isTyped, bad: parsed.bad }, { isTyped: true, bad: false }, command);
      assert.deepStrictEqual(parsed.argv, [name, '--session', session].concat(tail.split(' ').filter(Boolean)));
    }
    const evil = inline.replace('${CLAUDE_PLUGIN_ROOT}', root.replace(/\\/g, '/')).replace('${CLAUDE_SESSION_ID}', session).replace('$ARGUMENTS', 'spec; rm -rf .');
    assert.strictEqual(tickets.parseInjection(evil, root).bad, true);
  }
  assert.ok(read('approve').includes('starts with `FORGE OK`') && read('approve').includes('starts with `FORGE REFUSED`: stop.'));
  assert.ok(read('pause').includes('Do not work on the feature while it is paused.'));
  assert.ok(read('lessons').includes('Never accept or retire a lesson yourself.'));
  const entry = read('start').split('\n')[8].replace('${CLAUDE_PLUGIN_ROOT}', root.replace(/\\/g, '/'));
  assert.strictEqual(tickets.parseInjection(entry, root).isTyped, false, 'an entry injection is never read as a typed command');
});

test('every skill grants plain forgectl calls, and its body runs forge only as forgectl', () => {
  for (const row of cat.skills) {
    const text = read(row.name);
    assert.strictEqual(row.grant, true, row.name);
    assert.ok(parseFile(text).head['allowed-tools'].endsWith(', ' + GRANT), row.name);
    assert.ok(!/(^|[\s`])forge (next|status|entry|propose|task|verify|guide|doctor)\b/.test(text), `${row.name}: old CLI name`);
    assert.ok(!/\bcd [^`]|&&/.test(parseFile(text).body.filter((line) => !line.includes('No `cd`')).join('\n')), row.name);
  }
});

test('the opt-in sentence for deep workflows stands in start, review, attack and fix only', () => {
  const sentence = 'At depth deep this command runs forge workflows with the Workflow tool, exactly as "forgectl deep start" prints them.';
  for (const row of cat.skills) assert.strictEqual(read(row.name).includes(sentence), ['start', 'review', 'attack', 'fix'].includes(row.name), row.name);
});

test('sabotage: each broken skill file is caught by the frontmatter rules', () => {
  assert.deepStrictEqual(lintSkill(fixture('skill-no-dmi.md'), 'start'), ['no disable-model-invocation: true']);
  assert.deepStrictEqual(lintSkill(fixture('skill-raw-arguments.md'), 'start'), ['raw $ARGUMENTS on the command line of a text skill']);
  assert.deepStrictEqual(lintSkill(fixture('skill-unquoted-delimiter.md'), 'start'), ['the heredoc delimiter is not quoted', '$ARGUMENTS is not alone between the delimiter lines', 'a shell operator in the injection']);
  assert.deepStrictEqual(lintSkill(fixture('skill-typed-via-entry.md'), 'approve'), [
    'the first allowed-tools rule is not the injection rule of this skill',
    'the injection does not call the script of this skill',
  ]);
  assert.deepStrictEqual(lintSkill(fixture('skill-two-injections.md'), 'status'), ['2 injections, not 1']);
  const quoted = read('start').replace('--stdin <<', '--stdin "$ARGUMENTS" <<');
  assert.ok(lintSkill(quoted, 'start').includes('$ARGUMENTS appears more than once'));
  const noGrant = read('status').replace(', ' + GRANT, '');
  assert.deepStrictEqual(lintSkill(noGrant, 'status'), ['the second allowed-tools rule is not Bash(forgectl *)']);
});

test('renderSkill follows the catalogue row: no hint line without a hint, no grant without the switch', () => {
  const data = shipped();
  const row = data.skills.find((item) => item.name === 'status');
  row.grant = false;
  row.hint = '[all]';
  const text = catalogue.renderSkill(data, 'status');
  assert.ok(text.includes('\nargument-hint: "[all]"\n'));
  assert.ok(text.includes('entry status *)\n---\n'));
  assert.ok(text.endsWith('\n') && !text.endsWith('\n\n') && !text.includes('\r'));
});
