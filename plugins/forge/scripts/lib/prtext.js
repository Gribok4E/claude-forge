'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { git, mergeBase } = require('./git');
const store = require('./store');
const gitrules = require('./gitrules');
const findings = require('./findings');
const secretscan = require('./secretscan');

const MAX_BODY = 40;
const MAX_TITLE = 100;
const MAX_LINE = 200;
const MAX_CELL = 70;
const BIG_CHANGE = 800;
const CAPS = { requirements: 10, notVerified: 6, notes: 6 };
const FLOORS = { requirements: 3, notVerified: 2, notes: 2 };
const FROZEN = 'acrows.json';
const CI_LINE = '- CI was not run before this push.';
const REPLY_HEAD = ['| Comment (file:line) | Fixed / Not fixed / Partly fixed | Why | Commit |', '|---|---|---|---|'];
const FALLBACK = ['## What', '{{what}}', '', '## How to read this PR', '{{read}}', '', '## Requirements and tests', '{{requirements}}', '',
  '## How to test', '{{test}}', '', '## Not verified', '{{notVerified}}', '', '## Notes', '{{notes}}'];

/** Test seam: a module set here is used in place of scripts/lib/<name>.js (evidence, finalreport). */
const deps = {};

function optional(name) {
  if (Object.prototype.hasOwnProperty.call(deps, name)) return deps[name];
  try {
    return require('./' + name);
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') return null;
    throw err;
  }
}

function quiet(fn, fallback) {
  try {
    const value = fn();
    return value === undefined || value === null ? fallback : value;
  } catch (err) {
    return fallback;
  }
}

function oneLine(text, max) {
  const line = gitrules.stripCredentials(String(text === undefined || text === null ? '' : text)).replace(/\s+/g, ' ').trim();
  const limit = max || MAX_LINE;
  return line.length > limit ? line.slice(0, limit - 3) + '...' : line;
}

function cell(text) {
  return oneLine(text, MAX_CELL).replace(/\|/g, '/');
}

function linesOfFile(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
  } catch (err) {
    return [];
  }
}

function section(lines, heading) {
  const start = lines.findIndex((line) => line.trim().toLowerCase() === '## ' + heading.toLowerCase());
  if (start === -1) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^##\s/.test(line));
  return (end === -1 ? rest : rest.slice(0, end))
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('<!--') && line.toLowerCase() !== 'none');
}

function specLines(ctx) {
  return ctx.feature.docsAbs ? linesOfFile(path.join(ctx.feature.docsAbs, 'spec.md')) : [];
}

function titleOf(ctx, spec) {
  const control = ctx.feature.control;
  const heading = spec.find((line) => /^#\s+\S/.test(line));
  const text = oneLine(heading ? heading.replace(/^#\s+(?:Spec:\s*)?/i, '') : control.idea || ctx.feature.name);
  const ticket = typeof control.ticket === 'string' ? control.ticket.trim() : '';
  const full = ticket !== '' && !text.includes(ticket) ? `${ticket} ${text}` : text;
  return full.length > MAX_TITLE ? full.slice(0, MAX_TITLE - 3) + '...' : full;
}

function whatLines(ctx, spec) {
  let found = section(spec, 'Goals');
  if (found.length === 0) found = section(spec, 'Summary').filter((line) => !/^Shape:/i.test(line));
  if (found.length === 0 && ctx.feature.control.idea) found = [ctx.feature.control.idea];
  if (found.length === 0) return ['- See the spec.'];
  return found.slice(0, 3).map((line) => '- ' + oneLine(line.replace(/^(?:[-*]|\d+\.)\s+/, '')));
}

function readLines(ctx, stats) {
  const docs = ctx.feature.docsRel;
  const commits = stats.added + stats.removed > BIG_CHANGE
    ? '2. Then review commit by commit, one commit per task, in the order of the milestones.'
    : '2. Then the commits, in the order of the milestones.';
  return [`1. Read \`${docs}/spec.md\` first.`, commits, `3. \`${docs}/verify.md\` is a generated record of the checks.`];
}

function liveRows(ctx) {
  const evidence = optional('evidence');
  if (!evidence || typeof evidence.acStatus !== 'function') return null;
  const rows = quiet(() => evidence.acStatus(ctx, { upTo: 'all' }), null);
  if (!Array.isArray(rows)) return null;
  return rows.map((row) => {
    const tests = Array.isArray(row.tests) ? row.tests : [];
    return { ac: String(row.ac), test: tests.length > 0 ? String(tests[0].test) : row.state === 'manual' ? 'manual' : 'none' };
  });
}

function frozenFile(ctx) {
  return path.join(ctx.feature.dir, FROZEN);
}

/**
 * Saves the requirement rows of the current tree next to the ledger: the file, or null. Never throws.
 * <remarks>The finish approval calls it before the shrink removes the evidence records; pr reads it while the tree is the same.</remarks>
 */
function freeze(ctx) {
  if (!ctx || !ctx.feature) return null;
  const rows = liveRows(ctx);
  if (rows === null) return null;
  const file = frozenFile(ctx);
  return quiet(() => {
    fs.writeFileSync(file, JSON.stringify({ v: 1, tree: ctx.live.tree(), rows }) + '\n');
    return file;
  }, null);
}

function frozenRows(ctx) {
  const data = quiet(() => JSON.parse(fs.readFileSync(frozenFile(ctx), 'utf8')), null);
  if (!data || !Array.isArray(data.rows) || data.tree !== quiet(() => ctx.live.tree(), null)) return null;
  return data.rows;
}

function requirementRows(ctx) {
  const rows = frozenRows(ctx) || liveRows(ctx);
  return rows === null ? null : rows.map((row) => `| ${cell(row.ac)} | ${cell(row.test)} |`);
}

function testLines(ctx) {
  const guide = `${ctx.feature.docsRel}/test-guide.md`;
  if (ctx.feature.docsAbs && fs.existsSync(path.join(ctx.feature.docsAbs, 'test-guide.md'))) {
    return [`Follow \`${guide}\`: its last part has the start command and the steps.`];
  }
  return [`No manual test guide was written (\`${guide}\` is missing).`];
}

function isCiLine(line) {
  return /\bCI\b/.test(line);
}

function notVerifiedRows(ctx) {
  const report = optional('finalreport');
  const summary = report && typeof report.summary === 'function' ? quiet(() => report.summary(ctx), {}) : {};
  const rows = (Array.isArray(summary.notVerified) ? summary.notVerified : []).map((line) => '- ' + oneLine(String(line).replace(/^-\s+/, '')));
  const base = quiet(() => store.lastEvent(ctx, 'base.checked'), null);
  if (base && base.data.behind > 0) rows.unshift(`- The branch is behind ${oneLine(base.data.ref)} by ${base.data.behind} commit${base.data.behind === 1 ? '' : 's'}.`);
  return rows.filter((line, i) => line !== CI_LINE && rows.indexOf(line) === i);
}

function noteRows(ctx) {
  return findings.list(ctx)
    .filter((finding) => finding.end === 'accepted' || finding.end === 'deferred')
    .map((finding) => {
      const decision = finding.closed && finding.closed.decision ? `, ${finding.closed.decision}` : '';
      return `- ${finding.id} (${finding.severity}, ${finding.end}${decision}): ${oneLine(finding.title)}`;
    });
}

function capped(rows, cap, more) {
  return rows.length > cap ? rows.slice(0, cap).concat(more(rows.length - cap)) : rows;
}

function fill(template, parts) {
  const out = [];
  for (const line of template) {
    const key = /^\{\{(\w+)\}\}$/.exec(line.trim());
    if (key && parts[key[1]]) out.push(...parts[key[1]]);
    else out.push(line);
  }
  while (out.length > 0 && out[out.length - 1].trim() === '') out.pop();
  return out;
}

function templateLines(ctx) {
  const lines = linesOfFile(path.join(ctx.pluginRoot, 'templates', 'pr.md'));
  return lines.some((line) => line.trim() === '{{what}}') ? lines : FALLBACK;
}

function requirementLines(rows, cap, verify) {
  if (rows === null) return [`The table of requirements and tests: ${verify}, section "Coverage".`];
  if (rows.length === 0) return ['none'];
  return ['| Requirement | Test |', '|---|---|'].concat(capped(rows, cap, (n) => `${n} more: ${verify}, section "Coverage".`));
}

function render(ctx, data, caps) {
  const verify = `\`${ctx.feature.docsRel}/verify.md\``;
  return fill(templateLines(ctx), {
    what: data.what,
    read: data.read,
    requirements: requirementLines(data.requirements, caps.requirements, verify),
    test: data.test,
    notVerified: capped(data.notVerified.filter((line) => !isCiLine(line)), caps.notVerified, (n) => `- ${n} more: ${verify}, section "Not verified".`)
      .concat(data.notVerified.find(isCiLine) || CI_LINE),
    notes: data.notes.length === 0 ? ['none'] : capped(data.notes, caps.notes, (n) => `- ${n} more: ${verify}, section "Findings".`),
  });
}

function bodyOf(ctx, data) {
  const caps = Object.assign({}, CAPS);
  let body = render(ctx, data, caps);
  while (body.length > MAX_BODY) {
    const key = Object.keys(caps).filter((name) => caps[name] > FLOORS[name]).sort((a, b) => caps[b] - caps[a])[0];
    if (!key) break;
    caps[key] -= 1;
    body = render(ctx, data, caps);
  }
  return body.slice(0, MAX_BODY);
}

function forkOf(ctx) {
  const state = quiet(() => gitrules.baseState(ctx), null);
  const fork = state && state.known ? quiet(() => mergeBase(ctx.repo.top, state.ref, 'HEAD'), null) : null;
  return fork || (ctx.feature.control.base && ctx.feature.control.base.sha) || null;
}

function statsOf(ctx) {
  const stats = { commits: 0, files: 0, added: 0, removed: 0, docLines: 0 };
  const top = ctx.repo.top;
  const from = forkOf(ctx);
  if (!from) return stats;
  const count = git(top, ['rev-list', '--count', `${from}..HEAD`]);
  if (count.code === 0) stats.commits = Number(count.stdout.trim()) || 0;
  const diff = git(top, ['diff', '--numstat', '-z', '--no-renames', from, 'HEAD', '--']);
  if (diff.code !== 0) return stats;
  const docs = ctx.feature.docsRel ? ctx.feature.docsRel.replace(/\/+$/, '') + '/' : null;
  for (const record of diff.stdout.split('\0').filter(Boolean)) {
    const [added, removed, name] = record.split('\t');
    stats.files += 1;
    if (docs && String(name).startsWith(docs)) {
      stats.docLines += Number(added) || 0;
    } else {
      stats.added += Number(added) || 0;
      stats.removed += Number(removed) || 0;
    }
  }
  return stats;
}

function shellWord(text) {
  return /^[A-Za-z0-9_./@+-]+$/.test(text) ? text : `'${text.replace(/'/g, "'\\''")}'`;
}

function pushOf(ctx, problems) {
  const top = ctx.repo.top;
  if (!ctx.branch) {
    problems.push({ code: 'detached', text: 'pr: HEAD is detached. Switch to the feature branch first.' });
    return null;
  }
  const remote = gitrules.remoteName(top, ctx.feature.control);
  if (remote === null) {
    problems.push({ code: 'no-remote', text: 'pr: no remote. Add one yourself, then run forgectl pr again.' });
    return null;
  }
  if (gitrules.remoteCopy(top, remote, ctx.branch) === 'diverged') {
    problems.push({ code: 'diverged', text: 'pr: the branch and its remote copy have diverged. Forge prints no force push. Decide yourself.' });
    return null;
  }
  return `git push -u ${shellWord(remote)} ${shellWord(ctx.branch)}`;
}

/** The content of pr.md: the title on line 1, an empty line, the body. */
function fileText(built) {
  return [built.title, ''].concat(built.body).join('\n') + '\n';
}

/**
 * The push command and the PR text of the feature: { pushCommand, title, body, stats, problems }.
 * body is a list of at most 40 lines. problems: [{ code, text }] with the codes no-commit, detached, no-remote, diverged, secret.
 * pushCommand is null when a problem forbids the push. It is printed for the user: forge never runs it.
 */
function build(ctx) {
  if (!ctx || !ctx.feature) throw Object.assign(new Error('this branch has no forge feature'), { code: 'ENOFEATURE' });
  const problems = [];
  const spec = specLines(ctx);
  const stats = statsOf(ctx);
  if (stats.commits === 0) problems.push({ code: 'no-commit', text: 'pr: nothing to push: the branch has no commit of its own.' });
  const pushCommand = pushOf(ctx, problems);
  const title = titleOf(ctx, spec);
  const body = bodyOf(ctx, {
    what: whatLines(ctx, spec),
    read: readLines(ctx, stats),
    requirements: requirementRows(ctx),
    test: testLines(ctx),
    notVerified: notVerifiedRows(ctx),
    notes: noteRows(ctx),
  }).map((line) => gitrules.stripCredentials(line));
  const hit = secretscan.scanText(fileText({ title, body }))[0];
  if (hit) {
    problems.push({ code: 'secret', text: `pr: the PR text holds a possible secret at line ${hit.line} (${hit.rule}). Fix the source document and run again.` });
  }
  return { pushCommand: stats.commits === 0 ? null : pushCommand, title, body, stats, problems };
}

function lastFix(ctx) {
  const opened = store.lastEvent(ctx, 'fix.opened');
  return opened ? opened.data.n : null;
}

function replyRow(finding) {
  const closed = finding.closed || {};
  const place = finding.file ? ` (${finding.file}${finding.line ? ':' + finding.line : ''})` : '';
  const judged = finding.judged && finding.judged.note ? finding.judged.note : '';
  let status = 'Not fixed';
  let why = closed.reason || judged || 'still open';
  if (finding.end === 'fixed') {
    status = 'Fixed';
    why = closed.test ? `test ${closed.test}` : closed.noTest || closed.reason || 'fixed';
  } else if (finding.end === 'duplicate') {
    why = `same as ${closed.duplicateOf || 'another comment'}`;
  } else if (finding.end === 'accepted' || finding.end === 'deferred') {
    why = `${finding.end} by the user` + (closed.decision ? ` (${closed.decision})` : '') + (closed.reason ? `: ${closed.reason}` : '');
  }
  const commit = finding.end === 'fixed' && closed.commit ? String(closed.commit).slice(0, 7) : '-';
  return `| ${cell(finding.title + place)} | ${status} | ${cell(why)} | ${commit} |`;
}

/** The reply table for the human comments of a fix round (default: the newest one): lines. No comment: []. */
function reply(ctx, fixNumber) {
  if (!ctx || !ctx.feature) return [];
  const n = fixNumber === undefined || fixNumber === null ? lastFix(ctx) : fixNumber;
  if (n === null) return [];
  const rows = findings.list(ctx, { fix: n, source: 'human' }).map(replyRow);
  return rows.length === 0 ? [] : REPLY_HEAD.concat(rows);
}

module.exports = { build, reply, fileText, freeze, deps, MAX_BODY, FROZEN };
