'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const uiInit = require('../../../scripts/lib/ui-init');

const CLEAN = path.join(__dirname, 'clean');
const LIST = 'screens/SC-001-invoice-list.html';
const DETAIL = 'screens/SC-002-invoice-detail.html';

/** A temp copy of the clean feature with the runtime in place: { root, uiDir, ctx, read, write, replace, json, rm, cleanup }. */
function cleanCopy() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-ui-')));
  fs.cpSync(CLEAN, root, { recursive: true });
  const uiDir = path.join(root, 'docs', 'inv', 'ui');
  const ctx = { uiDir, top: root, specFile: path.join(root, 'docs', 'inv', 'spec.md'), domainFile: path.join(root, 'docs', 'domain.md') };
  uiInit.copyRuntime(ctx);
  const file = (rel) => (rel.startsWith('docs/') ? path.join(root, ...rel.split('/')) : path.join(uiDir, ...rel.split('/')));
  const read = (rel) => fs.readFileSync(file(rel), 'utf8');
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(file(rel)), { recursive: true });
    fs.writeFileSync(file(rel), text);
  };
  const replace = (rel, from, to) => {
    const text = read(rel);
    if (!text.includes(from)) throw new Error('fixture: "' + from + '" is not in ' + rel);
    write(rel, text.replace(from, to));
  };
  const json = (rel, change) => {
    const value = JSON.parse(read(rel));
    const next = change(value);
    write(rel, JSON.stringify(next === undefined ? value : next, null, 2) + '\n');
  };
  const rm = (rel) => fs.rmSync(file(rel), { recursive: true, force: true });
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  return { root, uiDir, ctx, read, write, replace, json, rm, cleanup };
}

module.exports = { cleanCopy, CLEAN, LIST, DETAIL };
