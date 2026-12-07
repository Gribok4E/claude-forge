'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const targets = require('../lib/targets');

const USAGE = 'forgectl targets | forgectl targets confirm [--accept "<name>"]... [--decision D-nnn] | forgectl targets check --kind unit|integration|app|e2e|attack';
const MAX_LINES = 40;
const NO_FEATURE = 'targets: no forge feature on this branch. Plain "forgectl targets" works everywhere.';
const USER_PICKS = new Set(['recommended', 'other', 'free', 'delegated']);

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function usage() {
  return refusal(2, 'forgectl targets: usage: ' + USAGE);
}

function scanOrRefuse(ctx, kind) {
  try {
    return targets.assess(ctx, kind);
  } catch (err) {
    if (err && err.code === 'ETARGETS_GIT') throw refusal(1, 'targets: git could not list the files of this repository. Nothing runs.');
    if (err && err.code === 'ETARGETS_RULES') throw refusal(1, `targets: ${err.message}. Nothing runs.`);
    throw err;
  }
}

function treeOf(ctx) {
  try {
    return ctx.live.tree();
  } catch (err) {
    return null;
  }
}

function record(ctx, map, verdictText, kind) {
  if (!ctx.feature) return;
  const c = targets.counts(map);
  const data = {
    ok: verdictText === 'pass', tree: treeOf(ctx), mapHash: map.mapHash, files: map.files, local: c.local, notLocal: c.notLocal, unknown: c.unknown, notCounted: c.notCounted,
    pins: map.pins.length, notRead: map.notRead.length, verdict: verdictText,
  };
  if (kind) data.kind = kind;
  ctx.append('targets.scanned', data);
}

function stampOf(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

function writeFullList(ctx, lines) {
  const base = ctx.feature ? ctx.feature.paths.logs : path.join(ctx.tempRoot || path.join(os.tmpdir(), 'forge-norepo'), 'logs');
  const file = path.join(base, `${stampOf(ctx.now())}-targets-map.log`);
  try {
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
    return file;
  } catch (err) {
    return '(the list could not be written)';
  }
}

/** Cut the rows so that the head, the open targets and the result stay on screen. */
function fit(ctx, lines, tail) {
  const room = MAX_LINES - tail;
  if (lines.length <= room) return lines;
  const file = writeFullList(ctx, lines);
  const kept = lines.slice();
  for (const [label, pattern] of [['local', /^ {2}local /], ['not counted', /^ {2}(deploy only|shadowed) /], ['open', /^ {2}(NOT LOCAL|UNKNOWN|ACCEPTED) #/]]) {
    const over = kept.length - room;
    if (over <= 0) break;
    const rows = kept.map((line, i) => (pattern.test(line) ? i : -1)).filter((i) => i >= 0);
    if (rows.length < 2) continue;
    const cut = Math.min(rows.length, over + 1);
    const from = rows[rows.length - cut];
    kept.splice(from, rows[rows.length - 1] - from + 1, `  ... ${cut} more ${label}, full list: ${file}`);
  }
  return kept;
}

function resultLines(map, confirmed, result) {
  const missing = result.open.length - result.accepted.length;
  const plural = (n) => (n === 1 ? 'target is' : 'targets are');
  if (map.notRead.length > 0) {
    return ['result: REFUSED. The scan is not complete. Tests and app start stay off.',
      'next: show this list to the user. Make the files smaller or fewer, or run: forgectl targets confirm (unit tests only)'];
  }
  if (result.open.length === 0) return ['result: OK. All targets are local.'];
  if (/quick mode/.test(result.reason)) return ['result: REFUSED. ' + result.reason.replace(/^targets: /, '')];
  if (result.ok) return [`result: OK. ${result.accepted.length} ${plural(result.accepted.length)} not local and accepted by the user. Attack runs stay off.`];
  if (confirmed) {
    return [`result: REFUSED. ${missing} ${plural(missing)} not local and not accepted. Only unit tests may run.`,
      'next: to accept a target, ask the user, then run: forgectl targets confirm --accept "<name>" --decision D-nnn'];
  }
  return [`result: REFUSED. ${missing} ${plural(missing)} not local and not accepted. Tests and app start stay off.`,
    'next: show this list to the user. Then run: forgectl targets confirm [--accept "<name>" --decision D-nnn]'];
}

function show(ctx) {
  const { map, confirmed, result } = scanOrRefuse(ctx, 'integration');
  const tail = resultLines(map, confirmed, result);
  record(ctx, map, result.ok ? 'pass' : 'refused');
  ctx.out.lines(fit(ctx, targets.print(map, result.accepted), tail.length));
  ctx.out.lines(tail);
  return result.ok ? 0 : 1;
}

function parseConfirm(argv) {
  const accept = [];
  let decision = null;
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i + 1];
    if (argv[i] === '--accept' && typeof value === 'string' && value.trim() !== '') accept.push(value.trim());
    else if (argv[i] === '--decision' && typeof value === 'string' && decision === null) decision = value;
    else throw usage();
    i += 1;
  }
  if (accept.length > 0 && decision === null) throw refusal(2, "targets confirm: --accept needs --decision D-nnn (the user's answer in decisions.md).");
  if (decision !== null && (accept.length === 0 || !/^D-\d{3,}$/.test(decision))) throw usage();
  return { accept, decision };
}

/** The text of one entry of decisions.md with its state and picked value, or null. */
function readDecision(ctx, id) {
  let text;
  try {
    text = fs.readFileSync(path.join(ctx.feature.docsAbs, 'decisions.md'), 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    return null;
  }
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => new RegExp(`^- ${id}\\s`).test(line));
  if (start < 0) return null;
  const body = [lines[start]];
  for (let i = start + 1; i < lines.length && /^\s+\S/.test(lines[i]); i += 1) body.push(lines[i]);
  const picked = /(?:^|[\s;])picked:\s*([a-z-]+)/.exec(body.slice(1).join('\n'));
  return { state: lines[start].split(/\s+/)[3] || '', picked: picked ? picked[1] : '', text: body.join('\n').toLowerCase() };
}

function namesTarget(text, name) {
  const escaped = name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9_.-])${escaped}(?![a-z0-9_-])(?!\\.[a-z0-9])`).test(text);
}

function checkDecision(ctx, id, names) {
  const entry = ctx.feature.docsAbs ? readDecision(ctx, id) : null;
  const answered = Boolean(entry && entry.state === 'decided' && USER_PICKS.has(entry.picked));
  const missing = answered ? names.find((name) => !namesTarget(entry.text, name)) : names[0];
  if (missing !== undefined) throw refusal(1, `targets confirm: ${id} in decisions.md must be answered and must name "${missing}". Ask the user first.`);
}

function confirm(ctx, argv) {
  const { accept, decision } = parseConfirm(argv);
  if (!ctx.feature) throw refusal(1, NO_FEATURE);
  const { map, confirmed, result } = scanOrRefuse(ctx, 'unit');
  const open = result.open.map((name) => name.toLowerCase());
  if (/quick mode/.test(result.reason)) throw refusal(1, result.reason);
  const wanted = accept.map((name) => name.toLowerCase());
  const unknown = accept.find((name) => !open.includes(name.toLowerCase()));
  if (unknown !== undefined) throw refusal(1, `targets confirm: "${unknown}" is not in the current map. Run forgectl targets.`);
  if (wanted.length > 0) checkDecision(ctx, decision, result.open.filter((name) => wanted.includes(name.toLowerCase())));
  const earlier = ((confirmed && confirmed.accepted) || []).map((name) => String(name).toLowerCase());
  const accepted = open.filter((name) => wanted.includes(name) || earlier.includes(name));
  const left = open.length - accepted.length;
  ctx.append('targets.confirmed', { mapHash: map.mapHash, open, accepted, decision, unitOnly: left > 0 || map.notRead.length > 0 });
  if (open.length === 0 && map.notRead.length === 0) {
    ctx.out.line('targets confirmed: all local.');
    return 0;
  }
  const head = `targets confirmed: ${accepted.length} accepted${decision ? ` (${decision})` : ''}`;
  if (map.notRead.length > 0) ctx.out.line(`${head}, ${map.notRead.length} not read -> unit tests only.`);
  else if (left > 0) ctx.out.line(`${head}, ${left} open -> unit tests only.`);
  else ctx.out.line(`${head}. Attack runs stay off.`);
  return 0;
}

function check(ctx, argv) {
  if (argv.length !== 2 || argv[0] !== '--kind' || !targets.KINDS.includes(argv[1])) throw usage();
  if (!ctx.feature) throw refusal(1, NO_FEATURE);
  const { map, result } = scanOrRefuse(ctx, argv[1]);
  record(ctx, map, result.ok ? 'pass' : 'refused', argv[1]);
  if (!result.ok) throw refusal(1, result.reason);
  ctx.out.line(`targets: ok for ${argv[1]} (${result.reason}).`);
  return 0;
}

module.exports = {
  name: 'targets',
  summary: 'Map the data targets of the repo as local or not local, record the answer of the user, check before a run',
  usage: USAGE,
  needs: { repo: false, feature: false },
  run(ctx, argv) {
    if (!ctx.repo) throw refusal(2, 'targets: not a git repository.');
    if (argv.length === 0) return show(ctx);
    if (argv[0] === 'confirm') return confirm(ctx, argv.slice(1));
    if (argv[0] === 'check') return check(ctx, argv.slice(1));
    throw usage();
  },
};
