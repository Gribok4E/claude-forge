'use strict';
const fs = require('node:fs');
const path = require('node:path');
const harness = require('./harness');
const armed = require('../../../scripts/lib/armed');
const hookio = require('../../../scripts/lib/hookio');
const helper = require('../../helpers/store');

process.env.XDG_CONFIG_HOME = path.join(require('node:os').tmpdir(), 'forge-no-xdg-config');

const LIB = path.join(__dirname, 'session-lib');

/** A sample of session-inputs.json with {{top}} and {{session}} filled in, plus extra fields. */
function sample(name, top, more) {
  const all = JSON.parse(fs.readFileSync(path.join(__dirname, 'session-inputs.json'), 'utf8'));
  if (!all[name]) throw new Error('no sample ' + name);
  const text = JSON.stringify(all[name]).split('{{top}}').join(top.replace(/\\/g, '/')).split('{{session}}').join(helper.SESSION);
  const input = JSON.parse(text);
  input.cwd = top;
  return Object.assign(input, more);
}

/** An out object that records the call instead of ending the process. */
function fakeOut() {
  const calls = [];
  const out = { calls };
  for (const name of Object.keys(hookio.forms)) {
    out[name] = (...args) => {
      const form = hookio.forms[name](...args);
      calls.push({ name, args, stdout: form.stdout, stderr: form.stderr, code: form.code });
      return calls[calls.length - 1];
    };
  }
  return out;
}

/** The h object of hook-entry.js for an in-process call of a handler. */
function hOf(event, input, item, now) {
  return {
    event,
    input,
    actor: hookio.actor(input),
    armed: armed.check(input.cwd),
    pluginRoot: harness.PLUGIN_ROOT,
    personalDir: item.personal,
    out: fakeOut(),
    now: typeof now === 'number' ? now : Date.now(),
  };
}

/** Call a handler in this process: the one recorded output call. */
function call(handler, event, input, item, options) {
  const opts = options || {};
  const h = hOf(event, input, item, opts.now);
  handler.run(h, opts.load);
  if (h.out.calls.length !== 1) throw new Error(`the handler made ${h.out.calls.length} output calls`);
  return h.out.calls[0];
}

/** A loader of fixture libraries: loader({ taskloop: 'taskloop', done: 'done-quick' }). Names not listed are missing. */
function loader(map) {
  return (name) => (map && map[name] ? require(path.join(LIB, map[name] + '.js')) : null);
}

/** A plugin copy with fixture libraries in scripts/lib: { root, entry, cleanup }. */
function copyWith(map) {
  const copy = harness.pluginCopy({});
  for (const name of Object.keys(map || {})) {
    fs.copyFileSync(path.join(LIB, map[name] + '.js'), path.join(copy.root, 'scripts', 'lib', name + '.js'));
  }
  return copy;
}

module.exports = { LIB, sample, fakeOut, hOf, call, loader, copyWith };
