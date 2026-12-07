'use strict';
const fs = require('node:fs');
const path = require('node:path');
const hash = require('./hash');
const jsonfile = require('./jsonfile');

const MAX_LIST = 30;
const MAX_TEXT = 300;
const MAX_ARGS_BYTES = 8192;
const MAX_TOPICS = 6;
const MAX_DECISIONS = 3;
const MAX_OPTIONS = 3;
const MAX_FANOUT = 12;
const MAX_ACTORS = 4;
const MAX_GROUPS = 8;
const MAX_ROUNDS = 5;
const LENSES = ['correctness', 'security', 'tests', 'design', 'maintainability'];
const PREP_GATES = /^(spec|design|m[1-9]\d*)$/;
const DEFAULT_ACTORS = ['user', 'careless-user', 'insider', 'competitor'];
const ACTOR_GOALS = {
  user: 'Reach data or actions of another user with a normal account',
  'careless-user': 'Break the state with double clicks, repeats, wrong order and wrong input',
  insider: 'Use a staff account for more than its role allows',
  competitor: 'Read prices, lists and limits in bulk without an account',
};

const TEXT = 'text';
const IDS = 'ids';

const SHAPES = {
  prep: {
    gate: 'string',
    inputs: 'map',
    notes: [{ id: 'string', summary: TEXT, refs: IDS }],
  },
  'design-options': {
    decisions: [{
      id: 'string',
      options: [{ name: TEXT, summary: TEXT, cost: TEXT, risks: IDS, violates: IDS }],
      recommend: TEXT,
      why: TEXT,
    }],
  },
  review: {
    round: 'int',
    findings: [{
      lens: 'string', severity: ['blocker', 'major', 'minor'], file: 'string', line: 'int', ids: IDS,
      claim: TEXT, evidence: TEXT, verdict: ['confirmed', 'refuted', 'unverified'], note: TEXT,
    }],
    counts: 'map',
  },
  attack: {
    mode: ['spec', 'design', 'final'],
    findings: [{
      actor: 'string', ab: 'string', title: TEXT, steps: IDS, test: 'string?',
      severity: ['blocker', 'major', 'minor'], verdict: ['confirmed', 'refuted', 'unverified'],
    }],
  },
  'final-verify': {
    head: 'string',
    acs: [{ id: 'string', verdict: ['proven', 'weak', 'missing'], note: TEXT, ref: 'string?' }],
    walk: [{ step: TEXT, result: ['ok', 'failed', 'skipped'], note: TEXT }],
  },
};

const WORKFLOWS = {
  prep: { modes: [], shape: SHAPES.prep },
  'design-options': { modes: [], shape: SHAPES['design-options'] },
  review: { modes: [], shape: SHAPES.review },
  attack: { modes: ['spec', 'design', 'final'], shape: SHAPES.attack },
  'final-verify': { modes: [], shape: SHAPES['final-verify'] },
};

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function precondition(message) {
  return fail('EDEEP_PRECONDITION', message);
}

function known(name) {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(WORKFLOWS, name);
}

function needWorkflow(name) {
  if (!known(name)) throw fail('EDEEP_UNKNOWN', `unknown workflow ${name}. Known: ${Object.keys(WORKFLOWS).join(' ')}`);
  return WORKFLOWS[name];
}

function needFeature(ctx) {
  if (!ctx || !ctx.feature) throw fail('ENOFEATURE', 'this branch has no forge feature');
  return ctx.feature;
}

function optional(name) {
  try {
    return require(name);
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND') return null;
    throw err;
  }
}

function uniq(list) {
  return Array.from(new Set(list));
}

function slash(p) {
  return String(p).split(path.sep).join('/');
}

// #region Document inputs

function docText(ctx, name) {
  const feature = needFeature(ctx);
  if (!feature.docsAbs) return '';
  try {
    return hash.normalize(fs.readFileSync(path.join(feature.docsAbs, name)));
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return '';
    throw err;
  }
}

function idsIn(text, pattern) {
  return uniq(text.match(pattern) || []).sort();
}

function gateRecord(ctx, gate) {
  const gates = needFeature(ctx).control.gates || {};
  return gates[gate] || null;
}

function gateHashes(ctx, gate) {
  const record = gateRecord(ctx, gate);
  if (!record) return null;
  const from = record.proposed || record.approved;
  return from ? from.hashes || {} : null;
}

function changedFiles(ctx, range) {
  const git = require('./git');
  const result = git.git(ctx.repo.top, ['diff', '--name-only', '-z', range]);
  if (result.code !== 0) throw precondition(`the range ${range} cannot be read`);
  const docs = needFeature(ctx).docsRel;
  return result.stdout.split('\0').filter(Boolean).filter((file) => !docs || !(file === docs || file.startsWith(docs + '/')));
}

function headOf(ctx) {
  const head = require('./live').head(ctx.repo);
  if (!head) throw precondition('the checkout has no commit');
  return head;
}

// #endregion

// #region Args per workflow

function baseArgs(ctx) {
  const feature = needFeature(ctx);
  return { feature: feature.name, top: slash(ctx.repo.top), docsRel: feature.docsRel };
}

function specTopics(ctx) {
  const rules = idsIn(docText(ctx, 'spec.md'), /\bR-\d{3}\b/g);
  const topics = [{ id: 'conventions', question: 'Which naming, layout, test and error conventions does this repository follow?', paths: ['.'] }];
  const room = MAX_TOPICS - 2;
  const size = Math.max(1, Math.ceil(rules.length / room));
  for (let i = 0; i < rules.length; i += size) {
    const part = rules.slice(i, i + size);
    topics.push({ id: 'paths-' + part[0], question: `Which code paths and tests does a change for ${part.join(' ')} touch?`, paths: ['.'] });
  }
  topics.push({ id: 'external', question: 'Which external systems does this area call, and where is each call made?', paths: ['.'] });
  return topics;
}

function designTopics() {
  return [
    { id: 'file-map', question: 'Which folders and files hold each component that the design names?', paths: ['.'] },
    { id: 'test-projects', question: 'Which test projects exist, what does each cover, and which command runs each?', paths: ['.'] },
  ];
}

function milestoneTopics(ctx, gate) {
  const next = 'M' + (Number(gate.slice(1)) + 1);
  const tasks = require('./plandoc').parseTasks(docText(ctx, 'plan.md')).filter((task) => task.milestone === next && task.id);
  return tasks.slice(0, MAX_TOPICS).map((task) => ({
    id: task.id,
    question: `Reading notes for ${task.id} of ${next}: what must a builder know about these files before the change?`,
    paths: (Array.isArray(task.files) ? task.files : []).slice(0, 8),
  }));
}

function prepArgs(ctx, opts) {
  const gate = opts.gate;
  if (typeof gate !== 'string' || !PREP_GATES.test(gate)) throw precondition('prep runs only behind the gates spec, design and mN: give --gate <gate>');
  const inputs = gateHashes(ctx, gate);
  if (!inputs) throw precondition(`the gate ${gate} is not proposed: run forgectl propose ${gate} first`);
  let topics;
  if (gate === 'spec') topics = specTopics(ctx);
  else if (gate === 'design') topics = designTopics();
  else topics = milestoneTopics(ctx, gate);
  if (topics.length === 0) throw precondition(`no prep topic behind the gate ${gate}: the next milestone has no task`);
  return Object.assign(baseArgs(ctx), { gate, inputs, topics: topics.slice(0, MAX_TOPICS) });
}

function optionNames(cell) {
  const text = String(cell || '').trim();
  if (text === '') return [];
  let parts = text.split(/\s*(?:;|\s\/\s|<br\s*\/?>)\s*/i);
  if (parts.length < 2) parts = text.split(/\s*,\s*/);
  return parts.map((part) => part.replace(/^[(]?[a-z0-9][).]\s+/i, '').trim()).filter(Boolean).map((part) => part.slice(0, 60));
}

function designArgs(ctx) {
  const text = docText(ctx, 'design.md');
  const rows = require('./designdoc').costly(text).filter((row) => row.d);
  const decisions = [];
  for (const row of rows) {
    const options = optionNames(row.options).slice(0, MAX_OPTIONS);
    if (options.length < 2) continue;
    const constraints = idsIn([row.decision, row.options, row.why].join(' '), /\b(?:R|BR|NFR|AC)-\d{3}(?:\.\d+)?\b/g).slice(0, 12);
    decisions.push({ id: row.d, question: `Which option is best for decision ${row.d}?`, options, constraints });
  }
  if (decisions.length === 0) throw precondition('design.md has no costly decision with two or more options (section "Costly decisions")');
  return Object.assign(baseArgs(ctx), { decisions: decisions.slice(0, MAX_DECISIONS) });
}

function chunksOf(files, max) {
  const groups = new Map();
  for (const file of files) {
    const cut = file.indexOf('/');
    const key = cut === -1 ? '.' : file.slice(0, cut + 1);
    groups.set(key, (groups.get(key) || 0) + 1);
  }
  const keys = Array.from(groups.keys()).sort((a, b) => groups.get(b) - groups.get(a) || (a < b ? -1 : 1));
  if (keys.length <= max) return keys.map((key, i) => ({ id: 'c' + (i + 1), paths: [key] }));
  const head = keys.slice(0, max - 1).map((key, i) => ({ id: 'c' + (i + 1), paths: [key] }));
  const rest = keys.slice(max - 1);
  head.push({ id: 'c' + max, paths: rest.length > 20 ? ['.'] : rest });
  return head;
}

function openFindings(ctx) {
  const findings = optional('./findings');
  if (!findings) return [];
  return findings.open(ctx).slice(0, MAX_LIST).map((item) => ({
    id: String(item.id), text: String(item.title || item.claim || '').slice(0, 120), file: item.file || null, line: Number.isInteger(item.line) ? item.line : null,
  }));
}

function roundOf(opts) {
  const round = opts.round === undefined ? 1 : Number(opts.round);
  if (!Number.isInteger(round) || round < 1) throw precondition('--round takes a whole number from 1');
  if (round > MAX_ROUNDS) throw precondition(`the review has at most ${MAX_ROUNDS} rounds`);
  return round;
}

function reviewArgs(ctx, opts) {
  const control = needFeature(ctx).control;
  const base = control.base && control.base.sha;
  if (!base) throw precondition('the feature has no base commit');
  const head = headOf(ctx);
  const range = `${base}..${head}`;
  const files = changedFiles(ctx, range);
  if (files.length === 0) throw precondition(`no code change in ${base.slice(0, 7)}..${head.slice(0, 7)}: nothing to review`);
  const ui = control.ui === true;
  const lenses = ui ? LENSES.concat('ui') : LENSES.slice();
  const chunks = chunksOf(files, Math.max(1, Math.floor(MAX_FANOUT / lenses.length)));
  return Object.assign(baseArgs(ctx), { range, round: roundOf(opts), lenses, chunks, open: openFindings(ctx), ui });
}

function actorNames(ctx) {
  try {
    const data = jsonfile.readJson(path.join(ctx.pluginRoot, 'rules', 'abuse.json'));
    if (data && Array.isArray(data.actors) && data.actors.length > 0) return data.actors.filter((name) => typeof name === 'string');
  } catch (err) {
    return DEFAULT_ACTORS;
  }
  return DEFAULT_ACTORS;
}

function attackArgs(ctx, opts) {
  const mode = opts.mode;
  if (!WORKFLOWS.attack.modes.includes(mode)) throw precondition('attack needs --mode spec, --mode design or --mode final');
  const actors = actorNames(ctx).slice(0, MAX_ACTORS).map((name, i) => ({
    id: 'a' + (i + 1), name, goal: ACTOR_GOALS[name] || 'Misuse the feature in the way this actor would',
  }));
  const abuse = idsIn(docText(ctx, 'spec.md'), /\bAB-\d{3}\b/g).slice(0, 40);
  const final = mode === 'final';
  return Object.assign(baseArgs(ctx), {
    mode, actors, abuse,
    baseUrl: final ? opts.baseUrl || null : null,
    attackDir: final ? opts.attackDir || 'tests/attack' : null,
  });
}

function groupsOf(acs) {
  const byRule = new Map();
  for (const ac of acs) {
    const key = 'R-' + ac.slice(3, 6);
    if (!byRule.has(key)) byRule.set(key, []);
    byRule.get(key).push(ac);
  }
  const keys = Array.from(byRule.keys());
  const size = Math.max(1, Math.ceil(keys.length / MAX_GROUPS));
  const out = [];
  for (let i = 0; i < keys.length; i += size) {
    const part = keys.slice(i, i + size);
    out.push({ id: 'g' + (out.length + 1), acs: part.flatMap((key) => byRule.get(key)), tests: [], paths: [] });
  }
  return out;
}

function finalArgs(ctx) {
  const acs = idsIn(docText(ctx, 'spec.md'), /\bAC-\d{3}\.\d+\b/g);
  if (acs.length === 0) throw precondition('spec.md names no acceptance criterion (AC-nnn.n)');
  const feature = needFeature(ctx);
  return Object.assign(baseArgs(ctx), { head: headOf(ctx), groups: groupsOf(acs), guide: feature.docsRel + '/test-guide.md' });
}

const BUILDERS = { prep: prepArgs, 'design-options': designArgs, review: reviewArgs, attack: attackArgs, 'final-verify': finalArgs };

/**
 * The args of one workflow call: a plain JSON object with ids and paths, never document text.
 * opts: { gate, mode, round, baseUrl, attackDir }. Throws EDEEP_UNKNOWN and EDEEP_PRECONDITION.
 */
function buildArgs(ctx, name, opts) {
  needWorkflow(name);
  needFeature(ctx);
  const args = JSON.parse(JSON.stringify(BUILDERS[name](ctx, opts || {})));
  if (Buffer.byteLength(JSON.stringify(args), 'utf8') > MAX_ARGS_BYTES) throw precondition(`the args of ${name} are over 8 KB: split the run`);
  return args;
}

/** 'sha256:<hex>' of the args with sorted keys. */
function argsHash(args) {
  const sorted = (value) => {
    if (Array.isArray(value)) return value.map(sorted);
    if (!value || typeof value !== 'object') return value;
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sorted(value[key]);
    return out;
  };
  return hash.docHash(JSON.stringify(sorted(args)));
}

// #endregion

// #region Result check

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function checkText(value, where, errors) {
  if (typeof value !== 'string') errors.push(`${where}: text expected`);
  else if (value.length > MAX_TEXT) errors.push(`${where}: text is longer than ${MAX_TEXT} characters`);
}

function checkList(value, where, errors) {
  if (!Array.isArray(value)) {
    errors.push(`${where}: list expected`);
    return false;
  }
  if (value.length > MAX_LIST) {
    errors.push(`${where}: list has more than ${MAX_LIST} items`);
    return false;
  }
  return true;
}

function checkValue(value, rule, where, errors) {
  if (Array.isArray(rule) && isObject(rule[0])) {
    if (!checkList(value, where, errors)) return;
    value.forEach((item, i) => {
      if (isObject(item) && typeof item.error === 'string' && Object.keys(item).length === 1) return;
      checkObject(item, rule[0], `${where}[${i}]`, errors);
    });
    return;
  }
  if (Array.isArray(rule)) {
    if (!rule.includes(value)) errors.push(`${where}: one of ${rule.join(', ')} expected`);
    return;
  }
  if (rule === 'string?' && (value === null || value === undefined)) return;
  if (rule === 'string' || rule === 'string?') {
    if (typeof value !== 'string' || value === '') errors.push(`${where}: text expected`);
    else if (value.length > MAX_TEXT) errors.push(`${where}: text is longer than ${MAX_TEXT} characters`);
  } else if (rule === TEXT) checkText(value, where, errors);
  else if (rule === 'int') {
    if (!Number.isInteger(value) || value < 0) errors.push(`${where}: whole number expected`);
  } else if (rule === 'map') {
    if (!isObject(value)) errors.push(`${where}: object expected`);
  } else if (rule === IDS) {
    if (checkList(value, where, errors)) value.forEach((item, i) => checkText(item, `${where}[${i}]`, errors));
  }
}

function checkObject(value, shape, where, errors) {
  if (!isObject(value)) {
    errors.push(`${where}: object expected`);
    return;
  }
  for (const key of Object.keys(shape)) {
    const rule = shape[key];
    const at = where === '' ? key : `${where}.${key}`;
    if (value[key] === undefined && rule !== 'string?') errors.push(`${at}: missing`);
    else checkValue(value[key], rule, at, errors);
  }
}

/** Check a workflow result against the shape of that workflow: { ok, errors: [string] }. */
function checkResult(name, json) {
  const errors = [];
  checkObject(json, needWorkflow(name).shape, '', errors);
  if (isObject(json) && json.incomplete !== undefined && typeof json.incomplete !== 'boolean') errors.push('incomplete: true or false expected');
  return { ok: errors.length === 0, errors };
}

function tally(list, key, names) {
  const out = {};
  for (const name of names) out[name] = 0;
  for (const item of list) {
    if (item && Object.prototype.hasOwnProperty.call(out, item[key])) out[item[key]] += 1;
  }
  return out;
}

/** The counts of a checked result, for the event and the printed line. */
function countsOf(name, json) {
  needWorkflow(name);
  if (name === 'prep') return { notes: json.notes.length };
  if (name === 'design-options') return { decisions: json.decisions.length, options: json.decisions.reduce((n, d) => n + (Array.isArray(d.options) ? d.options.length : 0), 0) };
  if (name === 'final-verify') {
    return Object.assign(tally(json.acs, 'verdict', ['proven', 'weak', 'missing']), { walkFailed: json.walk.filter((step) => step && step.result === 'failed').length });
  }
  return tally(json.findings, 'verdict', ['confirmed', 'refuted', 'unverified']);
}

/** True when the run lost an agent: the flag of the script, or an { error } item in a list. */
function isIncomplete(json) {
  if (json.incomplete === true) return true;
  return Object.values(json).some((value) => Array.isArray(value) && value.some((item) => isObject(item) && typeof item.error === 'string'));
}

// #endregion

// #region Store

function nextFile(dir, name) {
  let n = 1;
  while (fs.existsSync(path.join(dir, `${name}-${n}.json`))) n += 1;
  return path.join(dir, `${name}-${n}.json`);
}

/**
 * Store a checked result under the control folder of the feature and return its path.
 * @remarks prep goes to prep/<gate>.json and replaces the older notes of that gate. Throws EDEEP_SHAPE for a result that does not match.
 */
function storeResult(ctx, name, json) {
  const feature = needFeature(ctx);
  const checked = checkResult(name, json);
  if (!checked.ok) throw fail('EDEEP_SHAPE', `the result of ${name} does not match its shape: ${checked.errors[0]}`);
  if (name === 'prep') {
    if (!PREP_GATES.test(json.gate)) throw fail('EDEEP_SHAPE', `the result of prep does not match its shape: gate: ${json.gate} has no prep`);
    const file = path.join(feature.dir, 'prep', json.gate + '.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    jsonfile.writeJsonAtomic(file, { v: 1, gate: json.gate, inputs: json.inputs, notes: json.notes, incomplete: isIncomplete(json) });
    return file;
  }
  const dir = path.join(feature.dir, 'deep');
  fs.mkdirSync(dir, { recursive: true });
  const file = nextFile(dir, name);
  jsonfile.writeJsonAtomic(file, json);
  return file;
}

/** Path of a stored file relative to the control folder of the feature, with forward slashes. */
function fileRel(ctx, file) {
  return slash(path.relative(needFeature(ctx).dir, file));
}

function readPrep(ctx, gate) {
  try {
    const record = jsonfile.readJson(path.join(ctx.feature.dir, 'prep', gate + '.json'));
    return isObject(record) && isObject(record.inputs) ? record : null;
  } catch (err) {
    return null;
  }
}

/** 'none', 'fresh' or 'stale': the input hashes of the stored prep notes against the hashes of the gate record. */
function prepState(ctx, gate) {
  if (!ctx || !ctx.feature || typeof gate !== 'string' || !PREP_GATES.test(gate)) return 'none';
  const record = readPrep(ctx, gate);
  if (!record) return 'none';
  const gateRec = gateRecord(ctx, gate);
  const wanted = gateRec && (gateRec.approved || gateRec.proposed) ? (gateRec.approved || gateRec.proposed).hashes || {} : null;
  const keys = Object.keys(record.inputs);
  if (keys.length === 0) return 'stale';
  const live = require('./live');
  for (const key of keys) {
    const now = wanted && wanted[key] !== undefined ? wanted[key] : live.hashKey(ctx.repo.top, key);
    if (now !== record.inputs[key]) return 'stale';
  }
  if (wanted && Object.keys(wanted).some((key) => record.inputs[key] === undefined)) return 'stale';
  return 'fresh';
}

/** Write the args of a start to deep/<name>.args.json in the control folder of the feature and return the path. */
function writeArgs(ctx, name, args) {
  needWorkflow(name);
  const file = path.join(needFeature(ctx).dir, 'deep', name + '.args.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  jsonfile.writeJsonAtomic(file, args);
  return file;
}

/** Copy the script of a workflow into the control folder of the feature and return the new path. */
function copyScript(ctx, name) {
  needWorkflow(name);
  const from = scriptPath(ctx, name);
  const to = path.join(needFeature(ctx).dir, 'wf', name + '.js');
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  return to;
}

function scriptPath(ctx, name) {
  return path.join(ctx.pluginRoot, 'workflows', name + '.js');
}

// #endregion

module.exports = {
  WORKFLOWS, LENSES, MAX_LIST, MAX_TEXT, MAX_ARGS_BYTES, MAX_ROUNDS,
  known, buildArgs, argsHash, checkResult, countsOf, isIncomplete, storeResult, fileRel, prepState, writeArgs, copyScript, scriptPath, chunksOf, optionNames,
};
