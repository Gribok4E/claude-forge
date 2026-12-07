'use strict';
const fs = require('node:fs');
const path = require('node:path');

const LIB = path.join(__dirname, '..', '..', '..', 'scripts', 'lib');

/** Broken variants: [file in scripts/lib, name, text to find, replacement]. Each one must fail at least one test case. */
const SPECLINT = [
  ['speclint.js', 'skip the one-result check', 'else if (!table.calc && new Set(rows.map((row) => row.result)).size > 1) {', 'else if (false) {'],
  ['speclint.js', 'skip the coverage check', "if (rows.length === 0) add('L42'", "if (false) add('L42'"],
  ['speclint.js', 'accept any value as a partition', "if (hits.length !== 1 && row[c + 1] !== '*') {", 'if (false) {'],
  ['speclint.js', 'skip range bounds', 'if (!Number.isFinite(bound)) continue;', 'continue;'],
  ['speclint.js', 'skip reachability', 'for (const state of table.states) if (!reach.has(state))', 'for (const state of table.states) if (false)'],
  ['speclint.js', 'trust the check text', 'if (item.f.check !== want)', 'if (false)'],
  ['speclint.js', 'ignore open N items', 'if (isOpen && GATES.includes(open.due)', 'if (false && GATES.includes(open.due)'],
  ['speclint.js', 'count table rows as zero', 'table.rows.length > 16', 'table.rows.length > 1600'],
  ['speclint.js', 'skip duplicate rule ids', "if (rules.has(rule.id)) add('L31'", "if (false) add('L31'"],
  ['speclint.js', 'skip the abuse tag check', 'if (fit.length > 0 && !fit.some((id) => used.has(id))) {', 'if (false) {'],
  ['tracelib.js', 'accept any source', "if (!ok) out.push(problem('T10'", "if (false) out.push(problem('T10'"],
  ['tracelib.js', 'accept an observed rule as source', "(rule && rule.status === 'confirmed')", 'Boolean(rule)'],
  ['budget.js', 'never fail the budget', 'const over = limit !== null && counted.prose > limit;', 'const over = false;'],
  ['specdoc.js', 'keep CR characters', "return hash.normalize(typeof text === 'string' ? text : '').split('\\n');", "return (typeof text === 'string' ? text : '').split('\\n');"],
];

const TIER = [
  ['tier.js', 'requirement limit of S raised', 'if (shape.req > 3) out.push', 'if (shape.req > 30) out.push'],
  ['tier.js', 'new product check removed', 'if (isNew) out.push', 'if (false) out.push'],
  ['tier.js', 'deep without two reasons', 'depthWhy.length >= 2', 'depthWhy.length >= 0'],
];

const CITES = [
  ['cites.js', 'skip the unavailable rule', "const unavailable = entries.filter((entry) => entry.says === 'unavailable');", 'const unavailable = [];'],
  ['cites.js', 'trust the check text', "if (item.state === 'decided' && item.f.check !== check.state) {", 'if (false) {'],
  ['cites.js', 'accept any line', 'if (visible(read.text) < MIN_VISIBLE) {', 'if (false) {'],
];

const TRACE = [
  ['tracelib.js', 'zero matched tests look like one', 'out.matchedTests = matched.size;', 'out.matchedTests = Math.max(matched.size, 1);'],
  ['tracelib.js', 'a skipped test counts as passed', "else if (hits.some((test) => test.outcome === 'passed')) out.passed.push(id);", 'else if (hits.length > 0) out.passed.push(id);'],
  ['tracelib.js', 'accept an observed rule as source', "(rule && rule.status === 'confirmed')", 'Boolean(rule)'],
];

function purge(dir) {
  for (const key of Object.keys(require.cache)) if (key.startsWith(dir + path.sep)) delete require.cache[key];
}

/** Copy scripts/lib into <root>/scripts/lib and return the folder of the copy. */
function copyLib(root) {
  const dir = path.join(root, 'scripts', 'lib');
  fs.cpSync(LIB, dir, { recursive: true });
  return dir;
}

/** Run check(libDir) against a copy of the library with one broken file: true when the check reports a failure. */
function caught(libDir, variant, check) {
  const [file, , from, to] = variant;
  const source = fs.readFileSync(path.join(LIB, file), 'utf8');
  if (!source.includes(from)) throw new Error(`sabotage not applied: "${variant[1]}" (text not found in ${file})`);
  fs.writeFileSync(path.join(libDir, file), source.replace(from, to));
  purge(libDir);
  try {
    return check(libDir) === true;
  } catch (err) {
    return true;
  } finally {
    fs.writeFileSync(path.join(libDir, file), source);
    purge(libDir);
  }
}

module.exports = { SPECLINT, TIER, CITES, TRACE, copyLib, caught, LIB };
