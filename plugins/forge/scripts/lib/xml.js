'use strict';

const NAMED = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const ENTITY = /&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-z]{2,4});/g;
const BAD_NAME = /[<&"'=]/;

function fail(message, offset) {
  const error = new Error(`broken XML: ${message} (offset ${offset})`);
  error.code = 'EXML';
  return error;
}

function decodeEntity(match, body) {
  if (body[0] !== '#') return NAMED[body] || match;
  const hex = body[1] === 'x' || body[1] === 'X';
  const code = hex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
}

function decode(text) {
  return text.indexOf('&') < 0 ? text : text.replace(ENTITY, decodeEntity);
}

function isSpace(code) {
  return code === 32 || code === 10 || code === 9 || code === 13;
}

function skipSpace(s, i) {
  while (i < s.length && isSpace(s.charCodeAt(i))) i++;
  return i;
}

function isBlank(s, from, to) {
  return skipSpace(s, from) >= to;
}

function endOf(s, marker, from, what) {
  const end = s.indexOf(marker, from);
  if (end < 0) throw fail(`${what} is not closed`, from);
  return end + marker.length;
}

function endOfDoctype(s, from) {
  const close = s.indexOf('>', from);
  const subset = s.indexOf('[', from);
  if (close < 0) throw fail('DOCTYPE is not closed', from);
  if (subset < 0 || subset > close) return close + 1;
  return endOf(s, '>', endOf(s, ']', subset, 'DOCTYPE') - 1, 'DOCTYPE');
}

function readName(s, from, stops) {
  let i = from;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (isSpace(c) || stops.includes(s[i])) break;
    i++;
  }
  return i;
}

// Reads '<name a="1" b='2'>' or '<name/>' starting at the '<'. No recursion, one pass.
function readOpenTag(s, lt) {
  const nameEnd = readName(s, lt + 1, '/>');
  const name = s.slice(lt + 1, nameEnd);
  if (!name || BAD_NAME.test(name)) throw fail(`bad tag name "${name.slice(0, 40)}"`, lt);
  const attrs = {};
  let i = nameEnd;
  for (;;) {
    i = skipSpace(s, i);
    if (i >= s.length) throw fail(`tag <${name}> is not closed`, lt);
    if (s[i] === '>') return { name, attrs, selfClosing: false, end: i + 1 };
    if (s[i] === '/') {
      if (s[i + 1] !== '>') throw fail(`bad "/" in tag <${name}>`, i);
      return { name, attrs, selfClosing: true, end: i + 2 };
    }
    const keyEnd = readName(s, i, '=/>');
    const key = s.slice(i, keyEnd);
    if (!key || BAD_NAME.test(key)) throw fail(`bad attribute in tag <${name}>`, i);
    i = skipSpace(s, keyEnd);
    if (s[i] !== '=') throw fail(`attribute "${key}" has no value`, i);
    i = skipSpace(s, i + 1);
    const quote = s[i];
    if (quote !== '"' && quote !== "'") throw fail(`value of attribute "${key}" has no quote`, i);
    const close = s.indexOf(quote, i + 1);
    if (close < 0) throw fail(`value of attribute "${key}" is not closed`, i);
    const raw = s.slice(i + 1, close);
    if (raw.indexOf('<') >= 0) throw fail(`"<" in the value of attribute "${key}"`, i);
    attrs[key] = decode(/[\t\n]/.test(raw) ? raw.replace(/[\t\n]/g, ' ') : raw);
    i = close + 1;
  }
}

/** Parses XML text into a tree of { name, attrs, children, text }; throws code 'EXML' on broken input. */
function parseXml(text) {
  if (typeof text !== 'string') throw fail('the input is not a string', 0);
  let s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (s.indexOf('\r') >= 0) s = s.replace(/\r\n?/g, '\n');

  const stack = [];
  let root = null;
  let top = null;
  let i = 0;

  const addText = (from, to, raw) => {
    if (to <= from) return;
    if (top) top.text += raw ? s.slice(from, to) : decode(s.slice(from, to));
    else if (raw || !isBlank(s, from, to)) throw fail('text outside the root element', from);
  };

  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt < 0) {
      addText(i, s.length, false);
      break;
    }
    addText(i, lt, false);
    const next = s[lt + 1];
    if (next === '!') {
      if (s.startsWith('<!--', lt)) {
        i = endOf(s, '-->', lt + 4, 'comment');
      } else if (s.startsWith('<![CDATA[', lt)) {
        i = endOf(s, ']]>', lt + 9, 'CDATA');
        addText(lt + 9, i - 3, true);
        if (!top) throw fail('CDATA outside the root element', lt);
      } else if (s.startsWith('<!DOCTYPE', lt) && !root) {
        i = endOfDoctype(s, lt + 9);
      } else {
        throw fail('unknown "<!" markup', lt);
      }
    } else if (next === '?') {
      i = endOf(s, '?>', lt + 2, 'processing instruction');
    } else if (next === '/') {
      const end = endOf(s, '>', lt + 2, 'closing tag');
      const name = s.slice(lt + 2, end - 1).trim();
      if (!top) throw fail(`closing tag </${name.slice(0, 40)}> without an open element`, lt);
      if (name !== top.name) throw fail(`closing tag </${name.slice(0, 40)}> does not match <${top.name}>`, lt);
      stack.pop();
      top = stack.length ? stack[stack.length - 1] : null;
      i = end;
    } else {
      const tag = readOpenTag(s, lt);
      const node = { name: tag.name, attrs: tag.attrs, children: [], text: '' };
      if (top) top.children.push(node);
      else if (root) throw fail(`second root element <${tag.name}>`, lt);
      else root = node;
      if (!tag.selfClosing) {
        stack.push(node);
        top = node;
      }
      i = tag.end;
    }
  }

  if (top) throw fail(`element <${top.name}> is not closed, the file may be cut`, s.length);
  if (!root) throw fail('no root element', 0);
  return root;
}

module.exports = { parseXml };
