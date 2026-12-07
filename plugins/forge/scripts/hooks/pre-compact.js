'use strict';
const resume = require('../lib/resume');

/** PreCompact: plain text that says what the summary must keep. Only for an armed feature. */
function run(h) {
  if (!h.armed || h.armed.state !== 'armed') return h.out.pass();
  const ctx = resume.ctxOf(h, 'pre-compact');
  if (!ctx.feature || ctx.feature.control.state !== 'armed') return h.out.pass();
  const text = resume.compactText(ctx);
  return text === '' ? h.out.pass() : h.out.text(text);
}

module.exports = { blocking: false, scope: 'armed', run };
