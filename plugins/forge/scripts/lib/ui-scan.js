'use strict';

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const RAW = new Set(['script', 'style']);
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decode(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, name) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return name in ENTITIES ? ENTITIES[name] : whole;
  });
}

function countLines(text) {
  let n = 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) n += 1;
  return n;
}

function readAttrs(html, start, tag, file, state) {
  const attrs = {};
  let j = start;
  let selfClosed = false;
  let broken = false;
  for (;;) {
    if (j >= html.length) { broken = true; break; }
    const rest = html.slice(j, j + 4000);
    const space = /^\s+/.exec(rest);
    if (space) { state.line += countLines(space[0]); j += space[0].length; continue; }
    if (rest[0] === '>') { j += 1; break; }
    if (rest.startsWith('/>')) { j += 2; selfClosed = true; break; }
    const attr = /^([^\s"'<>/=]+)(?:="([^"]*)")?/.exec(rest);
    if (!attr || (attr[2] === undefined && rest[attr[1].length] === '=')) {
      state.errors.push(file + ':' + state.line + ' <' + tag + '>: attribute outside the subset (write name="value")');
      broken = true;
      const end = html.indexOf('>', j);
      j = end === -1 ? html.length : end + 1;
      break;
    }
    const name = attr[1].toLowerCase();
    if (name in attrs) state.errors.push(file + ':' + state.line + ' <' + tag + '>: attribute "' + name + '" twice');
    attrs[name] = attr[2] === undefined ? '' : decode(attr[2]);
    state.line += countLines(attr[0]);
    j += attr[0].length;
  }
  return { attrs, next: j, selfClosed, broken };
}

/** Read the strict HTML subset (double quotes, explicit end tags). Returns { root, errors, doctype }; never throws. */
function scan(html, file) {
  const source = String(html === undefined || html === null ? '' : html).replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const name = file || 'html';
  const state = { errors: [], line: 1, gap: false };
  const root = { tag: '#root', attrs: {}, children: [], parent: null, line: 0 };
  let node = root;
  let i = 0;
  let doctype = false;
  const addText = (value, at) => {
    const clean = decode(value).replace(/\s+/g, ' ').trim();
    if (clean) node.children.push({ text: clean, parent: node, line: at, lead: /^\s/.test(value) || state.gap, trail: /\s$/.test(value) });
    state.gap = !clean && value.length > 0 && !value.includes('\n') && node.children.length > 0;
  };

  while (i < source.length) {
    const lt = source.indexOf('<', i);
    if (lt === -1) { addText(source.slice(i), state.line); break; }
    if (lt > i) {
      const chunk = source.slice(i, lt);
      addText(chunk, state.line + countLines(chunk.slice(0, chunk.search(/\S/) === -1 ? 0 : chunk.search(/\S/))));
      state.line += countLines(chunk);
    }
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      if (end === -1) { state.errors.push(name + ':' + state.line + ' comment is not closed'); break; }
      node.children.push({ comment: source.slice(lt + 4, end), parent: node, line: state.line });
      state.line += countLines(source.slice(lt, end));
      i = end + 3;
      continue;
    }
    if (/^<!doctype html>/i.test(source.slice(lt, lt + 15))) { doctype = true; i = lt + 15; continue; }
    const head = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)/.exec(source.slice(lt, lt + 60));
    if (!head) { state.errors.push(name + ':' + state.line + ' stray "<"'); i = lt + 1; continue; }
    const tag = head[2].toLowerCase();
    const afterName = lt + head[0].length;
    if (head[1]) {
      const end = source.indexOf('>', afterName);
      if (node.tag !== tag) state.errors.push(name + ':' + state.line + ' </' + tag + '> does not close <' + node.tag + '> opened at line ' + node.line);
      else node = node.parent;
      state.gap = false;
      i = end === -1 ? source.length : end + 1;
      continue;
    }
    const startLine = state.line;
    const read = readAttrs(source, afterName, tag, name, state);
    const element = { tag, attrs: read.attrs, children: [], parent: node, line: startLine, broken: read.broken, gap: state.gap };
    state.gap = false;
    node.children.push(element);
    if (RAW.has(tag)) {
      const end = source.toLowerCase().indexOf('</' + tag + '>', read.next);
      if (end === -1) { state.errors.push(name + ':' + startLine + ' <' + tag + '> is not closed'); break; }
      element.raw = source.slice(read.next, end);
      state.line += countLines(element.raw);
      i = end + tag.length + 3;
      continue;
    }
    if (!VOID.has(tag) && !read.selfClosed) node = element;
    i = read.next;
  }
  if (node !== root) state.errors.push(name + ':' + node.line + ' <' + node.tag + '> is not closed');
  if (!doctype) state.errors.push(name + ':1 "<!doctype html>" is missing');
  return { root, errors: state.errors, doctype };
}

function walk(node, visit) {
  for (const child of node.children || []) {
    visit(child);
    if (child.children) walk(child, visit);
  }
}

function elements(root) {
  const found = [];
  walk(root, (node) => { if (node.tag) found.push(node); });
  return found;
}

function textOf(node) {
  if (node.text !== undefined) return node.text;
  if (node.comment !== undefined) return '';
  return (node.children || []).map(textOf).filter(Boolean).join(' ');
}

function closest(node, test) {
  for (let current = node; current && current.tag !== '#root'; current = current.parent) {
    if (current.tag && test(current)) return current;
  }
  return null;
}

/** Every element with data-ui, in document order. */
function anchors(root) {
  return elements(root).filter((node) => 'data-ui' in node.attrs).map((node) => ({ ui: node.attrs['data-ui'], node, line: node.line }));
}

module.exports = { scan, walk, elements, textOf, closest, anchors, decode, VOID };
