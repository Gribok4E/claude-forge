'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const uiScan = require('../scripts/lib/ui-scan');
const { CLEAN, LIST } = require('./fixtures/10-frontend-track/helper');

const PAGE = '<!doctype html>\n<html lang="en">\n<body>\n<main>\n<h1 data-ui="title">Hello &amp; welcome</h1>\n<p>One <b>bold</b> word</p>\n<input type="text" disabled>\n</main>\n</body>\n</html>\n';

test('ui-scan: clean, the fixture screen has no error and its anchors have lines', () => {
  const html = fs.readFileSync(path.join(CLEAN, 'docs', 'inv', 'ui', ...LIST.split('/')), 'utf8');
  const result = uiScan.scan(html, LIST);
  assert.deepEqual(result.errors, []);
  assert.equal(result.doctype, true);
  const anchors = uiScan.anchors(result.root);
  assert.deepEqual(anchors.map((item) => item.ui), ['product', 'title', 'count', 'loading', 'load-error', 'empty', 'rows', 'total', 'footer']);
  const title = anchors.find((item) => item.ui === 'title');
  assert.equal(html.split('\n')[title.line - 1].includes('data-ui="title"'), true);
});

test('ui-scan: tree, text, entities, void tags and helpers', () => {
  const { root, errors } = uiScan.scan(PAGE, 'page.html');
  assert.deepEqual(errors, []);
  const all = uiScan.elements(root);
  assert.deepEqual(all.map((node) => node.tag), ['html', 'body', 'main', 'h1', 'p', 'b', 'input']);
  const h1 = all.find((node) => node.tag === 'h1');
  assert.equal(uiScan.textOf(h1), 'Hello & welcome');
  assert.equal(h1.line, 5);
  assert.equal(uiScan.textOf(all.find((node) => node.tag === 'p')), 'One bold word');
  assert.equal(all.find((node) => node.tag === 'input').attrs.disabled, '');
  assert.equal(uiScan.closest(h1, (node) => node.tag === 'main').tag, 'main');
  assert.equal(uiScan.closest(h1, (node) => node.tag === 'table'), null);
  let count = 0;
  uiScan.walk(root, () => { count += 1; });
  assert.ok(count > all.length);
});

test('ui-scan: CRLF and a BOM give the same tree and lines', () => {
  const plain = uiScan.scan(PAGE, 'a.html');
  const windows = uiScan.scan('﻿' + PAGE.replace(/\n/g, '\r\n'), 'a.html');
  assert.deepEqual(windows.errors, []);
  assert.deepEqual(uiScan.elements(windows.root).map((node) => node.tag + ':' + node.line), uiScan.elements(plain.root).map((node) => node.tag + ':' + node.line));
});

test('ui-scan: unclosed tag is reported with file and line', () => {
  const { errors } = uiScan.scan('<!doctype html>\n<html lang="en">\n<body>\n<div>\n<p>text</p>\n</body>\n</html>\n', 'x.html');
  assert.ok(errors.some((line) => line === 'x.html:6 </body> does not close <div> opened at line 4'), errors.join('\n'));
});

test('ui-scan: stray "<" is reported', () => {
  const { errors } = uiScan.scan('<!doctype html>\n<html lang="en"><body><p>1 < 2</p></body></html>', 'x.html');
  assert.deepEqual(errors, ['x.html:2 stray "<"']);
});

test('ui-scan: single quotes are outside the subset', () => {
  const { errors } = uiScan.scan("<!doctype html>\n<html lang=\"en\"><body>\n<p class='a'>x</p>\n</body></html>", 'x.html');
  assert.deepEqual(errors, ['x.html:3 <p>: attribute outside the subset (write name="value")']);
});

test('ui-scan: missing doctype, attribute twice, open comment and broken input never throw', () => {
  assert.ok(uiScan.scan('<html lang="en"></html>', 'x.html').errors.includes('x.html:1 "<!doctype html>" is missing'));
  assert.ok(uiScan.scan('<!doctype html><p id="a" id="b"></p>', 'x.html').errors.some((line) => /attribute "id" twice/.test(line)));
  assert.ok(uiScan.scan('<!doctype html><!-- open', 'x.html').errors.some((line) => /comment is not closed/.test(line)));
  for (const text of ['', undefined, '<', '<p', '</p', '<script>x', '<p a=>']) assert.ok(Array.isArray(uiScan.scan(text, 'x.html').errors));
  assert.equal(uiScan.scan('<!doctype html><script src="a.js"></script><style>.a{}</style>', 'x.html').errors.length, 0);
});
