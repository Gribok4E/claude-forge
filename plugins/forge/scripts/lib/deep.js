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
const MAX_UI_JOBS = 29;
const MAX_WALKS = 4;
const MAX_GROUP_TESTS = 12;
const MAX_GROUP_PATHS = 12;
const MAX_TEST_NAME = 120;
const RTL_LANGUAGES = ['ar', 'he', 'iw', 'fa', 'ur', 'ps', 'sd', 'ug', 'yi', 'dv', 'ckb'];
const RTL_WORDS = /\b(right-to-left|rtl|arabic|hebrew|persian|farsi|urdu|pashto)\b/i;
const MAX_BRIEF_PATH = 290;
const NONSCREEN_KINDS = ['email', 'print', 'export', 'system'];
const RESERVED_CLUSTERS = ['nonscreen', 'kit-add'];
const CLUSTER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/;
const SEVERITIES = ['blocker', 'major', 'minor'];
const VERDICTS = ['confirmed', 'refuted', 'unverified'];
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

const UI_ANSWER = { $error: ['id'], id: 'string', status: ['DONE', 'NEEDS_KIT_CHANGE', 'NOT_DONE'], files: IDS, requests: 'int', note: TEXT };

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
      lens: 'string', severity: SEVERITIES, file: 'string', line: 'int', ids: IDS,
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
  'ui-screens': {
    round: 'int',
    clusters: [UI_ANSWER],
    nonscreen: { $maybe: UI_ANSWER },
    kitAdd: { $maybe: UI_ANSWER },
    counts: 'map',
  },
  'ui-review': {
    round: 'int',
    agents: [{ $error: ['id', 'mode'], id: 'string', mode: 'string', rows: 'int', file: TEXT }],
    findings: [{
      n: 'int', packet: 'string', mode: 'string', severity: SEVERITIES, cell: TEXT, anchor: TEXT, rule: TEXT, claim: TEXT,
      seen: 'int', verdict: VERDICTS, note: TEXT,
    }],
    trace: [{ $error: ['source'], source: 'string', severity: SEVERITIES, ids: IDS, claim: TEXT }],
    counts: 'map',
  },
};

const WORKFLOWS = {
  prep: { modes: [], shape: SHAPES.prep },
  'design-options': { modes: [], shape: SHAPES['design-options'] },
  review: { modes: [], shape: SHAPES.review },
  attack: { modes: ['spec', 'design', 'final'], shape: SHAPES.attack },
  'final-verify': { modes: [], shape: SHAPES['final-verify'] },
  'ui-screens': { modes: [], shape: SHAPES['ui-screens'] },
  'ui-review': { modes: [], shape: SHAPES['ui-review'] },
};

const TOOL_NAMES = { review: 'deep-review', attack: 'deep-attack' };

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

/**
 * The name of the script file and of the Workflow tool entry of a workflow.
 * @remarks It is never the name of a skill: Claude Code keeps one entry per name, so `forge:review` must stay the skill.
 */
function toolName(name) {
  needWorkflow(name);
  return TOOL_NAMES[name] || name;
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

/** The open branch review round of area 07 (the data of its review.started event), or null. */
function openRound(ctx) {
  const pack = optional('./reviewpack');
  const started = pack && typeof pack.current === 'function' ? pack.current(ctx) : null;
  const data = started && isObject(started.data) ? started.data : null;
  return data && (data.scope === undefined || data.scope === 'branch') ? data : null;
}

function reviewRange(ctx, open) {
  const given = open && isObject(open.range) ? open.range : null;
  if (given && typeof given.from === 'string' && given.from !== '' && typeof given.to === 'string' && given.to !== '') {
    return { range: `${given.from}..${given.to}`, from: given.from, to: given.to };
  }
  const control = needFeature(ctx).control;
  const base = control.base && control.base.sha;
  if (!base) throw precondition('the feature has no base commit');
  const head = headOf(ctx);
  return { range: `${base}..${head}`, from: base, to: head };
}

function reviewArgs(ctx, opts) {
  const control = needFeature(ctx).control;
  const open = openRound(ctx);
  const span = reviewRange(ctx, open);
  const files = changedFiles(ctx, span.range);
  if (files.length === 0) throw precondition(`no code change in ${span.from.slice(0, 7)}..${span.to.slice(0, 7)}: nothing to review`);
  const round = opts.round === undefined && open && Number.isInteger(open.round) ? roundOf({ round: open.round }) : roundOf(opts);
  const ui = control.ui === true;
  const lenses = ui ? LENSES.concat('ui') : LENSES.slice();
  const chunks = chunksOf(files, Math.max(1, Math.floor(MAX_FANOUT / lenses.length)));
  return Object.assign(baseArgs(ctx), { range: span.range, round, lenses, chunks, open: openFindings(ctx), ui });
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
    attackDir: final ? opts.attackDir || attackFolder(ctx) || 'tests/attack' : null,
  });
}

function attackFolder(ctx) {
  const attack = optional('./attack');
  return attack && typeof attack.attackFolder === 'function' ? attack.attackFolder(ctx) : null;
}

function rulesOfSpec(text) {
  const out = new Map();
  const specdoc = optional('./specdoc');
  if (!specdoc || typeof specdoc.parseSpec !== 'function') return out;
  for (const req of specdoc.parseSpec(text).reqs || []) {
    for (const ac of req.acs || []) out.set(ac.id, req.id);
  }
  return out;
}

/** AC -> names of its tests in the newest milestone or final record of this code tree. Empty with no approved plan. */
function testsOfAcs(ctx) {
  const out = new Map();
  const evidence = optional('./evidence');
  if (!evidence || typeof evidence.acStatus !== 'function') return out;
  let rows = [];
  try {
    rows = evidence.acStatus(ctx, { upTo: 'all' });
  } catch (err) {
    if (!err || err.code !== 'ENOPLAN') throw err;
  }
  for (const row of rows) out.set(row.ac, (row.tests || []).map((item) => String(item.test).slice(0, MAX_TEST_NAME)));
  return out;
}

function pathsOfAcs(ctx) {
  const out = new Map();
  const plandoc = optional('./plandoc');
  if (!plandoc || typeof plandoc.parseTasks !== 'function') return out;
  for (const task of plandoc.parseTasks(docText(ctx, 'plan.md'))) {
    for (const ac of task.covers || []) out.set(ac, (out.get(ac) || []).concat(task.files || []));
  }
  return out;
}

function groupsOf(acs, facts) {
  const known = facts || {};
  const ruleOf = known.rules || new Map();
  const listOf = (map, ids, max) => (map ? uniq(ids.flatMap((ac) => map.get(ac) || [])).slice(0, max) : []);
  const byRule = new Map();
  for (const ac of acs) {
    const key = ruleOf.get(ac) || 'R-' + ac.slice(3, 6);
    if (!byRule.has(key)) byRule.set(key, []);
    byRule.get(key).push(ac);
  }
  const keys = Array.from(byRule.keys());
  const size = Math.max(1, Math.ceil(keys.length / MAX_GROUPS));
  const out = [];
  for (let i = 0; i < keys.length; i += size) {
    const ids = keys.slice(i, i + size).flatMap((key) => byRule.get(key));
    out.push({ id: 'g' + (out.length + 1), acs: ids, tests: listOf(known.tests, ids, MAX_GROUP_TESTS), paths: listOf(known.paths, ids, MAX_GROUP_PATHS) });
  }
  return out;
}

function finalArgs(ctx) {
  const spec = docText(ctx, 'spec.md');
  const acs = idsIn(spec, /\bAC-\d{3}\.\d+\b/g);
  if (acs.length === 0) throw precondition('spec.md names no acceptance criterion (AC-nnn.n)');
  const feature = needFeature(ctx);
  const facts = { rules: rulesOfSpec(spec), tests: testsOfAcs(ctx), paths: pathsOfAcs(ctx) };
  const build = () => Object.assign(baseArgs(ctx), { head: headOf(ctx), groups: groupsOf(acs, facts), guide: feature.docsRel + '/test-guide.md' });
  let args = build();
  for (const key of ['tests', 'paths']) {
    if (Buffer.byteLength(JSON.stringify(args), 'utf8') <= MAX_ARGS_BYTES) break;
    facts[key] = null;
    args = build();
  }
  return args;
}

// #endregion

// #region Args of the UI workflows

function uiRecord(ctx) {
  const extra = needFeature(ctx).control.extra;
  return isObject(extra) && isObject(extra.ui) ? extra.ui : {};
}

function uiRound(ctx, opts) {
  if (opts.round !== undefined) {
    const given = Number(opts.round);
    if (!Number.isInteger(given) || given < 1) throw precondition('--round takes a whole number from 1');
    return given;
  }
  const stored = uiRecord(ctx).round;
  return Number.isInteger(stored) && stored > 0 ? stored : 1;
}

function uiMap(ctx) {
  const feature = needFeature(ctx);
  let map = null;
  try {
    map = jsonfile.readJson(path.join(feature.docsAbs, 'ui', 'map.json'));
  } catch (err) {
    map = null;
  }
  if (!isObject(map) || !Array.isArray(map.screens)) throw precondition(`no readable UI map (${feature.docsRel}/ui/map.json): run the steps of forgectl guide ui-flows first`);
  return map;
}

/** Write one brief the way `forgectl brief` does and return its path with forward slashes. */
function writeBrief(ctx, role, mode, part) {
  const brief = optional('../commands/brief');
  if (!brief || typeof brief.compose !== 'function' || typeof brief.writeBrief !== 'function') throw precondition('the brief command is not in this plugin copy');
  let made;
  try {
    made = brief.compose(ctx, { role, task: null, gate: null, range: null, part: part || null, mode: mode || null, round: null, lens: null, refute: null, inline: false });
  } catch (err) {
    if (err && Number.isInteger(err.exit)) throw precondition(`the brief of ${role}${mode ? ' in mode ' + mode : ''} cannot be written: ${err.message}`);
    throw err;
  }
  const written = brief.writeBrief(path.join(needFeature(ctx).dir, 'briefs'), made);
  ctx.append('brief.written', { id: written.id, role: made.role, agent: made.agent, lines: made.lineCount, hash: hash.docHash(written.text), base: made.base });
  const file = slash(written.file);
  if (file.length > MAX_BRIEF_PATH) throw precondition(`the brief path is longer than ${MAX_BRIEF_PATH} characters: ${file}`);
  return file;
}

function clustersOf(map) {
  const names = uniq(map.screens.filter((screen) => isObject(screen) && typeof screen.cluster === 'string').map((screen) => screen.cluster.trim()).filter(Boolean));
  const bad = names.find((name) => !CLUSTER_NAME.test(name) || RESERVED_CLUSTERS.includes(name));
  if (bad !== undefined) throw precondition(`the cluster name "${bad.slice(0, 60)}" of map.json cannot be used: letters, digits, ".", "_" and "-" only, and not ${RESERVED_CLUSTERS.join(' or ')}`);
  if (names.length > MAX_LIST) throw precondition(`map.json has ${names.length} clusters: the limit of one run is ${MAX_LIST}`);
  return names;
}

function withParallel(ctx, args) {
  const max = ctx.config ? ctx.config.maxParallel : null;
  if (Number.isInteger(max) && max > 0) args.maxParallel = max;
  return args;
}

function uiScreensArgs(ctx, opts) {
  const map = uiMap(ctx);
  const round = uiRound(ctx, opts);
  const names = clustersOf(map);
  const clusters = names.length === 0
    ? [{ id: 'all', brief: writeBrief(ctx, 'designer', 'screens', null) }]
    : names.map((name) => ({ id: name, brief: writeBrief(ctx, 'designer', 'screens', name) }));
  const other = map.screens.some((screen) => isObject(screen) && NONSCREEN_KINDS.includes(screen.kind));
  return withParallel(ctx, Object.assign(baseArgs(ctx), {
    round, clusters,
    nonscreen: other ? { brief: writeBrief(ctx, 'designer', 'nonscreen', null) } : null,
    kitAdd: { brief: writeBrief(ctx, 'designer', 'kit-add', null) },
  }));
}

function rtlTag(word) {
  const m = /^([A-Za-z]{2,3})(?:[-_][A-Za-z0-9]{2,8})*$/.exec(word);
  return Boolean(m) && RTL_LANGUAGES.includes(m[1].toLowerCase());
}

/** True when the UI brief (section "Languages") or the locales of map.json name a right-to-left language. */
function rtlNamed(ctx, map) {
  if ((Array.isArray(map.locales) ? map.locales : []).some((tag) => typeof tag === 'string' && rtlTag(tag.trim()))) return true;
  const text = docText(ctx, 'ui/brief.md');
  const start = text.search(/^## Languages[ \t]*$/m);
  if (start === -1) return false;
  const lines = text.slice(start).split(/\r?\n## /)[0].split(/\r?\n/).filter((line) => /^- [^:]+:/.test(line));
  return lines.some((line) => {
    const value = line.slice(line.indexOf(':') + 1).replace(/\([^)]*\)/g, ' ');
    return RTL_WORDS.test(value) || value.split(/[\s,;]+/).some(rtlTag);
  });
}

function packetNumbers(ctx, round) {
  const dir = path.join(needFeature(ctx).docsAbs, 'ui', 'review', 'round-' + round);
  let names = [];
  try {
    names = fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (err) {
    names = [];
  }
  return names.map((name) => /^packet-([1-9]\d*)$/.exec(name)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => a - b);
}

function uiReviewArgs(ctx, opts) {
  const feature = needFeature(ctx);
  const map = uiMap(ctx);
  const round = uiRound(ctx, opts);
  const numbers = packetNumbers(ctx, round);
  if (numbers.length === 0) throw precondition(`no reviewer packet of round ${round} (${feature.docsRel}/ui/review/round-${round}/): run forgectl ui shots first`);
  const roles = (Array.isArray(map.roles) ? map.roles : []).map((role) => (isObject(role) ? role.id : null))
    .filter((id) => typeof id === 'string' && CLUSTER_NAME.test(id)).slice(0, MAX_WALKS);
  const rtl = rtlNamed(ctx, map);
  const fixed = roles.length + (rtl ? 1 : 0);
  if (numbers.length + fixed > MAX_UI_JOBS) throw precondition(`round ${round} has ${numbers.length} packets: one run takes at most ${MAX_UI_JOBS - fixed}`);
  let seconds = MAX_UI_JOBS - numbers.length - fixed;
  const tag = ' round:' + round;
  const packets = numbers.map((n) => {
    const item = { id: 'packet-' + n, brief: writeBrief(ctx, 'ui-reviewer', 'review', n + tag) };
    if (seconds > 0) {
      item.second = writeBrief(ctx, 'ui-reviewer', 'review', n + ' second' + tag);
      seconds -= 1;
    }
    return item;
  });
  const walks = roles.map((role) => ({ id: 'walk-' + role, role, device: 'desktop', brief: writeBrief(ctx, 'ui-reviewer', 'walk', numbers[0] + ' role:' + role + tag) }));
  const traced = fs.existsSync(path.join(feature.docsAbs, 'ui', 'handoff', 'trace.md'));
  return withParallel(ctx, Object.assign(baseArgs(ctx), {
    round, packets, walks,
    rtl: rtl ? { brief: writeBrief(ctx, 'ui-reviewer', 'rtl', numbers[0] + tag) } : null,
    trace: traced ? { specChecker: writeBrief(ctx, 'spec-checker', null, 'ui-trace'), attacker: writeBrief(ctx, 'attacker', null, 'ui-trace') } : null,
    refute: { brief: writeBrief(ctx, 'ui-reviewer', 'refute', 'all' + tag) },
  }));
}

const BUILDERS = {
  prep: prepArgs, 'design-options': designArgs, review: reviewArgs, attack: attackArgs, 'final-verify': finalArgs,
  'ui-screens': uiScreensArgs, 'ui-review': uiReviewArgs,
};

/**
 * The args of one workflow call: a plain JSON object with ids and paths, never document text.
 * opts: { gate, mode, round, baseUrl, attackDir }. Throws EDEEP_UNKNOWN and EDEEP_PRECONDITION.
 * @remarks review takes its round and range from the open review round. ui-screens and ui-review write the brief files of their agents and append brief.written.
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

function isErrorItem(item, shape) {
  if (!isObject(item) || typeof item.error !== 'string') return false;
  const beside = Array.isArray(shape.$error) ? shape.$error : [];
  return Object.keys(item).every((key) => key === 'error' || (beside.includes(key) && typeof item[key] === 'string'));
}

function checkValue(value, rule, where, errors) {
  if (Array.isArray(rule) && isObject(rule[0])) {
    if (!checkList(value, where, errors)) return;
    value.forEach((item, i) => {
      if (isErrorItem(item, rule[0])) return;
      checkObject(item, rule[0], `${where}[${i}]`, errors);
    });
    return;
  }
  if (isObject(rule)) {
    if (value === null || isErrorItem(value, rule.$maybe)) return;
    checkObject(value, rule.$maybe, where, errors);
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
  for (const key of Object.keys(shape).filter((name) => !name.startsWith('$'))) {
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
  if (name === 'ui-screens') {
    const rows = json.clusters.concat([json.nonscreen, json.kitAdd]).filter(isObject);
    const failed = rows.filter((row) => typeof row.error === 'string').length;
    const done = rows.filter((row) => row.status === 'DONE').length;
    return { done, notDone: rows.length - done - failed, failed };
  }
  return tally(json.findings, 'verdict', VERDICTS);
}

/** True when the run lost an agent: the flag of the script, or an { error } item in a list. */
function isIncomplete(json) {
  if (json.incomplete === true) return true;
  const failed = (item) => isObject(item) && typeof item.error === 'string';
  return Object.values(json).some((value) => failed(value) || (Array.isArray(value) && value.some(failed)));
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
  const to = path.join(needFeature(ctx).dir, 'wf', toolName(name) + '.js');
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  return to;
}

function scriptPath(ctx, name) {
  return path.join(ctx.pluginRoot, 'workflows', toolName(name) + '.js');
}

// #endregion

module.exports = {
  WORKFLOWS, LENSES, MAX_LIST, MAX_TEXT, MAX_ARGS_BYTES, MAX_ROUNDS,
  known, toolName, buildArgs, argsHash, checkResult, countsOf, isIncomplete, storeResult, fileRel, prepState, writeArgs, copyScript, scriptPath, chunksOf, optionNames,
  openRound,
};
