/* forge-ui-runtime 0.1.0 */
(function () {
  'use strict';
  var root = document.documentElement;
  var render = window.forgeRender;
  var data = window.__forgeUi || {};
  var mock = window.__forgeMock || {};
  var map = data.map || {};
  var params = new URLSearchParams(location.search);
  var problems = [];

  if (!render) {
    root.setAttribute('data-forge-ready', 'problems');
    console.error('forge shell: kit/runtime/render.js is not loaded');
    return;
  }

  var cell = {
    screen: document.body.getAttribute('data-screen') || '',
    state: params.get('state') || 'default',
    role: params.get('role') || (map.roles || [])[0] || '',
    record: params.get('record') || '',
    theme: params.get('theme') || 'light',
    locale: params.get('locale') || ''
  };

  function fromDom(node) {
    if (node.nodeType === 3) {
      var clean = node.nodeValue.replace(/\s+/g, ' ').trim();
      return clean ? { text: clean, lead: /^\s/.test(node.nodeValue), trail: /\s$/.test(node.nodeValue) } : null;
    }
    if (node.nodeType !== 1) return null;
    var tag = node.tagName.toLowerCase();
    var out = { tag: tag, attrs: {}, children: [] };
    Array.prototype.forEach.call(node.attributes, function (attr) { out.attrs[attr.name] = attr.value; });
    if (tag === 'script' || tag === 'style') { out.raw = node.textContent; return out; }
    Array.prototype.forEach.call(node.childNodes, function (child) {
      var item = fromDom(child);
      if (item) out.children.push(item);
    });
    return out;
  }

  var tree = { tag: '#root', attrs: {}, children: [] };
  Array.prototype.forEach.call(document.body.childNodes, function (child) {
    var item = fromDom(child);
    if (item) tree.children.push(item);
  });

  try {
    var done = render.render(tree, { map: map, mock: mock, copy: data.copy, formats: data.formats, cell: cell });
    document.body.innerHTML = render.html(done);
  } catch (err) {
    problems.push('render failed: ' + err.message);
  }

  root.setAttribute('data-state', cell.state);
  if (cell.role) root.setAttribute('data-role', cell.role);
  if (cell.record) root.setAttribute('data-record-status', cell.record);
  if (cell.theme !== 'light') root.setAttribute('data-theme', cell.theme);

  function carry(url) {
    var parts = url.split('?');
    var query = new URLSearchParams(parts[1] || '');
    ['role', 'theme', 'locale'].forEach(function (key) {
      if (params.get(key) && !query.has(key)) query.set(key, params.get(key));
    });
    var text = query.toString();
    return parts[0] + (text ? '?' + text : '');
  }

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

  window.__forge = { screen: cell.screen, state: cell.state, role: cell.role, record: cell.record, theme: cell.theme, locale: cell.locale, problems: problems };
  root.setAttribute('data-forge-ready', problems.length ? 'problems' : 'ok');
  if (problems.length) console.error('forge shell: ' + problems.join('; '));
})();
