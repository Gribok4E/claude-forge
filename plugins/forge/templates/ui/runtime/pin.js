/* forge-ui-runtime 0.1.0 */
(function () {
  'use strict';
  if (window.parent === window) return;
  var KEYS = ['ArrowLeft', 'ArrowRight', 'c', 'Escape'];

  function anchorOf(el) {
    var node = el && el.closest ? el.closest('[data-ui]') : null;
    return node ? node.getAttribute('data-ui') : null;
  }

  function regionOf(el) {
    var node = el && el.closest ? el.closest('header, nav, main, aside, footer, dialog') : null;
    return node ? node.tagName.toLowerCase() : null;
  }

  function send(message) {
    message.forge = 'pin';
    message.cell = location.pathname.split('/').slice(-2).join('/') + location.search;
    window.parent.postMessage(message, '*');
  }

  document.addEventListener('keydown', function (event) {
    var tag = event.target && event.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (KEYS.indexOf(event.key) !== -1) send({ kind: 'key', key: event.key });
  });

  document.addEventListener('click', function (event) {
    if (!event.altKey) return;
    event.preventDefault();
    event.stopPropagation();
    var box = event.target.getBoundingClientRect();
    var anchor = anchorOf(event.target);
    send({
      kind: 'pin',
      target: anchor ? 'element' : 'region',
      anchor: anchor,
      region: regionOf(event.target),
      box: { x: Math.round(box.left), y: Math.round(box.top), w: Math.round(box.width), h: Math.round(box.height) }
    });
  }, true);

  send({ kind: 'ready' });
})();
