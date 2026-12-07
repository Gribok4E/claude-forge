'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { git } = require('./git');

const ALLOW_USERS = new Set(['user', 'username', 'name', 'me', 'you', 'example', 'shared', 'public', 'runner', '<user>', '<name>', '$user', '%username%']);
const ALLOW_MAIL_DOMAIN = /(^|\.)(example\.(com|org|net)|example|invalid|test|localhost)$/i;
const ALLOW_MAIL = new Set(['noreply@anthropic.com']);
const FIXTURE_UUID = /^00000000-0000-4000-8000-0000000000[0-9a-f]{2}$/i;
const ENV_NAMES = ['CLAUDE_CODE_USER_EMAIL', 'CLAUDE_CODE_ACCOUNT_UUID', 'CLAUDE_CODE_ORGANIZATION_UUID'];
const PERSONAL_NAMES = new Set(['lessons.md', 'lessons.pending.md', 'taste.md', 'metrics.jsonl']);
const PERSONAL_NAME_OK = /(^|\/)(tests\/fixtures|guides)\//;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MIN_VALUE = 4;

const HOME = '(\\/Users\\/|\\/home\\/|[A-Za-z]:[\\\\/]{1,2}Users[\\\\/]{1,2})([^\\s\\\\/"\'`<>|:*?)]+)';
const TEMP = '\\/private\\/tmp\\/claude-\\d+\\/|\\/var\\/folders\\/[a-z0-9_]{2}\\/[a-z0-9_]{6,}\\/';
const MAIL = '[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*\\.[A-Za-z]{2,})(:?)';
const UUID = '\\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\b';

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function isPlaceholderUser(name) {
  return ALLOW_USERS.has(name.toLowerCase()) || /^[$%{[]/.test(name);
}

function isAllowedMail(found) {
  if (found[2] === ':' && /^git@/.test(found[0])) return true;
  return ALLOW_MAIL.has(found[0].toLowerCase().replace(/:$/, '')) || ALLOW_MAIL_DOMAIN.test(found[1]);
}

function escapeRx(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Values of this machine that no shared file may hold: machineValues(env?, { cwd }?) -> [{ source, value }].
 * Values under 4 characters and generic names are left out.
 */
function machineValues(env = process.env, options = {}) {
  const out = [];
  const add = (source, raw) => {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (value.length >= MIN_VALUE && !ALLOW_USERS.has(value.toLowerCase()) && !out.some((item) => item.value === value)) out.push({ source, value });
  };
  try {
    add('os user name', os.userInfo().username);
  } catch (err) {
    add('os user name', '');
  }
  add('host name', os.hostname().split('.')[0]);
  for (const key of ['user.name', 'user.email']) {
    try {
      const r = git(options.cwd || process.cwd(), ['config', '--get', key], { timeoutMs: 5000 });
      if (r.code === 0) add('git ' + key, r.stdout);
    } catch (err) {
      add('git ' + key, '');
    }
  }
  for (const key of ENV_NAMES) add('env ' + key, env[key]);
  return out;
}

/** Personal data in a text: findPersonal(text, { allowLiterals, machine }) -> [{ kind, line }]. Never the value. */
function findPersonal(text, options = {}) {
  const allowLiterals = options.allowLiterals || [];
  const machine = options.machine || [];
  const hits = [];
  String(text).replace(/^﻿/, '').split(/\r?\n/).forEach((raw, index) => {
    let line = raw;
    for (const literal of allowLiterals) line = line.split(literal).join('');
    const hit = (kind) => hits.push({ kind, line: index + 1 });
    for (const found of line.matchAll(new RegExp(HOME, 'g'))) if (!isPlaceholderUser(found[2])) hit('home-path');
    for (let n = (line.match(new RegExp(TEMP, 'g')) || []).length; n > 0; n -= 1) hit('machine-path');
    for (const found of line.matchAll(new RegExp(MAIL, 'g'))) if (!isAllowedMail(found)) hit('e-mail');
    for (const found of line.matchAll(new RegExp(UUID, 'gi'))) if (!FIXTURE_UUID.test(found[0])) hit('id');
    const low = line.toLowerCase();
    for (const item of machine) if (low.includes(item.value.toLowerCase())) hit('this machine: ' + item.source);
  });
  return hits;
}

function isBinary(buffer) {
  return buffer.subarray(0, 8000).includes(0);
}

function listFiles(top) {
  const r = git(top, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  if (r.code !== 0) throw fail('EPRIVACY_GIT', 'git ls-files failed: ' + r.stderr.trim().split(/\r?\n/)[0]);
  return [...new Set(r.stdout.split('\0').filter(Boolean))].sort();
}

function isTestData(rel, kind, allowFiles) {
  if (kind.startsWith('this machine')) return false;
  return allowFiles.some((entry) => (rel === entry.file || (entry.file.endsWith('/') && rel.startsWith(entry.file))) && entry.kinds.includes(kind));
}

/**
 * Personal data in the files of a repo: scanRepo(top, { allowLiterals, allowFiles, machine }) -> { files, hits: [{ file, line, kind }], personalNames, notRead }.
 * Reads tracked files and files that are not ignored. Binary files are skipped. Throws EPRIVACY_GIT.
 * allowFiles: [{ file, kinds }] names made-up test data. A value of this machine is a hit in every file.
 */
function scanRepo(top, options = {}) {
  const machine = options.machine || machineValues(process.env, { cwd: top });
  const allowFiles = options.allowFiles || [];
  const hits = [];
  const personalNames = [];
  const notRead = [];
  let files = 0;
  for (const rel of listFiles(top)) {
    if (PERSONAL_NAMES.has(path.posix.basename(rel)) && !PERSONAL_NAME_OK.test(rel)) personalNames.push(rel);
    let buffer;
    try {
      const file = path.join(top, ...rel.split('/'));
      const stat = fs.statSync(file);
      if (!stat.isFile()) continue;
      if (stat.size > MAX_FILE_BYTES) {
        notRead.push(rel);
        continue;
      }
      buffer = fs.readFileSync(file);
    } catch (err) {
      continue;
    }
    if (isBinary(buffer)) continue;
    files += 1;
    for (const hit of findPersonal(buffer.toString('utf8'), { allowLiterals: options.allowLiterals, machine })) {
      if (!isTestData(rel, hit.kind, allowFiles)) hits.push({ file: rel, line: hit.line, kind: hit.kind });
    }
  }
  return { files, hits, personalNames, notRead };
}

/** A text that is safe to paste: redact(text, machine?) -> text. Home paths become ~, machine values <redacted>, e-mails <e-mail>, UUIDs <id>. */
function redact(text, machine) {
  const values = (machine || machineValues()).map((item) => item.value).sort((a, b) => b.length - a.length);
  let out = String(text);
  out = out.replace(new RegExp(HOME, 'g'), (all, prefix, name) => (isPlaceholderUser(name) ? all : '~'));
  out = out.replace(new RegExp(TEMP, 'g'), '<temp>/');
  out = out.replace(new RegExp(MAIL, 'g'), (...found) => (isAllowedMail(found) ? found[0] : '<e-mail>' + found[2]));
  out = out.replace(new RegExp(UUID, 'gi'), (all) => (FIXTURE_UUID.test(all) ? all : '<id>'));
  for (const value of values) out = out.replace(new RegExp(escapeRx(value), 'gi'), '<redacted>');
  return out;
}

module.exports = { machineValues, findPersonal, scanRepo, redact, PERSONAL_NAMES: [...PERSONAL_NAMES] };
