'use strict';
const test = require('node:test');
const assert = require('node:assert');
const productLint = require('../scripts/lib/ui-product-lint');
const product = require('../scripts/lib/ui-product');

const KIT = new Set(['kit-button', 'kit-badge', 'kit-badge--warning']);

function lines(rel, text) {
  const result = productLint.lintFile(rel, text, KIT);
  return { lines: result.problems.map((p) => `${p.rule} ${p.file}:${p.line} ${p.msg}`), skipped: result.skipped };
}

test('ui-product: P01 colour literals in CSS, hex and colour functions; named colours are not checked', () => {
  const got = lines('a.css', '.a {\n  color: #e11d48;\n  background: rgb(1, 2, 3);\n  border-color: red;\n  outline-color: oklch(0.5 0.1 20);\n}\n');
  assert.deepStrictEqual(got.lines, [
    'P01 a.css:2 colour literal "#e11d48" in "color" (use a token: var(--color-...))',
    'P01 a.css:3 colour literal "rgb(1, 2, 3)" in "background" (use a token: var(--color-...))',
    'P01 a.css:5 colour literal "oklch(0.5 0.1 20)" in "outline-color" (use a token: var(--color-...))',
  ]);
});

test('ui-product: P02 size literals; 0 with a unit, var() fallbacks, comments and media queries are allowed', () => {
  const css = [
    '/* padding: 14px; color: #fff */',
    '@media (min-width: 768px) {',
    '  .a { padding: 14px; margin: 0px; width: var(--size-4, 12px); }',
    '}',
    '@container (max-width: 40rem) { .b { gap: 0.5rem; } }',
    '$space: 12px;',
  ].join('\n') + '\n';
  assert.deepStrictEqual(lines('a.scss', css).lines, [
    'P02 a.scss:3 size literal "14px" in "padding" (use a token)',
    'P02 a.scss:5 size literal "0.5rem" in "gap" (use a token)',
  ]);
  assert.deepStrictEqual(lines('b.scss', '.a {\n  // color: #fff;\n  top: 1em; // 2px\n}\n').lines, ['P02 b.scss:3 size literal "1em" in "top" (use a token)']);
});

test('ui-product: P03 unknown kit class in a CSS selector and in markup class lists', () => {
  assert.deepStrictEqual(lines('a.css', '.kit-button:hover .kit-buton { color: var(--c); }\n').lines, ['P03 a.css:1 class "kit-buton" is not in the approved kit']);
  const html = '<span class="kit-badge kit-badge--warnning">x</span>\n<p class=\'kit-button my-own\'>y</p>\n<!-- <i class="kit-gone"></i> -->\n';
  assert.deepStrictEqual(lines('a.html', html).lines, ['P03 a.html:1 class "kit-badge--warnning" is not in the approved kit']);
  assert.deepStrictEqual(lines('a.tsx', 'const a = <b className="kit-nope" />;\nconst b = <b className={\'kit-also-nope\'} />;\n').lines, [
    'P03 a.tsx:1 class "kit-nope" is not in the approved kit',
    'P03 a.tsx:2 class "kit-also-nope" is not in the approved kit',
  ]);
});

test('ui-product: style blocks and style attributes in markup; class lists built at run time are skipped', () => {
  const cshtml = [
    '<style>',
    '  .total { color: #e11d48; }',
    '</style>',
    '<div class="@Model.Css" style="padding: 8px; color: var(--color-text)">a</div>',
    '<div class="kit-button @extra">b</div>',
  ].join('\n') + '\n';
  const got = lines('Pages/Invoices.cshtml', cshtml);
  assert.deepStrictEqual(got.lines, [
    'P01 Pages/Invoices.cshtml:2 colour literal "#e11d48" in "color" (use a token: var(--color-...))',
    'P02 Pages/Invoices.cshtml:4 size literal "8px" in a style attribute (use a token)',
  ]);
  assert.strictEqual(got.skipped, 2);
  const tsx = lines('List.tsx', 'export const L = () => <div className={styles.row} style={{ padding: \'8px\', color: "#fff" }} />;\n');
  assert.deepStrictEqual(tsx.lines, [
    'P02 List.tsx:1 size literal "8px" in a style attribute (use a token)',
    'P01 List.tsx:1 colour literal "#fff" in a style attribute (use a token: var(--color-...))',
  ]);
  assert.strictEqual(tsx.skipped, 1);
});

test('ui-product: sabotage, a P01 check that does nothing misses the seeded colour', () => {
  const real = productLint.CHECKS.P01;
  productLint.CHECKS.P01 = () => [];
  try {
    assert.deepStrictEqual(lines('site.scss', '.total { color: #e11d48 }\n').lines, []);
  } finally {
    productLint.CHECKS.P01 = real;
  }
  assert.deepStrictEqual(lines('site.scss', '.total { color: #e11d48 }\n').lines, ['P01 site.scss:1 colour literal "#e11d48" in "color" (use a token: var(--color-...))']);
});

test('ui-product: which changed files are read', () => {
  const config = { tokens: 'src/Web/wwwroot/css/forge-tokens.css', roots: ['src/Web'] };
  const keep = productLint.keepFile.bind(null, config);
  assert.deepStrictEqual([
    'src/Web/site.css', 'src/Web/a.scss', 'src/Web/a.html', 'src/Web/a.htm', 'src/Web/a.jsx', 'src/Web/a.tsx', 'src/Web/a.cshtml',
    'src/Web/a.js', 'src/Web/a.razor', 'src/Webby/a.css', 'other/a.css', 'src/Web/wwwroot/css/forge-tokens.css', 'src/Web/a.min.css',
    'src/Web/node_modules/a.css', 'src/Web/bin/a.css', 'src/Web/obj/a.css', 'src/Web/dist/a.css', 'src/Web/vendor/a.css', 'src/Web/wwwroot/lib/a.css',
  ].filter(keep), ['src/Web/site.css', 'src/Web/a.scss', 'src/Web/a.html', 'src/Web/a.htm', 'src/Web/a.jsx', 'src/Web/a.tsx', 'src/Web/a.cshtml']);
});

test('ui-product: product.json shape', () => {
  const docs = 'docs/inv';
  const ok = { v: 1, tokens: 'src/Web/wwwroot/css/forge-tokens.css', copy: 'src/Web/wwwroot/i18n/{locale}.json', roots: ['src/Web'] };
  assert.deepStrictEqual(product.validate(ok, docs), null);
  assert.deepStrictEqual(product.validate(Object.assign({}, ok, { copy: null }), docs), null);
  assert.strictEqual(product.validate(Object.assign({}, ok, { v: 2 }), docs), 'product.json: "v" must be 1');
  assert.strictEqual(product.validate(Object.assign({}, ok, { tokens: 'docs/x.css' }), docs), 'product.json: "tokens" must be a repo path outside docs/: docs/x.css');
  assert.strictEqual(product.validate(Object.assign({}, ok, { tokens: '../x.css' }), docs), 'product.json: "tokens" must be a repo path outside docs/: ../x.css');
  assert.strictEqual(product.validate(Object.assign({}, ok, { tokens: '/abs/x.css' }), docs), 'product.json: "tokens" must be a repo path outside docs/: /abs/x.css');
  assert.strictEqual(product.validate(Object.assign({}, ok, { copy: 'src/i18n/en.json' }), docs), 'product.json: "copy" must be a repo path outside docs/ with {locale} in it, or null: src/i18n/en.json');
  assert.strictEqual(product.validate(Object.assign({}, ok, { roots: [] }), docs), 'product.json: "roots" must be a list of repo paths outside docs/: []');
  assert.strictEqual(product.validate(Object.assign({}, ok, { roots: ['docs/inv/ui'] }), docs), 'product.json: "roots" must be a repo path outside docs/: docs/inv/ui');
  const missing = Object.assign({}, ok);
  delete missing.tokens;
  assert.strictEqual(product.validate(missing, docs), 'product.json: "tokens" must be a repo path outside docs/: (missing)');
});
