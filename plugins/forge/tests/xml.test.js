'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseXml } = require('../scripts/lib/xml.js');

function isExml(fn) {
  assert.throws(fn, (e) => e instanceof Error && e.code === 'EXML' && e.message.length > 0);
}

test('returns the root with name, attrs, children and text', () => {
  const root = parseXml('<a x="1"><b>hi</b><c/></a>');
  assert.strictEqual(root.name, 'a');
  assert.deepStrictEqual(root.attrs, { x: '1' });
  assert.strictEqual(root.children.length, 2);
  assert.deepStrictEqual(root.children[0], { name: 'b', attrs: {}, children: [], text: 'hi' });
  assert.deepStrictEqual(root.children[1], { name: 'c', attrs: {}, children: [], text: '' });
  assert.strictEqual(root.text, '');
});

test('skips the declaration, comments, processing instructions and a doctype', () => {
  const root = parseXml([
    '<?xml version="1.0" encoding="utf-8"?>',
    '<!DOCTYPE a [ <!ENTITY x "y"> ]>',
    '<!-- before <b> -->',
    '<a><?pi some > data?><!-- <c/> --><b/></a>',
    '<!-- after -->',
    '',
  ].join('\n'));
  assert.strictEqual(root.name, 'a');
  assert.deepStrictEqual(root.children.map((c) => c.name), ['b']);
});

test('CDATA is kept raw and joined with the text around it', () => {
  const root = parseXml('<a>x &amp; <![CDATA[<b> & </a> ]] > ]]>y</a>');
  assert.strictEqual(root.text, 'x & <b> & </a> ]] > y');
  assert.strictEqual(root.children.length, 0);
});

test('attributes: single and double quotes, spaces around =, > inside a value', () => {
  const root = parseXml('<a one=\'1 "x"\' two = "it\'s > 2"\n three="3"/>');
  assert.deepStrictEqual(root.attrs, { one: '1 "x"', two: "it's > 2", three: '3' });
});

test('decodes the five standard entities and numeric entities', () => {
  const root = parseXml('<a v="&lt;&gt;&amp;&quot;&apos;&#65;&#x42;&#x1F600;">&lt;b&gt; &amp;amp; &#10;&#xe9;</a>');
  assert.strictEqual(root.attrs.v, '<>&"\'AB\u{1F600}');
  assert.strictEqual(root.text, '<b> &amp; \né');
});

test('keeps an unknown or broken entity as text', () => {
  const root = parseXml('<a>&nbsp; &#xFFFFFFF; a & b &;</a>');
  assert.strictEqual(root.text, '&nbsp; &#xFFFFFFF; a & b &;');
});

test('namespaces stay as plain name prefixes', () => {
  const root = parseXml('<x:a xmlns:x="urn:x" xsi:type="t"><x:b/></x:a>');
  assert.strictEqual(root.name, 'x:a');
  assert.deepStrictEqual(root.attrs, { 'xmlns:x': 'urn:x', 'xsi:type': 't' });
  assert.strictEqual(root.children[0].name, 'x:b');
});

test('removes a BOM and turns CRLF into LF', () => {
  const root = parseXml('\uFEFF<?xml version="1.0"?>\r\n<a k="v">\r\n  <b>one\r\ntwo</b>\r\n</a>\r\n');
  assert.strictEqual(root.name, 'a');
  assert.strictEqual(root.children[0].text, 'one\ntwo');
  assert.ok(!root.text.includes('\r'));
});

test('a line break inside an attribute value becomes a space, an entity one stays', () => {
  const root = parseXml('<a k="one\ntwo&#10;three"/>');
  assert.strictEqual(root.attrs.k, 'one two\nthree');
});

test('direct text of a parent does not hold the text of its children', () => {
  const root = parseXml('<a>one<b>two</b>three</a>');
  assert.strictEqual(root.text, 'onethree');
  assert.strictEqual(root.children[0].text, 'two');
});

test('broken input throws EXML', () => {
  isExml(() => parseXml(''));
  isExml(() => parseXml('   \n'));
  isExml(() => parseXml('just text'));
  isExml(() => parseXml('<a><b></a>'));
  isExml(() => parseXml('<a><b></c></a>'));
  isExml(() => parseXml('<a><b></a></b>'));
  isExml(() => parseXml('<a><b>'));
  isExml(() => parseXml('<a>'));
  isExml(() => parseXml('</a>'));
  isExml(() => parseXml('<a></a><b></b>'));
  isExml(() => parseXml('<a></a>tail'));
  isExml(() => parseXml('<a k="v></a>'));
  isExml(() => parseXml('<a k=v></a>'));
  isExml(() => parseXml('<a k></a>'));
  isExml(() => parseXml('<a><!-- open</a>'));
  isExml(() => parseXml('<a><![CDATA[ open</a>'));
  isExml(() => parseXml('<a>1 < 2</a>'));
  isExml(() => parseXml('<a'));
  isExml(() => parseXml('<?xml version="1.0"'));
  isExml(() => parseXml(null));
  isExml(() => parseXml(Buffer.from('<a/>')));
});

test('a cut file throws EXML and the message names the open element', () => {
  assert.throws(
    () => parseXml('<testsuites><testsuite name="s"><testcase name="t">'),
    (e) => e.code === 'EXML' && /testcase/.test(e.message)
  );
});

test('a 20 MB file with 50,000 elements is read without a stack overflow', () => {
  const filler = 'x'.repeat(380);
  const parts = ['<?xml version="1.0"?>\n<root>\n'];
  for (let i = 0; i < 50000; i++) {
    parts.push(`  <item id="${i}" note="a &amp; b"><![CDATA[${filler}]]>${i} &lt;</item>\n`);
  }
  parts.push('</root>\n');
  const text = parts.join('');
  assert.ok(text.length > 20 * 1024 * 1024, 'the sample must be over 20 MB');
  const started = Date.now();
  const root = parseXml(text);
  const took = Date.now() - started;
  assert.strictEqual(root.children.length, 50000);
  assert.strictEqual(root.children[49999].attrs.id, '49999');
  assert.strictEqual(root.children[49999].attrs.note, 'a & b');
  assert.strictEqual(root.children[7].text, filler + '7 <');
  assert.ok(took < 20000, `too slow: ${took} ms`);
});

test('50,000 nested elements are read without a stack overflow', () => {
  const depth = 50000;
  const root = parseXml('<n>'.repeat(depth) + 'deep' + '</n>'.repeat(depth));
  let node = root;
  let seen = 1;
  while (node.children.length) {
    node = node.children[0];
    seen++;
  }
  assert.strictEqual(seen, depth);
  assert.strictEqual(node.text, 'deep');
});

test('hostile input does not hang', () => {
  const started = Date.now();
  const big = 200000;
  assert.strictEqual(parseXml('<a>' + '&'.repeat(big) + '</a>').text.length, big);
  assert.strictEqual(parseXml('<a>' + '&#'.repeat(big) + '</a>').text.length, big * 2);
  assert.strictEqual(parseXml('<a' + ' '.repeat(big) + 'k="v"' + ' '.repeat(big) + '/>').attrs.k, 'v');
  isExml(() => parseXml('<a>' + '<!--'.repeat(big)));
  isExml(() => parseXml('<a ' + 'k='.repeat(big)));
  isExml(() => parseXml('<a>' + '<'.repeat(big)));
  assert.ok(Date.now() - started < 10000);
});
