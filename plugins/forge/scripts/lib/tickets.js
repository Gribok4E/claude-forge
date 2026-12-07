'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const gitdir = require('./gitdir');
const protectedStore = require('./protected');

const LIFE_MS = 30000;
const SKEW_MS = 2000;
const MAX_WORDS = 12;
const WORD = /^[A-Za-z0-9._-]{1,40}$/;
const SESSION = /^[A-Za-z0-9._-]{1,128}$/;
const COMMANDS = ['approve', 'pause', 'lessons'];
const SUFFIX = '.json';
const USED = '.used';
const RESULTS = 'results';

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function slash(text) {
  return String(text).replace(/\\/g, '/');
}

function hasRegistry(repo) {
  try {
    return fs.statSync(path.join(gitdir.controlRoot(repo), 'registry.json')).isFile();
  } catch (err) {
    return false;
  }
}

/**
 * Folder of the result tickets: <control>/approvals/results of a repo that forge already uses, else <personal>/approved/results.
 * <remarks>Both are protected folders: only hook code writes them. A ticket is the result of a typed action, not a right to act.</remarks>
 */
function dir(repo, personalDir) {
  if (repo && hasRegistry(repo)) return path.join(protectedStore.repoDir(gitdir.controlRoot(repo)), RESULTS);
  if (typeof personalDir !== 'string' || personalDir === '') throw fail('ETICKET', 'no folder for the ticket');
  return path.join(protectedStore.personalDir(personalDir), RESULTS);
}

/** Every folder a ticket can be in, repo first: an adopt makes the registry during the action. */
function dirs(repo, personalDir) {
  const out = [];
  if (repo && hasRegistry(repo)) out.push(dir(repo, null));
  if (typeof personalDir === 'string' && personalDir !== '') out.push(dir(null, personalDir));
  return out;
}

function fileName(promptId) {
  const id = typeof promptId === 'string' && promptId !== '' ? promptId : crypto.randomBytes(12).toString('hex');
  const safe = SESSION.test(id) ? id : crypto.createHash('sha1').update(id, 'utf8').digest('hex');
  return safe + SUFFIX;
}

/** Write one ticket as <prompt_id>.json (temp file plus rename): the file path. */
function write(ticketDir, ticket) {
  if (!ticket || typeof ticket !== 'object') throw fail('ETICKET', 'the ticket is not an object');
  fs.mkdirSync(ticketDir, { recursive: true, mode: 0o700 });
  const file = path.join(ticketDir, fileName(ticket.prompt_id));
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(Object.assign({ v: 1 }, ticket)) + '\n', { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
  return file;
}

function namesIn(ticketDir) {
  try {
    return fs.readdirSync(ticketDir);
  } catch (err) {
    return [];
  }
}

function readTicket(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch (err) {
    return null;
  }
}

function timeOf(file) {
  const ticket = readTicket(file);
  if (ticket && typeof ticket.time === 'number') return ticket.time;
  try {
    return fs.statSync(file).mtimeMs;
  } catch (err) {
    return null;
  }
}

function isFresh(time, now) {
  return typeof time === 'number' && now - time <= LIFE_MS && time - now <= SKEW_MS;
}

/** Delete every ticket file that is older than 30 seconds: the number of deleted files. */
function sweep(ticketDir, now) {
  const at = typeof now === 'number' ? now : Date.now();
  let removed = 0;
  for (const name of namesIn(ticketDir)) {
    const file = path.join(ticketDir, name);
    const time = timeOf(file);
    if (time === null || isFresh(time, at)) continue;
    try {
      fs.rmSync(file, { force: true });
      removed += 1;
    } catch (err) {
      continue;
    }
  }
  return removed;
}

function realForm(p) {
  let real;
  try {
    real = fs.realpathSync.native(p);
  } catch (err) {
    real = path.resolve(p);
  }
  real = slash(real).replace(/\/+$/, '').normalize('NFC');
  return process.platform === 'win32' || process.platform === 'darwin' ? real.toLowerCase() : real;
}

/** True for a file that only its owner, the user of this process, can read and write (mode 0600). Always true on Windows. */
function isPrivate(file) {
  if (process.platform === 'win32') return true;
  try {
    const stat = fs.lstatSync(file);
    const ownUser = typeof process.getuid !== 'function' || stat.uid === process.getuid();
    return stat.isFile() && ownUser && (stat.mode & 0o077) === 0;
  } catch (err) {
    return false;
  }
}

function sameArgv(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((word, i) => word === b[i]);
}

function matches(ticket, want, now) {
  return Boolean(ticket) && ticket.v === 1 && isFresh(ticket.time, now)
    && typeof ticket.session_id === 'string' && ticket.session_id === want.sessionId
    && sameArgv(ticket.argv, want.argv)
    && typeof ticket.cwd === 'string' && realForm(ticket.cwd) === realForm(want.cwd);
}

function matching(ticketDirs, want, now) {
  const found = [];
  for (const ticketDir of [].concat(ticketDirs)) {
    for (const name of namesIn(ticketDir)) {
      if (!name.endsWith(SUFFIX)) continue;
      const file = path.join(ticketDir, name);
      const ticket = isPrivate(file) ? readTicket(file) : null;
      if (matches(ticket, want, now)) found.push({ file, ticket });
    }
  }
  return found.sort((a, b) => a.ticket.time - b.ticket.time);
}

function validWant(want) {
  return Boolean(want) && typeof want.sessionId === 'string' && want.sessionId !== '' && typeof want.cwd === 'string';
}

/**
 * Take the newest fresh ticket that fits { sessionId, argv, cwd, now }: the ticket, or null. ticketDirs: one folder or a list.
 * <remarks>It deletes the ticket when it can. Under the sandbox it cannot; the ticket then dies after 30 seconds. A file that is not private (0600) does not count.</remarks>
 */
function consume(ticketDirs, want) {
  if (!validWant(want)) return null;
  const found = matching(ticketDirs, want, typeof want.now === 'number' ? want.now : Date.now());
  if (found.length === 0) return null;
  const newest = found[found.length - 1];
  try {
    fs.renameSync(newest.file, newest.file + USED);
    fs.rmSync(newest.file + USED, { force: true });
  } catch (err) {
    void err;
  }
  return newest.ticket;
}

/** Delete the fresh tickets that fit { sessionId, argv, cwd, now }: a new result replaces them. The number deleted. */
function drop(ticketDir, want) {
  if (!validWant(want)) return 0;
  const found = matching(ticketDir, want, typeof want.now === 'number' ? want.now : Date.now());
  for (const item of found) fs.rmSync(item.file, { force: true });
  return found.length;
}

function unquote(word) {
  return word.length >= 2 && word.startsWith('"') && word.endsWith('"') ? word.slice(1, -1) : word;
}

/** Read the command string of a skill injection: { isTyped, argv, bad }. */
function parseInjection(commandString, pluginRoot) {
  const flat = slash(typeof commandString === 'string' ? commandString : '');
  const prefix = `node "${slash(pluginRoot).replace(/\/+$/, '')}/scripts/typed.js" `;
  const isTyped = process.platform === 'win32'
    ? flat.toLowerCase().startsWith(prefix.toLowerCase())
    : flat.startsWith(prefix);
  if (!isTyped) return { isTyped: false, argv: [], bad: false };
  const words = flat.slice(prefix.length).replace(/\s+$/, '').split(' ').filter((word) => word !== '');
  const argv = words.map((word, i) => (i === 2 && words[1] === '--session' ? unquote(word) : word));
  const bad = words.length > MAX_WORDS
    || !COMMANDS.includes(argv[0])
    || argv[1] !== '--session'
    || !SESSION.test(argv[2] || '')
    || argv.slice(3).some((word) => !WORD.test(word));
  return { isTyped: true, argv, bad };
}

module.exports = { dir, dirs, write, sweep, consume, drop, parseInjection, LIFE_MS, MAX_WORDS, WORD, SESSION, COMMANDS };
