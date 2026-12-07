'use strict';
const fs = require('node:fs');
const path = require('node:path');

const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'skill-inputs.json'), 'utf8'));

function fill(value, vars) {
  if (typeof value === 'string') return value.replace(/\{\{(\w+)\}\}/g, (all, key) => (vars[key] === undefined ? all : String(vars[key])));
  if (Array.isArray(value)) return value.map((item) => fill(item, vars));
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = fill(value[key], vars);
    return out;
  }
  return value;
}

/** A hook input of skill-inputs.json with {{root}}, {{cwd}} and {{session}} filled in; more is merged over it. */
function input(name, vars, more) {
  if (!data.inputs[name]) throw new Error('no sample ' + name);
  const filled = fill(data.inputs[name], Object.assign({}, vars, { root: String(vars.root).replace(/\\/g, '/') }));
  return Object.assign(filled, more);
}

/** The command string of a typed injection with another argument tail. */
function command(root, name, session, tail) {
  return `node "${String(root).replace(/\\/g, '/')}/scripts/typed.js" ${name} --session "${session}" ${tail}`;
}

module.exports = { data, input, command };
