'use strict';
const fs = require('node:fs');
const path = require('node:path');
const card = require('../lib/card');

const NAME = /^[a-z][a-z0-9-]*$/;
const SESSION = /^[A-Za-z0-9._-]{1,128}$/;
const TYPED = new Set(['approve', 'pause', 'lessons', 'adopt']);
const MAX_TEXT = 8000;
const MAX_READ = 1024 * 1024;
const MAX_SESSIONS = 50;

function oneLine(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function namesIn(dir) {
  try {
    return fs.readdirSync(dir);
  } catch (err) {
    return null;
  }
}

function loadEntry(ctx, skill) {
  const dir = path.join(ctx.pluginRoot, 'scripts', 'entries');
  if (!(namesIn(dir) || []).includes(skill + '.js')) return null;
  const mod = require(path.join(dir, skill + '.js'));
  if (!mod || typeof mod.run !== 'function') throw new Error(`the entry module "${skill}" has no run function`);
  return mod;
}

function isSkill(ctx, skill) {
  const names = namesIn(path.join(ctx.pluginRoot, 'skills'));
  return names === null || names.includes(skill);
}

function stopReason(ctx, skill, hasEntry) {
  if (skill === 'doctor') return null;
  if (typeof skill !== 'string' || !NAME.test(skill)) return `no entry "${skill === undefined ? '' : oneLine(skill)}"`;
  if (TYPED.has(skill)) return `"${skill}" runs only when the user types /forge:${skill === 'adopt' ? 'approve adopt' : skill}`;
  if (!hasEntry && !isSkill(ctx, skill)) return `no entry "${skill}"`;
  if (!ctx.repo) return 'not inside a git repository';
  if (!(ctx.alive && ctx.alive.fresh)) return 'forge hooks are not running: run /forge:doctor';
  if (ctx.alive.info && ctx.alive.info.permission_mode === 'plan') return 'leave plan mode first, then type the command again';
  return null;
}

function phaseOf(ctx) {
  try {
    return ctx.state().phase;
  } catch (err) {
    return 'unknown';
  }
}

function readSeen(ctx) {
  try {
    const stored = require('../lib/cache').get(ctx, 'entry-rules');
    return stored && stored.v === 1 && stored.sessions && typeof stored.sessions === 'object' ? stored.sessions : {};
  } catch (err) {
    return {};
  }
}

function markSeen(ctx, level) {
  try {
    require('../lib/cache').update(ctx, 'entry-rules', (stored) => {
      const sessions = stored && stored.v === 1 && stored.sessions && typeof stored.sessions === 'object' ? stored.sessions : {};
      sessions[ctx.sessionId] = { level, t: ctx.now().toISOString() };
      const keep = Object.keys(sessions).sort((a, b) => (sessions[a].t < sessions[b].t ? 1 : -1)).slice(0, MAX_SESSIONS);
      return { v: 1, sessions: Object.fromEntries(keep.map((id) => [id, sessions[id]])) };
    });
  } catch (err) {
    return false;
  }
  return true;
}

/** The rule lines of this call. A session gets the core lines once, and the full rules once with the skill start. */
function rulesOnce(ctx, skill) {
  const level = skill === 'start' ? 'full' : 'core';
  if (!ctx.sessionId) return rulesLines(ctx, skill);
  const seen = readSeen(ctx)[ctx.sessionId];
  if (seen && (seen.level === 'full' || seen.level === level)) return [];
  const lines = rulesLines(ctx, skill);
  if (lines.length > 0) markSeen(ctx, level);
  return lines;
}

function rulesLines(ctx, skill) {
  let text;
  try {
    text = fs.readFileSync(path.join(ctx.pluginRoot, 'rules', 'RULES.md'), 'utf8');
  } catch (err) {
    return [];
  }
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  if (skill === 'start') return lines;
  const at = lines.findIndex((line) => /^##\s+Core\s*$/.test(line));
  const core = [];
  for (let i = at + 1; at !== -1 && i < lines.length && core.length < 3; i += 1) {
    if (/^#{1,6}\s/.test(lines[i])) break;
    if (lines[i].trim() !== '') core.push(lines[i]);
  }
  return core;
}

/** Split the arguments after the skill name: { session, stdin, rest }. */
function parseArgs(argv) {
  const out = { session: null, stdin: false, rest: [] };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--stdin') out.stdin = true;
    else if (argv[i] === '--session') {
      i += 1;
      if (SESSION.test(argv[i] || '')) out.session = argv[i];
    } else out.rest.push(argv[i]);
  }
  return out;
}

function readStdin() {
  const chunks = [];
  const buffer = Buffer.alloc(65536);
  let total = 0;
  try {
    while (total < MAX_READ) {
      const n = fs.readSync(0, buffer, 0, buffer.length, null);
      if (n <= 0) break;
      chunks.push(Buffer.from(buffer.subarray(0, n)));
      total += n;
    }
  } catch (err) {
    if (err.code !== 'EOF' && err.code !== 'EAGAIN' && chunks.length === 0) return '';
  }
  return Buffer.concat(chunks).toString('utf8').replace(/^\ufeff/, '').replace(/\r?\n$/, '');
}

function bind(ctx) {
  try {
    require('../lib/store').bindSession(ctx);
  } catch (err) {
    ctx.out.line(`check: this session could not be bound to the feature (${oneLine(err.message)})`);
  }
}

/** The refusal of the entry module, asked before the ok line: { reason, hint } or null. A throw is left to run(). */
function refusalOf(ctx, mod, argv, input) {
  if (!mod || typeof mod.refusal !== 'function') return null;
  try {
    const no = mod.refusal(ctx, argv, input);
    return no && typeof no.reason === 'string' && no.reason !== '' ? no : null;
  } catch (err) {
    return null;
  }
}

async function body(ctx, skill, mod, argv, input) {
  if (mod) return mod.run(ctx, argv, input);
  if (skill === 'doctor') return ctx.out.line('forge: the doctor is missing in this plugin version');
  return ctx.out.lines(card.nextLines(ctx));
}

module.exports = {
  name: 'entry',
  summary: 'First step of a typed forge command: verdict line, rules (once per session), checks, then the entry of the skill',
  usage: 'forgectl entry <skill> [--session <id>] [--stdin] [args...]',
  needs: { repo: false, feature: false, alive: 'never' },
  maxLines: 150,
  ctxOptions(argv) {
    const session = parseArgs((argv || []).slice(1)).session;
    return session ? { sessionId: session } : null;
  },
  async run(ctx, argv, options) {
    const skill = argv[0];
    const args = parseArgs(argv.slice(1));
    const rest = args.rest;
    let mod = null;
    let loadError = null;
    try {
      mod = typeof skill === 'string' && NAME.test(skill) ? loadEntry(ctx, skill) : null;
    } catch (err) {
      loadError = err;
    }
    const stop = stopReason(ctx, skill, Boolean(mod || loadError));
    if (stop) {
      ctx.out.line('forge: STOP - ' + stop);
      return 0;
    }
    if (args.session) ctx.sessionId = args.session;
    const text = args.stdin ? (options && typeof options.stdin === 'string' ? options.stdin.replace(/\r?\n$/, '') : readStdin()) : '';
    if (skill !== 'doctor' && text.length > MAX_TEXT) {
      ctx.out.line(`forge: STOP - the text is too long (${text.length} characters, limit ${MAX_TEXT}). Put the details in a file and name the file`);
      return 0;
    }
    const input = { text: text.slice(0, MAX_TEXT), session: ctx.sessionId || null };
    const no = refusalOf(ctx, mod, rest, input);
    if (no) {
      ctx.out.line('forge: STOP - ' + oneLine(no.reason));
      if (no.hint) ctx.out.line(oneLine(no.hint));
      return 0;
    }
    const hooks = ctx.alive && ctx.alive.fresh ? 'alive' : 'not running';
    ctx.out.line(`forge: ok | ${ctx.feature ? ctx.feature.name : 'no feature'} | phase ${phaseOf(ctx)} | hooks ${hooks}`);
    ctx.out.lines(rulesOnce(ctx, skill));
    ctx.out.lines(card.checkLines(ctx));
    if (skill === 'start') ctx.out.lines(card.lostDocsLines(ctx));
    if (skill === 'start' && ctx.feature) bind(ctx);
    try {
      if (loadError) throw loadError;
      await body(ctx, skill, mod, rest, input);
    } catch (err) {
      if (err.code === 'ENOGUIDE') ctx.out.line(`forge: guide "${err.guide}" is missing in this plugin version`);
      else ctx.out.line(`forge: the entry "${skill}" failed: ${oneLine(err.message)}`);
    }
    return 0;
  },
};
