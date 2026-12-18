'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const paths = require('./paths');
const gitdir = require('./gitdir');
const protectedStore = require('./protected');

const ITEM = 'sandbox off, approvals are not protected against a model';
const WEAKENED = 'Weakened: ' + ITEM;

function readSettings(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { data: null, broken: false };
  }
  try {
    const data = JSON.parse(text.replace(/^﻿/, ''));
    return { data: data !== null && typeof data === 'object' && !Array.isArray(data) ? data : null, broken: false };
  } catch (err) {
    return { data: null, broken: true };
  }
}

/** The user config folder: CLAUDE_CONFIG_DIR, else <home>/.claude. */
function configDirOf(env) {
  const vars = env || process.env;
  return vars.CLAUDE_CONFIG_DIR ? path.resolve(vars.CLAUDE_CONFIG_DIR) : path.join(os.homedir(), '.claude');
}

/** The three settings files, weakest first: [{ label, file, base, data, broken }]. */
function sources(configDir, top) {
  const list = [{ label: 'user settings.json', file: path.join(configDir, 'settings.json'), base: os.homedir() }];
  if (top) {
    list.push({ label: '.claude/settings.json', file: path.join(top, '.claude', 'settings.json'), base: top });
    list.push({ label: '.claude/settings.local.json', file: path.join(top, '.claude', 'settings.local.json'), base: top });
  }
  return list.map((item) => Object.assign(item, readSettings(item.file)));
}

function resolveEntry(entry, base) {
  if (entry.startsWith('//')) return path.resolve(entry.slice(1));
  if (entry === '~' || entry.startsWith('~/')) return path.join(os.homedir(), entry.slice(1));
  return path.resolve(base, entry);
}

/** Merge as Claude Code does: a later file wins for a value, the lists of all files are joined. */
function merge(found) {
  const out = { enabled: undefined, failIfUnavailable: undefined, allowUnsandboxedCommands: undefined, denyWrite: [], allowWrite: [], broken: [] };
  for (const item of found) {
    if (item.broken) out.broken.push(item.label);
    const box = item.data && item.data.sandbox !== null && typeof item.data.sandbox === 'object' ? item.data.sandbox : null;
    if (!box) continue;
    for (const key of ['enabled', 'failIfUnavailable', 'allowUnsandboxedCommands']) {
      if (box[key] !== undefined) out[key] = box[key];
    }
    for (const key of ['denyWrite', 'allowWrite']) {
      const list = box.filesystem && Array.isArray(box.filesystem[key]) ? box.filesystem[key] : [];
      for (const entry of list) if (typeof entry === 'string' && entry !== '') out[key].push(resolveEntry(entry, item.base));
    }
  }
  return out;
}

/** The folders the sandbox must deny to Bash: the protected folder of the repo (when in one) and of the personal folder. */
function protectedFolders(repo, personal) {
  const list = [];
  if (repo) list.push(protectedStore.repoDir(gitdir.controlRoot(repo)));
  list.push(protectedStore.personalDir(personal));
  return list;
}

/** The settings block to add, as one JSON text. With personal, Bash may write the personal folder (drafts, doctor cache) but not its approved folder. */
function block(folders, personal) {
  const filesystem = personal ? { allowWrite: [personal], denyWrite: folders } : { denyWrite: folders };
  return JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, filesystem } }, null, 2);
}

/** The folders a sandboxed Bash call may write without an allowWrite entry: the checkout and the temp folders. */
function defaultWritable(top) {
  return [top, os.tmpdir()].filter(Boolean);
}

/**
 * True when a sandboxed Bash call can write the personal folder under the merged rules.
 * <remarks>A denyWrite entry wins over an allowWrite entry, as in Claude Code.</remarks>
 */
function personalWritable(merged, personal, top) {
  if (merged.enabled !== true) return true;
  if (merged.denyWrite.some((entry) => paths.isInside(personal, entry))) return false;
  return defaultWritable(top).concat(merged.allowWrite).some((entry) => paths.isInside(personal, entry));
}

/** The protected folders and their parents that must not be links: the control folder, its protected folder and the personal protected folder. */
function linkFolders(repo, personal) {
  const list = repo ? protectedStore.repoFolders(gitdir.controlRoot(repo)) : [];
  return list.concat(protectedStore.personalDir(personal));
}

/** What is missing: a list of short texts; empty when the sandbox protects every folder. links: folders that are symbolic links. */
function problems(merged, folders, links) {
  const out = [];
  for (const link of links || []) out.push(`${link} is a symbolic link: the sandbox does not protect the folder it points to. Remove the link`);
  if (merged.enabled !== true) out.push('the sandbox is off');
  if (merged.failIfUnavailable !== true) out.push('"failIfUnavailable" is not true');
  if (merged.allowUnsandboxedCommands !== false) out.push('"allowUnsandboxedCommands" is not false');
  for (const folder of folders) {
    if (!merged.denyWrite.some((entry) => paths.isInside(folder, entry))) out.push(`denyWrite does not cover ${folder}`);
  }
  return out;
}

/** The sandbox facts of a checkout: { platform, folders, merged, problems, configDir, top }. options: { env, repo, personal, platform }. */
function state(options) {
  const opts = options || {};
  const env = opts.env || process.env;
  const configDir = configDirOf(env);
  const top = opts.repo ? opts.repo.top : null;
  const personal = opts.personal || paths.personalRoot(env);
  const folders = protectedFolders(opts.repo || null, personal);
  const merged = merge(sources(configDir, top));
  const links = linkFolders(opts.repo || null, personal).filter((folder) => protectedStore.linkOf([folder]));
  return {
    platform: opts.platform || process.platform, folders, personal, merged, problems: problems(merged, folders, links), configDir, top,
    personalWritable: personalWritable(merged, personal, top),
  };
}

/** True when Bash cannot write the protected folders: the sandbox block is in place and not on Windows. */
function isProtected(facts) {
  return facts.platform !== 'win32' && facts.problems.length === 0;
}

/**
 * The one line "Weakened: sandbox off, ..." for status, gate proposals and the final report, or null when the sandbox protects the approvals.
 * <remarks>Never throws: a failure to read counts as "off".</remarks>
 */
function weakenedLine(ctx) {
  try {
    return isProtected(state({ env: ctx.env, repo: ctx.repo, personal: ctx.personal, platform: ctx.platform })) ? null : WEAKENED;
  } catch (err) {
    return WEAKENED;
  }
}

/** Status lines with the "Weakened: sandbox off" line after the first three (the gates line) or at the end; unchanged when the sandbox is on. */
function withStatusLine(ctx, lines) {
  const weak = weakenedLine(ctx);
  if (!weak) return lines;
  const at = ctx.feature ? Math.min(3, lines.length) : lines.length;
  return lines.slice(0, at).concat(weak, lines.slice(at));
}

/** The item of a "Weakened" list (no "Weakened: " prefix), or null when the sandbox protects the approvals. */
function weakenedItem(ctx) {
  return weakenedLine(ctx) === null ? null : ITEM;
}

module.exports = { configDirOf, sources, merge, protectedFolders, block, problems, personalWritable, state, isProtected, weakenedLine, weakenedItem, withStatusLine, WEAKENED, ITEM };
