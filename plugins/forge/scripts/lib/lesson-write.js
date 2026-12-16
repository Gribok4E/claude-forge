'use strict';
const fs = require('node:fs');
const path = require('node:path');
const causes = require('./causes');
const lessons = require('./lessons');
const lint = require('./lesson-lint');
const metrics = require('./metrics');
const incidents = require('./incidents');
const { withLockSync } = require('./lock');
const protectedStore = require('./protected');

const LOCK = { timeoutMs: 5000, staleMs: 30000 };
const BACKUPS = 10;
const KINDS = ['lesson', 'fact', 'taste', 'check'];
const CHECK_KINDS = ['forbid', 'require', 'together'];
const LEVELS = ['warn', 'block'];
const SRC_ORDER = ['run', 'user', 'text'];
const MAX_FILE_BYTES = 1024 * 1024;
const PENDING_MARK = /<!--\s*forge-lessons-pending v1 next=\d{1,9}\s*-->/;
const TEXT = {
  cap: `lessons: ${lessons.CAP} personal lessons is the limit. Retire one or promote one to a check first.`,
  factCap: `lessons: ${lessons.FACT_CAP} project facts is the limit. Move one to CLAUDE.md or retire one first.`,
  pendingCap: `lessons: ${lessons.PENDING_CAP} candidates wait for the user. Ask the user to run /forge:lessons first.`,
  factRepo: 'lessons: a project fact needs a repo',
  textOnly: 'lessons: this cause is known only from text somebody wrote (ticket, page, tool output). A lesson needs a run result or the user\'s word.',
  from: 'lessons: --from must name an active personal lesson',
  replaces: 'lessons: --replaces must name an active personal lesson',
  noChecks: 'lessons: checks are not part of this plugin version yet (forge stage 2)',
  changed: 'lessons: the incidents changed after the last "forgectl retro". Run forgectl retro again.',
  slotArmed: 'lessons: --slot needs an active forge feature on this branch',
  notShown: (n) => `lessons: /forge:lessons list never showed candidate ${n}. Not saved. Type /forge:lessons list, read it, then accept.`,
  changedSince: (n) => `lessons: candidate ${n} changed after /forge:lessons list showed it. Not saved. Type /forge:lessons list, read it again, then accept.`,
};

function personalOf(ctx) {
  return ctx.personal || ctx.personalDir;
}

function today(ctx) {
  const now = typeof ctx.now === 'function' ? ctx.now() : new Date();
  return now.toISOString().slice(0, 10);
}

/**
 * Write typed decisions to the protected personal folder before the files are written: rows { sub, ids, ... }.
 * Throws under the sandbox (a Bash call): then nothing is saved.
 */
function protect(ctx, rows) {
  const t = (typeof ctx.now === 'function' ? ctx.now() : new Date()).toISOString();
  const list = rows.map((row) => Object.assign({}, row, { ids: row.ids.filter(Boolean), t })).filter((row) => row.ids.length > 0);
  if (list.length > 0) protectedStore.recordLesson(personalOf(ctx), list);
}

/** The records of lessons.md with the state and the level of the protected log over them. */
function personalRecords(ctx, docs) {
  return lessons.applyTyped(recordsOf(docs.lessons), lessons.typedState(personalOf(ctx), docs.rows));
}

function locked(ctx, fn) {
  return withLockSync(path.join(personalOf(ctx), 'locks', 'lessons.lock'), fn, LOCK);
}

function headerOf(kind) {
  return kind === 'pending' ? lessons.HEADERS.pending(1) : lessons.HEADERS[kind];
}

function backupName(file, kind) {
  if (kind !== 'facts') return path.basename(file);
  return `facts-${metrics.sha8(path.dirname(file))}.md`;
}

/** The text of one lessons file as lines: { file, kind, lines, existed, broken }. A damaged file starts again from the header. */
function openDoc(file, kind) {
  const doc = { file, kind, lines: headerOf(kind).split(/\r?\n/), existed: false, broken: false };
  let text = null;
  try {
    const stat = fs.statSync(file);
    doc.existed = true;
    if (stat.isFile() && stat.size <= MAX_FILE_BYTES) text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') doc.existed = true;
  }
  if (!doc.existed) return doc;
  if (text === null || text.includes('\u0000') || !text.includes(lessons.MARKERS[kind])) {
    doc.broken = true;
    return doc;
  }
  doc.lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  return doc;
}

function recordsOf(doc) {
  return lessons.parseFile(doc.lines.join('\n'), doc.kind).lessons;
}

function lineIndex(doc, id) {
  return doc.lines.findIndex((line) => {
    const obj = lessons.parseLine(line);
    return Boolean(obj) && obj.id === String(id) && obj.seal === lessons.seal(obj);
  });
}

function addRecord(doc, record) {
  const line = lessons.formatLine(record);
  while (doc.lines.length > 0 && doc.lines[doc.lines.length - 1] === '') doc.lines.pop();
  if (doc.lines.length > 0 && /^(#|<!--)/.test(doc.lines[doc.lines.length - 1])) doc.lines.push('');
  doc.lines.push(line, '');
  doc.dirty = true;
}

function setRecord(doc, id, record) {
  const at = lineIndex(doc, id);
  if (at === -1) return false;
  if (record) doc.lines[at] = lessons.formatLine(record);
  else doc.lines.splice(at, 1);
  doc.dirty = true;
  return true;
}

function setNext(doc, next) {
  const at = doc.lines.findIndex((line) => PENDING_MARK.test(line));
  const mark = `<!-- forge-lessons-pending v1 next=${next} -->`;
  if (at === -1) doc.lines.splice(1, 0, mark);
  else doc.lines[at] = mark;
  doc.dirty = true;
}

function backup(ctx, doc) {
  const dir = path.join(personalOf(ctx), 'cache', 'backup');
  const base = backupName(doc.file, doc.kind);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const numbers = fs.readdirSync(dir).filter((name) => name.startsWith(base + '.') && /^\d+$/.test(name.slice(base.length + 1)))
    .map((name) => Number(name.slice(base.length + 1))).sort((a, b) => a - b);
  const next = numbers.length > 0 ? numbers[numbers.length - 1] + 1 : 1;
  fs.copyFileSync(doc.file, path.join(dir, `${base}.${next}`));
  for (const old of numbers.slice(0, Math.max(0, numbers.length + 1 - BACKUPS))) fs.rmSync(path.join(dir, `${base}.${old}`), { force: true });
}

function setAside(ctx, doc) {
  let target = `${doc.file}.broken-${today(ctx)}`;
  for (let n = 2; fs.existsSync(target); n += 1) target = `${doc.file}.broken-${today(ctx)}-${n}`;
  fs.copyFileSync(doc.file, target);
}

/** Write a changed document: the old file goes to the backups (a damaged one is copied aside), then a temp file is renamed over it. */
function saveDoc(ctx, doc) {
  if (!doc.dirty) return;
  fs.mkdirSync(path.dirname(doc.file), { recursive: true, mode: 0o700 });
  if (doc.existed && doc.broken) setAside(ctx, doc);
  else if (doc.existed) backup(ctx, doc);
  const temp = `${doc.file}.tmp-${process.pid}-${Date.now()}`;
  let text = doc.lines.join('\n');
  if (!text.endsWith('\n')) text += '\n';
  fs.writeFileSync(temp, text, { mode: 0o600 });
  try {
    fs.renameSync(temp, doc.file);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
  doc.dirty = false;
}

function note(ctx, type, data) {
  if (!ctx.feature || !ctx.feature.control || ctx.feature.control.state !== 'armed' || ctx.feature.control.damaged) return;
  try {
    require('./store').append(ctx, type, data);
  } catch (err) {
    void err;
  }
}

function has(value) {
  return value !== undefined && value !== null && String(value) !== '';
}

function clean(record) {
  const out = {};
  for (const key of Object.keys(record)) if (has(record[key])) out[key] = record[key];
  return out;
}

function stateName(lesson) {
  return lesson.state || 'active';
}

/** The record that holds the same text already: { id, state }, or null. */
function sameText(ctx, docs, text) {
  const want = lessons.norm(text);
  const all = lessons.readAll(ctx);
  for (const lesson of personalRecords(ctx, docs)) {
    if (lesson.id.startsWith('L-') && lessons.norm(lesson.text) === want) return { id: lesson.id, state: stateName(lesson) };
  }
  for (const lesson of recordsOf(docs.pending)) if (lesson.kind !== 'check' && lessons.norm(lesson.text) === want) return { id: lesson.id, state: 'pending' };
  for (const [list, state] of [[all.seed, 'seed'], [all.taste, null], [all.facts, null]]) {
    for (const lesson of list) if (lessons.norm(lesson.text) === want) return { id: lesson.id, state: state || stateName(lesson) };
  }
  return null;
}

function checksLib(ctx) {
  const file = path.join(ctx.pluginRoot || path.resolve(__dirname, '..', '..'), 'scripts', 'lib', 'lesson-checks.js');
  try {
    const lib = fs.existsSync(file) ? require(file) : null;
    return lib && typeof lib.prove === 'function' ? lib : null;
  } catch (err) {
    return null;
  }
}

function yesNo(value) {
  return value ? 'yes' : 'no';
}

function checkProblem(ctx, record, source) {
  if (!source || source.state) return TEXT.from;
  if (!CHECK_KINDS.includes(record.check)) return `lessons: --check is one of ${CHECK_KINDS.join(', ')}`;
  if (!has(record.a) || !has(record.b) || !has(record.bad) || !has(record.good)) return 'lessons: a check needs --a, --b, --bad and --good';
  const lib = checksLib(ctx);
  if (!lib) return TEXT.noChecks;
  const proof = lib.prove(record);
  if (!proof.ok) {
    return `lessons: check not queued. The bad sample must hit and the good sample must not (bad hit: ${yesNo(proof.bad)}, good clean: ${yesNo(proof.good)}).`;
  }
  return null;
}

function bestSrc(group) {
  const found = group.incidents.map((incident) => incident.src || 'text');
  return SRC_ORDER.find((src) => found.includes(src)) || 'text';
}

/** The open slot of the retrospective window: { group } or { refusal }. */
function slotOf(ctx, n, kind) {
  if (!ctx.feature || ctx.feature.control.state !== 'armed') return { refusal: TEXT.slotArmed, code: 3 };
  const retro = incidents.retroFor(ctx);
  const print = retro.window.print;
  const closed = (list) => `lessons: slot ${n} is not open. Open slots: ${list.length > 0 ? list.join(', ') : 'none'}. A retrospective gives at most ${incidents.MAX_SLOTS} candidates.`;
  if (!print) return { refusal: closed([]) };
  const after = retro.all.filter((event) => event.seq > print.seq);
  if (after.some((event) => event.type === 'incident.recorded' && Number.isInteger(event.data.ref))) return { refusal: TEXT.changed };
  const used = after.filter((event) => event.type === 'lesson.queued' && Number.isInteger(event.data.slot)).map((event) => event.data.slot);
  const open = retro.slots.map((group, i) => i + 1).filter((slot) => !used.includes(slot));
  if (!Number.isInteger(n) || !open.includes(n)) return { refusal: closed(open) };
  const group = retro.slots[n - 1];
  if (kind === 'lesson' && group.incidents.every((incident) => incident.src === 'text')) return { refusal: TEXT.textOnly };
  return { group };
}

function recurredTwice(ctx, docs, cause) {
  if (!has(cause) || cause === 'none' || cause === 'other') return null;
  const table = lessons.counters(ctx);
  const hit = personalRecords(ctx, docs).find((lesson) => lesson.id.startsWith('L-') && !lesson.state && lesson.cause === cause && table[lesson.id] && table[lesson.id].recurred >= 2);
  return hit ? hit.id : null;
}

function lintOf(ctx, record) {
  const kind = record.kind;
  if (kind === 'check') return lint.lint(record.text, 'what');
  const terms = kind === 'fact' ? [] : lint.privateTerms(ctx);
  const errors = lint.lint(record.text, kind, { terms });
  const hint = lint.hint(errors, kind);
  const meta = lint.lintMeta(record);
  return errors.concat(meta, hint ? [{ rule: 'hint', msg: hint }] : []);
}

function tasteScope(scope) {
  return causes.load().tasteScopes.includes(scope) ? scope : 'all';
}

function candidateOf(ctx, cand, n) {
  const kind = cand.kind;
  const base = { id: String(n), text: String(cand.text === undefined || cand.text === null ? '' : cand.text).trim(), kind };
  const origin = has(cand.origin) ? cand.origin : has(cand.slot) ? 'retro' : 'user';
  if (kind === 'taste') {
    return clean(Object.assign(base, { scope: tasteScope(cand.scope), origin: 'ui', date: today(ctx) }));
  }
  if (kind === 'fact') {
    return clean(Object.assign(base, { cause: cand.cause, origin, date: today(ctx), slot: cand.slot, repo: metrics.repoHash(ctx), src: cand.src }));
  }
  if (kind === 'check') {
    return clean(Object.assign(base, {
      origin, date: today(ctx), check: cand.check, a: cand.a, b: cand.b, level: 'warn', bad: cand.bad, good: cand.good, from: cand.from, slot: cand.slot,
    }));
  }
  const tagged = lint.fillTags({ kind, text: base.text, stack: cand.stack, role: cand.role, cause: cand.cause });
  return clean(Object.assign(base, {
    stack: tagged.stack, role: tagged.role, cause: tagged.cause, origin, date: today(ctx), trigger: cand.trigger,
    replaces: cand.replaces, slot: cand.slot, src: cand.src,
  }));
}

function docsOf(ctx) {
  const files = lessons.pathsOf(ctx);
  return {
    lessons: openDoc(files.lessons, 'lessons'),
    pending: openDoc(files.pending, 'pending'),
    taste: openDoc(files.taste, 'taste'),
    facts: files.facts ? openDoc(files.facts, 'facts') : null,
  };
}

function nextNumber(doc) {
  const numbers = recordsOf(doc).map((record) => Number(record.id) + 1);
  return Math.max(lessons.pendingNext(doc.lines.join('\n')), 1, ...numbers);
}

function refuse(text, code) {
  return { ok: false, errors: [], refusal: text, code: code || 1 };
}

function queueLocked(ctx, cand) {
  const docs = docsOf(ctx);
  const input = Object.assign({}, cand);
  if (has(input.slot)) {
    const slot = slotOf(ctx, Number(input.slot), input.kind);
    if (slot.refusal) return refuse(slot.refusal, slot.code);
    input.slot = Number(input.slot);
    if (!has(input.cause)) input.cause = slot.group.cause;
    if (!has(input.src)) input.src = bestSrc(slot.group);
  }
  if (input.kind === 'fact' && !ctx.repo) return refuse(TEXT.factRepo);
  const active = personalRecords(ctx, docs).filter((lesson) => lesson.id.startsWith('L-'));
  const source = has(input.from) ? active.find((lesson) => lesson.id === input.from) : null;
  if (input.kind === 'check' && !has(input.text) && source) input.text = source.text;
  const n = nextNumber(docs.pending);
  const record = candidateOf(ctx, input, n);
  const errors = lintOf(ctx, record);
  if (errors.some((e) => e.rule !== 'hint')) return { ok: false, errors };
  if (input.kind === 'check') {
    const problem = checkProblem(ctx, record, source);
    if (problem) return refuse(problem);
  } else {
    const same = sameText(ctx, docs, record.text);
    if (same) return refuse(`lessons: this text exists already as ${same.id} (${same.state})`);
  }
  if (has(record.replaces) && !active.some((lesson) => lesson.id === record.replaces && !lesson.state)) return refuse(TEXT.replaces);
  if (input.kind === 'lesson') {
    const id = recurredTwice(ctx, docs, record.cause);
    if (id) {
      return refuse(`lessons: ${id} has the same cause and came back 2 times. Text did not help. Queue a check (--kind check --from ${id}) or tell the user to retire it.`);
    }
  }
  if (recordsOf(docs.pending).length >= lessons.PENDING_CAP) return refuse(TEXT.pendingCap);
  let line;
  try {
    line = lessons.formatLine(record);
  } catch (err) {
    return { ok: false, errors: [{ rule: 'F1', msg: err.message }] };
  }
  addRecord(docs.pending, record);
  setNext(docs.pending, n + 1);
  saveDoc(ctx, docs.pending);
  note(ctx, 'lesson.queued', clean({ n, kind: record.kind, cause: record.cause, slot: record.slot }));
  return { ok: true, n, line, record };
}

/**
 * Write one candidate to lessons.pending.md: { ok: true, n, line, record }, { ok: false, errors: [{ rule, msg }] } (lint)
 * or { ok: false, errors: [], refusal, code } (another rule). cand = { kind, text, stack, role, cause, trigger, scope, slot, src, replaces, from, check, a, b, bad, good }.
 * @remarks Never writes lessons.md. Takes the lessons lock; throws ELOCKED after 5 s.
 * A taste scope that is not in the list of causes.json (area 10 sends the name of a UI part) is stored as "all".
 */
function queue(ctx, cand) {
  if (!cand || !KINDS.includes(cand.kind)) return refuse(`lessons: --kind is one of ${KINDS.join(', ')}`, 2);
  return locked(ctx, () => queueLocked(ctx, cand));
}

function takenIds(doc) {
  return new Set(recordsOf(doc).map((record) => record.id));
}

function freshId(prefix, text, doc) {
  const taken = takenIds(doc);
  const id = lessons.newId(prefix, text, taken);
  return taken.has(id) ? null : id;
}

function activeCount(ctx, docs) {
  return personalRecords(ctx, docs).filter((lesson) => lesson.id.startsWith('L-') && !lesson.state).length;
}

function acceptLesson(ctx, docs, cand) {
  const record = clean({ id: 'L-000000', text: cand.text, stack: cand.stack, role: cand.role, cause: cand.cause, origin: cand.origin, date: today(ctx), trigger: cand.trigger });
  const errors = lint.lint(record.text, 'lesson', { terms: lint.privateTerms(ctx) }).concat(lint.lintMeta(record));
  if (errors.length > 0) return { msg: `lessons: ${cand.id} not saved. ${errors[0].rule}: ${errors[0].msg}` };
  const old = has(cand.replaces) ? personalRecords(ctx, docs).find((lesson) => lesson.id === cand.replaces && !lesson.state) : null;
  if (activeCount(ctx, docs) - (old ? 1 : 0) >= lessons.CAP) return { msg: TEXT.cap };
  record.id = freshId('L', record.text, docs.lessons);
  if (!record.id) return { msg: `lessons: this text exists already as ${lessons.newId('L', record.text)} (saved)` };
  if (old) setRecord(docs.lessons, old.id, Object.assign({}, old, { state: 'retired', seal: undefined }));
  addRecord(docs.lessons, record);
  const rows = [{ sub: 'saved', ids: [record.id], hashes: { [record.id]: lessons.textHash(record) } }];
  if (old) rows.push({ sub: 'retired', ids: [old.id] });
  return { id: record.id, line: lessons.formatLine(record), rows };
}

function acceptTaste(ctx, docs, cand) {
  const record = clean({ id: 'T-000000', text: cand.text, scope: cand.scope, origin: cand.origin, date: today(ctx) });
  const errors = lint.lint(record.text, 'taste', { terms: lint.privateTerms(ctx) }).concat(lint.lintMeta(record));
  if (errors.length > 0) return { msg: `lessons: ${cand.id} not saved. ${errors[0].rule}: ${errors[0].msg}` };
  record.id = freshId('T', record.text, docs.taste);
  if (!record.id) return { msg: `lessons: this text exists already as ${lessons.newId('T', record.text)} (saved)` };
  addRecord(docs.taste, record);
  return { id: record.id, line: lessons.formatLine(record) };
}

function acceptFact(ctx, docs, cand) {
  if (!docs.facts || !ctx.repo || cand.repo !== metrics.repoHash(ctx)) return { msg: `lessons: candidate ${cand.id} is a fact of another repo. Accept it there.` };
  const record = clean({ id: 'F-000000', text: cand.text, cause: cand.cause, origin: cand.origin, date: today(ctx) });
  const errors = lint.lint(record.text, 'fact').concat(lint.lintMeta(record));
  if (errors.length > 0) return { msg: `lessons: ${cand.id} not saved. ${errors[0].rule}: ${errors[0].msg}` };
  if (recordsOf(docs.facts).filter((fact) => !fact.state).length >= lessons.FACT_CAP) return { msg: TEXT.factCap };
  record.id = freshId('F', record.text, docs.facts);
  if (!record.id) return { msg: `lessons: this text exists already as ${lessons.newId('F', record.text)} (saved)` };
  addRecord(docs.facts, record);
  return { id: record.id, line: lessons.formatLine(record) };
}

function acceptCheck(ctx, docs, cand) {
  const source = personalRecords(ctx, docs).find((lesson) => lesson.id === cand.from);
  const problem = checkProblem(ctx, cand, source);
  if (problem) return { msg: problem.replace('check not queued', `${cand.id} not saved`) };
  const record = clean(Object.assign({}, source, {
    state: 'check', check: cand.check, a: cand.a, b: cand.b, level: LEVELS.includes(cand.level) ? cand.level : 'warn', bad: cand.bad, good: cand.good, seal: undefined,
  }));
  setRecord(docs.lessons, source.id, record);
  const row = { sub: 'promoted', ids: [source.id], hashes: { [source.id]: lessons.textHash(record) } };
  for (const key of ['check', 'a', 'b', 'bad', 'good', 'level']) row[key] = record[key];
  return { id: source.id, line: lessons.formatLine(record), rows: [row] };
}

const ACCEPT = { lesson: acceptLesson, taste: acceptTaste, fact: acceptFact, check: acceptCheck };

function saveAll(ctx, docs) {
  for (const key of ['lessons', 'taste', 'facts', 'pending']) if (docs[key]) saveDoc(ctx, docs[key]);
}

/**
 * Save candidates by number: { saved: [{ n, id, line }], refused: [{ n, msg }] }.
 * A lesson goes to lessons.md, a taste line to taste.md, a fact to facts.md of this repo, a check rewrites its lesson.
 * @remarks Takes the lessons lock; throws ELOCKED after 5 s. Call it only from a command the user typed.
 */
function accept(ctx, numbers) {
  return locked(ctx, () => {
    const docs = docsOf(ctx);
    const out = { saved: [], refused: [] };
    const rows = [];
    docs.rows = rows;
    const shown = lessons.shownHashes(personalOf(ctx));
    for (const raw of numbers) {
      const n = String(raw);
      const cand = recordsOf(docs.pending).find((record) => record.id === n);
      if (!cand) {
        out.refused.push({ n, msg: `lessons: no candidate ${n}` });
        continue;
      }
      if (!shown.has(n)) {
        out.refused.push({ n, msg: TEXT.notShown(n) });
        continue;
      }
      if (shown.get(n) !== lessons.candidateHash(cand)) {
        out.refused.push({ n, msg: TEXT.changedSince(n) });
        continue;
      }
      let result;
      try {
        result = (ACCEPT[cand.kind] || acceptLesson)(ctx, docs, cand);
      } catch (err) {
        if (err.code !== 'ELESSON') throw err;
        result = { msg: `lessons: ${n} not saved. F1: ${err.message}` };
      }
      if (result.msg) {
        out.refused.push({ n, msg: result.msg });
        continue;
      }
      setRecord(docs.pending, n, null);
      out.saved.push({ n, id: result.id, line: result.line });
      rows.push(...(result.rows || [{ sub: 'saved', ids: [result.id] }]));
    }
    protect(ctx, rows);
    saveAll(ctx, docs);
    for (const item of out.saved) note(ctx, 'lesson.saved', { action: 'accept', id: item.id, n: Number(item.n) });
    return out;
  });
}

/**
 * Record the pending candidates a typed list shows: one protected row "shown" with the full hash of each. accept refuses a candidate without one, or one that differs from it.
 * <remarks>Call it only from the typed list (a hook). It throws under the sandbox, so a Bash call cannot record what the user saw.</remarks>
 */
function markShown(ctx, records) {
  const list = (records || []).filter((record) => record && has(record.id));
  if (list.length === 0) return;
  const hashes = {};
  for (const record of list) hashes[String(record.id)] = lessons.candidateHash(record);
  protect(ctx, [{ sub: 'shown', ids: list.map((record) => String(record.id)), hashes }]);
}

/** Remove candidates and write a tombstone for the cause of each: { ok, lines, errors }. */
function drop(ctx, numbers) {
  return locked(ctx, () => {
    const docs = docsOf(ctx);
    const out = { ok: true, lines: [], errors: [] };
    const dropped = [];
    for (const raw of numbers) {
      const n = String(raw);
      const cand = recordsOf(docs.pending).find((record) => record.id === n);
      if (!cand) {
        out.errors.push(`lessons: no candidate ${n}`);
        continue;
      }
      setRecord(docs.pending, n, null);
      dropped.push(cand);
      out.lines.push(`dropped ${n}: ${cand.text}`);
    }
    saveDoc(ctx, docs.pending);
    for (const cand of dropped) {
      if (has(cand.cause) && cand.cause !== 'none') {
        const warning = metrics.append(ctx, { v: 1, rec: 'lesson', t: ctx.now().toISOString(), ev: 'dropped', cause: cand.cause, key: metrics.sha8(lessons.norm(cand.text)) });
        if (warning) out.lines.push(warning);
      }
      note(ctx, 'lesson.saved', { action: 'drop', n: Number(cand.id) });
    }
    out.ok = out.errors.length === 0;
    return out;
  });
}

function retireOne(ctx, docs, id, seedIds) {
  if (/^S-\d{2}$/.test(id)) {
    if (!seedIds.includes(id)) return null;
    if (lineIndex(docs.lessons, id) === -1) addRecord(docs.lessons, { id, text: 'muted', origin: 'user', date: today(ctx), state: 'muted' });
    return `muted ${id} (seed lesson)`;
  }
  const doc = id.startsWith('T-') ? docs.taste : id.startsWith('F-') ? docs.facts : docs.lessons;
  const records = doc === docs.lessons ? personalRecords(ctx, docs) : doc ? recordsOf(doc) : [];
  const record = records.find((item) => item.id === id) || null;
  if (!record) return null;
  if (record.state !== 'retired') setRecord(doc, id, Object.assign({}, record, { state: 'retired', seal: undefined }));
  return `retired ${id}: ${record.text}`;
}

/** Retire personal lessons, checks, taste lines and facts; mute seed lessons: { ok, lines, errors }. */
function retire(ctx, ids) {
  return locked(ctx, () => {
    const docs = docsOf(ctx);
    const seedIds = lessons.readAll(ctx).seed.map((lesson) => lesson.id);
    const out = { ok: true, lines: [], errors: [] };
    const done = [];
    for (const raw of ids) {
      const id = String(raw);
      const line = retireOne(ctx, docs, id, seedIds);
      if (line) {
        out.lines.push(line);
        done.push(id);
      } else {
        out.errors.push(`lessons: no lesson ${id}`);
      }
    }
    protect(ctx, [{ sub: 'retired', ids: done }]);
    saveAll(ctx, docs);
    for (const id of done) note(ctx, 'lesson.saved', { action: 'retire', id });
    out.ok = out.errors.length === 0;
    return out;
  });
}

/** Set a check to "warn" or "block": { ok, lines, errors }. */
function setLevel(ctx, id, level) {
  if (!LEVELS.includes(level)) return { ok: false, lines: [], errors: [`lessons: the level is one of ${LEVELS.join(', ')}`] };
  return locked(ctx, () => {
    const docs = docsOf(ctx);
    const record = personalRecords(ctx, docs).find((item) => item.id === String(id));
    if (!record) return { ok: false, lines: [], errors: [`lessons: no lesson ${id}`] };
    if (record.state !== 'check') return { ok: false, lines: [], errors: [`lessons: ${id} is not a check`] };
    protect(ctx, [{ sub: 'leveled', ids: [record.id], level }]);
    setRecord(docs.lessons, record.id, Object.assign({}, record, { level, seal: undefined }));
    saveDoc(ctx, docs.lessons);
    note(ctx, 'lesson.saved', { action: 'level', id: record.id });
    return { ok: true, lines: [`${record.id} is now level ${level}`], errors: [] };
  });
}

/** A clean seed line of a personal lesson for the plugin author: { ok, line, errors }. Writes nothing. */
function exportLine(ctx, id) {
  const record = lessons.readAll(ctx).personal.find((item) => item.id === String(id));
  if (!record) return { ok: false, line: null, errors: [`lessons: no lesson ${id}`] };
  const errors = lint.lint(record.text, 'lesson', { terms: lint.privateTerms(ctx) }).concat(lint.lintMeta(record));
  if (errors.length > 0) return { ok: false, line: null, errors: errors.map((e) => `lessons: not exported. ${e.rule}: ${e.msg}`) };
  const parts = ['S-NN', record.text, 'stack=' + (record.stack || 'all'), 'role=' + (record.role || 'main'), 'cause=' + (record.cause || 'none'), 'origin=seed'];
  if (has(record.trigger)) parts.push('trigger=' + record.trigger);
  return { ok: true, line: parts.join(' | '), errors: [] };
}

module.exports = { queue, accept, markShown, drop, retire, setLevel, exportLine, openDoc, saveDoc, TEXT, KINDS, LEVELS, BACKUPS };
