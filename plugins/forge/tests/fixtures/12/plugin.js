'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const catalogue = require('../../../scripts/lib/catalogue');

const REAL_ROOT = path.resolve(__dirname, '..', '..', '..');

/** A copy of the shipped catalogue that a test may change. */
function shipped() {
  return JSON.parse(fs.readFileSync(path.join(REAL_ROOT, 'rules', 'catalogue.json'), 'utf8'));
}

function put(root, rel, text) {
  const file = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function listed(cat) {
  const out = [];
  for (const row of cat.guides) out.push(`guides/${row.name}.md`);
  for (const row of cat.templates) out.push(row.folder ? `templates/${row.name}/keep.txt` : `templates/${row.name}`);
  for (const row of cat.commands) out.push(`scripts/commands/${row.name}.js`);
  for (const row of cat.gates) out.push(`scripts/gates/${row.module}.js`);
  return out;
}

/**
 * A complete plugin copy in a temp folder, written from a catalogue object: { root, cat, put, remove, cleanup }.
 * options: { version (plugin.json), eol ('\r\n' for a CRLF checkout), skip: [relative paths that are not written] }.
 */
function makePlugin(cat, options) {
  const opts = Object.assign({ version: '1.0.0', eol: '\n', skip: [] }, options);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge plugin 12 ')));
  const files = Object.assign({}, catalogue.renderAll(cat));
  files['rules/RULES.md'] = fs.readFileSync(path.join(REAL_ROOT, 'rules', 'RULES.md'), 'utf8');
  files['rules/catalogue.json'] = JSON.stringify(cat, null, 2) + '\n';
  for (const rel of listed(cat)) files[rel] = 'fixture\n';
  if (opts.version) files['.claude-plugin/plugin.json'] = JSON.stringify({ name: 'forge', version: opts.version }) + '\n';
  for (const rel of Object.keys(files)) {
    if (!opts.skip.includes(rel)) put(root, rel, files[rel].replace(/\r?\n/g, opts.eol));
  }
  return {
    root,
    cat,
    put: (rel, text) => put(root, rel, text),
    remove: (rel) => fs.rmSync(path.join(root, ...rel.split('/')), { recursive: true, force: true }),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

/** Frontmatter keys and the body of a skill or agent file: { head: { key: value }, keys: [key], body: [line], lines: [line] }. */
function parseFile(text) {
  const lines = String(text).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const end = lines.indexOf('---', 1);
  const head = {};
  const keys = [];
  if (lines[0] === '---' && end > 0) {
    for (const line of lines.slice(1, end)) {
      const at = line.indexOf(':');
      if (at === -1) continue;
      keys.push(line.slice(0, at));
      head[line.slice(0, at)] = line.slice(at + 1).trim();
    }
  }
  return { head, keys, body: end > 0 ? lines.slice(end + 1) : lines, lines };
}

module.exports = { REAL_ROOT, shipped, makePlugin, parseFile };
