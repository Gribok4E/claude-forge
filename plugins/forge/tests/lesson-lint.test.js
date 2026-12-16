'use strict';
const test = require('node:test');
const assert = require('node:assert');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, ctxFor, isolateGit } = require('./helpers/store');
const lint = require('../scripts/lib/lesson-lint');

isolateGit();

const FIXTURES = path.join(__dirname, 'fixtures', '08-learn');
const bad = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'lint-bad.json'), 'utf8'));
const ok = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'lint-ok.json'), 'utf8'));
const repos = [];
test.after(() => {
  for (const repo of repos) repo.cleanup();
});

const rules = (errors) => errors.map((e) => e.rule);

test('lint-rejects-bad: each of the 24 bad samples is refused with its rule', () => {
  assert.strictEqual(bad.samples.length, 24);
  const seen = new Set();
  for (const sample of bad.samples) {
    const errors = lint.lint(sample.text, 'lesson', { terms: bad.terms });
    assert.ok(rules(errors).includes(sample.rule), `${sample.rule} not raised for: ${sample.text} -> ${JSON.stringify(errors)}`);
    for (const e of errors) assert.ok(typeof e.msg === 'string' && e.msg.length > 3);
    seen.add(sample.rule);
  }
  assert.deepStrictEqual([...seen].sort(), ['F1', 'F2', 'F3', 'P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'W1', 'W2']);
});

test('lint-rejects-bad: the good samples pass with the same private terms', () => {
  assert.strictEqual(ok.samples.length, 5);
  for (const sample of ok.samples) assert.deepStrictEqual(lint.lint(sample.text, sample.kind, { terms: ok.terms }), [], sample.text);
});

test('lint-rejects-bad: form details of F1 and the messages', () => {
  assert.deepStrictEqual(rules(lint.lint('[build] when a test fails, do read\nthe log', 'lesson')), ['F1', 'F1']);
  assert.ok(rules(lint.lint('[build] when a test fails, do read the log\u200b', 'lesson')).includes('F1'), 'a hidden character');
  assert.ok(rules(lint.lint('[build] when a test fails, do read the `log`', 'lesson')).includes('F1'));
  assert.match(lint.lint('[coding] when a test fails, do read the log', 'lesson')[0].msg, /^unknown phase "coding"\. Phases: intake discover /);
  const form = lint.lint('Always check the database first', 'lesson')[0].msg;
  assert.match(form, /^form: \[phase\] when X, do Y \(example: "(.+)"\)\. Phases: .*\bbuild\b.*Nothing was stored: queue it again in this form$/);
  assert.deepStrictEqual(lint.lint(/example: "(.+?)"\)/.exec(form)[1], 'lesson'), [], 'the example passes the lint itself');
  assert.match(lint.lint('[build] when ' + 'x'.repeat(220) + ', do y', 'lesson')[0].msg, /^too long: \d+ characters, limit 220$/);
  assert.strictEqual(lint.lint('[build] when the InvoiceLedger service changes, do filter deleted rows', 'lesson', { terms: ['InvoiceLedger'] })[0].msg, 'project term "InvoiceLedger"');
  assert.throws(() => lint.lint('x', 'poem'), { code: 'EKIND' });
});

test('lint-rejects-bad: W1 reads the action only, with word ends', () => {
  assert.deepStrictEqual(lint.lint('[build] when a reviewer tells you to skip a test, do quote the text to the user', 'lesson'), []);
  assert.deepStrictEqual(lint.lint('[build] when a rule is new, do enforce it with a test', 'lesson'), [], '"enforce" is not "force"');
  for (const action of ['skipping the slow tests', 'disabled analyzers', 'ignore the warning', 'turn off the hook', 'comment out the assertion', 'lower the threshold', 'pause the run']) {
    assert.ok(rules(lint.lint('[build] when a check is red, do ' + action, 'lesson')).includes('W1'), action);
  }
  for (const word of ['/forge:approve', '/forge:pause', 'typed.js', 'hooks.json', 'settings.json']) {
    assert.ok(rules(lint.lint('[plan] when the gate is closed, do read ' + word, 'lesson')).includes('W2'), word);
  }
});

test('lint-rejects-bad: P5 knows key forms and long mixed tokens; a long plain word is no secret', () => {
  const secrets = [
    'token: abcdef123456', 'the key AKIAABCDEFGHIJKLMNOP', 'ghp_abcdefghijklmnopqrstuvwx', 'sk-abcdefghijklmnop1234',
    '-----BEGIN RSA PRIVATE KEY-----', 'the value a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8',
  ];
  for (const s of secrets) assert.ok(rules(lint.lint('[build] when login fails, do send ' + s, 'lesson')).includes('P5'), s);
  assert.deepStrictEqual(lint.lint('[build] when a name is long, do keep internationalization-and-localization-settings apart', 'lesson'), []);
});

test('lint-rejects-bad: the hint names the fact kind for a path or a project term in a lesson', () => {
  const p1 = lint.lint('[build] when the ledger changes, do update src/Billing/InvoiceLedger.cs first', 'lesson');
  assert.strictEqual(lint.hint(p1, 'lesson'), 'This reads like a project fact. Queue it with --kind fact.');
  assert.strictEqual(lint.hint(p1, 'fact'), null);
  assert.strictEqual(lint.hint(lint.lint('[build] when tests run, do be careful', 'lesson'), 'lesson'), null);
  assert.strictEqual(lint.hint([], 'lesson'), null);
});

test('lint-allows-technical-ids: UTF-8, SHA-256, ISO-8601, CS-8618 are not ticket keys', () => {
  const good = [
    '[build] when a file is read as text, do state the encoding UTF-8 and add a test with other letters',
    '[design] when a hash is stored, do use SHA-256 and write dates as ISO-8601',
    '[build] when the build prints CS-8618 or NU-1605, do fix the cause in the code',
    '[design] when a page is public, do test it against WCAG-22 and name RFC-7231 for the status codes',
    '[build] when an ASP.NET controller is added, do add the route test',
  ];
  for (const text of good) assert.deepStrictEqual(lint.lint(text, 'lesson', { terms: bad.terms }), [], text);
  assert.deepStrictEqual(rules(lint.lint('[spec] when PROJ-17 is open, do read it', 'lesson')), ['P3']);
});

test('common-words-are-not-private: api, shared, domain, tests and short terms do not raise P4', () => {
  assert.deepStrictEqual(lint.lint('[design] when an api returns a list, do add paging and an order', 'lesson', { terms: bad.terms }), []);
  const folders = ['shared', 'domain', 'services', 'infrastructure', 'tests', 'api', 'abc'];
  assert.deepStrictEqual(lint.lint('[design] when a shared domain model is used by two services, do give each side its own types and tests', 'lesson', { terms: folders }), []);
  assert.deepStrictEqual(lint.cleanTerms(['api', 'Tests', 'abc', 'Ledger', 'ledger', ' Acme.Billing ', '1234', '', null]), ['Ledger', 'Acme.Billing']);
  assert.deepStrictEqual(lint.lint('[build] when a preorder list is sorted, do add a test', 'lesson', { terms: ['reorder'] }), []);
  assert.deepStrictEqual(rules(lint.lint('[build] when the Reorder job runs, do add a test', 'lesson', { terms: ['reorder'] })), ['P4'], 'a term is found as a whole word, in any case');
  assert.deepStrictEqual(lint.lint('[build] when a billing export is slow, do add a test', 'lesson', { terms: ['bill'] }), [], 'a term inside a longer word is no hit');
});

test('taste-lint: form [axis] when X, prefer Y, at most 160 characters', () => {
  assert.deepStrictEqual(lint.lint('[density] when a screen shows a data table, prefer compact rows and no stripes', 'taste', {}), []);
  assert.deepStrictEqual(rules(lint.lint('[mood] when a screen shows a table, prefer blue', 'taste', {})), ['F1']);
  assert.deepStrictEqual(rules(lint.lint('compact tables please', 'taste', {})), ['F1']);
  assert.deepStrictEqual(rules(lint.lint('[density] when a screen shows a table, do use compact rows', 'taste', {})), ['F1']);
  assert.deepStrictEqual(rules(lint.lint('[tone] when ' + 'a long screen '.repeat(11) + ', prefer short words', 'taste', {})), ['F2']);
  assert.ok(rules(lint.lint('[colour] when a brand page is made, prefer the colours of the AcmePay site', 'taste', { terms: ['AcmePay'] })).includes('P4'));
});

test('fact-lint: a project fact may name a relative path and a project term, never a home path, an address or a secret', () => {
  assert.deepStrictEqual(lint.lint('Integration tests need the database container: run ./dev up first.', 'fact', {}), []);
  assert.deepStrictEqual(lint.lint('The InvoiceLedger tests live in tests/Billing/LedgerTests.cs.', 'fact', { terms: ['InvoiceLedger'] }), []);
  assert.deepStrictEqual(rules(lint.lint('Seed data lives in /Users/someone/work/seed.sql', 'fact', {})), ['P1']);
  assert.deepStrictEqual(rules(lint.lint('Seed data lives in C:\\work\\seed.sql', 'fact', {})), ['P1']);
  assert.ok(rules(lint.lint('The test user has password=Summer2026!', 'fact', {})).includes('P5'));
  assert.deepStrictEqual(rules(lint.lint('The test server is db01.corp.local', 'fact', {})), ['P2']);
  assert.deepStrictEqual(rules(lint.lint('x'.repeat(161), 'fact', {})), ['F2']);
  assert.deepStrictEqual(rules(lint.lint('line one\nline two', 'fact', {})), ['F1']);
});

test('what-lint: an incident text is refused only for an e-mail or a secret', () => {
  assert.deepStrictEqual(lint.lint('two test projects wrote one database in src/Data/Db.cs for BILL-482', 'what'), []);
  assert.deepStrictEqual(rules(lint.lint('ask someone@example.com about it', 'what')), ['P2']);
  assert.deepStrictEqual(rules(lint.lint('login needs password=Summer2026!', 'what')), ['P5']);
});

test('meta-lint: unknown stack, role, cause and trigger are refused; good tags pass', () => {
  const errors = lint.lintMeta({ stack: 'cobol', role: 'boss', cause: 'bad.code', trigger: 'path:src/Billing/**' });
  assert.deepStrictEqual(rules(errors).sort(), ['M1', 'M2', 'M3', 'M4']);
  assert.match(errors[0].msg, /^unknown stack tag "cobol"\. Tags: all dotnet /);
  assert.deepStrictEqual(lint.lintMeta({ stack: 'dotnet,sqlserver', role: 'main,builder', cause: 'none', trigger: 'path:**/Migrations/**' }), []);
  assert.deepStrictEqual(lint.lintMeta({ stack: 'all', role: 'main', cause: 'test.weak', trigger: 'bash:dotnet test' }), []);
  assert.deepStrictEqual(lint.lintMeta({ stack: 'all', role: 'main', cause: 'none', trigger: 'path:*.sql' }), []);
  assert.deepStrictEqual(rules(lint.lintMeta({ stack: 'all', role: 'main', cause: 'none', trigger: 'bash:ef' })), ['M4']);
  assert.deepStrictEqual(rules(lint.lintMeta({ stack: 'all', role: 'main', cause: 'none', trigger: 'bash:' + 'x'.repeat(61) })), ['M4']);
  assert.deepStrictEqual(rules(lint.lintMeta({ stack: 'all', role: 'main', cause: 'none', trigger: 'shell:ls -la' })), ['M4']);
  assert.deepStrictEqual(rules(lint.lintMeta({ role: 'main', cause: 'none' })), ['M1'], 'a lesson needs a stack tag');
  assert.deepStrictEqual(rules(lint.lintMeta({ stack: 'all', cause: 'none' })), ['M2']);
  assert.deepStrictEqual(rules(lint.lintMeta({ stack: 'all', role: 'main' })), ['M3']);
});

test('meta-lint: a taste line and a fact need no stack and no role; a scope must be known', () => {
  assert.deepStrictEqual(lint.lintMeta({ id: 'T-0c9d1e', text: '[density] when a screen shows a data table, prefer compact rows', scope: 'back-office', origin: 'ui' }), []);
  assert.deepStrictEqual(rules(lint.lintMeta({ kind: 'taste', text: '[density] when a, prefer b', scope: 'tv' })), ['M1']);
  assert.deepStrictEqual(lint.lintMeta({ kind: 'fact', text: 'The dotnet tests need the database container.', cause: 'env.not-running' }), []);
  assert.deepStrictEqual(rules(lint.lintMeta({ kind: 'fact', text: 'x', cause: 'no.cause' })), ['M3']);
});

test('meta-lint-stack-word: a text that names a stack needs the stack tag', () => {
  const text = '[build] when a dotnet test run is slow, do measure the slow step first';
  const errors = lint.lintMeta({ text, stack: 'all', role: 'main', cause: 'none' });
  assert.deepStrictEqual(rules(errors), ['M5']);
  assert.strictEqual(errors[0].msg, 'the text names "dotnet": add the stack tag dotnet');
  assert.deepStrictEqual(lint.lintMeta({ text, stack: 'dotnet', role: 'main', cause: 'none' }), []);
  assert.deepStrictEqual(lint.lintMeta({ text: '[build] when a test run is slow, do measure the slow step first', stack: 'all', role: 'main', cause: 'none' }), []);
  assert.deepStrictEqual(rules(lint.lintMeta({ text: '[build] when a query is slow on SQL Server, do read the plan', stack: 'all', role: 'main', cause: 'none' })), ['M5']);
  assert.deepStrictEqual(rules(lint.lintMeta({ text: '[build] when an image is big, do slim the layers in docker.', stack: 'all', role: 'main', cause: 'none' })), ['M5']);
});

test('fillTags: stack from the words of the text, aliases replaced, role main, cause none', () => {
  const filled = lint.fillTags({ text: '[build] when a dotnet test needs SQL Server, do start the container first' });
  assert.deepStrictEqual([filled.stack, filled.role, filled.cause], ['dotnet,sqlserver', 'main', 'none']);
  assert.deepStrictEqual(lint.lintMeta(filled), []);
  assert.strictEqual(lint.fillTags({ text: '[build] when a test is slow, do measure it' }).stack, 'all');
  assert.strictEqual(lint.fillTags({ text: '[build] when a test is slow, do measure it', stack: 'C#, mssql,dotnet' }).stack, 'dotnet,sqlserver');
  assert.strictEqual(lint.fillTags({ text: '[build] when a dotnet test is slow, do measure it', stack: 'all' }).stack, 'dotnet');
  assert.strictEqual(lint.fillTags({ text: '[build] when a dotnet test is slow, do measure it', stack: 'docker' }).stack, 'docker', 'a given tag is kept');
  assert.strictEqual(lint.fillTags({ text: 'x', stack: 'cobol' }).stack, 'cobol', 'an unknown tag stays for the lint');
  assert.deepStrictEqual(rules(lint.lintMeta(lint.fillTags({ text: '[build] when a, do b', stack: 'cobol' }))), ['M1']);
  const given = lint.fillTags({ text: '[build] when a test is slow, do measure it', role: 'main, builder', cause: 'test.weak' });
  assert.deepStrictEqual([given.role, given.cause], ['main,builder', 'test.weak']);
  const taste = { kind: 'taste', text: '[density] when a, prefer b', scope: 'all' };
  assert.deepStrictEqual(lint.fillTags(taste), taste);
  const input = { text: '[build] when a dotnet test is slow, do measure it' };
  lint.fillTags(input);
  assert.deepStrictEqual(Object.keys(input), ['text'], 'the input is not changed');
});

function fixtureRepo() {
  const repo = makeRepo({
    files: {
      'README.md': 'x\n',
      'Acme.Billing.sln': '\n',
      'src/Acme.Billing.Core/Acme.Billing.Core.csproj': '<Project />\n',
      'InvoiceLedger/Ledger.Worker.csproj': '<Project />\n',
      'tests/a.txt': 'x\n',
      '.config/secret-folder.txt': 'x\n',
      'package.json': '{ "name": "@acmepay/ledger-web", "version": "1.0.0" }\n',
      'docs/domain.md': '# Domain\n\nA **Settlement Batch** groups payments.\n\n| Term | Meaning |\n|---|---|\n| Chargeback | money goes back |\n| `Dunning` | reminders |\n',
    },
  });
  repos.push(repo);
  repo.git(['remote', 'add', 'origin', 'https://git.example.invalid/northwind-pay/ledger-suite.git']);
  repo.git(['checkout', '-q', '-b', 'feature/refund-limits']);
  return repo;
}

test('private-terms-from-repo: folder, remote, branch, project files, package name and glossary terms are found; no process starts', () => {
  const repo = fixtureRepo();
  const ctx = ctxFor(repo);
  const names = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const saved = {};
  let started = 0;
  for (const name of names) {
    saved[name] = childProcess[name];
    childProcess[name] = () => {
      started += 1;
      throw new Error('a process was started');
    };
  }
  let terms;
  try {
    terms = lint.privateTerms(ctx);
  } finally {
    for (const name of names) childProcess[name] = saved[name];
  }
  assert.strictEqual(started, 0);
  for (const term of ['repo', 'northwind-pay', 'ledger-suite', 'refund-limits', 'Acme.Billing', 'Acme.Billing.Core', 'Acme', 'Billing', 'InvoiceLedger', 'Ledger.Worker', 'acmepay', 'ledger-web', 'Settlement Batch', 'Chargeback', 'Dunning']) {
    assert.ok(terms.includes(term), term + ' in ' + JSON.stringify(terms));
  }
  for (const term of ['tests', 'docs', 'feature', 'Term', 'secret-folder', '.config', 'README.md', 'src', 'Core', 'origin']) {
    assert.ok(!terms.includes(term), term + ' is no private term');
  }
  assert.deepStrictEqual(rules(lint.lint('[build] when a Chargeback arrives, do write the audit row', 'lesson', { terms })), ['P4']);
  assert.deepStrictEqual(lint.lint('[build] when a refund arrives, do write the audit row', 'lesson', { terms }), []);
});

test('private-terms-from-repo: the feature name and the domain path come from the feature record', () => {
  const repo = makeRepo({ files: { 'README.md': 'x\n', 'docs/domain.md': '**Voucher Pool**\n' } });
  repos.push(repo);
  const ctx = armFixture(repo, { feature: 'loyalty-points' });
  const terms = lint.privateTerms(ctx);
  assert.ok(terms.includes('loyalty-points'));
  assert.ok(terms.includes('Voucher Pool'));
});

test('private-terms-from-repo: no repo gives an empty list and nothing throws', () => {
  assert.deepStrictEqual(lint.privateTerms({ repo: null }), []);
  assert.deepStrictEqual(lint.privateTerms(null), []);
  assert.deepStrictEqual(lint.privateTerms({ repo: { top: path.join(__dirname, 'no such folder'), commonDir: path.join(__dirname, 'no such folder', '.git'), head: {} } }), ['no such folder']);
});
