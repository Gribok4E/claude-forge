'use strict';
module.exports = {
  writeCheck({ role, relPath }) {
    if (role === 'designer' && relPath.startsWith('ui/review/')) return { ok: false, reason: 'forge: a designer does not write the review folder.' };
    return { ok: true, reason: null };
  },
};
