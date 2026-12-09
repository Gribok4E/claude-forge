/* forge-ui-runtime 0.2.0 */
(function () {
  'use strict';
  var root = document.documentElement;
  var own = document.currentScript;
  var base = own && own.src ? own.src.replace(/[^/]*$/, '') : '../kit/runtime/';
  var params = new URLSearchParams(location.search);
  var problems = [];

  function load(name, next) {
    var script = document.createElement('script');
    script.src = base + name;
    script.onload = next;
    script.onerror = next;
    document.head.appendChild(script);
  }

  function whenReady(fn) {
    if (document.body && document.readyState !== 'loading') fn();
    else document.addEventListener('DOMContentLoaded', fn);
  }

  function childrenOf(node) {
    var out = [];
    var gap = false;
    Array.prototype.forEach.call(node.childNodes, function (child) {
      if (child.nodeType === 3) {
        var raw = child.nodeValue;
        var clean = raw.replace(/\s+/g, ' ').trim();
        if (clean) out.push({ text: clean, lead: /^\s/.test(raw) || gap, trail: /\s$/.test(raw) });
        gap = !clean && raw.length > 0 && raw.indexOf('\n') === -1 && out.length > 0;
        return;
      }
      if (child.nodeType !== 1) return;
      var item = fromDom(child);
      item.gap = gap;
      gap = false;
      out.push(item);
    });
    return out;
  }

  function fromDom(node) {
    var tag = node.tagName.toLowerCase();
    var out = { tag: tag, attrs: {}, children: [] };
    Array.prototype.forEach.call(node.attributes, function (attr) { out.attrs[attr.name] = attr.value; });
    if (tag === 'script' || tag === 'style') out.raw = node.textContent;
    else out.children = childrenOf(node);
    return out;
  }

  function carry(url) {
    var parts = url.split('?');
    var query = new URLSearchParams(parts[1] || '');
    ['role', 'theme', 'locale'].forEach(function (key) {
      if (params.get(key) && !query.has(key)) query.set(key, params.get(key));
    });
    var text = query.toString();
    return parts[0] + (text ? '?' + text : '');
  }

  function wire() {
    Array.prototype.forEach.call(document.querySelectorAll('a[href]'), function (el) {
      var href = el.getAttribute('href');
      if (!/^[a-z]+:|^#/.test(href)) el.setAttribute('href', carry(href));
    });
    document.addEventListener('click', function (event) {
      var actor = event.target.closest ? event.target.closest('[data-next]') : null;
      if (!actor) return;
      event.preventDefault();
      location.href = carry(actor.getAttribute('data-next'));
    }, true);
    document.addEventListener('click', function (event) {
      var actor = event.target.closest ? event.target.closest('[commandfor]') : null;
      if (!actor || 'commandForElement' in actor) return;
      var target = document.getElementById(actor.getAttribute('commandfor'));
      var command = actor.getAttribute('command');
      if (!target) return;
      if (command === 'show-modal' && target.showModal) target.showModal();
      if (command === 'close' && target.close) target.close();
      if (command === 'toggle-popover' && target.togglePopover) target.togglePopover();
    });
  }

  function start() {
    var data = window.__forgeUi || {};
    var map = data.map || {};
    var cell = {
      screen: document.body.getAttribute('data-screen') || '',
      state: params.get('state') || 'default',
      role: params.get('role') || (map.roles || [])[0] || '',
      record: params.get('record') || '',
      theme: params.get('theme') || 'light',
      locale: params.get('locale') || ''
    };
    try {
      var tree = { tag: '#root', attrs: {}, children: childrenOf(document.body) };
      var done = window.forgeRender.render(tree, { map: map, mock: window.__forgeMock || {}, copy: data.copy, formats: data.formats, cell: cell });
      document.body.innerHTML = window.forgeRender.html(done);
    } catch (err) {
      problems.push('render failed: ' + err.message);
    }
    root.setAttribute('data-state', cell.state);
    if (cell.role) root.setAttribute('data-role', cell.role);
    if (cell.record) root.setAttribute('data-record-status', cell.record);
    if (cell.theme !== 'light') root.setAttribute('data-theme', cell.theme);
    wire();
    finish(cell);
  }

  function finish(cell) {
    window.__forge = { screen: cell.screen, state: cell.state, role: cell.role, record: cell.record, theme: cell.theme, locale: cell.locale, problems: problems };
    root.setAttribute('data-forge-ready', problems.length ? 'problems' : 'ok');
    if (problems.length) console.error('forge shell: ' + problems.join('; '));
  }

  function boot() {
    if (!window.__forgeUi) {
      load('data.js', function () {
        window.__forgeUi = window.__forgeUi || {};
        boot();
      });
      return;
    }
    if (!window.forgeRender) {
      load('render.js', function () {
        if (window.forgeRender) { boot(); return; }
        problems.push('kit/runtime/render.js is not loaded');
        finish({});
      });
      return;
    }
    whenReady(start);
  }

  boot();
})();
