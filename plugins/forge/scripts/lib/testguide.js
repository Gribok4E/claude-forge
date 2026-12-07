'use strict';

const HEADINGS = ['Build and run', 'Setup', 'Steps', 'Check the data', 'Negative cases', 'Request file', 'Clean up'];
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0', 'host.docker.internal']);
const URL = /\bhttps?:\/\/(\[[^\]\s]+\]|[^\s/:"'<>)`]+)/gi;
const HTTP_FILE = /\bhttp\/([A-Za-z0-9._-]+\.http)\b/g;
const MAX_PROBLEMS = 20;

function guarded(name) {
  try {
    return require(name);
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') return null;
    throw err;
  }
}

function linesOf(text) {
  return String(text === undefined || text === null ? '' : text).replace(/^﻿/, '').split(/\r?\n/);
}

/** The parts of a guide: [{ title, lines }], one per "## " heading. */
function parts(text) {
  const out = [];
  let current = null;
  let fence = false;
  for (const line of linesOf(text)) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const m = fence ? null : /^##\s+(.+?)\s*$/.exec(line);
    if (m) {
      current = { title: m[1], lines: [] };
      out.push(current);
    } else if (current) {
      current.lines.push(line);
    }
  }
  return out;
}

function partOf(text, milestone) {
  const all = parts(text);
  if (milestone === undefined || milestone === null || milestone === '') return all[0] || null;
  const name = String(milestone).toUpperCase();
  return all.find((part) => new RegExp(`^${name}\\b`, 'i').test(part.title)) || null;
}

/** The sections of one part: { "<heading in lower case>": lines }. A heading may have text after its name. */
function sections(part) {
  const out = {};
  let current = null;
  let fence = false;
  for (const line of part.lines) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const m = fence ? null : /^###\s+(.+?)\s*$/.exec(line);
    if (m) {
      const known = HEADINGS.find((name) => m[1].toLowerCase().startsWith(name.toLowerCase()));
      current = known ? known.toLowerCase() : null;
      if (current && !out[current]) out[current] = [];
    } else if (current) {
      out[current].push(line);
    }
  }
  return out;
}

function stepProblems(lines) {
  const steps = [];
  for (const line of lines) {
    const m = /^\s{0,3}(\d+)[.)]\s+/.exec(line);
    if (m) steps.push({ n: m[1], expected: false });
    else if (steps.length > 0 && /^\s*(?:[-*]\s+)?\**Expected:/i.test(line)) steps[steps.length - 1].expected = true;
  }
  if (steps.length === 0) return ['"Steps" has no numbered step'];
  return steps.filter((step) => !step.expected).map((step) => `step ${step.n} has no line that starts with "Expected:"`);
}

function hasCase(lines) {
  return lines.some((line) => {
    const text = line.trim();
    return text !== '' && !/^<!--/.test(text) && !/^\(.*\)$/.test(text) && !/^(none|n\/a|-)\.?$/i.test(text);
  });
}

function foreignHosts(lines) {
  const hosts = new Set();
  for (const line of lines) {
    for (const m of line.matchAll(URL)) {
      const host = m[1].toLowerCase().replace(/^[^@]*@/, '');
      if (host.includes('{{') || LOCAL_HOSTS.has(host) || host.endsWith('.localhost')) continue;
      hosts.add(host);
    }
  }
  return [...hosts].sort();
}

function secretLines(lines) {
  const scanner = guarded('./secretscan');
  if (!scanner || typeof scanner.scanText !== 'function') return [];
  try {
    return scanner.scanText(lines.join('\n')).map((hit) => `text that looks like a secret (${hit.rule}) in line ${hit.line} of the part: use a variable`);
  } catch (err) {
    return [];
  }
}

/**
 * Lint one part of test-guide.md: check(text, milestone, { httpFiles }) -> { ok, problems }.
 * milestone: 'M2', or nothing for the first part (tier S). httpFiles: the names of the files in the folder http/ of the feature.
 */
function check(text, milestone, options) {
  const httpFiles = (options && Array.isArray(options.httpFiles) ? options.httpFiles : []).map((name) => String(name).toLowerCase());
  const part = partOf(text, milestone);
  if (!part) return { ok: false, problems: [milestone ? `the guide has no part for ${String(milestone).toUpperCase()} (a "## ${String(milestone).toUpperCase()}: <title>" heading)` : 'the guide has no part (a "## " heading)'] };
  const problems = [];
  const found = sections(part);
  for (const name of HEADINGS) {
    if (!found[name.toLowerCase()]) problems.push(`the heading "### ${name}" is missing`);
  }
  if (found.steps) problems.push(...stepProblems(found.steps));
  if (found['negative cases'] && !hasCase(found['negative cases'])) problems.push('"Negative cases" has no case');
  for (const host of foreignHosts(part.lines)) problems.push(`the URL host "${host}" is not local`);
  problems.push(...secretLines(part.lines));
  const named = new Set(Array.from(part.lines.join('\n').matchAll(HTTP_FILE), (m) => m[1]));
  for (const name of [...named].sort()) {
    if (!httpFiles.includes(name.toLowerCase())) problems.push(`the request file http/${name} does not exist`);
  }
  return { ok: problems.length === 0, problems: problems.slice(0, MAX_PROBLEMS) };
}

module.exports = { check, parts, HEADINGS };
