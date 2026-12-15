'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const uiLint = require('../scripts/lib/ui-lint');
const uiInit = require('../scripts/lib/ui-init');
const { cleanCopy, LIST, DETAIL } = require('./fixtures/10-frontend-track/helper');
const BAD = require('./fixtures/10-frontend-track/bad');

function runFor(rule, ctx) {
  return rule[0] === 'M' ? uiLint.lintMap(ctx) : uiLint.lintFlows(ctx);
}

function withBad(rule, fn) {
  const f = cleanCopy();
  try {
    BAD[rule](f);
    return fn(f);
  } finally {
    if (f.ctx.approvedKitDir) fs.rmSync(f.ctx.approvedKitDir, { recursive: true, force: true });
    f.cleanup();
  }
}

const SOURCE_RULES = Object.keys(uiLint.RULES).filter((id) => id[0] !== 'P');

test('ui-lint: the rule table has L01-L34 and M01-M12, each with a check and a seeded defect; P01-P03 are checked by ui-product', () => {
  const ids = SOURCE_RULES;
  assert.equal(ids.filter((id) => id[0] === 'L').length, 34);
  assert.equal(ids.filter((id) => id[0] === 'M').length, 12);
  assert.deepEqual(Object.keys(uiLint.RULES).filter((id) => id[0] === 'P'), ['P01', 'P02', 'P03']);
  for (const id of ['P01', 'P02']) assert.equal(typeof require('../scripts/lib/ui-product-lint').CHECKS[id], 'function', id + ' has no check');
  for (const id of ids) {
    assert.equal(typeof uiLint.CHECKS[id], 'function', id + ' has no check');
    assert.equal(typeof BAD[id], 'function', id + ' has no seeded defect');
  }
});

test('ui-lint: the clean feature has 0 problems in every scope', () => {
  const f = cleanCopy();
  try {
    for (const name of ['lintFlows', 'lintMap', 'lintKit']) {
      const result = uiLint[name](f.ctx);
      assert.deepEqual(result.problems.map(uiLint.formatProblem), [], name);
      assert.equal(result.ok, true);
    }
    assert.deepEqual(uiLint.lintFiles(f.ctx, [LIST, 'docs/inv/ui/' + DETAIL, 'emails/SC-003.html']).problems, []);
  } finally {
    f.cleanup();
  }
});

for (const rule of SOURCE_RULES) {
  test('ui-lint: ' + rule + ' finds its seeded defect', () => {
    withBad(rule, (f) => {
      const result = runFor(rule, f.ctx);
      const own = result.problems.filter((problem) => problem.rule === rule);
      assert.equal(result.ok, false);
      assert.ok(own.length > 0, rule + ' was not reported; got: ' + result.problems.map(uiLint.formatProblem).join(' | '));
      for (const problem of own) {
        assert.equal(typeof problem.file, 'string');
        assert.equal(typeof problem.line, 'number');
        assert.ok(problem.msg.length > 0);
      }
    });
  });

  test('ui-lint: ' + rule + ' replaced by a no-op misses its seeded defect (sabotage)', () => {
    const real = uiLint.CHECKS[rule];
    uiLint.CHECKS[rule] = () => [];
    try {
      withBad(rule, (f) => {
        assert.equal(runFor(rule, f.ctx).problems.filter((problem) => problem.rule === rule).length, 0);
      });
    } finally {
      uiLint.CHECKS[rule] = real;
    }
  });
}

test('ui-lint: exact messages of the spec for a missing own state block and a denied action', () => {
  withBad('L22', (f) => {
    const lines = uiLint.lintFlows(f.ctx).problems.map(uiLint.formatProblem);
    assert.ok(lines.some((line) => /^L22 screens\/SC-002-invoice-detail\.html:\d+ action "delete" is visible for clerk on status paid; rules table says denied \(BR-007\)$/.test(line)), lines.join('\n'));
  });
  const f = cleanCopy();
  try {
    f.replace(LIST, '<div class="kit-empty" data-when="empty" data-ui="empty">', '<div class="kit-empty" data-when="default empty" data-ui="empty">');
    const lines = uiLint.lintFlows(f.ctx).problems.map(uiLint.formatProblem);
    assert.ok(lines.includes('L07 SC-001?state=empty state "empty" shows nothing of its own'), lines.join('\n'));
  } finally {
    f.cleanup();
  }
});

test('ui-lint: lintFiles checks only the given files, lintKit only the kit and the pilot', () => {
  withBad('L03', (f) => {
    assert.equal(uiLint.lintFiles(f.ctx, [DETAIL]).ok, true);
    assert.equal(uiLint.lintFiles(f.ctx, [LIST]).problems[0].rule, 'L03');
  });
  withBad('L25', (f) => {
    assert.equal(uiLint.lintKit(f.ctx).ok, true, 'a pending kit part is legal before the gate ui-kit');
    assert.equal(uiLint.lintFlows(f.ctx).ok, false);
  });
  withBad('L04', (f) => assert.equal(uiLint.lintKit(f.ctx).problems[0].rule, 'L04'));
});

test('ui-lint: a map that is not valid stops every scope with its problems', () => {
  const f = cleanCopy();
  try {
    f.json('map.json', (m) => { delete m.flows; });
    const result = uiLint.lintFlows(f.ctx);
    assert.equal(result.ok, false);
    assert.match(result.problems[0].msg, /"flows" must be a list/);
    assert.equal(uiLint.lintMap(f.ctx).ok, false);
  } finally {
    f.cleanup();
  }
});

test('ui-lint: mock files parse by the fixed first line', () => {
  const parsed = uiLint.parseMock('window.__forgeMock = window.__forgeMock || {}; window.__forgeMock.invoice = {\r\n"default": [{ "id": "A" }],\r\n"empty": [] };\r\n');
  assert.equal(parsed.object, 'invoice');
  assert.deepEqual(parsed.sets.empty, []);
  assert.throws(() => uiLint.parseMock('var x = {\n};'), { code: 'EUIMOCK' });
  assert.throws(() => uiLint.parseMock('window.__forgeMock = window.__forgeMock || {}; window.__forgeMock.invoice = {\n"default": [ };'), { code: 'EUIMOCK' });
});

test('ui-lint: the seed kit passes the kit rules', () => {
  const f = cleanCopy();
  try {
    const ctx = { uiDir: f.root + '/seed/ui' };
    fs.mkdirSync(ctx.uiDir, { recursive: true });
    assert.equal(uiInit.copySeed(ctx).components, 24);
    uiInit.copyRuntime(ctx);
    assert.deepEqual(uiLint.lintKit(ctx).problems.map(uiLint.formatProblem), []);
  } finally {
    f.cleanup();
  }
});

test('L21: kit/looks/axes.json, written by forgectl ui init, belongs in the UI folder; another file in looks does not', () => {
  const L21 = require('../scripts/lib/ui-lint').CHECKS.L21;
  const hits = L21({ all: ['kit/looks/axes.json', 'kit/looks/notes.json', 'kit/looks/calm.tokens.json'] });
  assert.strictEqual(hits.length, 1);
  assert.ok(JSON.stringify(hits[0]).includes('kit/looks/notes.json'));
});

test('ui-lint L26: the approved kit copy is read only when it matches the ui-kit approval', () => {
  const os = require('node:os');
  const path = require('node:path');
  const uiHasher = require('../scripts/hashers/ui');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-l26-'));
  try {
    const put = (base, rel, text) => {
      const file = path.join(base, ...rel.split('/'));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    const approvedRoot = path.join(tmp, 'feature', 'approved');
    const copy = path.join(approvedRoot, 'ui-kit');
    const uiDir = path.join(tmp, 'repo', 'docs', 'f', 'ui');
    put(copy, 'docs/f/ui/kit/kit.json', '{"v":1}\n');
    put(uiDir, 'kit/kit.json', '{"v":1}\n');
    const key = 'docs/f/ui/#ui:kit';
    const hashes = { [key]: uiHasher.hash(copy, 'docs/f/ui/', 'kit') };
    const ctx = { feature: { docsRel: 'docs/f', paths: { approved: approvedRoot }, control: { gates: { 'ui-kit': { approved: { hashes } } } } } };
    const env = { ctx, uiDir };
    assert.deepEqual(uiLint.CHECKS.L26(env), []);
    put(copy, 'docs/f/ui/kit/kit.json', '{"v":2}\n');
    put(uiDir, 'kit/kit.json', '{"v":2}\n');
    const got = uiLint.CHECKS.L26(env);
    assert.equal(got.length, 1);
    assert.match(got[0].msg, /^the approved copy of a kit file does not match the ui-kit approval: kit\/kit\.json/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
