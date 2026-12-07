'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const threat = require('../scripts/lib/threat');

const FIX = path.join(__dirname, 'fixtures', '09b');
const DESIGN = fs.readFileSync(path.join(FIX, 'rules-design.md'), 'utf8');
const DUMP = 'GET /orders/:id\nPOST /Orders/\n';

function swap(from, to) {
  assert.ok(DESIGN.includes(from), 'fixture holds: ' + from);
  return DESIGN.replace(from, to);
}

function lines(text, options) {
  return threat.lintSecurity(text, options).map((item) => `${item.table}: ${item.msg}`);
}

test('routes are normalized: method, case, parameters, trailing slash, query', () => {
  assert.strictEqual(threat.normalizeRoute('get /Orders/{id:int}/'), 'GET /orders/{}');
  assert.strictEqual(threat.normalizeRoute('POST /orders/:id/refund?x=1'), 'POST /orders/{}/refund');
  assert.strictEqual(threat.normalizeRoute('`DELETE /a/{id}/b/{other}`'), 'DELETE /a/{}/b/{}');
  assert.strictEqual(threat.normalizeRoute('GET /'), 'GET /');
  assert.strictEqual(threat.normalizeRoute('export-orders'), null);
  assert.strictEqual(threat.normalizeRoute('FETCH /orders'), null);
});

test('a dump is read as unique sorted routes; comments and bad lines are skipped', () => {
  assert.deepStrictEqual(threat.readDump('# routes\r\nPOST /b\r\n\r\nGET /a/{x}\r\nGET /a/:y\r\nnot a route\r\n'), ['GET /a/{}', 'POST /b']);
});

test('the matrix is read with roles, cells, the planned mark and named commands', () => {
  const m = threat.matrix(DESIGN);
  assert.deepStrictEqual(m.roles, ['anonymous', 'user', 'admin']);
  assert.deepStrictEqual(m.operations.map((item) => `${item.op}|${item.route}|${item.planned}`), [
    'GET /orders/{id}|GET /orders/{}|null', 'POST /orders|POST /orders|null',
    'POST /orders/{id}/refund|POST /orders/{}/refund|M2', 'export-orders|null|null',
  ]);
  assert.deepStrictEqual(m.operations[0].cells, { anonymous: 'deny', user: 'own', admin: 'allow' });
  assert.strictEqual(m.scope, null);
  assert.strictEqual(threat.matrix(swap('### Authorization matrix\n', '### Authorization matrix\n\nscope: changed\n')).scope, 'changed');
  assert.deepStrictEqual(threat.matrix('# Design\n').operations, []);
});

test('the good design has no security problem; tier S has no design', () => {
  assert.deepStrictEqual(lines(DESIGN, { tier: 'M' }), []);
  assert.deepStrictEqual(lines('', { tier: 'S' }), []);
  assert.deepStrictEqual(lines('# Design\n', { tier: 'M' }), ['Security: the section "Security" is missing. Copy it from templates/parts/design-security.md']);
});

test('each of the seven tables exists or has an n/a line with a reason', () => {
  const noLine = lines(swap('n/a: Personal data (the feature stores no personal field)', ''));
  assert.deepStrictEqual(noLine, ['Personal data: the table is missing. Add it or the line "n/a: Personal data (reason)"']);
  assert.strictEqual(lines(swap('n/a: Personal data (the feature stores no personal field)', 'n/a: Personal data ()')).length, 1);
  const empty = lines(swap('| db password | .dev/secrets/ | secret store | the repo, logs |\n', ''));
  assert.deepStrictEqual(empty, ['Secrets: the table has no row. Fill it or write "n/a: Secrets (reason)"']);
  const column = lines(swap('| field | set by | test |', '| field | set by | proof |'));
  assert.deepStrictEqual(column, ['Server-set fields: the table has no column "test"']);
});

test('the template of the design part fails only on its placeholders', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'templates', 'parts', 'design-security.md'), 'utf8');
  const out = lines(text, { tier: 'M' });
  assert.ok(out.length > 0);
  assert.ok(out.every((line) => /placeholder|must be|is "-"/.test(line)), out.join('\n'));
});

test('matrix: anonymous column, cell values and the form of an operation', () => {
  assert.ok(lines(swap('| operation | anonymous | user | admin |', '| operation | guest | user | admin |')).some((line) => /no column "anonymous"|needs a column "anonymous"/.test(line)));
  assert.deepStrictEqual(lines(swap('| POST /orders | deny | allow | allow |', '| POST /orders | deny | yes | allow |')), ['Authorization matrix: POST /orders x user: the cell must be allow, deny, own or tenant']);
  assert.deepStrictEqual(lines(swap('| export-orders | deny', '| the thing that exports all the orders, somehow | deny')).length, 1);
  assert.deepStrictEqual(lines(swap('| POST /orders | deny | allow | allow |', '| GET /orders/:id | deny | allow | allow |')), ['Authorization matrix: operation "GET /orders/:id" is listed twice']);
});

test('critical operations: empty cells and "-" without a reason', () => {
  assert.deepStrictEqual(lines(swap('| POST /orders | one order per request key | unique index | request key |', '| POST /orders | one order per request key | | request key |')),
    ['Critical operations: POST /orders: "concurrency mechanism" is empty']);
  assert.deepStrictEqual(lines(swap('| POST /orders | one order per request key | unique index | request key |', '| POST /orders | one order per request key | unique index | - |')),
    ['Critical operations: POST /orders: "idempotency key" is "-". Write the reason in the row: - (reason)']);
});

test('an abuse row that no longer resolves is a design problem too', () => {
  const specLint = { errors: [{ id: 'AB-003', line: 9, msg: 'ends as "R-009": no such requirement, criterion or rule row' }, { id: 'BR-001', line: 3, msg: 'no row for: x' }] };
  assert.deepStrictEqual(lines(DESIGN, { specLint, tier: 'M' }), ['Abuse cases: AB-003: ends as "R-009": no such requirement, criterion or rule row']);
});

test('compare: a running route outside the matrix is red on a new product', () => {
  const out = threat.compareRoutes(DUMP + 'GET /internal/debug\n', threat.matrix(DESIGN), null);
  assert.strictEqual(out.running, 3);
  assert.strictEqual(out.inMatrix, 3);
  assert.deepStrictEqual(out.unknown, ['GET /internal/debug']);
  assert.deepStrictEqual(out.notRunning, []);
  assert.strictEqual(out.notVerified, 0);
  assert.deepStrictEqual(out.newSince, ['GET /internal/debug', 'GET /orders/{}', 'POST /orders']);
});

test('compare: a matrix row that does not run is red unless it is planned', () => {
  const out = threat.compareRoutes('POST /orders\n', threat.matrix(DESIGN), null);
  assert.deepStrictEqual(out.notRunning, ['GET /orders/{}']);
  const noMark = threat.compareRoutes(DUMP, threat.matrix(swap(' (planned M2)', '')), null);
  assert.deepStrictEqual(noMark.notRunning, ['POST /orders/{}/refund']);
});

test('compare: an existing repo counts old routes as not verified, with and without a base', () => {
  const dump = DUMP + 'GET /old/report\nGET /internal/debug\n';
  const withBase = threat.compareRoutes(dump, threat.matrix(DESIGN), 'GET /old/report\n', { existing: true });
  assert.deepStrictEqual(withBase.unknown, ['GET /internal/debug']);
  assert.strictEqual(withBase.notVerified, 1);
  assert.strictEqual(withBase.since, 'the baseline');
  assert.deepStrictEqual(withBase.newSince, ['GET /internal/debug', 'GET /orders/{}', 'POST /orders']);
  const noBase = threat.compareRoutes(dump, threat.matrix(DESIGN), null, { existing: true });
  assert.deepStrictEqual(noBase.unknown, []);
  assert.strictEqual(noBase.notVerified, 2);
  assert.deepStrictEqual(noBase.newSince, ['GET /orders/{}', 'POST /orders']);
});

test('compare: new since the last milestone', () => {
  const out = threat.compareRoutes(DUMP + 'POST /orders/{id}/refund\n', threat.matrix(DESIGN), null, { previous: { label: 'M1', routes: ['GET /orders/{}', 'POST /orders'] } });
  assert.strictEqual(out.since, 'M1');
  assert.deepStrictEqual(out.newSince, ['POST /orders/{}/refund']);
  assert.deepStrictEqual(out.unknown, []);
});

test('a section with the one line "n/a: <reason>" has no problem; "n/a: <table> (reason)" alone still asks for the other tables', () => {
  const head = DESIGN.slice(0, DESIGN.indexOf('## DS-07 Security'));
  assert.ok(DESIGN.includes('## DS-07 Security'), 'fixture holds the Security heading');
  assert.deepStrictEqual(lines(head + '## DS-07 Security\n\nn/a: the feature adds no operation and stores no data\n', { tier: 'M' }), []);
  assert.strictEqual(lines(head + '## DS-07 Security\n\nn/a: Secrets (none are used here)\n', { tier: 'M' }).length, 6);
});

test('"inherits: architecture": a missing table is read from the architecture text; a table of the design is still checked', () => {
  const at = DESIGN.indexOf('## DS-07 Security');
  const head = DESIGN.slice(0, at);
  const own = head + '## DS-07 Security\n\ninherits: architecture\n';
  assert.deepStrictEqual(lines(own, { tier: 'M' }), [], 'without the architecture text nothing is checked');
  assert.deepStrictEqual(lines(own, { tier: 'M', architectureText: DESIGN }), []);
  const bad = DESIGN.replace('| POST /orders | deny | allow | allow |', '| POST /orders | deny | yes | allow |');
  assert.deepStrictEqual(lines(own, { tier: 'M', architectureText: bad }), ['Authorization matrix: architecture.md: POST /orders x user: the cell must be allow, deny, own or tenant']);
  assert.deepStrictEqual(lines(own, { tier: 'M', architectureText: '# Architecture\n\n## DS-10 Security\n\nn/a: Secrets (none are used here)\n' }).length, 6);
  const diff = own + '\n### Secrets\n\n| secret | where it lives locally | where in production | never in |\n|---|---|---|---|\n';
  assert.deepStrictEqual(lines(diff, { tier: 'M', architectureText: DESIGN }), ['Secrets: the table has no row. Fill it or write "n/a: Secrets (reason)"']);
  assert.strictEqual(lines(head + '## DS-07 Security\n\nSome text.\n', { tier: 'M', architectureText: DESIGN }).length, 7, 'no inherits line: the tables are needed');
});
