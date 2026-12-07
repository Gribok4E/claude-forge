'use strict';
const fs = require('node:fs');
const path = require('node:path');
const stacklint = require('../lib/stacklint');
const sectiontable = require('../lib/sectiontable');

const USAGE = 'forgectl stacklint [--changed <base>] [--json] | forgectl stacklint tools';
const MAX_LINES = 40;
const NOTHING = 'stacklint: no stack, launcher or test file found. Nothing was checked (not verified).';
const NO_TABLE = 'stacklint tools: design.md has no "Tools and downloads" table.';

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function usage() {
  return refusal(2, 'forgectl stacklint: usage: ' + USAGE);
}

function parse(argv) {
  const opts = { changed: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--json') opts.json = true;
    else if (argv[i] === '--changed' && argv[i + 1] && !String(argv[i + 1]).startsWith('-')) opts.changed = argv[i += 1];
    else throw usage();
  }
  return opts;
}

/** The printed lines of a stacklint result, at most 40. */
function render(result) {
  if (result.result === 'skipped') return [NOTHING];
  const fails = result.findings.filter((f) => f.level === 'fail');
  const warns = result.findings.filter((f) => f.level === 'warn');
  const lines = [`stacklint ${result.result}  ${result.files} files  ${fails.length} fail  ${warns.length} warn  ${result.allowed.length} allowed`];
  const rows = fails.map((f) => ` FAIL ${f.rule} ${f.file}:${f.line}  ${f.text}`)
    .concat(warns.map((f) => ` warn ${f.rule} ${f.file}:${f.line}  ${f.text}`))
    .concat(result.allowed.map((a) => ` allowed ${a.rule} ${a.file}:${a.line} (${a.reason})`));
  const room = MAX_LINES - 2;
  if (rows.length > room) {
    const cut = rows.length - (room - 1);
    rows.splice(room - 1, rows.length, ` ... ${cut} more, full list in the record`);
  }
  return lines.concat(rows, [` record: ${result.record}`]);
}

function designText(ctx) {
  const rel = `${ctx.feature.docsRel}/design.md`;
  try {
    return fs.readFileSync(path.join(ctx.repo.top, ...rel.split('/')), 'utf8');
  } catch (err) {
    const found = require('../lib/approved').textOf(ctx, rel);
    return found ? found.text : null;
  }
}

function onPath(command, env) {
  const exts = process.platform === 'win32' ? (env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : [''];
  const dirs = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  return dirs.some((dir) => exts.some((ext) => {
    try {
      return fs.statSync(path.join(dir, command + ext)).isFile();
    } catch (err) {
      return false;
    }
  }));
}

/** Check each tools row on this machine: checkTools(rows, env, dockerq) -> [{ name, install, state: 'here'|'missing'|'not checked' }]. Runs no install. */
function checkTools(rows, env, dockerq) {
  return rows.map((row) => {
    const out = { name: row.name, install: row.install, state: 'not checked' };
    if (/[<>]/.test(row.name)) return out;
    const image = stacklint.imageRef(row);
    if (image) {
      out.state = dockerq.imagePresent(image, env) ? 'here' : 'missing';
      return out;
    }
    const command = row.name.trim().split(/\s+/)[0].toLowerCase();
    if (/^[a-z0-9][a-z0-9._-]*$/.test(command)) out.state = onPath(command, env) ? 'here' : 'missing';
    return out;
  });
}

function tools(ctx, testOptions) {
  const text = designText(ctx);
  const part = text === null ? null : sectiontable.section(text, 'Tools and downloads');
  const rows = part ? stacklint.readTools(text) : [];
  if (rows.length === 0) throw refusal(1, NO_TABLE);
  const env = Object.assign({}, process.env, ctx.env, testOptions && testOptions.env);
  const dockerq = (testOptions && testOptions.dockerq) || require('../lib/dockerq');
  const checked = checkTools(rows, env, dockerq);
  const missing = checked.filter((r) => r.state === 'missing');
  const unknown = checked.filter((r) => r.state === 'not checked');
  const lines = [`stacklint tools: ${rows.length} rows, ${missing.length} missing, ${unknown.length} not checked. Forge installs nothing.`];
  for (const row of missing.slice(0, 30)) lines.push(` missing ${row.name}  install: ${row.install || '(no command in the table)'}`);
  if (unknown.length) lines.push(` not checked: ${unknown.map((r) => r.name).join('; ').slice(0, 300)}`);
  ctx.out.lines(lines);
  return 0;
}

module.exports = {
  name: 'stacklint',
  summary: 'Check stack, launcher and test files against the stack rules SL01 to SL14',
  usage: USAGE,
  render,
  checkTools,
  run(ctx, argv, testOptions) {
    if (argv[0] === 'tools') {
      if (argv.length > 1) throw usage();
      return tools(ctx, testOptions);
    }
    const opts = parse(argv);
    let result;
    try {
      result = stacklint.run(ctx, { changed: opts.changed });
    } catch (err) {
      if (err && err.code === 'EGIT') throw refusal(1, `stacklint: ${err.message}. Nothing was checked.`);
      throw err;
    }
    if (opts.json) ctx.out.line(JSON.stringify(Object.assign({ record: result.record }, result.data)));
    else ctx.out.lines(render(result));
    return result.ok ? 0 : 1;
  },
};
