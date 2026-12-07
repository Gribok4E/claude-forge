'use strict';
module.exports = { blocking: true, scope: 'armed', run() { throw new Error('fixture handler broke'); } };
