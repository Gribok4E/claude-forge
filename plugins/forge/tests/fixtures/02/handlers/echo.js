'use strict';
module.exports = {
  blocking: true,
  scope: 'always',
  run(h) {
    const keys = Object.keys(h).sort().join(',');
    return h.out.text(`event=${h.event} state=${h.armed.state} strict=${h.actor.strict} keys=${keys}`);
  },
};
