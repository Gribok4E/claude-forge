'use strict';
const fs = require('node:fs');
const { parseXml } = require('./xml.js');

const TRX_OUTCOME = { passed: 'passed', failed: 'failed', error: 'failed', timeout: 'failed', aborted: 'failed' };
const TRX_RUN_OK = ['completed', 'passed', 'warning'];
const TRACE_LINES = 5;
const MESSAGE_CHARS = 2000;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function localName(name) {
  const colon = name.indexOf(':');
  return colon < 0 ? name : name.slice(colon + 1);
}

function childrenNamed(node, name) {
  return node.children.filter((child) => localName(child.name) === name);
}

function childNamed(node, name) {
  return node.children.find((child) => localName(child.name) === name) || null;
}

function round(ms) {
  return Math.round(ms * 1000) / 1000;
}

function head(text, lines) {
  return text.trim().split('\n').slice(0, lines).join('\n').trimEnd();
}

function joinMessage(message, trace) {
  const first = message.trim().slice(0, MESSAGE_CHARS);
  const rest = head(trace, TRACE_LINES).slice(0, MESSAGE_CHARS);
  return first && rest ? `${first}\n${rest}` : first || rest;
}

function count(tests) {
  const sum = { total: tests.length, passed: 0, failed: 0, skipped: 0 };
  for (const t of tests) {
    if (t.outcome === 'passed') sum.passed++;
    else if (t.outcome === 'failed') sum.failed++;
    else sum.skipped++;
  }
  return sum;
}

function build(format, tests, durationMs, warnings) {
  const sum = count(tests);
  return {
    format,
    total: sum.total,
    passed: sum.passed,
    failed: sum.failed,
    skipped: sum.skipped,
    durationMs: round(durationMs),
    tests,
    warnings,
  };
}

function sumDurations(tests) {
  return tests.reduce((ms, t) => ms + t.durationMs, 0);
}

// ---------- TRX ----------

function trxDurationMs(text) {
  const m = /^\s*(?:(\d+)\.)?(\d+):(\d+):(\d+)(?:\.(\d+))?\s*$/.exec(text || '');
  if (!m) return 0;
  const seconds = Number(m[1] || 0) * 86400 + Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4]);
  return round((seconds + Number(`0.${m[5] || 0}`)) * 1000);
}

function trxOutcome(raw) {
  return TRX_OUTCOME[String(raw || '').toLowerCase()] || 'skipped';
}

function trxInnerRows(node) {
  const inner = childNamed(node, 'InnerResults');
  return inner ? childrenNamed(inner, 'UnitTestResult') : [];
}

// A result with rows in InnerResults (MSTest data rows, ordered tests) is replaced by its rows.
function trxLeafResults(resultsNode) {
  const leaves = [];
  const todo = resultsNode.children.slice().reverse();
  while (todo.length) {
    const node = todo.pop();
    const rows = trxInnerRows(node);
    if (rows.length) for (let i = rows.length - 1; i >= 0; i--) todo.push(rows[i]);
    else if (localName(node.name) === 'UnitTestResult') leaves.push(node);
  }
  return leaves;
}

function trxClassNames(root) {
  const byTestId = new Map();
  const definitions = childNamed(root, 'TestDefinitions');
  for (const unit of definitions ? childrenNamed(definitions, 'UnitTest') : []) {
    const method = childNamed(unit, 'TestMethod');
    if (unit.attrs.id && method) byTestId.set(unit.attrs.id, { className: method.attrs.className || '', methodName: method.attrs.name || '' });
  }
  return byTestId;
}

function trxTest(node, classNames) {
  const method = classNames.get(node.attrs.testId) || { className: '', methodName: '' };
  const output = childNamed(node, 'Output');
  const info = output && childNamed(output, 'ErrorInfo');
  const message = info && childNamed(info, 'Message');
  const trace = info && childNamed(info, 'StackTrace');
  const test = {
    name: node.attrs.testName || '',
    className: method.className,
    outcome: trxOutcome(node.attrs.outcome),
    durationMs: trxDurationMs(node.attrs.duration),
    message: joinMessage(message ? message.text : '', trace ? trace.text : ''),
  };
  if (method.methodName) test.methodName = method.methodName;
  return test;
}

function trxRunMs(root, tests) {
  const times = childNamed(root, 'Times');
  const ms = times ? Date.parse(times.attrs.finish) - Date.parse(times.attrs.start) : NaN;
  return ms >= 0 ? ms : sumDurations(tests);
}

function trxCounterWarnings(root, tests, topLevel) {
  const summary = childNamed(root, 'ResultSummary');
  const counters = summary && childNamed(summary, 'Counters');
  if (!counters) return ['the file has no ResultSummary/Counters, the counts could not be cross-checked'];
  const warnings = [];
  const num = (key) => Number(counters.attrs[key] || 0);
  const said = { total: num('total'), passed: num('passed'), failed: num('failed') + num('error') + num('timeout') + num('aborted') };
  const same = (sum) => sum.total === said.total && sum.passed === said.passed && sum.failed === said.failed;
  const listed = count(tests);
  // Runners differ: some count a data-driven test once, some count each row. Both are accepted.
  if (!same(listed) && !same(count(topLevel))) {
    warnings.push(
      `Counters say total=${said.total} passed=${said.passed} failed=${said.failed}, `
      + `but the listed results give total=${listed.total} passed=${listed.passed} failed=${listed.failed}`
    );
  }
  const outcome = summary.attrs.outcome || '';
  if (listed.failed === 0 && outcome && !TRX_RUN_OK.includes(outcome.toLowerCase())) {
    warnings.push(`the run outcome is "${outcome}", but no failed test is listed`);
  }
  return warnings;
}

function trxFromTree(root) {
  if (localName(root.name) !== 'TestRun') throw fail('EFORMAT', `not a TRX file: the root element is <${root.name}>, expected <TestRun>`);
  const classNames = trxClassNames(root);
  const resultsNode = childNamed(root, 'Results');
  const leaves = resultsNode ? trxLeafResults(resultsNode) : [];
  const tests = leaves.map((node) => trxTest(node, classNames));
  const topLevel = resultsNode
    ? childrenNamed(resultsNode, 'UnitTestResult').map((node) => ({ outcome: trxOutcome(node.attrs.outcome) }))
    : [];
  return build('trx', tests, trxRunMs(root, tests), trxCounterWarnings(root, tests, topLevel));
}

// ---------- JUnit ----------

function junitMs(text) {
  if (text === undefined) return NaN;
  let value = String(text).trim();
  if (value.includes(',')) value = value.includes('.') ? value.replace(/,/g, '') : value.replace(',', '.');
  const seconds = /^\d*\.?\d+(e[-+]?\d+)?$/i.test(value) ? Number(value) : NaN;
  return seconds * 1000;
}

function junitMsOrZero(text) {
  const ms = junitMs(text);
  return ms >= 0 ? round(ms) : 0;
}

function junitDetail(node) {
  return joinMessage(node.attrs.message || '', node.text);
}

// "node --test" reports a test file without tests as one passed test case named like the file.
function isNodeFileEntry(node) {
  const file = String(node.attrs.file || '').replace(/\\/g, '/');
  const name = String(node.attrs.name || '').replace(/\\/g, '/');
  return file !== '' && name !== '' && (file === name || file.endsWith(`/${name}`));
}

function junitTest(node, suiteName) {
  const failure = childNamed(node, 'failure') || childNamed(node, 'error');
  const skipped = childNamed(node, 'skipped');
  const reason = failure || skipped;
  const className = node.attrs.classname !== undefined ? node.attrs.classname : suiteName;
  return {
    name: node.attrs.name || '',
    className: className || '',
    outcome: failure ? 'failed' : skipped ? 'skipped' : 'passed',
    durationMs: junitMsOrZero(node.attrs.time),
    message: reason ? junitDetail(reason) : '',
  };
}

function junitRunMs(root, tests) {
  const own = junitMs(root.attrs.time);
  if (own >= 0) return own;
  if (localName(root.name) !== 'testsuites') return sumDurations(tests);
  const direct = root.children.filter((c) => ['testsuite', 'testcase'].includes(localName(c.name)));
  const ms = direct.reduce((sum, c) => sum + junitMsOrZero(c.attrs.time), 0);
  return ms > 0 ? ms : sumDurations(tests);
}

function junitFromTree(root) {
  const rootName = localName(root.name);
  if (rootName !== 'testsuites' && rootName !== 'testsuite') {
    throw fail('EFORMAT', `not a JUnit file: the root element is <${root.name}>, expected <testsuites> or <testsuite>`);
  }
  const tests = [];
  const warnings = [];
  const todo = [{ node: root, suiteName: '' }];
  while (todo.length) {
    const { node, suiteName } = todo.pop();
    const kind = localName(node.name);
    if (kind === 'testcase') {
      const t = junitTest(node, suiteName);
      if (t.outcome === 'passed' && isNodeFileEntry(node)) {
        warnings.push(`"${t.name}" is a test file without tests, it is not counted as a test`);
      } else {
        tests.push(t);
      }
    } else if (kind === 'testsuites' || kind === 'testsuite') {
      const name = kind === 'testsuite' ? node.attrs.name || suiteName : suiteName;
      for (let i = node.children.length - 1; i >= 0; i--) todo.push({ node: node.children[i], suiteName: name });
    }
  }
  return build('junit', tests, junitRunMs(root, tests), warnings);
}

// ---------- public ----------

function decodeBytes(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.toString('utf16le');
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return Buffer.from(bytes.subarray(0, bytes.length & ~1)).swap16().toString('utf16le');
  return bytes.toString('utf8');
}

/** parseTrx(text) -> result for a Visual Studio TRX file. */
function parseTrx(text) {
  return trxFromTree(parseXml(text));
}

/** parseJUnit(text) -> result for a JUnit XML file. */
function parseJUnit(text) {
  return junitFromTree(parseXml(text));
}

/** parseResultFile(filePath) -> result; the format comes from the root element. Errors: EXML, EFORMAT. */
function parseResultFile(filePath) {
  const bytes = fs.readFileSync(filePath);
  try {
    const root = parseXml(decodeBytes(bytes));
    const name = localName(root.name);
    if (name === 'TestRun') return trxFromTree(root);
    if (name === 'testsuites' || name === 'testsuite') return junitFromTree(root);
    throw fail('EFORMAT', `unknown test result format: the root element is <${root.name}>`);
  } catch (error) {
    if (error.code === 'EXML' || error.code === 'EFORMAT') error.message = `${filePath}: ${error.message}`;
    throw error;
  }
}

/** mergeResults(list) -> one result; the counts are taken from the tests of every item. */
function mergeResults(list) {
  if (!Array.isArray(list) || list.some((r) => !r || !Array.isArray(r.tests))) {
    throw fail('EARG', 'mergeResults needs an array of results');
  }
  const formats = [...new Set(list.map((r) => r.format))];
  const format = formats.length === 0 ? 'none' : formats.length === 1 ? formats[0] : 'mixed';
  const tests = [].concat(...list.map((r) => r.tests));
  const warnings = [].concat(...list.map((r) => r.warnings || []));
  const durationMs = list.reduce((ms, r) => ms + (Number(r.durationMs) || 0), 0);
  return build(format, tests, durationMs, warnings);
}

/** findIds(result, pattern) -> { id: [{ name, outcome }] } from the IDs found in the test names. */
function findIds(result, pattern) {
  if (!(pattern instanceof RegExp)) throw fail('EARG', 'findIds needs a regular expression');
  const flags = pattern.flags.replace('y', '');
  const all = new RegExp(pattern.source, flags.includes('g') ? flags : `${flags}g`);
  const map = new Map();
  for (const t of result.tests) {
    const ids = new Set(Array.from(t.name.matchAll(all), (m) => m[0]));
    for (const id of ids) {
      if (!map.has(id)) map.set(id, []);
      map.get(id).push({ name: t.name, outcome: t.outcome });
    }
  }
  return Object.fromEntries(map);
}

module.exports = { parseTrx, parseJUnit, parseResultFile, mergeResults, findIds };
