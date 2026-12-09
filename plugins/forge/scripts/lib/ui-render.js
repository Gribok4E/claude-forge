(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.forgeRender = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var VOID = ['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr'];
  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  var CURRENCY = { EUR: '€', USD: '$', GBP: '£', PLN: 'zł', UAH: '₴', CHF: 'CHF', JPY: '¥' };
  var PSEUDO = { a: 'à', e: 'é', i: 'ï', o: 'ö', u: 'ü', c: 'ç', n: 'ñ', A: 'Å', E: 'É', O: 'Ö', U: 'Ü' };

  function words(value) {
    return String(value || '').split(/\s+/).filter(Boolean);
  }

  function pad(value, size) {
    var text = String(value);
    while (text.length < size) text = '0' + text;
    return text;
  }

  function groupDigits(digits, sep) {
    var out = '';
    for (var i = 0; i < digits.length; i += 1) {
      if (i > 0 && (digits.length - i) % 3 === 0) out += sep;
      out += digits[i];
    }
    return out;
  }

  function formatNumber(value, pattern, formats) {
    var number = Number(value);
    if (!isFinite(number)) return String(value);
    var core = /[#0,]*[#0](\.[#0]+)?/.exec(pattern);
    if (!core) return String(value);
    var symbols = formats.symbols || {};
    var fraction = core[1] ? core[1].slice(1) : '';
    var minFrac = fraction.replace(/#/g, '').length;
    var fixed = Math.abs(number).toFixed(fraction.length);
    var parts = fixed.split('.');
    var frac = parts[1] || '';
    while (frac.length > minFrac && frac[frac.length - 1] === '0') frac = frac.slice(0, -1);
    var whole = core[0].indexOf(',') === -1 ? parts[0] : groupDigits(parts[0], symbols.group === undefined ? ',' : symbols.group);
    var body = whole + (frac ? (symbols.decimal === undefined ? '.' : symbols.decimal) + frac : '');
    var text = pattern.slice(0, core.index) + body + pattern.slice(core.index + core[0].length);
    text = text.replace(/¤/g, CURRENCY[formats.currency] || formats.currency || '');
    if (number < 0 && Number(fixed) !== 0) text = String((formats.patterns || {}).negative || '-#').replace('#', text);
    return text;
  }

  function dateParts(value, formats) {
    var text = String(value);
    var plain = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(text);
    if (plain) return { y: +plain[1], M: +plain[2], d: +plain[3], H: +(plain[4] || 0), m: +(plain[5] || 0), s: +(plain[6] || 0) };
    var date = new Date(text);
    if (isNaN(date.getTime())) return null;
    var out = { y: date.getUTCFullYear(), M: date.getUTCMonth() + 1, d: date.getUTCDate(), H: date.getUTCHours(), m: date.getUTCMinutes(), s: date.getUTCSeconds() };
    if (formats.timeZone && typeof Intl === 'object') {
      try {
        var keys = { year: 'y', month: 'M', day: 'd', hour: 'H', minute: 'm', second: 's' };
        new Intl.DateTimeFormat('en-GB', { timeZone: formats.timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
          .formatToParts(date).forEach(function (part) { if (keys[part.type]) out[keys[part.type]] = +part.value; });
      } catch (err) { /* an unknown time zone keeps UTC */ }
    }
    return out;
  }

  function formatDate(value, pattern, formats) {
    var p = dateParts(value, formats);
    if (!p) return String(value);
    var months = formats.months || MONTHS;
    return pattern.replace(/yyyy|yy|MMMM|MMM|MM|M|dd|d|HH|H|mm|ss/g, function (token) {
      switch (token) {
        case 'yyyy': return pad(p.y, 4);
        case 'yy': return pad(p.y % 100, 2);
        case 'MMMM': return months[p.M - 1];
        case 'MMM': return String(months[p.M - 1]).slice(0, 3);
        case 'MM': return pad(p.M, 2);
        case 'M': return String(p.M);
        case 'dd': return pad(p.d, 2);
        case 'd': return String(p.d);
        case 'HH': return pad(p.H, 2);
        case 'H': return String(p.H);
        case 'mm': return pad(p.m, 2);
        default: return pad(p.s, 2);
      }
    });
  }

  /** Text of one value by the format table of the product (formats.json). An unknown type gives String(value). */
  function format(value, type, formats) {
    if (value === undefined || value === null) return '';
    var table = formats || {};
    var patterns = table.patterns || {};
    var kind = String(type || 'text');
    if (kind === 'money') return formatNumber(value, patterns.money || '#,##0.00 ¤', table);
    if (kind === 'number') return formatNumber(value, patterns.number || '#,##0.##', table);
    if (kind === 'percent') return formatNumber(Number(value) * 100, patterns.percent || '0.#%', table);
    if (kind === 'date') return formatDate(value, patterns.date || 'yyyy-MM-dd', table);
    if (kind === 'time') return formatDate(value, patterns.time || 'HH:mm', table);
    if (kind === 'datetime') return formatDate(value, patterns.datetime || (patterns.date || 'yyyy-MM-dd') + ' ' + (patterns.time || 'HH:mm'), table);
    if (kind.indexOf('enum:') === 0) {
      var labels = (table.enums || {})[kind.slice(5)] || {};
      var raw = String(value);
      return labels[raw] || raw.charAt(0).toUpperCase() + raw.slice(1).replace(/[-_]/g, ' ');
    }
    return String(value);
  }

  function testIf(expr, record) {
    return words(expr).every(function (part) {
      var m = /^([A-Za-z][\w]*)(!=|=)(.*)$/.exec(part);
      if (!m) return false;
      var hit = m[3].split(',').indexOf(String(record ? record[m[1]] : '')) !== -1;
      return m[2] === '=' ? hit : !hit;
    });
  }

  /**
   * Does the markup of this element show it in the cell? Reads data-when, data-roles and data-if of the element itself.
   * The rules table never hides an element: lint rule L22 compares it with the markup.
   */
  function visible(node, cell, rules, record) {
    var attrs = node.attrs || {};
    var c = cell || {};
    if ('data-when' in attrs && words(attrs['data-when']).indexOf(c.state || 'default') === -1) return false;
    if ('data-roles' in attrs && words(attrs['data-roles']).indexOf(c.role || '') === -1) return false;
    if ('data-if' in attrs && !testIf(attrs['data-if'], record || (c.record ? { status: c.record } : null))) return false;
    return true;
  }

  function setOf(mock, object, state) {
    var sets = (mock || {})[object] || {};
    var set = Array.isArray(sets[state]) ? sets[state] : sets['default'];
    return Array.isArray(set) ? set : [];
  }

  function single(opts, object) {
    var cell = opts.cell || {};
    var set = setOf(opts.mock, object, cell.state || 'default');
    if (!cell.record) return set[0] || null;
    var sets = (opts.mock || {})[object] || {};
    var all = set.slice();
    Object.keys(sets).forEach(function (name) { if (Array.isArray(sets[name])) all = all.concat(sets[name]); });
    for (var i = 0; i < all.length; i += 1) if (all[i] && all[i].status === cell.record) return all[i];
    return set[0] ? Object.assign({}, set[0], { status: cell.record }) : { status: cell.record };
  }

  function pseudo(text) {
    var swapped = text.replace(/[aeioucnAEOU]/g, function (ch) { return PSEUDO[ch]; });
    return '[' + swapped + new Array(Math.ceil(text.length * 0.4) + 1).join('·') + ']';
  }

  function pluralOf(count, locale) {
    try {
      return new Intl.PluralRules(locale === 'pseudo' || !locale ? 'en' : locale).select(count);
    } catch (err) {
      return count === 1 ? 'one' : 'other';
    }
  }

  function fillText(text, scope, opts) {
    var out = text.replace(/\{count\}/g, function () { return scope.count === null ? '{count}' : String(scope.count); });
    out = out.replace(/\{([a-z][\w-]*)\.([A-Za-z][\w]*)\}/g, function (whole, object, field) {
      var record = scope.object === object && scope.record ? scope.record : single(opts, object);
      return record && record[field] !== undefined ? String(record[field]) : whole;
    });
    return (opts.cell || {}).locale === 'pseudo' && scope.copy ? pseudo(out) : out;
  }

  function stretch(text) {
    if (!text) return text;
    var size = Math.max(40, text.length * 2);
    var out = text;
    while (out.length < size) out += ' ' + text;
    return out.slice(0, size);
  }

  function bindText(attrs, scope, opts) {
    var parts = String(attrs['data-bind']).split('.');
    var record = scope.object === parts[0] && scope.record ? scope.record : single(opts, parts[0]);
    var value = record ? record[parts[1]] : undefined;
    var type = attrs['data-format'];
    if ((opts.cell || {}).locale !== 'pseudo' || value === undefined || value === null) return format(value, type, opts.formats);
    if (type === 'money' || type === 'number') return format(99999999.99, type, opts.formats);
    if (!type || type === 'text') return stretch(format(value, type, opts.formats));
    return format(value, type, opts.formats);
  }

  function copyAttrs(attrs) {
    var out = {};
    Object.keys(attrs || {}).forEach(function (key) { out[key] = attrs[key]; });
    return out;
  }

  function renderNode(node, scope, opts, out) {
    if (node.comment !== undefined) return;
    if (node.text !== undefined) {
      out.push({ text: fillText(node.text, scope, opts), lead: node.lead, trail: node.trail });
      return;
    }
    var attrs = node.attrs || {};
    if (!('data-each' in attrs) || scope.repeating === node) {
      if (!visible(node, opts.cell, null, scope.record)) return;
    } else {
      var gate = {};
      if ('data-when' in attrs) gate['data-when'] = attrs['data-when'];
      if ('data-roles' in attrs) gate['data-roles'] = attrs['data-roles'];
      if (!visible({ attrs: gate }, opts.cell)) return;
      var object = attrs['data-each'];
      var records = setOf(opts.mock, object, (opts.cell || {}).state || 'default');
      var limit = attrs['data-limit'] ? Number(attrs['data-limit']) : records.length;
      records.slice(0, limit).forEach(function (record) {
        renderNode(node, { object: object, record: record, count: scope.count, copy: scope.copy, repeating: node }, opts, out);
      });
      return;
    }
    var copy = { tag: node.tag, attrs: copyAttrs(attrs), children: [], raw: node.raw, gap: node.gap };
    var inner = { object: scope.object, record: scope.record, count: scope.count, copy: scope.copy || 'data-copy' in attrs, repeating: null };
    if (scope.repeating === node) {
      delete copy.attrs['data-each'];
      delete copy.attrs['data-limit'];
      copy.attrs['data-record'] = scope.object + ':' + (scope.record && scope.record.id !== undefined ? scope.record.id : '');
    }
    if ('data-count' in attrs) inner.count = setOf(opts.mock, attrs['data-count'], (opts.cell || {}).state || 'default').length;
    if (node.tag === 'html') {
      var cell = opts.cell || {};
      copy.attrs['data-state'] = cell.state || 'default';
      if (cell.role) copy.attrs['data-role'] = cell.role;
      if (cell.record) copy.attrs['data-record-status'] = cell.record;
      if (cell.theme && cell.theme !== 'light') copy.attrs['data-theme'] = cell.theme;
      copy.attrs['data-forge-ready'] = 'ok';
    }
    if ('data-bind' in attrs) {
      var text = bindText(attrs, scope, opts);
      if (node.tag === 'input') copy.attrs.value = text;
      else copy.children.push({ text: text });
      out.push(copy);
      return;
    }
    var category = inner.count === null || inner.count === undefined ? null : pluralOf(inner.count, (opts.cell || {}).locale || ((opts.map || {}).locales || [])[0]);
    (node.children || []).forEach(function (child) {
      var form = child.attrs && child.attrs['data-plural'];
      if (form && category && form !== category) {
        var hasForm = (node.children || []).some(function (other) { return other.attrs && other.attrs['data-plural'] === category; });
        if (hasForm || form !== 'other') return;
      }
      renderNode(child, inner, opts, copy.children);
    });
    out.push(copy);
  }

  /** A new tree of one cell: hidden blocks removed, repeats expanded, binds and texts filled. opts: { map, mock, copy, formats, cell }. */
  function render(tree, opts) {
    var out = [];
    var options = opts || {};
    (tree.children || []).forEach(function (child) {
      renderNode(child, { object: null, record: null, count: null, copy: false, repeating: null }, options, out);
    });
    return { tag: '#root', attrs: {}, children: out };
  }

  function escapeText(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function escapeAttr(text) {
    return String(text).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  }

  function htmlOf(node) {
    if (node.comment !== undefined) return '';
    if (node.text !== undefined) return (node.lead ? ' ' : '') + escapeText(node.text) + (node.trail ? ' ' : '');
    if (node.tag === '#root') return (node.children || []).map(htmlOf).join('');
    var attrs = Object.keys(node.attrs || {}).map(function (key) {
      return ' ' + key + (node.attrs[key] === '' ? '' : '="' + escapeAttr(node.attrs[key]) + '"');
    }).join('');
    var gap = node.gap ? ' ' : '';
    if (VOID.indexOf(node.tag) !== -1) return gap + '<' + node.tag + attrs + '>';
    var body = node.raw !== undefined ? node.raw : (node.children || []).map(htmlOf).join('');
    return gap + '<' + node.tag + attrs + '>' + body + '</' + node.tag + '>';
  }

  /** HTML text of a tree (comments are dropped). */
  function html(tree) {
    var body = htmlOf(tree);
    return tree.tag === '#root' && /^<html[\s>]/.test(body) ? '<!doctype html>\n' + body + '\n' : body;
  }

  /** The static HTML of one cell, from the tree of ui-scan. */
  function bake(tree, opts) {
    return html(render(tree, opts));
  }

  /** The text of kit/runtime/data.js: what a page needs from map.json, formats.json and copy.json to render from file://. */
  function dataScript(data) {
    var d = data || {};
    var map = d.map || {};
    var slim = { locales: map.locales || [], themes: map.themes || [], roles: (map.roles || []).map(function (role) { return role.id; }), flows: map.flows || [] };
    return 'window.__forgeUi = ' + JSON.stringify({ map: slim, formats: d.formats || {}, copy: d.copy || {} }) + ';\n';
  }

  return { bake: bake, render: render, html: html, format: format, visible: visible, dataScript: dataScript, pseudo: pseudo };
});
