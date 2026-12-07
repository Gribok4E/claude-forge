'use strict';

const TEXT = {
  reviewer: 'forge: the UI reviewer writes only docs/<feature>/ui/review/round-<N>/findings-*.txt.',
  review: 'forge: a designer does not write the review folder.',
  generated: (file) => `forge: ${file} is generated. Change its source and run: forgectl ui gen`,
  kit: (file) => `forge: ${file} belongs to the approved kit. Put a new part in kit/additions/ and add a line to kit/requests.json. To change an approved part, report NEEDS_KIT_CHANGE.`,
  notes: 'forge: no notes or plan files in the UI folder. Put notes in your answer.',
  cli: (sub) => `forge: a designer runs only "forgectl ui check" and "forgectl ui gen". Not allowed here: ${sub}`,
};

const GENERATED = new Set(['screens.md', 'flows.md', 'copy.json', 'cells.json', 'kit/tokens.css', 'kit/kit.css', 'kit/index.html']);
const GENERATED_DIRS = ['handoff/', 'kit/runtime/'];
const KIT_FILES = new Set(['kit/kit.json']);
const KIT_DIRS = ['kit/tokens/', 'kit/components/', 'kit/patterns/', 'kit/templates/', 'kit/icons/', 'kit/fonts/'];
const FINDINGS_FILE = /^review\/round-\d+\/findings-[a-z0-9-]+\.txt$/;
const NOTE_NAME = /(^|[-_.])(notes?|plan|todo|readme|draft|scratch|ideas?)([-_.]|$)/i;
const DESIGNER_CHECK = ['--files', '--kit', '--map'];
const PROMPT_LINE = /^brief: \S.*$/;
const PROMPT_MAX = 300;

function ok() {
  return { ok: true, reason: null };
}

function deny(reason) {
  return { ok: false, reason };
}

/** The path below `ui/`, with forward slashes, or null when the path is not in the UI folder. */
function inUi(relPath) {
  const rel = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (rel.split('/').includes('..')) return null;
  return rel.toLowerCase().startsWith('ui/') ? rel.slice(3) : null;
}

function kitApproved(ui, ctx) {
  if (ui && (ui.kitApproved === true || Array.isArray(ui.kitFiles) || ui.gate === 'ui-flows')) return true;
  try {
    const gate = ctx && ctx.feature ? ctx.feature.control.gates['ui-kit'] : null;
    return Boolean(gate && gate.approved);
  } catch (err) {
    return false;
  }
}

function isGenerated(file) {
  const low = file.toLowerCase();
  return GENERATED.has(low) || GENERATED_DIRS.some((dir) => low.startsWith(dir));
}

function isKitPart(file, ui) {
  const low = file.toLowerCase();
  if (ui && Array.isArray(ui.kitFiles) && ui.kitFiles.some((item) => String(item).toLowerCase() === low)) return true;
  return KIT_FILES.has(low) || KIT_DIRS.some((dir) => low.startsWith(dir));
}

function isNote(file) {
  const low = file.toLowerCase();
  const name = low.split('/').pop();
  if (low === 'brief.md') return false;
  if (name.endsWith('.md')) return true;
  if (name.endsWith('.txt')) return !low.startsWith('emails/') || NOTE_NAME.test(name);
  return NOTE_NAME.test(name.replace(/\.[a-z0-9]+$/, '')) && !/\.(html|css|json|js|svg)$/.test(name);
}

/**
 * Fine write limit of the two UI roles: { ok, reason }.
 * @remarks relPath is relative to the docs folder of the feature (`ui/...`). It only narrows the limit of roles.js; a path outside `ui/` passes here.
 */
function writeCheck(input) {
  const given = input || {};
  const file = inUi(given.relPath);
  if (file === null) return ok();
  if (given.role === 'ui-reviewer') return FINDINGS_FILE.test(file.toLowerCase()) ? ok() : deny(TEXT.reviewer);
  if (given.role !== 'designer') return ok();
  if (file.toLowerCase().startsWith('review/') || file.toLowerCase() === 'review') return deny(TEXT.review);
  if (isGenerated(file)) return deny(TEXT.generated(file));
  if (isNote(file)) return deny(TEXT.notes);
  let ctx = null;
  try {
    ctx = given.ctx || null;
  } catch (err) {
    ctx = null;
  }
  if (isKitPart(file, given.ui) && kitApproved(given.ui, ctx)) return deny(TEXT.kit(file));
  return ok();
}

/** CLI limit of a designer inside `forgectl ui`: { ok, reason }. argv is the word list after `forgectl`. */
function cliCheck(role, argv) {
  if (role !== 'designer') return ok();
  const words = Array.isArray(argv) ? argv.map(String) : [];
  const at = words.indexOf('ui');
  const first = words.find((word) => !word.startsWith('-'));
  if (at === -1 || first !== 'ui') return ok();
  const rest = words.slice(at + 1);
  const sub = rest.find((word) => !word.startsWith('-')) || '';
  const flags = rest.filter((word) => word.startsWith('--')).map((word) => word.split('=')[0]);
  if (sub === 'check') {
    const scopes = flags.filter((flag) => flag !== '--json');
    if (scopes.length > 0 && scopes.every((flag) => DESIGNER_CHECK.includes(flag))) return ok();
    return deny(TEXT.cli(`check ${scopes.filter((flag) => !DESIGNER_CHECK.includes(flag)).join(' ') || '(no scope)'}`.trim()));
  }
  if (sub === 'gen') {
    const bad = flags.filter((flag) => flag !== '--check');
    return bad.length === 0 ? ok() : deny(TEXT.cli(`gen ${bad.join(' ')}`));
  }
  return deny(TEXT.cli(sub || '(no sub-command)'));
}

/** Prompt rule of the UI reviewer: one line `brief: <path>` of at most 300 characters. { ok, chars }. */
function promptCheck(agentType, prompt) {
  const text = typeof prompt === 'string' ? prompt : '';
  if (agentType !== 'forge:ui-reviewer') return { ok: true, chars: text.length };
  const line = text.trim();
  const good = line.length <= PROMPT_MAX && !/[\r\n]/.test(line) && PROMPT_LINE.test(line);
  return { ok: good, chars: text.length };
}

module.exports = { writeCheck, cliCheck, promptCheck, TEXT };
