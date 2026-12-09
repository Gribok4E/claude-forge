'use strict';
const fs = require('node:fs');
const path = require('node:path');
const catalogue = require('../lib/catalogue');
const hash = require('../lib/hash');

const USAGE = 'forgectl brief <role> [--task T-nnn | --gate <gate> | --range <a>..<b> | --part <text>] [--mode <m>] [--round <n>] [--lens <lens>] [--refute <FD ids>] [--inline]';
const NAME = /^[a-z][a-z0-9-]*$/;
const SCOPES = ['task', 'gate', 'range', 'part'];
const EXTRA = ['round', 'lens', 'refute'];
const VALUE = {
  task: /^T-\d{3}$/,
  gate: NAME,
  range: /^[A-Za-z0-9_][\w./@^~-]*\.\.[A-Za-z0-9_][\w./@^~-]*$/,
  mode: NAME,
  round: /^[1-9]\d?$/,
  lens: /^[a-z][a-z0-9+-]*(\/[1-9]\d?)?$/,
  refute: /^FD-\d{3,}(,FD-\d{3,})*$/,
};
const READ = {
  round: Number,
  refute: (value) => value.split(','),
};
const PART_CHARS = 200;
const DEFAULT_LINES = 150;
const LESSONS_MAX = 5;
const SECTIONS = ['task', 'inputs', 'limits', 'lessons', 'output'];
const DEFAULT_HEADINGS = ['# Brief <id>', '## Task', '## Inputs', '## Limits', '## Lessons', '## Output'];
const INLINE_MARK = 'brief: inline, the text follows';
const NO_FEATURE_MODE = { attacker: 'paper' };
const NO_FEATURE = 'No forge feature on this branch.';

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// #region Arguments

function takeValue(argv, at, name) {
  const value = argv[at + 1];
  if (value === undefined || value.startsWith('--')) throw refusal(2, `forgectl brief: --${name} needs a value. usage: ${USAGE}`);
  return value;
}

function takeText(argv, at) {
  const words = [];
  for (let i = at + 1; i < argv.length && !argv[i].startsWith('--'); i += 1) words.push(argv[i]);
  const text = words.join(' ').replace(/\s+/g, ' ').trim();
  if (text === '') throw refusal(2, `forgectl brief: --part needs a text. usage: ${USAGE}`);
  if (text.length > PART_CHARS) throw refusal(2, `forgectl brief: the --part text has ${text.length} characters, the limit is ${PART_CHARS}`);
  return { text, used: words.length };
}

/** Parse the arguments: { role, task, gate, range, part, mode, round, lens, refute, inline }. round is a number, refute a list of finding IDs. Throws a refusal with exit 2. */
function parseArgs(argv) {
  const args = { role: argv[0], task: null, gate: null, range: null, part: null, mode: null, round: null, lens: null, refute: null, inline: false };
  if (typeof args.role !== 'string' || args.role.startsWith('--')) throw refusal(2, 'forgectl brief: usage: ' + USAGE);
  for (let i = 1; i < argv.length; i += 1) {
    const name = argv[i].startsWith('--') ? argv[i].slice(2) : null;
    if (name === 'inline') {
      args.inline = true;
    } else if (name === 'part') {
      const part = takeText(argv, i);
      args.part = part.text;
      i += part.used;
    } else if (name !== null && VALUE[name]) {
      const value = takeValue(argv, i, name);
      if (!VALUE[name].test(value)) throw refusal(2, `forgectl brief: bad value for --${name}: "${value}"`);
      args[name] = READ[name] ? READ[name](value) : value;
      i += 1;
    } else {
      throw refusal(2, `forgectl brief: unknown option "${argv[i]}". usage: ${USAGE}`);
    }
  }
  const scopes = SCOPES.filter((key) => args[key] !== null);
  if (scopes.length > 1) throw refusal(2, `forgectl brief: use only one of --${scopes.join(', --')}`);
  return args;
}

// #endregion

// #region Text

function headingsOf(pluginRoot) {
  let text;
  try {
    text = fs.readFileSync(path.join(pluginRoot, 'templates', 'brief.md'), 'utf8');
  } catch (err) {
    return DEFAULT_HEADINGS;
  }
  const found = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter((line) => /^#{1,2} \S/.test(line)).map((line) => line.trimEnd());
  const names = found.slice(1).map((line) => line.replace(/^## /, '').toLowerCase());
  const complete = found.length > 0 && found[0].includes('<id>') && SECTIONS.every((name) => names.includes(name));
  return complete ? found : DEFAULT_HEADINGS;
}

function linesOf(value, name) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((line) => typeof line !== 'string')) {
    throw fail('EBRIEF', `the brief module returned a bad section "${name}" (it must be a list of strings)`);
  }
  const out = [];
  for (const item of value) {
    for (const line of item.replace(/\r?\n$/, '').split(/\r?\n/)) out.push(line.trimEnd());
  }
  return out;
}

/** The brief text as lines. sections: { task, inputs, limits, lessons, output } of string lists. */
function render(headings, id, sections) {
  const lines = [headings[0].replace('<id>', id)];
  for (const heading of headings.slice(1)) {
    const name = heading.replace(/^## /, '').toLowerCase();
    if (!SECTIONS.includes(name)) continue;
    const body = sections[name] && sections[name].length > 0 ? sections[name] : ['none'];
    lines.push('', heading, ...body);
  }
  return lines;
}

function lessonLines(ctx, role) {
  let lessons;
  try {
    lessons = require('../lib/lessons');
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') return [];
    throw err;
  }
  if (typeof lessons.match !== 'function') return [];
  const found = lessons.match(ctx, { role, max: LESSONS_MAX, via: 'brief' });
  return Array.isArray(found) ? found.map((line) => '- ' + String(line).replace(/\s+/g, ' ').trim()) : [];
}

// #endregion

// #region Build

function loadModule(ctx, role) {
  const file = path.join(ctx.pluginRoot, 'scripts', 'briefs', role + '.js');
  if (!fs.existsSync(file)) throw refusal(1, `No brief module for role "${role}".`);
  const mod = require(file);
  if (!mod || typeof mod.build !== 'function') throw fail('EBRIEF', `the brief module "${role}" has no build function`);
  return mod;
}

function agentOf(cat, role, config) {
  try {
    return catalogue.agentType(cat, role, config);
  } catch (err) {
    if (err.code === 'ENOTMAPPABLE') throw refusal(1, err.message);
    throw err;
  }
}

function limitLines(cat, role, agent, own) {
  if (!agent.mapped) return own;
  const text = catalogue.roleText(cat, role);
  return text === '' ? own : [`Rules of the forge role "${role}": ${text}`].concat(own);
}

function baseOf(ctx, row, result) {
  if (!row.isolation) return null;
  if (typeof result.base === 'string' && /^[0-9a-f]{7,64}$/.test(result.base)) return result.base;
  const sha = ctx.repo ? require('../lib/live').head(ctx.repo) : null;
  if (!sha) throw refusal(1, `The role "${row.name}" works in its own worktree and needs a base commit, but this branch has no commit.`);
  return sha;
}

/** The mode a role may use on a branch with no feature, or a refusal. Only a mode of NO_FEATURE_MODE passes. */
function modeWithoutFeature(args) {
  const mode = Object.prototype.hasOwnProperty.call(NO_FEATURE_MODE, args.role) ? NO_FEATURE_MODE[args.role] : null;
  if (mode === null) throw refusal(1, NO_FEATURE);
  if (args.mode !== null && args.mode !== undefined && args.mode !== mode) {
    throw refusal(1, `${NO_FEATURE} Without a feature the role "${args.role}" has only the mode "${mode}".`);
  }
  const scope = SCOPES.find((name) => name !== 'part' && args[name] !== null && args[name] !== undefined);
  if (scope) throw refusal(1, `${NO_FEATURE} --${scope} needs a feature.`);
  return mode;
}

/**
 * Build the brief of a role without writing it: { role, agent, mode, base, sections, lineCount, limit, stored, textFor(id) }.
 * Throws a refusal (exit 1) for a missing module, a role that cannot be mapped and a brief over the line limit.
 * @remarks On a branch with no feature only a mode of NO_FEATURE_MODE is built. Its `stored` is false: the caller prints it and writes no file and no event.
 */
function compose(ctx, args) {
  const cat = catalogue.load(ctx.pluginRoot);
  const row = cat.agents.find((item) => item.name === args.role);
  if (!NAME.test(args.role) || !row) {
    throw refusal(2, `forgectl brief: unknown role "${args.role}". Roles: ${cat.agents.map((item) => item.name).join(', ')}`);
  }
  const stored = Boolean(ctx.feature);
  const askedMode = stored ? args.mode : modeWithoutFeature(args);
  const mod = loadModule(ctx, args.role);
  const agent = agentOf(cat, args.role, ctx.config);
  const given = { task: args.task, gate: args.gate, range: args.range, part: args.part, mode: askedMode, inline: args.inline };
  for (const key of EXTRA) {
    if (args[key] !== null && args[key] !== undefined) given[key] = args[key];
  }
  const result = mod.build(ctx, given);
  if (!isObject(result) || !isObject(result.sections)) throw fail('EBRIEF', `the brief module "${args.role}" returned no sections`);
  const mode = typeof result.mode === 'string' && result.mode !== '' ? result.mode : askedMode || 'default';
  const sections = {
    task: [`Role: ${args.role}. Mode: ${mode}.`].concat(linesOf(result.sections.task, 'task')),
    inputs: linesOf(result.sections.inputs, 'inputs'),
    limits: limitLines(cat, args.role, agent, linesOf(result.sections.limits, 'limits')),
    lessons: lessonLines(ctx, args.role),
    output: linesOf(result.sections.output, 'output'),
  };
  const headings = headingsOf(ctx.pluginRoot);
  const limit = Number.isInteger(cat.budget && cat.budget.briefLines) ? cat.budget.briefLines : DEFAULT_LINES;
  const lineCount = render(headings, args.role + '-1', sections).length;
  if (lineCount > limit) throw refusal(1, `The brief is over ${limit} lines (${lineCount}). Narrow it: --task, --range or --part.`);
  if (!stored && mode !== askedMode) throw refusal(1, NO_FEATURE);
  return {
    role: args.role, agent: agent.type, mode, base: stored ? baseOf(ctx, row, result) : null, sections, lineCount, limit, stored,
    textFor: (id) => render(headings, id, sections).join('\n') + '\n',
  };
}

// #endregion

// #region Write

function highest(dir, role) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    return 0;
  }
  let max = 0;
  for (const name of names) {
    if (!name.startsWith(role + '-') || !name.endsWith('.md')) continue;
    const n = name.slice(role.length + 1, -3);
    if (/^[1-9]\d*$/.test(n)) max = Math.max(max, Number(n));
  }
  return max;
}

/** Write the brief under the next free number: { id, file, text }. Two calls at the same time get two numbers. */
function writeBrief(dir, brief) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (let n = highest(dir, brief.role) + 1, tries = 0; tries < 1000; n += 1, tries += 1) {
    const id = `${brief.role}-${n}`;
    const file = path.join(dir, id + '.md');
    const text = brief.textFor(id);
    try {
      fs.writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
      return { id, file, text };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  throw fail('EBRIEF', 'no free brief number in ' + dir);
}

// #endregion

/** The finding IDs a refute brief of forge:reviewer hands to the verifier; [] for any other brief. review-check verdict accepts "refuted" only for these. */
function refuteIds(brief) {
  if (brief.role !== 'reviewer' || brief.mode !== 'refute') return [];
  const ids = [];
  for (const line of brief.sections.inputs || []) {
    const m = /^- (FD-\d{3,}) /.exec(line);
    if (m && !ids.includes(m[1])) ids.push(m[1]);
  }
  return ids;
}

function printOnly(ctx, brief) {
  const id = `${brief.role}-${brief.mode}`;
  ctx.out.line(`brief ${id} | ${brief.lineCount} lines | not stored (no feature)`);
  ctx.out.line('agent: ' + brief.agent);
  ctx.out.line('prompt (copy it exactly):');
  ctx.out.line(INLINE_MARK);
  ctx.out.lines(brief.textFor(id).replace(/\n$/, '').split(/\r?\n/));
  return 0;
}

function run(ctx, argv) {
  const args = parseArgs(argv);
  const brief = compose(ctx, args);
  if (!brief.stored) return printOnly(ctx, brief);
  const written = writeBrief(path.join(ctx.feature.dir, 'briefs'), brief);
  const data = { id: written.id, role: brief.role, agent: brief.agent, lines: brief.lineCount, hash: hash.docHash(written.text), base: brief.base };
  const refute = refuteIds(brief);
  if (refute.length > 0) data.refute = refute;
  ctx.append('brief.written', data);
  ctx.out.line(`brief ${written.id} | ${brief.lineCount} lines | ${written.file}`);
  ctx.out.line('agent: ' + brief.agent);
  ctx.out.line('prompt (copy it exactly):');
  if (args.inline) {
    ctx.out.line(INLINE_MARK);
    ctx.out.lines(written.text.replace(/\n$/, '').split(/\r?\n/));
  } else {
    ctx.out.line('brief: ' + written.file);
  }
  if (brief.base) ctx.out.line('base: ' + brief.base);
  return 0;
}

module.exports = {
  name: 'brief',
  summary: 'Write the brief of one agent role and print the agent name and the prompt to copy',
  usage: USAGE,
  needs: { feature: false },
  maxLines: 160,
  run,
  parseArgs,
  compose,
  render,
  writeBrief,
  INLINE_MARK,
};
