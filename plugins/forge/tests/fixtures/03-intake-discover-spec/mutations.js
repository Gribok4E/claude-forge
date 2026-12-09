'use strict';
const fs = require('node:fs');
const path = require('node:path');

const SAMPLE = path.join(__dirname, 'sample');
const FEATURE = 'fin-1234-invoice-export';
const PLUGIN = path.join(__dirname, '..', '..', '..');

function read(...parts) {
  return fs.readFileSync(path.join(SAMPLE, ...parts), 'utf8');
}

/** The texts of the clean sample: { spec, decisions, domain }. */
function base() {
  return { spec: read('docs', FEATURE, 'spec.md'), decisions: read('docs', FEATURE, 'decisions.md'), domain: read('docs', 'domain.md') };
}

function rep(doc, from, to) {
  return (texts) => {
    if (!texts[doc].includes(from)) throw new Error('mutation target not found: ' + from);
    return Object.assign({}, texts, { [doc]: texts[doc].replace(from, to) });
  };
}

function filler(count) {
  return '## Goals\n' + Array.from({ length: count }, (_, i) => `- filler goal ${i}`).join('\n');
}

const same = (texts) => texts;
const crlf = (text) => text.replace(/\n/g, '\r\n');

/** [name, mutation, expected code or null, extra options]. */
const CASES = [
  ['clean sample passes', same, null],
  ['R without source', rep('spec', 'source: D-006\n', ''), 'T10'],
  ['R with a source that does not exist', rep('spec', 'source: D-006', 'source: D-099'), 'T10'],
  ['R sourced from an observed rule', rep('domain', 'status: confirmed (D-004', 'status: observed (D-004'), 'T10'],
  ['R without Signals line', rep('spec', 'Signals: ok=export audit entry written; fail=none\n', ''), 'L12'],
  ['Signals line with a bad form', rep('spec', 'Signals: ok=export audit entry written; fail=none', 'Signals: we log it'), 'L12'],
  ['user-visible R without a fail criterion', rep('spec', '- AC-001.2 [fail]:', '- AC-001.2:'), 'L13'],
  ['AC not in Given/When/Then form', rep('spec', 'Given a finished export, when it ends, then an audit', 'After an export an audit'), 'L14'],
  ['tagged AC without example', rep('spec', ' Example: row BR-014.1.', ''), 'L15'],
  ['example names a row that does not exist', rep('spec', 'Example: row BR-014.1.', 'Example: row BR-014.9.'), 'T15'],
  ['duplicate AC id', rep('spec', '- AC-005.1:', '- AC-001.1:'), 'L02'],
  ['partition combination without a row', rep('spec', '| BR-014.5 | Paid | * | exported | normal |\n', ''), 'L42'],
  ['two results for one combination', rep('spec', '| BR-014.4 | Issued | * | exported | normal |',
    '| BR-014.4 | Issued | * | exported | normal |\n| BR-014.6 | Issued | yes | not exported | edge |'), 'L43'],
  ['range bound without a row', rep('spec', '| BR-016.2 | 10001 |', '| BR-016.2 | 10500 |'), 'L44'],
  ['value outside every partition', rep('spec', '| BR-014.1 | Voided | no |', '| BR-014.1 | Cancelled | no |'), 'L41'],
  ['17 rows in one table', rep('spec', '| BR-016.4 | 1 | file created | normal |',
    Array.from({ length: 14 }, (_, i) => `| BR-016.${i + 4} | ${i + 1} | file created | normal |`).join('\n')), 'L40'],
  ['unreachable state', rep('spec', '| Running | fail | Failed |\n', ''), 'L51'],
  ['transition to an unknown state', rep('spec', '| Running | finish | Done |', '| Running | finish | Closed |'), 'L51'],
  ['touched rule without table', (texts) => Object.assign({}, texts, {
    spec: texts.spec.replace('- BR-015 relied on', '- BR-015 changed').replace(/<!-- forge:rule BR-015 calc -->[\s\S]*?(?=<!-- forge:rule BR-016)/, ''),
  }), 'L32'],
  ['touched rule is not confirmed', rep('domain', 'status: confirmed (D-001', 'status: proposed (FIN-1234'), 'L32'],
  ['rule id defined twice in domain.md', (texts) => Object.assign({}, texts, {
    domain: texts.domain + '- BR-014 [money] Another rule with the same number.\n  status: confirmed (D-050, 2026-12-01); source: user; area: invoicing\n',
  }), 'L31'],
  ['abuse row without an end', rep('spec', '| BR-017.2 |\n| AB-002', '| later |\n| AB-002'), 'L60'],
  ['accepted risk without a risk decision', rep('spec', 'risk D-007', 'risk D-001'), 'T60'],
  ['sensitive tag without an abuse row', rep('spec',
    '| AB-001 | authz-horizontal | insider | An accountant changes the office parameter to another office. | BR-017.2 |\n', ''), 'L61'],
  ['decision without carrier', rep('decisions', '; carrier: R-005', ''), 'T21'],
  ['carrier that does not exist', rep('decisions', 'carrier: R-005', 'carrier: R-055'), 'T21'],
  ['check text differs from the computed state', rep('decisions', 'basis: none; check: unverified; carrier: R-004, BR-017',
    'basis: none; check: verified; carrier: R-004, BR-017'), 'L22'],
  ['open conflict', same, 'L22', { computed: { 'D-002': 'conflict', 'D-004': 'verified' } }],
  ['blank coverage line', rep('decisions', '- rollout: answered (D-008)', '- rollout:'), 'L24'],
  ['N item due at this gate and open', rep('spec', 'due: plan.', 'due: spec.'), 'L25'],
  ['N item due later is fine at the spec gate', same, null],
  ['N item due at plan fails at the plan gate', same, 'L25', { gate: 'plan' }],
  ['over the prose budget', rep('spec', '## Goals', filler(100)), 'B01'],
  ['tier S budget is 120', rep('spec', '## Goals', filler(70)), 'B01', { tier: 'S', coverageLines: null }],
  ['empty spec is red', (texts) => Object.assign({}, texts, { spec: '# Spec\n\n<!-- forge:doc spec v1 -->\n' }), 'L01'],
  ['missing section', rep('spec', '## Non-goals', '## Other'), 'L01'],
  ['missing coverage line', rep('decisions', '- rollout: answered (D-008)\n', ''), 'L24'],
  ['CRLF and BOM do not change the result', (texts) => ({ spec: '\uFEFF' + crlf(texts.spec), decisions: crlf(texts.decisions), domain: crlf(texts.domain) }), null],
  ['a withdrawn requirement needs no lines and carries no decision', rep('spec', '### R-005 Export is logged\nsource: D-006\nuser-visible: no\nSignals: ok=export audit entry written; fail=none\n- AC-005.1: Given',
    '### R-005 (withdrawn)\n- AC-005.1 (withdrawn): Given'), 'T21'],
  ['bad personal data line', rep('spec', '- tax number: pii (in the file; never in logs)', '- tax number is private'), 'L17'],
  ['unknown decision kind', rep('decisions', '- D-003 scope decided', '- D-003 wish decided'), 'L20'],
  ['recommended without basis', rep('decisions', 'picked: recommended; basis: FIN-1234; check: n/a; carrier: R-001', 'picked: recommended; check: n/a; carrier: R-001'), 'L23'],
  ['rule without status line', rep('domain', '  status: confirmed (D-002, 2026-12-05); source: user; area: invoicing\n', ''), 'L30'],
  ['unknown abuse actor', rep('spec', '| AB-003 | enumeration | insider |', '| AB-003 | enumeration | hacker |'), 'L60'],
  ['N item that is not in the log', rep('decisions', '- N-001 open 2026-12-05 round-3\n  How long are audit entries kept? state: open\n', ''), 'T25'],
  ['rule change that is not in domain.md', rep('spec', '- BR-017 new', '- BR-017 new\n- BR-099 relied on'), 'T30'],
];

const OPTIONS = { tier: 'M', gate: 'spec', ticket: 'FIN-1234', computed: { 'D-002': 'verified', 'D-004': 'verified' } };

/** Run every case against the modules of one scripts/lib folder: the list of failed case texts. */
function runTable(libDir, cases) {
  const load = (name) => require(path.join(libDir, name + '.js'));
  const specdoc = load('specdoc');
  const speclint = load('speclint');
  const tracelib = load('tracelib');
  const budget = load('budget');
  const abuse = speclint.loadAbuse(PLUGIN);
  const failed = [];
  for (const [name, mutate, code, extra] of cases || CASES) {
    let codes;
    try {
      const opts = Object.assign({ categories: abuse.categories, actors: abuse.actors }, OPTIONS, extra);
      const texts = mutate(base());
      const docs = specdoc.fromTexts(texts, 'M');
      const problems = speclint.lintSpec(Object.assign({ docs }, opts)).problems.concat(tracelib.traceSpec(docs, { ticket: opts.ticket }));
      const row = budget.checkDoc('spec.md', texts.spec, opts.tier);
      if (row.problem) problems.push(row.problem);
      codes = problems.filter((item) => item.level === 'error').map((item) => item.code);
    } catch (err) {
      failed.push(`${name}: threw ${err.message}`);
      continue;
    }
    if (code === null ? codes.length !== 0 : !codes.includes(code)) failed.push(`${name}: expected ${code || 'no problem'}, got [${[...new Set(codes)].join(', ')}]`);
  }
  return failed;
}

module.exports = { CASES, OPTIONS, SAMPLE, FEATURE, PLUGIN, base, rep, runTable };
