'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const FIX = path.join(__dirname, 'fixtures', '09b');
const SPEC = fs.readFileSync(path.join(FIX, 'rules-spec.md'), 'utf8');
const DESIGN = fs.readFileSync(path.join(FIX, 'rules-design.md'), 'utf8');
const TAGS = { 'BR-001': ['money'], 'BR-002': ['state'], 'BR-003': [] };
const FILES = ['rules.js', 'threat.js', 'attack.js'];

const MUTANTS = [
  ['rules.js', 'if (part.lo < want || !Number.isFinite(before.hi))', 'if (false)'],
  ['rules.js', 'else if (part.lo > want)', 'else if (false)'],
  ['rules.js', 'if (hit.length === 0) err(', 'if (false) err('],
  ['rules.js', 'new Set(hit.map((row) => row.result)).size > 1', 'new Set(hit.map((row) => row.result)).size > 2'],
  ['rules.js', 'if (Number.isFinite(bound) && !rows.some(', 'if (false && !rows.some('],
  ['rules.js', 'let n = 101;', 'let n = 100;'],
  ['rules.js', 'if (!reach.has(state.name)) err(', 'if (false) err('],
  ['rules.js', "if (state.mark !== 'final' && exits === 0)", 'if (false)'],
  ['rules.js', '.length < 3) errors.push(', '.length < 1) errors.push('],
  ['rules.js', 'if (!known.answered.has(risk[1]))', 'if (false)'],
  ['rules.js', 'if (!known.draft) err(', 'if (false) err('],
  ['rules.js', 'if (fit.length === 0 || fit.some(covered)) continue;', 'continue;'],
  ['rules.js', "if (item.ends === 'n/a') {", "if (item.ends !== '') {"],
  ['rules.js', "changes.get(id) === 'relied on'", "changes.has(id)"],
  ['rules.js', 'n < 90 || n > 99', 'n < 1 || n > 99'],
  ['rules.js', 'return Number.isFinite(part.lo) ? part.lo : part.hi;', 'return part.hi;'],
  ['rules.js', "if (before.length > 0 && (out.guard === '-' || before.some((other) => other.guard === '-')))", 'if (false)'],
  ['rules.js', "if (!ROW_KINDS.includes(kind)) err(", 'if (false) err('],
  ['threat.js', '|:.+|<.+>', '|<.+>'],
  ['threat.js', '!live.has(item.route) && !item.planned', '!live.has(item.route)'],
  ['threat.js', 'unknown = outside.filter((route) => !base.has(route));', 'unknown = outside;'],
  ['threat.js', 'if (!CELLS.includes(item.cells[role])) add(', 'if (false) add('],
  ['threat.js', "if (!found.roles.includes('anonymous')) add(", 'if (false) add('],
  ['attack.js', 'if (net.isIP(name) !== 0) return isLoopbackV4(name);', 'if (net.isIP(name) !== 0) return true;'],
  ['attack.js', "if (/^[\\d.]+$/.test(name) || /^0x/.test(name)) return false;", ''],
  ['attack.js', "host.split('.')[0] === '127'", "host.split('.')[0] !== '0'"],
];

function swap(text, from, to) {
  assert.ok(text.includes(from), 'fixture holds: ' + from);
  return text.replace(from, to);
}

/** The checks a sabotaged copy must fail. mods: { rules, threat, attack }. */
function suite({ rules, threat, attack }) {
  const lint = (text, extra) => rules.lint(text, Object.assign({ domainTags: TAGS, answered: new Set(['D-014']) }, extra));
  const has = (result, pattern) => result.errors.some((error) => pattern.test(`${error.id}: ${error.msg}`));
  const good = lint(SPEC);
  assert.deepStrictEqual(good.errors, []);
  const out = rules.exportRules(good.rules);
  assert.strictEqual(out.cases, 13);
  assert.deepStrictEqual(JSON.parse(out.files[0].json).rows[1].cases, [{ member: true, total: 99 }, { member: false, total: 99 }]);
  const wild = lint(swap(swap(SPEC, '| BR-001.1 | * | 0 | 0% | edge |', '| BR-001.1 | false | * | 0% | edge |'), '| BR-001.3 | false | 100 | 0% | edge |', '| BR-001.3 | true | 0 | 0% | edge |'));
  const wildRow = JSON.parse(rules.exportRules(wild.rules).files[0].json).rows[0];
  assert.deepStrictEqual(wildRow.cases, [{ member: false, total: 0 }, { member: false, total: 100 }]);
  assert.strictEqual(good.rules[1].generated[0].id, 'BR-002.101');
  assert.ok(has(lint(swap(SPEC, '0..99, 100..', '0..100, 100..')), /overlap/));
  assert.ok(has(lint(swap(SPEC, '0..99, 100..', '0..98, 100..')), /gap between/));
  assert.ok(has(lint(swap(SPEC, '| BR-001.3 | false | 100 | 0% | edge |\n', '')), /no row for/));
  assert.ok(has(lint(swap(SPEC, '| BR-001.2 | * | 99 | 0% | edge |', '| BR-001.2 | * | 99 | 1% | edge |')), /two results for/));
  assert.ok(has(lint(swap(SPEC, '| BR-001.2 | * | 99 | 0% | edge |', '| BR-001.2 | * | 50 | 0% | edge |')), /no row at the bound/));
  assert.ok(has(lint(swap(SPEC, '5% | abuse |', '5% | odd |')), /kind must be/));
  assert.ok(has(lint(swap(SPEC, 'property BR-001.90:', 'property BR-001.12:')), /property id must be/));
  assert.ok(has(lint(swap(SPEC, 'sent, closed (final)', 'sent, closed (final), lost (final)')), /cannot be reached/));
  assert.ok(lint(swap(SPEC, 'closed (final)', 'closed')).warnings.some((item) => /dead end/.test(item.msg)));
  assert.ok(has(lint(swap(SPEC, '| BR-002.3 | draft | close | REJECT |', '| BR-002.3 | draft | send | REJECT |')), /listed twice without guards/));
  const personal = { domainTags: Object.assign({}, TAGS, { 'BR-003': ['personal-data'] }) };
  assert.ok(has(lint(swap(SPEC, '- BR-003 relied on', '- BR-003 changed'), personal), /touches "personal-data" and has no abuse row/));
  assert.ok(has(lint(swap(SPEC, '| BR-002 | R-001 |', '| BR-002 | R-009 |')), /no such requirement/));
  assert.ok(has(lint(swap(swap(SPEC, 'no table: BR-003 (a fact without conditions)', ''), '- BR-003 relied on', '- BR-003 new')), /has no table/));
  assert.ok(has(lint(swap(SPEC, 'n/a: time (no deadline in this feature)', 'n/a: time (never)')), /3 words or more/));
  assert.ok(has(lint(swap(SPEC, 'risk D-014', 'risk D-015')), /accepted risk needs an answered/));
  assert.ok(has(lint(swap(SPEC, '| BR-002 | R-001 |', '| BR-002 | open |')), /ends as "open"/));
  assert.strictEqual(threat.normalizeRoute('GET /orders/:id'), 'GET /orders/{}');
  const matrix = threat.matrix(DESIGN);
  assert.deepStrictEqual(threat.compareRoutes('GET /orders/{id}\nPOST /orders\n', matrix, null).notRunning, []);
  assert.deepStrictEqual(threat.compareRoutes('GET /orders/{id}\nPOST /orders\nGET /old\n', matrix, 'GET /old\n', { existing: true }).unknown, []);
  assert.strictEqual(threat.lintSecurity(swap(DESIGN, '| POST /orders | deny | allow | allow |', '| POST /orders | deny | yes | allow |'), { tier: 'M' }).length, 1);
  assert.strictEqual(threat.lintSecurity(swap(DESIGN, '| operation | anonymous | user | admin |', '| operation | guest | user | admin |'), { tier: 'M' }).length > 0, true);
  for (const host of ['10.0.0.5', '8.8.8.8', '2130706433', '0x7f000001', '0.0.0.0', '128.0.0.1']) assert.strictEqual(attack.isLocalHost(host), false, host);
  for (const host of ['localhost', '127.0.0.1', '::1', 'api']) assert.strictEqual(attack.isLocalHost(host), true, host);
}

function copyWith(t, file, from, to) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-mutant-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lib = path.join(root, 'scripts', 'lib');
  fs.mkdirSync(lib, { recursive: true });
  fs.mkdirSync(path.join(root, 'rules'));
  fs.copyFileSync(path.join(ROOT, 'rules', 'abuse.json'), path.join(root, 'rules', 'abuse.json'));
  for (const name of FILES) {
    let text = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', name), 'utf8');
    if (name === file) {
      assert.ok(text.includes(from), `${file} holds: ${from}`);
      text = text.replace(from, to);
    }
    fs.writeFileSync(path.join(lib, name), text);
  }
  return { rules: require(path.join(lib, 'rules.js')), threat: require(path.join(lib, 'threat.js')), attack: require(path.join(lib, 'attack.js')) };
}

test('the real modules pass the suite', () => {
  suite({ rules: require('../scripts/lib/rules'), threat: require('../scripts/lib/threat'), attack: require('../scripts/lib/attack') });
});

test('an unchanged copy passes the suite', (t) => {
  suite(copyWith(t, null, '', ''));
});

for (const [file, from, to] of MUTANTS) {
  test(`sabotaged ${file} fails: ${from.slice(0, 60)}`, (t) => {
    const mods = copyWith(t, file, from, to);
    assert.throws(() => suite(mods), { name: 'AssertionError' });
  });
}
