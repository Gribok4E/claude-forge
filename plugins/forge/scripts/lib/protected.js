'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { isTypedOnly } = require('./events');

const REPO_DIR = 'approvals';
const PERSONAL_DIR = 'approved';
const LESSONS = 'lessons.jsonl';

/** The protected folder of a control folder: <control>/approvals. Only hook code writes it. */
function repoDir(controlRoot) {
  return path.join(controlRoot, REPO_DIR);
}

/** The protected folder of the personal folder: <personal>/approved. Only hook code writes it. */
function personalDir(personal) {
  return path.join(personal, PERSONAL_DIR);
}

function featureFile(controlRoot, feature) {
  return path.join(repoDir(controlRoot), feature + '.jsonl');
}

function isLink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch (err) {
    return false;
  }
}

/**
 * The first symbolic link among the given folders, or null.
 * <remarks>The sandbox denies the literal path; a link there sends writes to a folder it does not deny.</remarks>
 */
function linkOf(folders) {
  return folders.find(isLink) || null;
}

/** The folders of the repo store that must not be links: the control folder and its protected folder. */
function repoFolders(controlRoot) {
  return [controlRoot, repoDir(controlRoot)];
}

function refuseLink(link) {
  if (link) throw Object.assign(new Error(`forge: ${link} is a symbolic link. The protected store is not used.`), { code: 'ELINK' });
}

function endsClean(fd) {
  const size = fs.fstatSync(fd).size;
  if (size === 0) return true;
  const last = Buffer.alloc(1);
  fs.readSync(fd, last, 0, 1, size - 1);
  return last[0] === 0x0a;
}

function appendLines(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(file, 'a+', 0o600);
  try {
    const lead = endsClean(fd) ? '' : '\n';
    fs.writeSync(fd, lead + rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function readLines(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return [];
    throw err;
  }
  const rows = [];
  for (const line of text.replace(/^﻿/, '').split(/\r?\n/)) {
    if (line.trim() === '') continue;
    try {
      const row = JSON.parse(line);
      if (row !== null && typeof row === 'object' && !Array.isArray(row)) rows.push(row);
    } catch (err) {
      continue;
    }
  }
  return rows;
}

/** Write the seals of typed-only ledger events: [{ seq, type, prefix, event }]. Throws when the folder is not writable (a sandboxed Bash call) or is a symbolic link (ELINK). */
function seal(controlRoot, feature, records) {
  if (records.length === 0) return;
  refuseLink(linkOf(repoFolders(controlRoot)));
  appendLines(featureFile(controlRoot, feature), records.map((r) => ({ v: 1, seq: r.seq, type: r.type, prefix: r.prefix, event: r.event })));
}

/** Byte size of the seal file of a feature (0 when it is missing): the cache of the control record keeps it. */
function size(controlRoot, feature) {
  try {
    return fs.statSync(featureFile(controlRoot, feature)).size;
  } catch (err) {
    return 0;
  }
}

/** The seals of a feature by ledger seq: seq -> [seal], oldest first. A ledger that was set aside and made again keeps its old seals. */
function seals(controlRoot, feature) {
  const bySeq = new Map();
  if (linkOf(repoFolders(controlRoot))) return bySeq;
  for (const row of readLines(featureFile(controlRoot, feature))) {
    const ok = row.v === 1 && Number.isInteger(row.seq) && typeof row.type === 'string' && typeof row.prefix === 'string'
      && row.event !== null && typeof row.event === 'object' && row.event.seq === row.seq && row.event.type === row.type;
    if (ok) bySeq.set(row.seq, (bySeq.get(row.seq) || []).concat(row));
  }
  return bySeq;
}

/**
 * A verify function for the ledger of a feature folder: typed-only event -> its sealed copy, or null.
 * <remarks>marks are the ledger prefix hashes of ledger.read. A seal counts only for the same seq, type and ledger bytes before the line.</remarks>
 */
function verifier(featureDir, marks) {
  const bySeq = seals(path.dirname(featureDir), path.basename(featureDir));
  const known = marks || {};
  return (event) => {
    const fits = (bySeq.get(event.seq) || []).filter((row) => row.type === event.type && row.prefix === known[event.seq]);
    return fits.length > 0 ? fits[fits.length - 1].event : null;
  };
}

/** Typed-only ledger events that have no seal: [{ seq, type }]. A hit is a sign of a forged line. */
function unsealed(featureDir, read) {
  const verify = verifier(featureDir, read.marks);
  return read.events.filter((event) => isTypedOnly(event.type) && !verify(event)).map((event) => ({ seq: event.seq, type: event.type }));
}

/**
 * Record typed lessons decisions in the personal protected folder: one entry { sub, ids, t, ... } or a list, in one write.
 * <remarks>The readers of the lessons take the state and the level of a lesson only from the rows saved, retired, promoted and leveled.</remarks>
 */
function recordLesson(personal, entry) {
  const list = (Array.isArray(entry) ? entry : [entry]).map((row) => Object.assign({ v: 1 }, row));
  if (list.length === 0) return;
  refuseLink(linkOf([personalDir(personal)]));
  appendLines(path.join(personalDir(personal), LESSONS), list);
}

/** Append rows to a file of the personal protected folder. Throws like seal. */
function appendPersonal(personal, name, list) {
  refuseLink(linkOf([personalDir(personal)]));
  appendLines(path.join(personalDir(personal), name), list);
}

/** Typed lessons decisions, oldest first: [{ sub, ids, session, t }]. */
function lessonDecisions(personal) {
  if (linkOf([personalDir(personal)])) return [];
  return readLines(path.join(personalDir(personal), LESSONS))
    .filter((row) => row.v === 1 && typeof row.sub === 'string' && Array.isArray(row.ids));
}

module.exports = { repoDir, personalDir, featureFile, repoFolders, linkOf, seal, size, seals, verifier, unsealed, recordLesson, lessonDecisions, appendPersonal, readLines, REPO_DIR, PERSONAL_DIR };
