'use strict';

const USAGE = 'usage: /forge:lessons [list | accept <ids> | retire <ids>]';
const ADD_TEXT = '"add" is not typed here. Tell Claude the lesson in chat; Claude records a candidate with forgectl lessons queue --kind lesson --text "<text>"; then type /forge:lessons accept <id>.';
const MISSING = 'lessons are not part of this plugin version yet. Nothing changed.';

function refusal(code, text, lines) {
  return { ok: false, code, text, lines: lines || [] };
}

function precheck(args) {
  return args[0] === 'add' ? refusal('T13', ADD_TEXT) : null;
}

function strings(list) {
  return (Array.isArray(list) ? list : []).map(String);
}

async function byTypedModule(mod, ctx, args) {
  const result = (await mod.run(ctx, args)) || {};
  const lines = strings(result.lines);
  if (!result.code) return { ok: true, head: args[0] || 'list', lines };
  const code = result.code === 2 ? 'T00' : 'T12';
  return refusal(code, lines[0] || (code === 'T00' ? USAGE : 'the lessons command failed.'), lines.slice(1));
}

async function byLibrary(lib, ctx, args) {
  const sub = args[0] || 'list';
  const ids = args.slice(1);
  if (sub === 'list' && ids.length === 0 && typeof lib.report === 'function') {
    return { ok: true, head: 'list', lines: strings(await lib.report(ctx.personal)) };
  }
  if ((sub !== 'accept' && sub !== 'retire') || ids.length === 0 || typeof lib[sub] !== 'function') return refusal('T00', USAGE);
  const rows = (await lib[sub](ctx.personal, ids)) || [];
  const lines = rows.map((row) => String(row.line || `${row.id}: ${row.ok ? 'ok' : 'unknown id'}`));
  const bad = rows.find((row) => !row.ok);
  if (bad) return refusal('T12', `unknown id ${bad.id}`, lines);
  return { ok: true, head: sub, lines };
}

/** /forge:lessons: every sub-command goes to the lessons library of area 08. */
async function run(ctx, args, info) {
  const loadLib = info && typeof info.loadLib === 'function'
    ? info.loadLib
    : (name) => require('../commands/propose').lib.optionalLib(ctx, name);
  if (args[0] === 'add') return refusal('T13', ADD_TEXT);
  const typed = loadLib('lessons-typed');
  if (typed && typeof typed.run === 'function') return byTypedModule(typed, ctx, args);
  const lib = loadLib('lessons');
  if (lib && (typeof lib.report === 'function' || typeof lib.accept === 'function')) return byLibrary(lib, ctx, args);
  return refusal('T16', MISSING);
}

module.exports = { name: 'lessons', usage: USAGE, example: '/forge:lessons accept 14', precheck, run };
