'use strict';
module.exports = { blocking: true, scope: 'armed', run() { return new Promise(() => { setInterval(() => {}, 1000); }); } };
