'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { LIST, DETAIL } = require('./helper');

const BADGE = 'kit/components/badge.css';
const map = (change) => (f) => f.json('map.json', change);

/** One seeded defect per rule. Each entry changes a clean copy (f = the object of cleanCopy). */
module.exports = {
  L01: (f) => f.replace(LIST, 'Invoices</h1>', 'Invoices'),
  L02: (f) => f.replace(LIST, '<h1 class="kit-title"', '<h1 style="color: red" class="kit-title"'),
  L03: (f) => f.replace(LIST, 'class="kit-title"', 'class="my-title"'),
  L04: (f) => f.write(BADGE, f.read(BADGE) + '.kit-badge--x {\n  color: #ff0000;\n}\n'),
  L05: (f) => f.json('kit/tokens/base.tokens.json', (t) => { t.color.text.$value = '{color.text}'; }),
  L06: (f) => f.replace(LIST, 'data-when="empty"', 'data-when="vacant"'),
  L07: (f) => f.replace(DETAIL, '<p class="kit-text" data-copy="invoice.detail.notfound">This invoice does not exist or was deleted.</p>', '<span class="kit-skeleton"></span>'),
  L08: (f) => f.replace(LIST, 'href="SC-002-invoice-detail.html?record=draft"', 'href="SC-009-nothing.html"'),
  L09: (f) => f.replace(DETAIL, 'data-ui="send"', 'data-ui="send-it"'),
  L10: (f) => f.replace(DETAIL, 'data-copy="invoice.field.customer">Customer', 'data-copy="invoice.field.customer">Client'),
  L11: (f) => f.replace(LIST, '<span data-plural="other" data-copy="invoice.count.other">{count} invoices</span>', ''),
  L12: (f) => f.replace(LIST, '<html lang="en">', '<html>'),
  L13: (f) => f.json('kit/kit.json', (kit) => { kit.components.badge.variants.push('ghost'); }),
  L14: (f) => f.rm('emails/SC-003.txt'),
  L15: (f) => {
    const look = (hue, density) => JSON.stringify({ $extensions: { forge: { axes: { hue, density, radius: 'small', shell: 'top', type: 'humanist' } } } });
    f.write('kit/looks/a.tokens.json', look('teal', 'compact'));
    f.write('kit/looks/b.tokens.json', look('blue', 'roomy'));
  },
  L16: (f) => f.replace(DETAIL, 'kit-button--danger', 'kit-button--primary'),
  L17: (f) => f.replace(DETAIL, 'data-copy="invoice.delete">Delete invoice', 'data-copy="invoice.delete">Send invoice'),
  L18: (f) => {
    f.replace(LIST, '<header class="kit-header">', '<aside class="kit-header">');
    f.replace(LIST, '</header>', '</aside>');
  },
  L19: (f) => f.replace(LIST, 'data-copy="common.retry">Try again', 'data-copy="common.reload">Reload'),
  L20: (f) => f.replace(LIST, ' data-ui="footer"', ''),
  L21: (f) => f.write('notes.md', '# Plan\n'),
  L22: (f) => f.replace(DETAIL, 'data-if="status=draft"', 'data-if="status=draft,paid"'),
  L23: (f) => f.replace('mock/invoice.js', 'window.__forgeMock = window.__forgeMock || {}; window.__forgeMock.invoice = {', 'window.MOCK = {'),
  L24: (f) => f.replace(LIST, 'Sample data only', 'Updated 04.03.2026'),
  L25: (f) => f.replace(DETAIL, '<span class="kit-badge"', '<span class="kit-badge" data-kit-pending'),
  L26: (f) => {
    f.ctx.approvedKitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-ui-approved-'));
    fs.cpSync(f.uiDir, f.ctx.approvedKitDir, { recursive: true });
    f.write(BADGE, f.read(BADGE) + '.kit-badge--x {\n  color: var(--color-text);\n}\n');
  },
  L27: (f) => f.write('kit/additions/timeline.css', '.kit-timeline {\n  color: var(--color-text);\n}\n'),
  L28: (f) => f.replace('brief.md', 'None yet.', '- [density] when a list is long, prefer small gaps `{"token":"space.1","max":"2px"}`'),
  L29: map((m) => { m.asserts[0].matches = 'USD'; }),
  L30: (f) => f.write(BADGE, f.read(BADGE) + '.kit-badge {\n  transition: color 1s;\n}\n'),
  L31: (f) => f.replace(LIST, 'data-copy="app.name">Ledger', 'data-copy="app.name">Ledger <img src="../pictures/logo.svg" alt="">'),
  L32: (f) => f.write('kit/fonts/inter.woff2', Buffer.from([0, 1, 2, 3])),
  L33: (f) => f.replace(DETAIL, 'href="SC-001-invoice-list.html"', 'href="https://cdn.example.org/list"'),
  L34: (f) => f.write('kit/runtime/shell.js', f.read('kit/runtime/shell.js') + '\nwindow.edited = true;\n'),
  M01: map((m) => { m.acSurfaces['AC-001.1'] = ['web', 'print']; }),
  M02: (f) => f.write('docs/inv/spec.md', f.read('docs/inv/spec.md') + '- AC-004.1: Given a list, when the viewer clicks the export button, then a file downloads.\n'),
  M03: (f) => f.replace('docs/domain.md', '- rowVersion:', '- credit note: an invoice with a negative total\n- rowVersion:'),
  M04: map((m) => { m.screens[0].states = { empty: 'n/a: not needed' }; }),
  M05: map((m) => { m.rules.pop(); }),
  M06: map((m) => { m.brTable = m.brTable.filter((row) => row.br !== 'BR-007'); }),
  M07: map((m) => { m.entries = m.entries.filter((entry) => entry.role !== 'viewer'); }),
  M08: map((m) => { m.flows[0].steps[0].to = 'SC-002?state=gone'; }),
  M09: map((m) => { m.flows[0].appOnly = []; }),
  M10: map((m) => { m.screens[1].records = ['draft']; }),
  M11: map((m) => { m.calls[0].answer = null; }),
  M12: map((m) => { m.kitNeeds.push('timeline'); }),
};
