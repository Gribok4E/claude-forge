'use strict';
const fs = require('node:fs');

const STRICT_MODES = new Set(['auto', 'dontAsk', 'bypassPermissions']);

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

/** Parse the text of a hook input: an object, or throws EHOOKINPUT. */
function parseInput(text) {
  let value;
  try {
    value = JSON.parse(String(text).replace(/^\uFEFF/, ''));
  } catch (err) {
    throw fail('EHOOKINPUT', 'the hook input is not JSON: ' + err.message);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw fail('EHOOKINPUT', 'the hook input is not a JSON object');
  return value;
}

/** The parsed stdin object, or throws EHOOKINPUT. */
function readInput() {
  let text;
  try {
    text = fs.readFileSync(0, 'utf8');
  } catch (err) {
    throw fail('EHOOKINPUT', 'the hook input cannot be read: ' + err.message);
  }
  return parseInput(text);
}

function line(text) {
  return String(text).replace(/\s*\r?\n\s*/g, ' ').trim();
}

function json(value) {
  return JSON.stringify(value) + '\n';
}

function decision(kind, text, context) {
  const output = { hookEventName: 'PreToolUse', permissionDecision: kind, permissionDecisionReason: line(text) };
  if (typeof context === 'string' && context !== '') output.additionalContext = context;
  return { code: 0, stderr: '', stdout: json({ hookSpecificOutput: output }) };
}

/** Each output form as data: { stdout, stderr, code }. */
const forms = {
  pass() { return { stdout: '', stderr: '', code: 0 }; },
  deny(text) { return { stdout: '', stderr: line(text) + '\n', code: 2 }; },
  ask(text) { return decision('ask', text); },
  allow(text, context) { return decision('allow', text, context); },
  block(text) { return { stdout: json({ decision: 'block', reason: line(text) }), stderr: '', code: 0 }; },
  context(event, text) {
    return { stdout: json({ hookSpecificOutput: { hookEventName: String(event), additionalContext: String(text) } }), stderr: '', code: 0 };
  },
  text(text) { return { stdout: String(text).replace(/\r?\n$/, '') + '\n', stderr: '', code: 0 }; },
  system(text) { return { stdout: json({ systemMessage: line(text) }), stderr: '', code: 0 }; },
};

function writeAll(fd, text) {
  const data = Buffer.from(text, 'utf8');
  let offset = 0;
  let waits = 0;
  while (offset < data.length) {
    try {
      offset += fs.writeSync(fd, data, offset, data.length - offset);
    } catch (err) {
      if (err.code !== 'EAGAIN' || waits >= 200) throw err;
      waits += 1;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
}

/** Write one output form and end the process. */
function emit(form) {
  try {
    if (form.stdout !== '') writeAll(1, form.stdout);
    if (form.stderr !== '') writeAll(2, form.stderr);
  } catch (err) {
    process.exit(form.code === 2 ? 2 : 1);
  }
  process.exit(form.code);
}

/** The output functions of a hook. Each ends the process. Nothing else may write to stdout. */
const out = {};
for (const name of Object.keys(forms)) out[name] = (...args) => emit(forms[name](...args));

/** Who calls: { isSubagent, agentType, mode, strict }. */
function actor(input) {
  const data = input || {};
  const isSubagent = typeof data.agent_id === 'string' && data.agent_id !== '';
  const agentType = typeof data.agent_type === 'string' && data.agent_type !== '' ? data.agent_type : null;
  const mode = typeof data.permission_mode === 'string' && data.permission_mode !== '' ? data.permission_mode : 'default';
  return { isSubagent, agentType, mode, strict: isSubagent || STRICT_MODES.has(mode) };
}

module.exports = { readInput, parseInput, forms, emit, out, actor };
