'use strict';
const fs = require('node:fs');
const path = require('node:path');

const KEY = 'disableSkillShellExecution';

function readFlag(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { value: undefined, broken: false };
  }
  try {
    const data = JSON.parse(text.replace(/^\uFEFF/, ''));
    return { value: data !== null && typeof data === 'object' ? data[KEY] : undefined, broken: false };
  } catch (err) {
    return { value: undefined, broken: true };
  }
}

/** The settings files that can hold the switch, weakest first: [{ label, value, broken }]. */
function facts(configDir, top) {
  const files = [];
  if (configDir) files.push(['user settings.json', path.join(configDir, 'settings.json')]);
  if (top) {
    files.push(['.claude/settings.json', path.join(top, '.claude', 'settings.json')]);
    files.push(['.claude/settings.local.json', path.join(top, '.claude', 'settings.local.json')]);
  }
  return files.map(([label, file]) => Object.assign({ label }, readFlag(file)));
}

/** Pure verdict. found: the list of facts(). The last file that sets the switch wins. */
function judge(found) {
  const set = found.filter((item) => typeof item.value === 'boolean');
  const last = set.length > 0 ? set[set.length - 1] : null;
  if (last && last.value === true) {
    return {
      status: 'fail',
      line: `${KEY} is on (${last.label}): no typed forge command can run, so nothing can be approved`,
      fix: `set "${KEY}" to false in ${last.label}, then start a new session`,
    };
  }
  const broken = found.filter((item) => item.broken).map((item) => item.label);
  if (broken.length > 0) {
    return { status: 'warn', line: `cannot read ${broken.join(', ')}: ${KEY} is not checked there`, fix: 'fix the JSON of that file, then run /forge:doctor again' };
  }
  return { status: 'ok', line: `typed forge commands can run (${KEY} is off)`, fix: '' };
}

function run(ctx) {
  const configDir = process.env.CLAUDE_CONFIG_DIR ? path.resolve(process.env.CLAUDE_CONFIG_DIR) : path.dirname(ctx.personal);
  return judge(facts(configDir, ctx.repo ? ctx.repo.top : null));
}

module.exports = { name: 'typed-ready', run, judge, facts };
