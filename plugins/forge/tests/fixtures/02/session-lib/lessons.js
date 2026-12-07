'use strict';
module.exports = {
  match(ctx, query) {
    return [`[${query.phase}] when the role is ${query.role}, keep the task small.`, '[build] one more\nline', 'three', 'four', 'five', 'six'].slice(0, query.max + 1);
  },
};
