'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const catalogue = require('../scripts/lib/catalogue');
const state = require('../scripts/lib/state');
const tickets = require('../scripts/lib/tickets');
const roles = require('../scripts/lib/roles');
const doctorCheck = require('../scripts/doctor/catalogue');
const { REAL_ROOT, shipped, makePlugin } = require('./fixtures/12/plugin');

const cat = catalogue.load(REAL_ROOT);
const STRICT = process.env.FORGE_STAGE_CHECK === '1';

function withPlugin(change, options, fn) {
  const data = shipped();
  if (change) change(data);
  const plugin = makePlugin(data, options);
  try {
    return fn(plugin);
  } finally {
    plugin.cleanup();
  }
}

function codeOf(fn) {
  try {
    fn();
  } catch (err) {
    return err.code;
  }
  return null;
}

test('the shipped catalogue loads: 11 skills, 9 agents, 15 prefixes, 9 gates; it is frozen and cached', () => {
  assert.strictEqual(cat.schema, 1);
  assert.deepStrictEqual(catalogue.skillNames(cat), ['start', 'approve', 'change', 'pause', 'status', 'doctor', 'quick', 'review', 'attack', 'fix', 'lessons']);
  assert.deepStrictEqual(cat.agents.map((row) => row.name), ['scout', 'spec-checker', 'attacker', 'test-author', 'builder', 'reviewer', 'saboteur', 'designer', 'ui-reviewer']);
  assert.deepStrictEqual(cat.prefixes.map((row) => row.id), ['R', 'AC', 'BR', 'A', 'N', 'D', 'AB', 'DS', 'S', 'M', 'T', 'FL', 'SC', 'FD', 'F']);
  assert.deepStrictEqual(cat.gates.map((row) => row.name), ['spec', 'ui-kit', 'ui-flows', 'design', 'plan', 'm<N>', 'finish', 'product', 'adopt']);
  assert.deepStrictEqual(catalogue.validate(cat), []);
  assert.ok(Object.isFrozen(cat) && Object.isFrozen(cat.skills[0]) && Object.isFrozen(cat.agents[0].body));
  assert.strictEqual(catalogue.load(REAL_ROOT), cat);
});

test('the shipped catalogue agrees with the files of the plugin (rows of a later stage need no file)', () => {
  assert.deepStrictEqual(catalogue.check(cat, REAL_ROOT, { stage: 0 }), []);
});

test('every row up to the stage of plugin.json has its file (strict with FORGE_STAGE_CHECK=1)', (t) => {
  const stage = catalogue.pluginStage(REAL_ROOT);
  const open = catalogue.missing(cat, REAL_ROOT, stage);
  for (const fault of open) assert.match(fault, /^(guide|template|command|gate module) "[^"]+" \(stage [1-4]\) has no file /);
  if (STRICT) assert.deepStrictEqual(open, [], `stage ${stage} is not complete`);
  else if (open.length > 0) t.diagnostic(`stage ${stage}: ${open.length} listed files are not built yet. Run with FORGE_STAGE_CHECK=1 at the end of a stage.`);
});

test('every row of a list has a stage, an owner area where the list has one, and a name that is used once', () => {
  for (const key of ['skills', 'agents', 'prefixes', 'gates', 'guides', 'templates', 'commands', 'companions']) {
    for (const row of cat[key]) assert.ok([1, 2, 3, 4].includes(row.stage), `${key} ${row.name || row.id || row.key}`);
  }
  for (const key of ['agents', 'gates', 'guides', 'templates', 'commands']) {
    for (const row of cat[key]) assert.match(row.area, /^(0[1-9]|09[ab]|1[0-2])(, (0[1-9]|09[ab]|1[0-2]))*$/, `${key} ${row.name}`);
  }
  const twice = shipped();
  twice.guides.push({ name: 'intake', area: '03', kind: 'phase', stage: 1 });
  assert.deepStrictEqual(catalogue.validate(twice), ['guides: "intake" is listed twice']);
  const noStage = shipped();
  delete noStage.commands[0].stage;
  assert.deepStrictEqual(catalogue.validate(noStage), ['commands: "status" has no stage from 1 to 4']);
});

test('prefixes do not overlap: every ID is found whole and under its own prefix', () => {
  const text = 'AC-012.3 covers R-001 and BR-014 (A-002, N-003, D-014, AB-005). DS-01 has S-001. M2: T-010, FL-001, SC-002, FD-003, F-01.';
  assert.deepStrictEqual(text.match(catalogue.idPattern(cat)), ['AC-012.3', 'R-001', 'BR-014', 'A-002', 'N-003', 'D-014', 'AB-005', 'DS-01', 'S-001', 'M2', 'T-010', 'FL-001', 'SC-002', 'FD-003', 'F-01']);
  const want = { 'AC-012.3': 'AC', 'A-001': 'A', 'AB-001': 'AB', 'DS-01': 'DS', 'S-001': 'S', 'F-01': 'F', 'FL-001': 'FL', 'FD-001': 'FD', 'BR-014': 'BR', 'R-014': 'R', M12: 'M', 'SC-001': 'SC' };
  for (const id of Object.keys(want)) assert.strictEqual(catalogue.prefixOf(cat, id), want[id], id);
  for (const none of ['AC-012', 'DS-001', 'F-001', 'S-01', 'XR-001', 'm2', 'R-01']) assert.strictEqual(catalogue.prefixOf(cat, none), null, none);
  assert.deepStrictEqual('INV-12 XBR-001 R-0011 S-0012 TR-001x MR-001'.match(catalogue.idPattern(cat)), null);
  assert.deepStrictEqual('DS-01'.match(catalogue.idPattern(cat)), ['DS-01'], 'S-001 is not read inside DS-01');
});

test('a prefix that swallows another one is a fault of the catalogue', () => {
  const greedy = shipped();
  greedy.prefixes.find((row) => row.id === 'F').pattern = 'FL-\\d{3}';
  assert.deepStrictEqual(catalogue.validate(greedy), ['prefix F: the ID FL-001 is read as FL (FL-001)']);
  const broken = shipped();
  broken.prefixes[0].pattern = 'R-(\\d{3}';
  assert.deepStrictEqual(catalogue.validate(broken), ['prefix R: the pattern does not compile']);
});

test('tierGates: S, M with and without UI, L, quick; the document gates are those of state.gatesFor', () => {
  assert.deepStrictEqual(catalogue.tierGates(cat, 'S'), ['spec', 'finish']);
  assert.deepStrictEqual(catalogue.tierGates(cat, 'M', { ui: true }), ['spec', 'ui-kit', 'ui-flows', 'design', 'plan', 'm<N>', 'finish']);
  assert.deepStrictEqual(catalogue.tierGates(cat, 'M', { ui: false }), ['spec', 'design', 'plan', 'm<N>', 'finish']);
  assert.deepStrictEqual(catalogue.tierGates(cat, 'M'), ['spec', 'design', 'plan', 'm<N>', 'finish']);
  assert.deepStrictEqual(catalogue.tierGates(cat, 'L'), ['product']);
  assert.deepStrictEqual(catalogue.tierGates(cat, 'quick'), []);
  assert.strictEqual(codeOf(() => catalogue.tierGates(cat, 'XL')), 'EUNKNOWN');
  const docs = (names) => names.filter((name) => name !== 'm<N>' && name !== 'finish');
  for (const ui of [true, false]) {
    for (const tier of ['S', 'M']) assert.deepStrictEqual(docs(catalogue.tierGates(cat, tier, { ui })), state.gatesFor({ kind: 'feature', tier, ui }), `${tier} ${ui}`);
  }
  assert.deepStrictEqual(catalogue.tierGates(cat, 'L'), state.gatesFor({ kind: 'program' }));
  assert.deepStrictEqual(catalogue.tierGates(cat, 'quick'), state.gatesFor({ kind: 'quick' }));
});

test('gateInfo: a plain name, a milestone name, an unknown name', () => {
  assert.deepStrictEqual(catalogue.gateInfo(cat, 'design'), { name: 'design', module: 'design', area: '04', stage: 1 });
  assert.deepStrictEqual(catalogue.gateInfo(cat, 'm3'), { name: 'm<N>', module: 'milestone', area: '05', stage: 1 });
  assert.strictEqual(catalogue.gateInfo(cat, 'm12').module, 'milestone');
  assert.strictEqual(catalogue.gateInfo(cat, 'adopt').area, '07');
  for (const none of ['m0', 'm', 'M2', 'm<N>', 'done', '']) assert.strictEqual(catalogue.gateInfo(cat, none), null, none);
});

test('startsFor: the report numbers per tier and depth; UI adds the designers', () => {
  const m = catalogue.startsFor(cat, 'M', 'standard');
  assert.deepStrictEqual(m.beforeCode, { scout: 2, 'spec-checker': 3, attacker: 2 });
  assert.strictEqual(Object.values(m.beforeCode).reduce((a, b) => a + b, 0), 7);
  assert.deepStrictEqual(m.perMilestone, { 'test-author': 1, reviewer: 1, saboteur: 1 });
  assert.deepStrictEqual(m.finish, { reviewer: 1, attacker: 1 });
  assert.strictEqual(m.total, 12);
  assert.strictEqual(catalogue.startsFor(cat, 'S', 'standard').total, 3);
  assert.strictEqual(catalogue.startsFor(cat, 'S', 'deep').total, 3, 'tier S has no deep row: the standard row');
  assert.strictEqual(catalogue.startsFor(cat, 'quick', 'standard').total, 1);
  assert.ok(catalogue.startsFor(cat, 'M', 'deep').total > m.total);
  assert.deepStrictEqual(catalogue.startsFor(cat, 'M', 'standard', { ui: true }).beforeCode, { scout: 2, 'spec-checker': 3, attacker: 2, designer: 6, 'ui-reviewer': 3 });
  assert.strictEqual(catalogue.startsFor(cat, 'M', 'standard', { ui: 'existing-kit' }).beforeCode.designer, 3);
  assert.strictEqual(codeOf(() => catalogue.startsFor(cat, 'XL', 'standard')), 'EUNKNOWN');
  assert.deepStrictEqual(Object.keys(cat.starts.workflows), ['prep', 'design-options', 'review', 'attack', 'final-verify', 'ui-screens', 'ui-review']);
  assert.deepStrictEqual(cat.starts.workflows['ui-screens'], { designer: 32 });
  assert.deepStrictEqual(cat.starts.workflows['ui-review'], { 'ui-reviewer': 30, 'spec-checker': 1, attacker: 1 });
  const toolName = require('../scripts/lib/deep').toolName || ((name) => name);
  for (const name of Object.keys(cat.starts.workflows)) assert.ok(fs.existsSync(path.join(REAL_ROOT, 'workflows', toolName(name) + '.js')), `workflows/${toolName(name)}.js`);
  const names = new Set(cat.agents.map((row) => row.name).concat(['workflow']));
  const walk = (value) => (typeof value === 'number' ? [] : Object.keys(value).flatMap((key) => (typeof value[key] === 'number' ? [key] : walk(value[key]))));
  for (const tier of ['quick', 'S', 'M', 'L', 'ui', 'workflows']) {
    for (const role of walk(cat.starts[tier])) assert.ok(names.has(role), `${tier}: ${role}`);
  }
});

test('the typed skills are the commands that the ticket check of the core accepts', () => {
  assert.deepStrictEqual(catalogue.typedSkills(cat).slice().sort(), tickets.COMMANDS.slice().sort());
  const typedOnly = require('../scripts/hooks/pre-skill').TYPED_ONLY;
  assert.deepStrictEqual(catalogue.typedSkills(cat).map((name) => 'forge:' + name).sort(), [...typedOnly].sort());
});

test('the command list holds every command a role may run, and the role table of the core knows every agent', () => {
  const commands = new Set(cat.commands.map((row) => row.name));
  for (const row of cat.agents) {
    const allowed = roles.cliAllowed(row.name);
    assert.ok(Array.isArray(allowed), `roles.js does not know ${row.name}`);
    for (const name of allowed) assert.ok(commands.has(name), `${row.name}: ${name}`);
  }
  assert.deepStrictEqual(Object.keys(roles.ROLES).sort(), cat.agents.map((row) => row.name).sort());
});

test('the keys that other areas read are present and have the agreed form', () => {
  assert.deepStrictEqual(cat.sensitiveTags, ['money', 'permissions', 'state', 'personal-data']);
  assert.deepStrictEqual(Object.keys(cat.coverageLines), ['S', 'M', 'L']);
  assert.deepStrictEqual(cat.coverageLines.S, ['goal', 'main-flow', 'errors', 'out-of-scope']);
  assert.strictEqual(cat.coverageLines.M.length, 12);
  assert.strictEqual(cat.coverageLines.L.length, 8);
  for (const ext of cat.codeExtensions) assert.match(ext, /^\.[a-z0-9]+$/);
  assert.ok(cat.codeExtensions.includes('.cs') && cat.codeExtensions.includes('.ts') && !cat.codeExtensions.includes('.md'));
  assert.strictEqual(cat.alwaysAsk.length, 11);
  assert.ok(cat.alwaysAsk.includes('public-contract') && cat.alwaysAsk.includes('needs-data-migration-to-undo'));
  assert.deepStrictEqual(cat.m1Scope.map((row) => row.key), ['launcher', 'stack', 'seed', 'e2e', 'health', 'telemetry', 'check-pipeline', 'ci-line', 'cold-start', 'verify-canary', 'ui-kit']);
  assert.deepStrictEqual(cat.m1Scope.filter((row) => row.when).map((row) => [row.key, row.when]), [['ui-kit', 'ui']]);
  assert.deepStrictEqual(Object.keys(cat.tierRules), ['manifest', 'migration', 'contract']);
  for (const key of Object.keys(cat.tierRules)) assert.ok(cat.tierRules[key].length > 0 && cat.tierRules[key].every((glob) => typeof glob === 'string' && !glob.includes('\\')), key);
  assert.deepStrictEqual(cat.tiers.S.rounds + cat.tiers.M.rounds + cat.tiers.L.rounds, 11);
  assert.strictEqual(cat.wording.banned.stale, 'out of date');
  assert.strictEqual(cat.wording.explain.tier, 'size');
  assert.deepStrictEqual(cat.companions.map((row) => row.key).sort(), ['atlassian', 'browser-pane', 'frontend-design', 'own-agents', 'playwright', 'playwright-mcp', 'postman', 'review-skills', 'rider']);
  assert.deepStrictEqual(cat.companions.filter((row) => row.detect === 'script').map((row) => row.key).sort(), ['own-agents', 'playwright', 'postman', 'review-skills']);
  for (const name of ['approval', 'denied', 'small', 'quick', 'ui', 'git', 'lessons', 'spike', 'machine-check', 'plan-check', 'parallel', 'asking', 'agents', 'companions']) {
    assert.ok(cat.guides.some((row) => row.name === name), `guide ${name}`);
  }
  assert.ok(cat.templates.some((row) => row.name === 'spec-s.md') && !cat.templates.some((row) => /^(lesson|spec-small)\.md$/.test(row.name)));
});

test('pluginStage: 0.1 is stage 1, 0.2 is 2, 0.3 is 3, 1.0 and later is 4; no readable version is 0', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge stage ')));
  try {
    assert.strictEqual(catalogue.pluginStage(dir), 0);
    fs.mkdirSync(path.join(dir, '.claude-plugin'));
    const cases = { '0.0.3': 0, '0.1.0': 1, '0.1.9': 1, '0.2.0': 2, '0.3.1': 3, '0.9.0': 3, '1.0.0': 4, '2.4.1': 4, next: 0 };
    for (const version of Object.keys(cases)) {
      fs.writeFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), '\uFEFF' + JSON.stringify({ version }));
      assert.strictEqual(catalogue.pluginStage(dir), cases[version], version);
    }
    fs.writeFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), '{ broken');
    assert.strictEqual(catalogue.pluginStage(dir), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('check on a complete plugin copy: no fault, also with CRLF files and a path with a space', () => {
  withPlugin(null, { version: '1.0.0' }, (plugin) => {
    assert.ok(plugin.root.includes(' '));
    assert.deepStrictEqual(catalogue.check(catalogue.load(plugin.root), plugin.root), []);
    assert.deepStrictEqual(doctorCheck.run({ pluginRoot: plugin.root }), { status: 'ok', line: 'catalogue: 11 commands, 9 agents, files match', fix: '' });
  });
  withPlugin(null, { version: '1.0.0', eol: '\r\n' }, (plugin) => {
    assert.ok(fs.readFileSync(path.join(plugin.root, 'skills', 'start', 'SKILL.md'), 'utf8').includes('\r\n'));
    assert.deepStrictEqual(catalogue.check(catalogue.load(plugin.root), plugin.root), []);
  });
});

test('check: a listed guide, template, command or gate module without a file is a fault from its stage on', () => {
  const skip = ['guides/intake.md', 'guides/wave.md', 'templates/spec.md', 'scripts/commands/task.js', 'scripts/gates/milestone.js'];
  withPlugin(null, { version: '0.1.0', skip }, (plugin) => {
    const loaded = catalogue.load(plugin.root);
    assert.deepStrictEqual(catalogue.check(loaded, plugin.root), [
      'guide "intake" (stage 1) has no file guides/intake.md',
      'template "spec.md" (stage 1) has no file templates/spec.md',
      'command "task" (stage 1) has no file scripts/commands/task.js',
      'gate module "m<N>" (stage 1) has no file scripts/gates/milestone.js',
    ]);
    assert.deepStrictEqual(catalogue.check(loaded, plugin.root, { stage: 0 }), []);
    assert.strictEqual(catalogue.check(loaded, plugin.root, { stage: 4 }).length, 5);
    assert.deepStrictEqual(doctorCheck.run({ pluginRoot: plugin.root }), { status: 'fail', line: 'catalogue: guide "intake" (stage 1) has no file guides/intake.md (+3 more)', fix: 'reinstall the plugin' });
  });
});

test('check: a file that is not in its list is a fault at every stage', () => {
  withPlugin(null, { version: '0.1.0' }, (plugin) => {
    plugin.put('guides/extra.md', 'x\n');
    plugin.put('guides/.DS_Store', 'x');
    plugin.put('templates/lesson.md', 'x\n');
    plugin.put('scripts/commands/get.js', 'x\n');
    plugin.put('scripts/gates/review.js', 'x\n');
    plugin.put('skills/deploy/SKILL.md', 'x\n');
    plugin.put('agents/helper.md', 'x\n');
    assert.deepStrictEqual(catalogue.check(catalogue.load(plugin.root), plugin.root, { stage: 0 }), [
      'skills/deploy is not in the catalogue list "skills"',
      'agents/helper.md is not in the catalogue list "agents"',
      'guides/extra.md is not in the catalogue list "guides"',
      'templates/lesson.md is not in the catalogue list "templates"',
      'scripts/commands/get.js is not in the catalogue list "commands"',
      'scripts/gates/review.js is not in the catalogue list "gates"',
    ]);
  });
});

test('check: a skill or agent file that was edited by hand, or is missing, is a fault', () => {
  withPlugin(null, { version: '0.1.0' }, (plugin) => {
    const file = path.join(plugin.root, 'skills', 'approve', 'SKILL.md');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('disable-model-invocation: true\n', ''));
    plugin.remove('agents/scout.md');
    plugin.remove('rules/RULES.md');
    assert.deepStrictEqual(catalogue.check(catalogue.load(plugin.root), plugin.root), [
      'skills/approve/SKILL.md differs from the catalogue (it was edited by hand, or the catalogue changed)',
      'agents/scout.md is missing',
      'rules/RULES.md is missing',
    ]);
    const result = doctorCheck.run({ pluginRoot: plugin.root });
    assert.strictEqual(result.status, 'fail');
    assert.match(result.line, /^catalogue: skills\/approve\/SKILL\.md differs from the catalogue .* \(\+2 more\)$/);
  });
});

test('validate: budgets hold for descriptions, bodies, role texts and the always-on sum', () => {
  const long = shipped();
  long.agents[0].desc = 'Forge internal. ' + 'x'.repeat(74);
  const faults = catalogue.validate(long);
  assert.strictEqual(faults[0], 'agent scout: the description has 90 characters (limit 50)');
  assert.match(faults[1], /^names and descriptions have \d+ characters \(limit 920\)$/);
  assert.strictEqual(faults.length, 2);
  const skill = shipped();
  skill.skills[0].desc = 'y'.repeat(51);
  assert.deepStrictEqual(catalogue.validate(skill), ['skill start: the description has 51 characters (limit 50)']);
  const body = shipped();
  body.agents[1].body = body.agents[1].body.concat(['word '.repeat(40)]);
  assert.match(catalogue.validate(body)[0], /^agent spec-checker: the body has \d+ words \(limit 260\)$/);
  const role = shipped();
  role.roles.scout.text += ' more'.repeat(40);
  assert.match(catalogue.validate(role)[0], /^agent scout: the role text has \d+ words \(limit 117\)$/);
  const sum = shipped();
  sum.budget.alwaysOnChars = 100;
  assert.match(catalogue.validate(sum)[0], /^names and descriptions have \d+ characters \(limit 100\)$/);
  const lines = shipped();
  lines.skills[0].extra = Array.from({ length: 30 }, (unused, i) => `line ${i}`);
  assert.deepStrictEqual(catalogue.validate(lines), ['skill start: the file has more than 40 lines']);
});

test('validate: a typed skill must use the one-line form, and a text skill must not', () => {
  const typed = shipped();
  typed.skills.find((row) => row.name === 'approve').injection = 'heredoc';
  assert.deepStrictEqual(catalogue.validate(typed), ['skill approve: a typed skill uses the injection "line", and only a typed skill']);
  const text = shipped();
  text.skills.find((row) => row.name === 'start').injection = 'line';
  assert.deepStrictEqual(catalogue.validate(text), ['skill start: a typed skill uses the injection "line", and only a typed skill']);
  const hint = shipped();
  hint.skills[0].hint = 'say "hello"';
  assert.deepStrictEqual(catalogue.validate(hint), ['skill start: the hint must be one line with no double quote']);
  const gate = shipped();
  gate.tiers.S.gates.push('review');
  assert.deepStrictEqual(catalogue.validate(gate), ['tier S: the gate "review" is not in the gate list']);
});

test('load: a broken file, a wrong schema or a fault gives ECATALOGUE with the list of faults', () => {
  withPlugin(null, {}, (plugin) => {
    plugin.put('rules/catalogue.json', '{ "schema": 1, ');
    let error = null;
    try {
      catalogue.load(plugin.root);
    } catch (err) {
      error = err;
    }
    assert.strictEqual(error.code, 'ECATALOGUE');
    assert.deepStrictEqual(error.faults, ['rules/catalogue.json cannot be read']);
    assert.deepStrictEqual(doctorCheck.run({ pluginRoot: plugin.root }), { status: 'fail', line: 'catalogue: rules/catalogue.json cannot be read', fix: 'reinstall the plugin' });
    assert.ok(!error.message.includes(os.homedir()) || plugin.root.startsWith(os.homedir()));
  });
  withPlugin((data) => { data.schema = 2; }, {}, (plugin) => {
    assert.throws(() => catalogue.load(plugin.root), (err) => err.code === 'ECATALOGUE' && err.faults[0] === 'the catalogue schema is 2, this forge reads 1');
  });
  withPlugin((data) => { data.agents[5].desc = 'z'.repeat(60); delete data.wording.banned; }, {}, (plugin) => {
    assert.throws(() => catalogue.load(plugin.root), (err) => err.code === 'ECATALOGUE' && err.faults.length === 2 && / \(\+1 more\)$/.test(err.message));
  });
  assert.deepStrictEqual(catalogue.validate(null), ['the catalogue is not a JSON object']);
  assert.deepStrictEqual(catalogue.validate({ schema: 1, budget: { rulesMax: '12' } }), ['the budget is missing or holds a value that is not a whole number']);
  assert.deepStrictEqual(catalogue.validate(Object.assign(shipped(), { guides: [] })), ['the list "guides" is missing or empty']);
});

test('the catalogue file has no private data and reads the same with a BOM', () => {
  const text = fs.readFileSync(path.join(REAL_ROOT, 'rules', 'catalogue.json'), 'utf8');
  assert.ok(!/\/Users\/|\/home\/|[A-Za-z]:\\\\Users|@[a-z0-9-]+\.(com|org|net)/i.test(text));
  withPlugin(null, {}, (plugin) => {
    plugin.put('rules/catalogue.json', '\uFEFF' + JSON.stringify(shipped()).replace(/\n/g, '\r\n'));
    assert.strictEqual(catalogue.load(plugin.root).schema, 1);
  });
});
