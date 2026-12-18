'use strict';
const fs = require('node:fs');
const path = require('node:path');
const hash = require('./hash');
const budget = require('./budget');
const docdelta = require('./docdelta');
const specdoc = require('./specdoc');
const diff = require('./diff');

const MARKER = '<!-- forge:tasks -->';
const FIXES = 'fixes.md';
const FENCE = /^(```|~~~)\s*([\w-]*)\s*$/;
const LEVELS = ['e2e', 'integration', 'unit', 'manual', 'nv'];
const DEMO_VIA = ['http', 'ui', 'cli', 'job'];
const ONE_KEYS = ['task', 'cwd', 'tap', 'monitor-ui', 'disposable-db', 'timeout', 'rules-export', 'attack-tests', 'route-dump'];
const MANY_KEYS = ['milestone', 'final', 'baseline', 'results', 'attack', 'env', 'local-setup', 'smoke'];
const COMMAND_KEYS = ['task', 'milestone', 'final', 'baseline', 'attack', 'smoke'];
const REQUIRED_KEYS = ['task', 'milestone', 'final', 'results'];
const SECRET_NAME = /PASS|SECRET|TOKEN|KEY|PWD/i;
const BUDGET_DEFAULTS = { 'tasks-per-milestone': 6, 'lines-per-milestone': 1500, 'verify-minutes': 20, 'up-seconds': null, 'e2e-seconds': null, 'memory-mb': null };
const MAX_TASKS_PER_MILESTONE = 8;
const MAX_MILESTONES = 4;
const MAX_TASKS = 15;
const COVER_PREFIXES = { AC: 'spec.md', AB: 'spec.md', S: 'design.md', FL: 'ui/' };
const CI_FILES = ['.gitlab-ci.yml', 'azure-pipelines.yml', 'Jenkinsfile', 'bitbucket-pipelines.yml'];
const PATH_EXT = /^[\w.-]*\w\.(js|mjs|cjs|jsx|ts|mts|cts|tsx|py|rb|cs|fs|vb|java|kt|go|rs|php|swift|c|h|cpp|sql|feature|cases|json|ya?ml|xml)$/i;
const FULL_KEYS = ['design', 'rules', 'files', 'tests', 'size', 'risk', 'parallel-safe', 'example', 'kit'];

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function linesOf(text) {
  return hash.normalize(typeof text === 'string' ? text : '').split('\n');
}

function isSeparator(row) {
  return row.length > 0 && row.every((cell) => /^:?-+:?$/.test(cell));
}

function prefixOf(id) {
  const m = /^([A-Z]+)-?\d/.exec(id);
  return m ? m[1] : null;
}

// #region Marker and hash

/** Cut a plan text at the first marker line: { contract, tasks, markers, markerLine, near }. No marker: all text is the contract. */
function split(text) {
  const lines = linesOf(text);
  const hits = [];
  const near = [];
  lines.forEach((line, index) => {
    if (line === MARKER) hits.push(index);
    else if (line.trim() === MARKER) near.push(index + 1);
  });
  if (hits.length === 0) return { contract: lines.join('\n'), tasks: '', markers: 0, markerLine: null, near };
  return {
    contract: lines.slice(0, hits[0]).map((line) => line + '\n').join(''),
    tasks: lines.slice(hits[0] + 1).join('\n'),
    markers: hits.length,
    markerLine: hits[0] + 1,
    near,
  };
}

/** 'sha256:<hex>' of the contract part. It is the hash of hash.partHash, so the gate hook and the lint agree. */
function contractHash(text) {
  return hash.partHash(text, MARKER).hash;
}

// #endregion

// #region Verify block

/** Split a command line into argv without a shell: { tokens, bare } or { error }. bare is the text outside quotes. */
function tokenize(line) {
  const tokens = [];
  let current = '';
  let quote = null;
  let started = false;
  let bare = '';
  for (const ch of String(line)) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (ch === ' ' || ch === '\t') {
      if (started || current !== '') tokens.push(current);
      current = '';
      started = false;
      bare += ' ';
    } else {
      current += ch;
      bare += ch;
    }
  }
  if (quote) return { error: 'quote not closed' };
  if (started || current !== '') tokens.push(current);
  return { tokens, bare };
}

/** null for a command line that can run without a shell, else the reason as text. */
function commandProblem(line) {
  const parsed = tokenize(line);
  if (parsed.error) return parsed.error;
  if (parsed.tokens.length === 0) return 'empty command';
  if (/[;|<>`&]|\$\(/.test(parsed.bare)) return 'shell operator outside quotes';
  if (parsed.tokens[0] === 'cd') return 'cd is not allowed: use the cwd key';
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(parsed.tokens[0])) return 'VAR=value prefix is not allowed: use the env key';
  return null;
}

function fencedBlocks(text, name) {
  const out = [];
  let open = null;
  linesOf(text).forEach((line, index) => {
    const fence = FENCE.exec(line);
    if (open) {
      if (fence && fence[2] === '') {
        out.push(open);
        open = null;
      } else {
        open.lines.push({ text: line, line: index + 1 });
      }
    } else if (fence) {
      open = { line: index + 1, lines: [], other: fence[2] !== name };
    }
  });
  if (open) out.push(open);
  return out.filter((block) => !block.other);
}

/** The text inside the first forge-verify block (LF, no fence lines), or null. baseline.isFresh hashes this text. */
function verifyBlock(text) {
  const blocks = fencedBlocks(text, 'forge-verify');
  return blocks.length === 0 ? null : blocks[0].lines.map((item) => item.text.replace(/\s+$/, '')).join('\n');
}

function emptyVerify() {
  const verify = {};
  for (const key of ONE_KEYS) verify[key] = null;
  for (const key of MANY_KEYS) verify[key] = [];
  return verify;
}

function valueProblem(key, value) {
  if (COMMAND_KEYS.includes(key)) return commandProblem(value);
  if (key === 'results' && !/\S\s+(trx|junit)$/.test(value)) return `results needs "<glob> trx|junit": ${value}`;
  if (key === 'timeout' && !/^[1-9]\d{0,5}$/.test(value)) return 'timeout needs whole seconds';
  if (key === 'env') {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(value);
    if (!m) return 'env needs NAME=value';
    if (SECRET_NAME.test(m[1]) && !m[2].startsWith('LOCALSECRET')) return `env ${m[1]} looks like a secret: only a value that starts with LOCALSECRET is allowed`;
  }
  if ((key === 'cwd' || key === 'local-setup') && (path.isAbsolute(value) || /^[A-Za-z]:/.test(value) || value.split(/[\\/]/).includes('..'))) {
    return `${key} must be a path inside the repo`;
  }
  return null;
}

/** Parse the forge-verify block: { verify, errors: [{ line, msg }] }. One-value keys are null when missing, many-value keys are lists. */
function parseVerify(text) {
  const blocks = fencedBlocks(text, 'forge-verify');
  const verify = emptyVerify();
  const errors = [];
  const seen = new Set();
  for (const item of blocks.length > 0 ? blocks[0].lines : []) {
    if (item.text.trim() === '') continue;
    const m = /^([a-z][a-z-]*):\s+(.+?)\s*$/.exec(item.text);
    if (!m) {
      errors.push({ line: item.line, msg: 'not "key: value"' });
      continue;
    }
    const [, key, value] = m;
    if (!ONE_KEYS.includes(key) && !MANY_KEYS.includes(key)) {
      errors.push({ line: item.line, msg: `unknown key ${key}` });
      continue;
    }
    const problem = valueProblem(key, value);
    if (problem) errors.push({ line: item.line, msg: problem });
    if (ONE_KEYS.includes(key)) {
      if (seen.has(key)) errors.push({ line: item.line, msg: `key ${key} twice` });
      verify[key] = value;
    } else {
      verify[key].push(value);
    }
    seen.add(key);
  }
  if (blocks.length !== 1) errors.push({ line: 0, msg: `need exactly one forge-verify block, found ${blocks.length}` });
  for (const key of REQUIRED_KEYS) {
    if (blocks.length > 0 && !seen.has(key)) errors.push({ line: 0, msg: `missing key ${key}` });
  }
  return { verify, errors };
}

// #endregion

// #region Contract part

function tableRow(line) {
  if (!line.trim().startsWith('|')) return null;
  const row = specdoc.cells(line);
  return isSeparator(row) ? null : row;
}

function coverRow(row) {
  if (/^covers$/i.test(row[0])) return null;
  return { ids: docdelta.expandIds(row[0]), level: (row[1] || '').trim(), note: (row[2] || '').trim() };
}

/** The milestones of the contract part: [{ id, goal, demo: { via, text } | null, rows: [{ ids, level, note }], scope, line }]. */
function parseMilestones(text) {
  const out = [];
  let current = null;
  let fence = false;
  linesOf(split(text).contract).forEach((line, index) => {
    if (FENCE.test(line)) fence = !fence;
    if (fence) return;
    const head = /^###\s+(M\d{1,2})(?:\s+(.*))?$/.exec(line);
    if (head) {
      current = { id: head[1], goal: (head[2] || '').trim(), demo: null, rows: [], scope: null, line: index + 1 };
      out.push(current);
      return;
    }
    if (/^#{1,3}\s/.test(line)) {
      current = null;
      return;
    }
    if (!current) return;
    const demo = /^-\s+demo:\s+via\s+([\w-]+)\s*[,:]\s*(.+)$/.exec(line);
    const scope = /^-\s+scope:\s+(.+)$/.exec(line);
    const row = tableRow(line);
    if (demo) current.demo = { via: demo[1], text: demo[2].trim() };
    else if (scope) current.scope = scope[1].trim();
    else if (/^-\s+demo:/.test(line) && !current.demo) current.demo = { via: '', text: line.replace(/^-\s+demo:\s*/, '').trim() };
    else if (row && coverRow(row)) current.rows.push(coverRow(row));
  });
  return out;
}

function planPartRows(text) {
  const spec = specdoc.parseSpec(text);
  const rows = [];
  let inTable = false;
  for (const line of linesOf(spec.planText || '')) {
    const row = tableRow(line);
    if (!line.trim().startsWith('|')) inTable = false;
    else if (row && /^covers$/i.test(row[0])) inTable = true;
    else if (row && inTable) rows.push(coverRow(row));
  }
  return rows;
}

function demoProblem(milestone) {
  if (!milestone.demo) return `${milestone.id}: no demo line "- demo: via http|ui|cli|job: <text>"`;
  if (!DEMO_VIA.includes(milestone.demo.via)) return `${milestone.id}: demo via "${milestone.demo.via}" is not http|ui|cli|job`;
  if (/^\W*(all\s+)?(the\s+)?tests?\s+(pass|are green|green)/i.test(milestone.demo.text)) return `${milestone.id}: "tests pass" is not a demo`;
  return null;
}

function orderProblems(milestones) {
  const out = [];
  const numbers = milestones.map((item) => Number(item.id.slice(1)));
  const first = numbers[0] === 0 ? 0 : 1;
  numbers.forEach((n, index) => {
    if (n !== first + index) out.push(`milestone ${milestones[index].id} is out of order: use M0 (optional), then M1..Mn without holes`);
  });
  if (milestones.length === 0) out.push('the plan has no milestone (### M1 <goal>)');
  return out;
}

function rowProblems(where, row, add) {
  if (!LEVELS.includes(row.level)) add('P4', `${where}unknown level "${row.level}" for ${row.ids.join(', ')}: use ${LEVELS.join(', ')}`);
  if ((row.level === 'manual' || row.level === 'nv') && row.note === '') add('P4', `${where}a ${row.level} row needs a reason in the note: ${row.ids.join(', ')}`);
}

/**
 * The coverage map of a plan text: { milestones, map: { id: { milestone, level } }, problems: [{ rule, msg }] }.
 * wantedIds need a row. options: { tier, known } (known: every ID that exists; default wantedIds).
 */
function coverage(text, wantedIds, options) {
  const opts = options || {};
  const small = opts.tier === 'S';
  const wanted = Array.isArray(wantedIds) ? wantedIds : [];
  const known = new Set(opts.known || wanted);
  const milestones = small ? [{ id: null, rows: planPartRows(text) }] : parseMilestones(text);
  const map = {};
  const problems = [];
  const add = (rule, msg) => problems.push({ rule, msg });
  for (const milestone of milestones) {
    const where = milestone.id ? milestone.id + ': ' : '';
    for (const row of milestone.rows) {
      rowProblems(where, row, add);
      for (const id of row.ids) {
        const prefix = id.startsWith('?') ? null : prefixOf(id);
        if (id.startsWith('?')) add('P4', `${where}not an ID: ${id.slice(1)}`);
        else if (!COVER_PREFIXES[prefix]) add('P4', `${where}${id} cannot be in a coverage row: only AC, AB, S and FL`);
        else if (map[id]) add('P4', `${id} is in two coverage rows (${map[id].milestone || 'plan part'} and ${milestone.id || 'plan part'})`);
        else if (!known.has(id) && (prefix === 'AC' || !small)) add('P4', `${id} is not in ${COVER_PREFIXES[prefix]}`);
        if (!id.startsWith('?') && COVER_PREFIXES[prefix] && !map[id]) map[id] = { milestone: milestone.id, level: row.level };
        if (prefix === 'FL' && row.level !== 'e2e') add('P5', `${id} is a flow: its level must be e2e`);
      }
    }
    if (small) continue;
    const demo = demoProblem(milestone);
    if (demo) add('P6', demo);
    if (milestone.id !== 'M0' && !milestone.rows.some((row) => row.level === 'e2e')) add('P6', `${milestone.id}: no e2e row (not a vertical slice)`);
  }
  if (!small) orderProblems(milestones).forEach((msg) => add('P7', msg));
  for (const id of wanted) {
    if (!map[id]) add(prefixOf(id) === 'AC' ? 'P4' : 'P5', `${id} has no coverage row`);
  }
  return { milestones: milestones.map((item) => item.id).filter(Boolean), map, problems };
}

function sectionLines(text, title) {
  const all = specdoc.sections(split(text).contract);
  for (const [name, lines] of all) {
    if (name.toLowerCase().startsWith(title.toLowerCase())) return lines;
  }
  return null;
}

/** The globs of the "Protected files" list. */
function parseProtected(text) {
  const out = [];
  for (const line of sectionLines(text, 'Protected files') || []) {
    const m = /^\s*[-*]\s+`?([^`\s]+)`?\s*$/.exec(line);
    if (m) out.push(m[1]);
  }
  return out;
}

/** The forge-budgets block with the defaults filled: { 'tasks-per-milestone', ..., 'size-accepted', errors: [msg] }. */
function parseBudgets(text) {
  const out = Object.assign({}, BUDGET_DEFAULTS, { 'size-accepted': null, errors: [] });
  const blocks = fencedBlocks(split(text).contract, 'forge-budgets');
  if (blocks.length > 1) out.errors.push(`need at most one forge-budgets block, found ${blocks.length}`);
  for (const item of blocks.length > 0 ? blocks[0].lines : []) {
    if (item.text.trim() === '') continue;
    const m = /^([a-z][a-z-]*):\s+(\S+)\s*$/.exec(item.text);
    if (!m) out.errors.push(`line ${item.line}: not "key: value"`);
    else if (m[1] === 'size-accepted' && /^D-\d{3}$/.test(m[2])) out['size-accepted'] = m[2];
    else if (m[1] === 'size-accepted') out.errors.push(`line ${item.line}: size-accepted needs a D-nnn`);
    else if (!(m[1] in BUDGET_DEFAULTS)) out.errors.push(`line ${item.line}: unknown key ${m[1]}`);
    else if (!/^[1-9]\d{0,6}$/.test(m[2])) out.errors.push(`line ${item.line}: ${m[1]} needs a whole number above 0`);
    else out[m[1]] = Number(m[2]);
  }
  if (out['tasks-per-milestone'] > MAX_TASKS_PER_MILESTONE) out.errors.push(`tasks-per-milestone is ${out['tasks-per-milestone']}: the highest value is ${MAX_TASKS_PER_MILESTONE}`);
  return out;
}

function tableOf(lines) {
  let head = null;
  const rows = [];
  for (const line of lines || []) {
    const row = tableRow(line);
    if (!row) continue;
    if (!head) head = row.map((cell) => cell.toLowerCase());
    else rows.push(row);
  }
  return { head: head || [], rows };
}

function cellOf(table, row, names) {
  const at = table.head.findIndex((name) => names.includes(name));
  return at === -1 ? '' : (row[at] || '').trim();
}

function choiceOf(text) {
  if (/now\s*\(M0\)/i.test(text)) return 'm0';
  if (/not verified|^nv$/i.test(text)) return 'nv';
  return /touched/i.test(text) ? 'touched' : null;
}

/** The rows of the gap table: [{ area, found, choice: 'm0'|'touched'|'nv'|null, note }], or null when the plan has no gap table. */
function parseGapTable(text) {
  const lines = sectionLines(text, 'Gap table');
  if (lines === null) return null;
  const table = tableOf(lines);
  return table.rows.map((row) => ({
    area: cellOf(table, row, ['area', 'gap']),
    found: cellOf(table, row, ['found', 'today']),
    choice: choiceOf(cellOf(table, row, ['choice'])),
    note: cellOf(table, row, ['note']),
  }));
}

/** The rows of the "M1 scope" table: [{ key, task, out }], or null when the plan has none. */
function parseM1Scope(text) {
  const lines = sectionLines(text, 'M1 scope');
  if (lines === null) return null;
  const table = tableOf(lines);
  return table.rows.map((row) => {
    const value = (row[1] || '').trim();
    const task = /^T-\d{3}$/.exec(value);
    const out = /^out:\s*(.+)$/.exec(value);
    return { key: (row[0] || '').trim().replace(/^`|`$/g, ''), task: task ? task[0] : null, out: out ? out[1].trim() : null };
  });
}

/** The design sections that need no task: the lines "no task: DS-nn (reason)" of the contract part. */
function noTaskSections(text) {
  const out = [];
  for (const line of linesOf(split(text).contract)) {
    const m = /^no task:\s*((?:DS-\d{2}(?:\s*,\s*)?)+)\s*\((.+)\)\s*$/.exec(line.trim());
    if (m) out.push(...m[1].split(',').map((id) => id.trim()).filter(Boolean));
  }
  return out;
}

// #endregion

// #region Tasks

function listCell(value) {
  return String(value).split(',').map((item) => item.trim().replace(/^`|`$/g, '')).filter(Boolean);
}

function newTask(id, title, line) {
  return {
    id, title, milestone: null, covers: [], enabling: null, finding: [], design: [], rules: [], files: [], tests: null, size: null, risk: null,
    parallelSafe: null, kit: false, example: null, stub: true, line, done: null, keys: [], mergedInto: [],
  };
}

function yesNo(value) {
  if (/^yes$/i.test(value)) return true;
  return /^no$/i.test(value) ? false : null;
}

function readTaskKey(task, key, raw) {
  const value = raw.replace(/\s+\((?:or:|existing repo|only the UI kit task)[^)]*\)\s*$/, '').trim();
  task.keys.push(key);
  if (key === 'milestone') task.milestone = value;
  else if (key === 'covers') task.covers = docdelta.expandIds(value);
  else if (key === 'enabling') task.enabling = value;
  else if (key === 'finding') task.finding = docdelta.expandIds(value);
  else if (key === 'design') task.design = listCell(value);
  else if (key === 'rules') task.rules = listCell(value);
  else if (key === 'files') task.files = listCell(value);
  else if (key === 'tests') task.tests = value;
  else if (key === 'size') task.size = value;
  else if (key === 'risk') task.risk = value;
  else if (key === 'parallel-safe') task.parallelSafe = yesNo(value);
  else if (key === 'kit') task.kit = yesNo(value) === true;
  else if (key === 'example') task.example = value;
  else if (key === 'merged-into') task.mergedInto = value.match(/T-\d{3}/g) || [];
  if (FULL_KEYS.includes(key)) task.stub = false;
}

function shortTask(line, index) {
  const m = /^- (?:\[([ xX])\] )?(T-\d{3}):? (.+)$/.exec(line);
  if (!m) return null;
  const task = newTask(m[2], m[3].trim(), index + 1);
  const files = /\(files:\s*([^)]*)\)\s*$/.exec(m[3]);
  task.done = m[1] === undefined ? null : m[1] !== ' ';
  if (files) {
    task.files = listCell(files[1]);
    task.title = m[3].slice(0, files.index).trim();
  }
  task.short = true;
  return task;
}

function isWithdrawn(card) {
  return !card.short && /^\(withdrawn\)/i.test(card.title);
}

/**
 * The tasks of a plan text: full cards and stubs ("### T-001 <title>" below the marker) and the short list items of a tier S plan part.
 * [{ id, title, milestone, covers, enabling, design, rules, files, tests, size, risk, parallelSafe, kit, example, stub, line }]
 * @remarks A card with the title "(withdrawn)" is no task: see withdrawnTasks.
 */
function parseTasks(text) {
  return allCards(text).filter((card) => !isWithdrawn(card));
}

/** The cards "### T-nnn (withdrawn)" of a plan text: [{ id, mergedInto, line }]. mergedInto: the tasks that do the work now. */
function withdrawnTasks(text) {
  return allCards(text).filter(isWithdrawn).map((card) => ({ id: card.id, mergedInto: card.mergedInto, line: card.line }));
}

function allCards(text) {
  const cut = split(text);
  const offset = cut.markers > 0 ? cut.markerLine : 0;
  const out = [];
  let current = null;
  let fence = false;
  linesOf(cut.markers > 0 ? cut.tasks : cut.contract).forEach((line, index) => {
    if (FENCE.test(line)) fence = !fence;
    if (fence) return;
    const head = /^###\s+(T-\d{3})(?:\s+(.*))?$/.exec(line);
    const key = current ? /^-\s+([a-z][a-z-]*):\s*(.*)$/.exec(line) : null;
    const short = head ? null : shortTask(line, index + offset);
    if (head) {
      current = newTask(head[1], (head[2] || '').trim(), index + 1 + offset);
      out.push(current);
    } else if (/^#{1,6}\s/.test(line)) {
      current = null;
    } else if (key) {
      readTaskKey(current, key[1], key[2]);
    } else if (short) {
      out.push(short);
    }
  });
  return out;
}

/** The keys a card holds with a wrong value, as short texts. A key that is missing is no problem here: a stub may wait for it. */
function valueProblems(task) {
  const has = (key) => task.keys.includes(key);
  const out = [];
  if (has('size') && !/^(S|M|L)$/.test(task.size || '')) out.push(`size "${task.size || ''}" is not S, M or L`);
  if (has('risk') && !/^(low|high)$/.test(task.risk || '')) out.push(`risk "${task.risk || ''}" is not low or high`);
  if (has('parallel-safe') && task.parallelSafe === null) out.push('parallel-safe is not yes or no');
  if (has('enabling') && !/^T-\d{3}$/.test(task.enabling || '')) out.push('enabling needs one T-nnn');
  return out;
}

/** What a full card misses, as short texts. Empty = a builder can start with this card. */
function cardProblems(task) {
  const out = [];
  if (!task) return ['the task does not exist'];
  if (!/^(M\d{1,2}|finish)$/.test(task.milestone || '')) out.push('no milestone (M<n> or finish)');
  if (task.covers.length === 0 && !task.enabling) out.push('no covers and no enabling: T-nnn');
  for (const id of task.covers) if (id.startsWith('?')) out.push(`covers holds "${id.slice(1)}", which is not an ID`);
  if (task.enabling && !/^T-\d{3}$/.test(task.enabling)) out.push('enabling needs one T-nnn');
  if (task.files.length === 0) out.push('no files');
  if (!task.tests) out.push('no tests (the tests to write first)');
  if (!/^(S|M|L)$/.test(task.size || '')) out.push('size is not S, M or L');
  if (!/^(low|high)$/.test(task.risk || '')) out.push('risk is not low or high');
  if (task.parallelSafe === null) out.push('parallel-safe is not yes or no');
  return out;
}

/**
 * What a card of the tier S file fixes.md misses, as short texts. Empty = the card may start.
 * @remarks The spec gate does not hash fixes.md, so a card there may only fix findings: a full card, milestone finish, covers only FD-nnn, or an enabling card with "finding: FD-nnn".
 */
function fixCardProblems(task) {
  if (!task) return ['the task does not exist'];
  if (task.short) return ['a card of fixes.md is a full card "### T-nnn" with the keys of a plan card'];
  const out = cardProblems(task);
  if (task.milestone !== 'finish') out.push('the milestone of a card of fixes.md is finish');
  const other = task.covers.filter((id) => !/^FD-\d{3}$/.test(id));
  if (other.length > 0) out.push(`a card of fixes.md covers only findings FD-nnn, not ${other.join(', ')}. New behaviour: the user types /forge:change`);
  const named = task.covers.concat(task.finding).filter((id) => /^FD-\d{3}$/.test(id));
  if (named.length === 0) out.push('a card of fixes.md names its finding: "covers: FD-nnn", or "finding: FD-nnn" for an enabling card');
  return [...new Set(out)];
}

/** One task of a plan text by its ID, or null. */
function task(text, id) {
  return parseTasks(text).find((item) => item.id === id) || null;
}

// #endregion

// #region Lint

function readOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'EISDIR') return null;
    throw err;
  }
}

function guarded(name) {
  try {
    return require(name);
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') return null;
    throw err;
  }
}

function needFeature(ctx) {
  if (!ctx || !ctx.feature || !ctx.repo || !ctx.feature.docsAbs) throw fail('ENOFEATURE', 'no forge feature on this branch');
  return ctx.feature;
}

function idsIn(text, pattern) {
  const out = new Set();
  let fence = false;
  for (const line of linesOf(text)) {
    if (/^\s*```/.test(line)) fence = !fence;
    const m = fence ? null : pattern.exec(line);
    if (m) out.add(m[1]);
  }
  return [...out];
}

function flowIds(docsAbs) {
  const dir = path.join(docsAbs, 'ui');
  const out = new Set();
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.md'));
  } catch (err) {
    return [];
  }
  for (const name of names.sort()) {
    for (const id of idsIn(readOrNull(path.join(dir, name)) || '', /^\s*(?:#{1,6} |[-*] |\| ?)(FL-\d{3})(?![\w.-])/)) out.add(id);
  }
  return [...out];
}

function designSections(designText) {
  const designdoc = guarded('./designdoc');
  if (!designdoc || designText === null) return null;
  const parsed = designdoc.parse(designText);
  return { all: parsed.order, live: parsed.order.filter((id) => !parsed.sections[id].na && !parsed.sections[id].inherits) };
}

function world(ctx, tier) {
  const feature = needFeature(ctx);
  const control = feature.control;
  const extra = control.extra || {};
  const docs = specdoc.loadDocs(ctx);
  const designText = readOrNull(path.join(feature.docsAbs, 'design.md'));
  const acs = docs.spec.reqs.filter((req) => !req.withdrawn).flatMap((req) => req.acs.filter((ac) => !ac.withdrawn).map((ac) => ac.id));
  const abuse = docs.spec.abuse.map((row) => row.id).filter((id) => /^AB-\d{3}$/.test(id));
  const signals = designText === null ? [] : idsIn(designText, /^\s*(?:#{1,6} |[-*] |\| ?)(S-\d{3})(?![\w.-])/);
  return {
    tier,
    control,
    extra,
    docs,
    designText,
    acs,
    abuse,
    signals,
    flows: flowIds(feature.docsAbs),
    sections: designSections(designText),
    rules: new Set(docs.domain.rules.map((rule) => rule.id)),
    isNew: control.repoType === 'new',
    laterItem: Boolean(control.program) && typeof extra.roadmapItem === 'string' && extra.roadmapItem !== 'F-00',
    hasUi: control.ui === true,
    kitMode: extra.ui && extra.ui.kitMode,
    ctx,
  };
}

/** The IDs in the documents now that need a coverage row: AC, AB, S and FL. At tier S only AC. A withdrawn ID does not count. */
function provenIds(ctx) {
  const tier = needFeature(ctx).control.tier;
  const w = world(ctx, tier);
  return tier === 'S' ? w.acs : [...w.acs, ...w.abuse, ...w.signals, ...w.flows];
}

/**
 * The size rule P9 on a plan text: null, or the text of the problem. problemOf(id) gives the text why a D-nnn is no recorded answer of the user, or null.
 * @remarks Cards with milestone finish do not count: review and finish add them after the plan approval.
 */
function sizeProblem(text, problemOf) {
  const milestones = parseMilestones(text).length;
  const tasks = parseTasks(text).filter((item) => item.milestone !== 'finish').length;
  if (milestones <= MAX_MILESTONES && tasks <= MAX_TASKS) return null;
  const accepted = parseBudgets(text)['size-accepted'];
  const open = accepted ? problemOf(accepted) : null;
  if (accepted && !open) return null;
  const tail = accepted ? open : 'Split the feature, or ask the user and write "size-accepted: D-nnn" into the budgets block.';
  return `the plan has ${milestones} milestones and ${tasks} tasks (limits: ${MAX_MILESTONES} and ${MAX_TASKS}). ${tail}`;
}

function lintBudget(name, text, limit, add, options) {
  const counted = budget.count(text, options);
  if (counted.prose > limit) add('P2', `${name} has ${counted.prose} prose lines, budget ${limit}. Split the feature or raise the tier. Do not shorten to fit.`);
  for (const table of counted.tables) {
    if (table.rows > budget.TABLE_ROWS) add('P2', `the table at line ${table.line} has ${table.rows} rows, at most ${budget.TABLE_ROWS}`);
  }
}

function lintVerify(text, add) {
  for (const error of parseVerify(text).errors) add('P3', error.line > 0 ? `verify block line ${error.line}: ${error.msg}` : `verify block: ${error.msg}`);
}

const FINDING = /^FD-\d{3,}$/;

/** The IDs of all findings recorded for the feature, whatever their end. */
function findingIds(ctx) {
  const events = require('./store').events(ctx, { type: ['finding.added'] });
  return new Set(events.map((event) => event.data && event.data.id));
}

function lintTaskRefs(w, tasks, milestones, add) {
  const ids = new Set(tasks.map((item) => item.id));
  const order = milestones.map((item) => item.id);
  const known = new Set([...w.acs, ...w.abuse, ...w.signals, ...w.flows]);
  const seen = new Set();
  let recorded = null;
  for (const item of tasks) {
    if (seen.has(item.id)) add('P10', `${item.id} is defined twice`);
    seen.add(item.id);
    const finish = item.milestone === 'finish';
    if (!finish && !order.includes(item.milestone)) add('P10', `${item.id}: milestone "${item.milestone || ''}" is not a milestone of the plan`);
    if (item.covers.length === 0 && !item.enabling) add('P10', `${item.id}: needs "covers: <IDs>" or "enabling: T-nnn"`);
    for (const id of item.covers) {
      if (FINDING.test(id)) {
        recorded = recorded || findingIds(w.ctx);
        if (!recorded.has(id)) add('P10', `${item.id}: covers names ${id}, which is not a recorded finding of this feature. Use an ID that "forgectl review-check list" prints.`);
      } else if (id.startsWith('?') || !known.has(id)) add('P10', `${item.id}: covers names ${id.replace(/^\?/, '')}, which does not exist`);
    }
    if (item.enabling) {
      const target = tasks.find((other) => other.id === item.enabling);
      const gap = target ? order.indexOf(target.milestone) - order.indexOf(item.milestone) : -1;
      if (!ids.has(item.enabling) || item.enabling === item.id) add('P10', `${item.id}: enabling names ${item.enabling}, which is not another task`);
      else if (!finish && gap !== 0 && gap !== 1) add('P10', `${item.id}: ${item.enabling} must be in the same or the next milestone`);
    }
    for (const id of item.design) {
      if (w.sections && !w.sections.all.includes(id)) add('P10', `${item.id}: design names ${id}, which is not a section of design.md`);
    }
    const rows = ruleRowsFault(item);
    if (rows) add('P10', rows);
    for (const id of rows ? [] : item.rules) {
      if (!w.rules.has(id)) add('P10', `${item.id}: rules names ${id}, which is not in the domain file`);
    }
  }
}

/** The fault of a "rules:" line that names rows ("BR-006 (BR-006.1 to BR-006.3)"), with the right form, or null. */
function ruleRowsFault(item) {
  const raw = item.rules.join(', ');
  if (!item.rules.some((part) => /BR-\d{3}/.test(part) && !/^BR-\d{3}$/.test(part))) return null;
  const rules = [...new Set(raw.match(/BR-\d{3}/g))].join(', ');
  const rows = (raw.match(/BR-\d{3}\.\d+(?:\s*(?:\.\.|to|-|–)\s*(?:BR-\d{3}\.)?\d+)?/g) || []).join(', ');
  return `${item.id}: the "rules:" line takes whole rules only. Write "- rules: ${rules}"${rows ? ` and name the rows in the tests line: "- tests: rows ${rows}; ..."` : ''}`;
}

/** P10 when a milestone names rule rows that the verify of an earlier milestone wants: no card from this milestone on has the rule in its "rules:" line. */
function lintRuleRows(w, tasks, cover, milestones, add) {
  const evidence = require('./evidence');
  const { rowsOf } = require('./taskloop');
  const spans = evidence.ruleMilestones(w.ctx, cover.map, tasks);
  const first = milestones[0] && milestones[0].id;
  const before = new Set();
  for (const milestone of milestones) {
    const notes = milestone.rows.map((row) => row.note).concat(tasks.filter((item) => item.milestone === milestone.id).map((item) => item.tests || ''));
    const late = new Map();
    for (const row of notes.flatMap((text) => [...rowsOf(text)])) {
      const rule = row.split('.')[0];
      if (before.has(row) || !w.rules.has(rule)) continue;
      before.add(row);
      const wanted = spans.has(rule) ? spans.get(rule).last : first;
      if (evidence.milestoneNumber(wanted) >= evidence.milestoneNumber(milestone.id)) continue;
      late.set(rule, { wanted, rows: (late.has(rule) ? late.get(rule).rows : []).concat(row) });
    }
    for (const [rule, found] of late) {
      const shown = found.rows.slice(0, 6).join(', ') + (found.rows.length > 6 ? ', ...' : '');
      add('P10', `${milestone.id} names ${shown}, but no card of ${milestone.id} has the rule: the verify of ${found.wanted} will want these tests. Write "- rules: ${rule}" into the card of ${milestone.id} that proves them.`);
    }
  }
}

function lintWithdrawn(text, tasks, add) {
  const live = new Set(tasks.map((item) => item.id));
  for (const item of withdrawnTasks(text)) {
    if (live.has(item.id)) add('P10', `${item.id} is withdrawn and is also a task: give the new task a new ID`);
    if (item.mergedInto.length === 0) add('P10', `${item.id} is withdrawn: write "- merged-into: T-nnn" below it, the task that does its work now`);
    for (const id of item.mergedInto) if (!live.has(id)) add('P10', `${item.id}: merged-into names ${id}, which is not a task of the plan`);
  }
}

/** The words of a card's "tests" line that look like a file path or a glob. */
function pathWords(tests) {
  const words = String(tests || '').split(/[\s,;]+/).map((word) => word.replace(/^[`"'(]+|[`"').:]+$/g, ''));
  return [...new Set(words.filter((word) => word !== '' && !/^[a-z][a-z0-9+.-]*:\/\//i.test(word) && (/[/\\*]/.test(word) || PATH_EXT.test(word))))];
}

function lintTestWords(tasks, add) {
  for (const item of tasks) {
    const found = pathWords(item.tests);
    if (found.length === 0) continue;
    add('P12', `${item.id}: tests names ${found.slice(0, 3).map((word) => `"${word}"`).join(', ')}, which looks like a path. The tests line is free text and gives no test file. List test files under files.`, 'warn');
  }
}

function exactTests(item) {
  return item.files.filter((file) => !/[*?]|\/$/.test(file) && require('./taskloop').globMatch(file, require('./taskloop').TEST_GLOBS));
}

/** A warning when a milestone writes its tests only into files of an earlier milestone: they are frozen when its test author starts. */
function lintTestFiles(tasks, milestones, add) {
  const order = milestones.map((item) => item.id);
  for (const milestone of order.slice(1)) {
    const own = tasks.filter((item) => item.milestone === milestone && item.covers.length > 0 && item.files.length > 0);
    const files = [...new Set(own.flatMap(exactTests))];
    const open = own.some((item) => item.files.some((file) => /[*?]|\/$/.test(file)) || exactTests(item).length === 0);
    const before = new Set(tasks.filter((item) => order.indexOf(item.milestone) !== -1 && order.indexOf(item.milestone) < order.indexOf(milestone)).flatMap(exactTests));
    if (files.length === 0 || open || !files.every((file) => before.has(file))) continue;
    add('P12', `${milestone} has no test file of its own: ${files.slice(0, 3).join(', ')} is in a card of an earlier milestone and is frozen by then. Give a card of ${milestone} a new test file.`, 'warn');
  }
}

function lintTasks(w, text, cover, milestones, budgets, add) {
  const tasks = parseTasks(text);
  const limit = Math.min(budgets['tasks-per-milestone'], MAX_TASKS_PER_MILESTONE);
  for (const milestone of milestones) {
    const own = tasks.filter((item) => item.milestone === milestone.id);
    if (own.length > limit) add('P8', `${milestone.id} has ${own.length} tasks, at most ${limit}`);
    if (own.length === 0) add('P8', `${milestone.id} has no task`);
  }
  const size = sizeProblem(text, (id) => require('./decisions').problem(w.ctx, id));
  if (size) add('P9', size);
  lintTaskRefs(w, tasks, milestones, add);
  lintRuleRows(w, tasks, cover, milestones, add);
  lintWithdrawn(text, tasks, add);
  lintTestWords(tasks, add);
  lintTestFiles(tasks, milestones, add);
  for (const id of Object.keys(cover.map)) {
    const home = cover.map[id].milestone;
    if (!tasks.some((item) => item.milestone === home && item.covers.includes(id))) add('P11', `${id} is in a coverage row of ${home} but in the covers of no task of ${home}`);
  }
  for (const item of tasks) {
    const first = item.milestone === 'M0' || item.milestone === 'M1';
    const problems = first ? cardProblems(item) : valueProblems(item);
    if (problems.length === 0) continue;
    add('P12', first ? `${item.id} (${item.milestone}) must be a full card: ${problems.join('; ')}`
      : `${item.id} (${item.milestone || 'no milestone'}) has a key with a wrong value: ${problems.join('; ')}. Task start refuses it. A card of a later milestone may leave the key out.`);
  }
  if (w.sections) {
    const named = new Set([...tasks.flatMap((item) => item.design), ...noTaskSections(text)]);
    for (const id of w.sections.live) {
      if (!named.has(id)) add('P13', `${id} is in the design of no task. Name it in a task, or write "no task: ${id} (reason)" above the marker.`);
    }
  }
  return tasks;
}

function scopeKeys(ctx, w) {
  const catalogue = guarded('./catalogue');
  let rows = [];
  try {
    rows = catalogue ? catalogue.load(ctx.pluginRoot).m1Scope || [] : [];
  } catch (err) {
    rows = [];
  }
  return rows.filter((row) => row.when !== 'ui' || w.hasUi).map((row) => row.key);
}

function lintM1Scope(ctx, w, text, tasks, add) {
  const rows = parseM1Scope(text);
  if (rows === null) return add('P14', 'a new product needs the table "## M1 scope" (Key | Task or out)');
  for (const key of scopeKeys(ctx, w)) {
    const row = rows.find((item) => item.key === key);
    const target = row && row.task ? tasks.find((item) => item.id === row.task) : null;
    if (!row) add('P14', `the M1 scope table has no row "${key}"`);
    else if (!row.task && !row.out) add('P14', `M1 scope row "${key}" needs T-nnn or "out: <reason>"`);
    else if (row.task && (!target || target.milestone !== 'M1')) add('P14', `M1 scope row "${key}": ${row.task} is not a task of M1`);
  }
  return null;
}

function lintGap(text, milestones, add) {
  const rows = parseGapTable(text);
  const hasM0 = milestones.some((item) => item.id === 'M0');
  if (rows === null || rows.length === 0) return add('P15', 'an existing repo needs the gap table (## Gap table) with one choice per row');
  for (const row of rows) {
    if (row.choice === null) add('P15', `gap row "${row.area}": the choice must be "now (M0)", "touched parts only" or "not verified"`);
  }
  const now = rows.some((row) => row.choice === 'm0');
  if (now && !hasM0) add('P15', 'a gap row has the choice "now (M0)", but the plan has no milestone M0');
  if (!now && hasM0) add('P15', 'the plan has a milestone M0, but no gap row has the choice "now (M0)"');
  return null;
}

function launchers(verify) {
  const out = new Set();
  for (const line of [verify.task, ...verify.milestone, ...verify.final].filter(Boolean)) {
    const parsed = tokenize(line);
    const first = parsed.tokens ? parsed.tokens[0] : '';
    if (/^\.[\\/]/.test(first) || /\.(cmd|bat|sh|ps1)$/i.test(first)) out.add(first.replace(/^\.[\\/]/, '').replace(/\\/g, '/'));
  }
  return [...out];
}

function filesNamed(sectionText) {
  const out = new Set();
  for (const m of String(sectionText || '').matchAll(/`([^`\s]+)`/g)) {
    const name = m[1].replace(/^\.\//, '');
    if (/^[\w.@-]+(\/[\w.@-]+)*$/.test(name) && /(\/|\.(json|ya?ml|toml|xml|props|targets|editorconfig|config|ini|rc|js|cjs|mjs|ts|cmd|sh|ruleset))/.test(name) && !/:\d/.test(name)) out.add(name);
  }
  return [...out];
}

function ciFiles(top) {
  const out = CI_FILES.filter((name) => fs.existsSync(path.join(top, name)));
  try {
    for (const name of fs.readdirSync(path.join(top, '.github', 'workflows')).sort()) {
      if (/\.ya?ml$/.test(name)) out.push('.github/workflows/' + name);
    }
  } catch (err) {
    return out;
  }
  return out;
}

function lintProtected(ctx, w, text, tasks, cover, add) {
  const globs = parseProtected(text);
  let matches = () => false;
  try {
    matches = diff.anyGlob(globs);
  } catch (err) {
    add('P16', `protected files: ${err.message}`);
  }
  const covered = (file) => matches(file) || globs.some((glob) => file.startsWith(glob.replace(/\/?\*\*$/, '').replace(/\/$/, '') + '/'));
  const need = [];
  for (const file of launchers(parseVerify(text).verify)) need.push([file, 'the launcher of the verify commands']);
  for (const file of ciFiles(ctx.repo.top)) need.push([file, 'the CI file']);
  if (w.designText !== null && guarded('./designdoc')) {
    const parsed = require('./designdoc').parse(w.designText);
    for (const [id, what] of [['DS-05', 'a stack file of DS-05'], ['DS-07', 'a config file of DS-07']]) {
      for (const file of filesNamed(parsed.sections[id] ? parsed.sections[id].text : '')) need.push([file, what]);
    }
  }
  if (globs.length === 0) add('P16', 'the plan has no protected files (## Protected files, one glob per list item)');
  for (const [file, what] of need) {
    if (!covered(file)) add('P16', `protected files do not hold ${file} (${what})`);
  }
  if (w.hasUi && w.kitMode === 'new') {
    const first = parseMilestones(text).find((item) => item.rows.some((row) => row.ids.some((id) => id.startsWith('FL-'))));
    if (first && !tasks.some((item) => item.milestone === first.id && item.kit)) add('P16', `a new UI kit needs one task of ${first.id} with "kit: yes"`);
  }
  return cover;
}

function lintSmall(w, text, add) {
  lintBudget('spec.md', text, budget.limitFor('S', 'spec.md'), add, { skipLog: true });
  lintVerify(text, add);
  for (const problem of coverage(text, w.acs, { tier: 'S' }).problems) add(problem.rule, problem.msg);
  const notes = specdoc.sections(text).get('Design notes') || designNotes(text);
  const count = notes.filter((line) => line.trim() !== '' && !/^<!--.*-->$/.test(line.trim())).length;
  if (count > 10) add('P2', `the design notes have ${count} lines, at most 10. More design means tier M.`);
}

function designNotes(text) {
  const out = [];
  let inside = false;
  for (const line of linesOf(specdoc.parseSpec(text).planText || '')) {
    if (/^###\s/.test(line)) inside = /^###\s+Design notes\s*$/.test(line);
    else if (inside) out.push(line);
  }
  return out;
}

function lintFull(ctx, w, text, add) {
  const cut = split(text);
  if (cut.markers !== 1) add('P1', cut.markers === 0 ? `plan.md has no marker line ${MARKER}` : `plan.md has ${cut.markers} marker lines, exactly one is allowed (the first one counts for the hash)`);
  for (const line of cut.near) add('P1', `line ${line} holds the marker with an indent or a trailing space: it does not count. Write it alone, at column 1.`);
  lintBudget('plan.md', text, budget.limitFor('M', 'plan.md'), add, { untilMarker: MARKER });
  lintVerify(text, add);
  const budgets = parseBudgets(text);
  for (const msg of budgets.errors) add('P8', `budgets block: ${msg}`);
  const wanted = [...w.acs, ...w.abuse, ...w.signals, ...w.flows];
  const cover = coverage(text, wanted, { tier: 'M' });
  for (const problem of cover.problems) add(problem.rule, problem.msg);
  const milestones = parseMilestones(text);
  const tasks = lintTasks(w, text, cover, milestones, budgets, add);
  if (w.isNew && !w.laterItem) lintM1Scope(ctx, w, text, tasks, add);
  if (!w.isNew && !w.laterItem) lintGap(text, milestones, add);
  lintProtected(ctx, w, text, tasks, cover, add);
}

/**
 * Lint the plan of the feature: [{ id: 'P1'..'P16', level: 'error'|'warn', msg }]. options.tier: 'S' lints the plan part of spec.md (P2, P3, P4).
 * Throws EPLAN_NOFILE when the document is missing.
 */
function lintPlan(ctx, options) {
  const feature = needFeature(ctx);
  const tier = (options && options.tier) || feature.control.tier;
  const name = tier === 'S' ? 'spec.md' : 'plan.md';
  const text = readOrNull(path.join(feature.docsAbs, name));
  if (text === null) throw fail('EPLAN_NOFILE', `${feature.docsRel}/${name} does not exist. Create it from templates/${tier === 'S' ? 'spec-s.md' : 'plan.md'}.`);
  const problems = [];
  const seen = new Set();
  const add = (id, msg, level) => {
    if (seen.has(id + msg)) return;
    seen.add(id + msg);
    problems.push({ id, level: level || 'error', msg });
  };
  const w = world(ctx, tier);
  if (tier === 'S') lintSmall(w, text, add);
  else lintFull(ctx, w, text, add);
  return problems;
}

// #endregion

// #region Readers

/**
 * The contract of the feature: { source, gate, verify, verifyErrors, verifyBlock, milestones, coverage, protected, budgets, hash }.
 * options.approved: true reads the approved copy, never the working file. Tier S reads spec.md. Throws EPLAN_NOFILE.
 */
function loadContract(ctx, options) {
  const feature = needFeature(ctx);
  const small = feature.control.tier === 'S';
  const source = small ? 'spec.md' : 'plan.md';
  const gate = small ? 'spec' : 'plan';
  const rel = `${feature.docsRel}/${source}`;
  const approved = Boolean(options && options.approved);
  const text = approved ? require('./approved').text(ctx, gate, rel) : readOrNull(path.join(feature.docsAbs, source));
  if (text === null) throw fail('EPLAN_NOFILE', approved ? `no approved copy of ${rel} (gate ${gate})` : `${rel} does not exist`);
  const parsed = parseVerify(text);
  return {
    source,
    gate,
    verify: parsed.verify,
    verifyErrors: parsed.errors,
    verifyBlock: verifyBlock(text),
    milestones: small ? [] : parseMilestones(text),
    coverage: coverage(text, [], { tier: small ? 'S' : 'M', known: [] }).map,
    protected: parseProtected(text),
    budgets: parseBudgets(text),
    hash: small ? hash.docHash(text) : contractHash(text),
  };
}

/** The newest gap table of a plan.md under the docs root at HEAD: { path, rows } or null. */
function lastGapChoices(top, docsRoot) {
  const git = require('./git');
  const root = String(docsRoot || 'docs').replace(/\\/g, '/').replace(/\/$/, '');
  const listed = git.git(top, ['ls-tree', '-r', '--name-only', 'HEAD', '--', root]);
  if (listed.code !== 0) return null;
  let best = null;
  for (const file of listed.stdout.split(/\r?\n/).filter((name) => /\/plan\.md$/.test(name))) {
    const when = Number(git.git(top, ['log', '-1', '--format=%ct', 'HEAD', '--', file]).stdout.trim()) || 0;
    const shown = git.git(top, ['show', `HEAD:${file}`]);
    const rows = shown.code === 0 ? parseGapTable(shown.stdout) : null;
    if (rows && rows.length > 0 && (!best || when > best.when)) best = { when, path: file, rows };
  }
  return best ? { path: best.path, rows: best.rows } : null;
}

function count(ids, prefix) {
  return ids.filter((id) => prefixOf(id) === prefix).length;
}

function quoted(value) {
  return `"${value}"`;
}

/** What weakens the plan: "out:" rows of the M1 scope, gap rows "not verified", manual and nv coverage rows, an accepted size. */
function weakened(text) {
  const out = [];
  for (const row of parseM1Scope(text) || []) if (row.out) out.push(`M1 scope ${row.key}: out (${row.out})`);
  for (const row of parseGapTable(text) || []) if (row.choice === 'nv') out.push(`gap ${row.area}: not verified`);
  const rows = parseMilestones(text).flatMap((item) => item.rows).concat(planPartRows(text));
  for (const row of rows) if (row.level === 'manual' || row.level === 'nv') out.push(`${row.ids.join(', ')}: ${row.level} (${row.note || 'no reason'})`);
  const accepted = parseBudgets(text)['size-accepted'];
  if (accepted) out.push(`plan size accepted (${accepted})`);
  return out;
}

/** The plan as lines for a gate summary (plan.md, or a tier S spec.md with a plan part). At most 6 lines. */
function summaryLines(text) {
  const milestones = parseMilestones(text);
  const tasks = parseTasks(text);
  const rows = milestones.length > 0 ? milestones.flatMap((item) => item.rows) : planPartRows(text);
  const ids = rows.flatMap((row) => row.ids).filter((id) => !id.startsWith('?'));
  const special = (level) => rows.filter((row) => row.level === level).map((row) => `${row.ids.join(', ')}${row.note ? ` (${row.note})` : ''}`).join('; ') || 'none';
  const verify = parseVerify(text).verify;
  const out = [];
  if (milestones.length > 0) {
    const parts = milestones.map((item) => `${item.id} ${item.goal} (${tasks.filter((entry) => entry.milestone === item.id).length})`);
    out.push(`milestones: ${parts.join(', ')}. ${tasks.length} tasks, ${tasks.filter((item) => !item.stub && !item.short).length} full cards`);
  } else {
    out.push(`tasks: ${tasks.length}${tasks.length > 0 ? ` (${tasks.map((item) => item.id).join(', ')})` : ''}`);
  }
  out.push(`coverage: ${count(ids, 'AC')} AC, ${count(ids, 'AB')} AB, ${count(ids, 'FL')} FL, ${count(ids, 'S')} S. manual: ${special('manual')}. nv: ${special('nv')}`);
  out.push(verify.task === null ? 'verify: no forge-verify block'
    : `verify: task ${quoted(verify.task)}, milestone ${verify.milestone.map(quoted).join(' + ') || 'none'}, final ${verify.final.map(quoted).join(' + ') || 'none'}; results ${verify.results.map((item) => item.replace(/\s+(trx|junit)$/, '')).join(', ') || 'none'}`);
  if (milestones.length > 0) {
    const budgets = parseBudgets(text);
    out.push(`protected files: ${parseProtected(text).length} globs.  budgets: ${budgets['tasks-per-milestone']} tasks and ${budgets['lines-per-milestone']} lines per milestone`);
    const gap = parseGapTable(text);
    const label = { m0: 'now (M0)', touched: 'touched parts only', nv: 'not verified' };
    if (gap && gap.length > 0) out.push(`gap table: ${gap.map((row) => `${row.area} -> ${label[row.choice] || '?'}`).join('; ')}`);
  }
  return out;
}

// #endregion

module.exports = {
  MARKER, FIXES, LEVELS, split, contractHash, tokenize, commandProblem, verifyBlock, parseVerify, parseMilestones, coverage, parseProtected, parseBudgets,
  parseGapTable, parseM1Scope, noTaskSections, parseTasks, withdrawnTasks, cardProblems, fixCardProblems, task, sizeProblem, provenIds, lintPlan, loadContract, lastGapChoices, weakened, summaryLines,
};
