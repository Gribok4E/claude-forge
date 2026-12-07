'use strict';
module.exports = { blocking: true, scope: 'armed', run() { return Promise.reject(new Error('fixture handler rejected')); } };
