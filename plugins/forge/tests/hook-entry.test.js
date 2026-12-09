'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const store = require('../scripts/lib/store');
const harness = require('./fixtures/02/harness');

const EVENTS = ['pre-write', 'pre-shell', 'pre-skill-shell', 'pre-skill', 'session-start', 'pre-compact', 'subagent-start', 'subagent-stop', 'stop', 'post-agent'];
const BLOCKING = ['pre-write', 'pre-shell', 'pre-skill-shell', 'pre-skill'];
const ERROR_TAIL = 'Nothing was written. Run /forge:doctor. Ways out for the user: /forge:pause (this feature), or in a terminal: claude plugin disable forge@forge';

let armed;
let plain;
let outside;
const copies = [];

test.before(() => {
  armed = harness.armedRepo();
  plain = makeRepo({ files: { 'src/app.cs': 'class App {}\n' } });
  outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge no repo ')));
});
test.after(() => {
  for (const item of [armed, plain]) if (item) item.cleanup();
  for (const copy of copies) copy.cleanup();
  if (outside) fs.rmSync(outside, { recursive: true, force: true });
});

function copyWith(handlers) {
  const copy = harness.pluginCopy(handlers);
  copies.push(copy);
  return copy;
}

function inputFor(event, cwd) {
  const base = { session_id: 's-1', prompt_id: 'p-1', cwd, permission_mode: 'default' };
  if (event === 'pre-write') return Object.assign(base, { tool_name: 'Write', tool_input: { file_path: path.join(cwd, 'src', 'app.cs'), content: 'x' } });
  if (event === 'pre-shell') return Object.assign(base, { tool_name: 'Bash', tool_input: { command: 'ls -la' } });
  if (event === 'pre-skill-shell') return Object.assign(base, { command_name: 'other:deploy', invoked_by: 'user', tool_input: { command: 'node "/opt/other/run.js" now' } });
  if (event === 'pre-skill') return Object.assign(base, { tool_name: 'Skill', tool_input: { skill: 'other:deploy' } });
  return Object.assign(base, { source: 'startup', stop_hook_active: false, agent_type: 'forge:builder', tool_name: 'Agent', tool_input: {} });
}

function run(event, input, options) {
  return harness.runHook(event, input, Object.assign({ env: armed.env }, options));
}

function silent(result, label) {
  assert.deepStrictEqual([result.status, result.stdout, result.stderr], [0, '', ''], label);
}

function gateError(result, start, label) {
  assert.strictEqual(result.status, 2, label + ': ' + result.stderr);
  assert.strictEqual(result.stdout, '', label);
  assert.ok(result.stderr.startsWith('forge gate internal error: ' + start), label + ': ' + result.stderr);
  assert.ok(result.stderr.trim().endsWith(ERROR_TAIL), label);
}

test('not armed: exit 0 and no output for every event, in a repo and outside one', () => {
  for (const cwd of [plain.top, outside]) {
    for (const event of EVENTS) silent(run(event, inputFor(event, cwd)), `${event} in ${cwd}`);
  }
});

function median(list) {
  const sorted = list.slice().sort((x, y) => x - y);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.ceil((sorted.length - 1) / 2)]) / 2;
}

test('not armed: the median of 10 calls is under 150 ms (on a loaded machine: under twice a bare Node start)', () => {
  const empty = path.join(outside, 'empty.js');
  fs.writeFileSync(empty, '');
  const hook = [];
  const bare = [];
  for (let i = 0; i < 10; i += 1) {
    hook.push(run('pre-write', inputFor('pre-write', plain.top)).ms);
    bare.push(harness.runHook('x', '{}', { env: armed.env, entry: empty }).ms);
  }
  const got = median(hook);
  assert.ok(got < 150 || got < 2 * median(bare), `median ${got.toFixed(1)} ms, bare Node ${median(bare).toFixed(1)} ms`);
});

test('unknown event and missing event: exit 0', () => {
  silent(run('no-such-event', inputFor('pre-write', armed.top)), 'unknown');
  silent(harness.runHook('', inputFor('pre-write', armed.top), { env: armed.env }), 'empty');
});

test('a handler that throws, rejects, gives no decision or does not load: blocking events deny with G-ERROR', () => {
  const texts = { throws: 'fixture handler broke', rejects: 'fixture handler rejected', silent: 'the hook handler gave no decision', syntax: '' };
  for (const kind of Object.keys(texts)) {
    const copy = copyWith({ 'pre-write': kind, 'pre-shell': kind, stop: kind, 'session-start': kind });
    for (const event of ['pre-write', 'pre-shell']) {
      gateError(run(event, inputFor(event, armed.top), { entry: copy.entry }), texts[kind], `${kind} ${event}`);
    }
    for (const event of ['stop', 'session-start']) silent(run(event, inputFor(event, armed.top), { entry: copy.entry }), `${kind} ${event}`);
  }
});

test('a blocking handler that throws leaves hook.failed in the ledger: event and a short message, no home path', () => {
  const item = harness.armedRepo();
  const failures = () => store.events(item.ctx, { type: 'hook.failed' });
  try {
    const copy = copyWith({ 'pre-write': 'throws', 'pre-shell': 'rejects', stop: 'throws', 'session-start': 'throws' });
    const go = (event, entry) => harness.runHook(event, inputFor(event, item.top), { env: item.env, entry });
    gateError(go('pre-write', copy.entry), 'fixture handler broke', 'pre-write');
    let list = failures();
    assert.strictEqual(list.length, 1);
    assert.deepStrictEqual(list[0].data, { event: 'pre-write', message: 'fixture handler broke' });
    assert.deepStrictEqual([list[0].by, list[0].session], ['hook', 's-1']);
    gateError(go('pre-shell', copy.entry), 'fixture handler rejected', 'pre-shell');
    assert.deepStrictEqual(failures().map((event) => event.data.event), ['pre-write', 'pre-shell']);
    for (const event of ['stop', 'session-start']) silent(go(event, copy.entry), event);
    assert.strictEqual(failures().length, 2, 'an event that does not block writes no failure');

    const home = path.join(item.repo.root, 'home dir');
    const long = copyWith({});
    fs.writeFileSync(path.join(long.root, 'scripts', 'hooks', 'pre-write.js'),
      "'use strict';\nmodule.exports = { blocking: true, scope: 'armed', run() { throw new Error('cannot read ' + require('node:os').homedir() + '/secret/file\\n' + 'x'.repeat(500)); } };\n");
    const env = Object.assign({}, item.env, { HOME: home, USERPROFILE: home });
    const result = harness.runHook('pre-write', inputFor('pre-write', item.top), { env, entry: long.entry });
    assert.strictEqual(result.status, 2);
    list = failures();
    const message = list[list.length - 1].data.message;
    assert.ok(message.startsWith('cannot read ~/secret/file x'), message);
    assert.ok(message.length <= 200 && message.endsWith('...'), String(message.length));
    assert.ok(!JSON.stringify(list).includes(home));

    silent(harness.runHook('pre-write', inputFor('pre-write', plain.top), { env: item.env, entry: copy.entry }), 'not armed');
    assert.strictEqual(go('pre-write', undefined).status, 2, 'a normal deny of the gate');
    assert.strictEqual(failures().length, 3, 'a deny is not a failure');
  } finally {
    item.cleanup();
  }
});

test('hook.failed is best effort: a ledger that cannot be written leaves the deny as it is', () => {
  const item = harness.armedRepo();
  try {
    const copy = copyWith({ 'pre-write': 'throws' });
    fs.mkdirSync(item.ctx.feature.paths.lock, { recursive: true });
    fs.writeFileSync(path.join(item.ctx.feature.paths.lock, 'owner.json'), JSON.stringify({ pid: process.pid, time: Date.now() }));
    const result = harness.runHook('pre-write', inputFor('pre-write', item.top), { env: item.env, entry: copy.entry });
    gateError(result, 'fixture handler broke', 'locked ledger');
    assert.ok(result.ms < 5000, String(result.ms));
    fs.rmSync(item.ctx.feature.paths.lock, { recursive: true, force: true });
    assert.strictEqual(store.events(item.ctx, { type: 'hook.failed' }).length, 0);
  } finally {
    item.cleanup();
  }
});

test('a missing handler file: blocking events deny when armed, other events stay silent', () => {
  const missing = {};
  for (const event of EVENTS) missing[event] = null;
  const copy = copyWith(missing);
  for (const event of ['pre-write', 'pre-shell']) {
    gateError(run(event, inputFor(event, armed.top), { entry: copy.entry }), `the hook handler "${event}" is missing`, event);
    silent(run(event, inputFor(event, plain.top), { entry: copy.entry }), event + ' not armed');
  }
  for (const event of EVENTS.filter((name) => !BLOCKING.includes(name))) silent(run(event, inputFor(event, armed.top), { entry: copy.entry }), event);
});

test('broken stdin: armed and blocking deny with G-ERROR, everything else exits 0', () => {
  for (const text of ['', '{ "cwd": ', '[1]', 'null']) {
    for (const event of BLOCKING) {
      gateError(harness.runHook(event, text, { env: armed.env, cwd: armed.top }), 'the hook input cannot be parsed', `${event} ${JSON.stringify(text)}`);
      silent(harness.runHook(event, text, { env: armed.env, cwd: plain.top }), event + ' not armed');
    }
    silent(harness.runHook('stop', text, { env: armed.env, cwd: armed.top }), 'stop');
  }
});

test('time budget: a handler that never ends is denied for a blocking event and dropped for the others', () => {
  const copy = copyWith({ 'pre-write': 'hangs', stop: 'hangs' });
  const env = Object.assign({}, armed.env, { FORGE_HOOK_BUDGET_MS: '300' });
  const denied = run('pre-write', inputFor('pre-write', armed.top), { entry: copy.entry, env });
  assert.deepStrictEqual([denied.status, denied.stdout], [2, '']);
  assert.strictEqual(denied.stderr.trim(), 'forge: hook timed out after 8 s. ' + ERROR_TAIL);
  assert.ok(denied.ms < 5000);
  silent(run('stop', inputFor('stop', armed.top), { entry: copy.entry, env }), 'stop');
});

test('broken registry: blocking events deny, other events exit 0', () => {
  const broken = harness.armedRepo();
  try {
    fs.writeFileSync(path.join(broken.top, '.git', 'forge', 'registry.json'), '{ "v": 1, ');
    for (const event of ['pre-write', 'pre-shell']) {
      const result = run(event, inputFor(event, broken.top));
      assert.strictEqual(result.status, 2, event);
      assert.ok(result.stderr.startsWith('forge gate internal error: the registry cannot be read: '), event + ': ' + result.stderr);
      assert.ok(result.stderr.includes('Run exactly: forgectl doctor --repair (forge lets this one command through).'), event);
    }
    silent(run('stop', inputFor('stop', broken.top)), 'stop');
    silent(run('session-start', inputFor('session-start', broken.top)), 'session-start');
  } finally {
    broken.cleanup();
  }
});

test('skill events: other plugins exit at once; a forge command needs its handler in every project', () => {
  const copy = copyWith({ 'pre-skill-shell': null, 'pre-skill': null });
  for (const cwd of [armed.top, plain.top, outside]) {
    silent(run('pre-skill-shell', inputFor('pre-skill-shell', cwd), { entry: copy.entry }), 'other skill injection');
    silent(run('pre-skill', inputFor('pre-skill', cwd), { entry: copy.entry }), 'other skill');
    const typed = Object.assign(inputFor('pre-skill-shell', cwd), { command_name: 'approve', tool_input: { command: 'node "/x/plugins/forge/scripts/typed.js" approve --session "s-1" spec' } });
    gateError(run('pre-skill-shell', typed, { entry: copy.entry }), 'the hook handler "pre-skill-shell" is missing', 'typed.js by path');
    const named = Object.assign(inputFor('pre-skill-shell', cwd), { command_name: 'forge:start' });
    gateError(run('pre-skill-shell', named, { entry: copy.entry }), 'the hook handler "pre-skill-shell" is missing', 'forge: by name');
    const skill = Object.assign(inputFor('pre-skill', cwd), { tool_input: { skill: 'forge:approve' } });
    gateError(run('pre-skill', skill, { entry: copy.entry }), 'the hook handler "pre-skill" is missing', 'forge skill');
  }
});

test('the handler gets h with the fields of the contract; paused is not "none"', () => {
  const copy = copyWith({ 'pre-write': 'echo', 'pre-shell': 'echo', 'pre-skill': 'echo' });
  const keys = 'keys=actor,armed,event,input,moved,now,out,personalDir,pluginRoot';
  const first = run('pre-write', inputFor('pre-write', armed.top), { entry: copy.entry });
  assert.strictEqual(first.stdout.trim(), `event=pre-write state=armed strict=false ${keys}`);
  const strict = run('pre-write', Object.assign(inputFor('pre-write', armed.top), { agent_id: 'a-1' }), { entry: copy.entry });
  assert.ok(strict.stdout.includes('strict=true'));
  const skill = run('pre-skill', Object.assign(inputFor('pre-skill', plain.top), { tool_input: { skill: 'forge:pause' } }), { entry: copy.entry });
  assert.strictEqual(skill.stdout.trim(), `event=pre-skill state=none strict=false ${keys}`);
  const paused = harness.armedRepo();
  try {
    store.setState(paused.ctx, 'paused');
    const result = run('pre-write', inputFor('pre-write', paused.top), { entry: copy.entry });
    assert.ok(result.stdout.startsWith('event=pre-write state=paused'), result.stdout);
  } finally {
    paused.cleanup();
  }
});

test('pre-shell in a repo that is not armed: only a command that names forge reaches the handler', () => {
  const copy = copyWith({ 'pre-shell': 'echo' });
  const shell = (command, cwd) => run('pre-shell', Object.assign(inputFor('pre-shell', cwd), { tool_input: { command } }), { entry: copy.entry });
  silent(shell('dotnet test --filter Clean', plain.top), 'plain command');
  const special = ['forgectl status', 'node scripts/typed.js approve spec', 'cat .git/forge/registry.json', 'type .git\\forge\\registry.json', 'ls ~/.claude/forge/', 'cat "' + path.join(copy.root, 'rules', 'write-tools.json') + '"'];
  for (const command of special) {
    assert.ok(shell(command, plain.top).stdout.startsWith('event=pre-shell state=none'), command);
  }
  const noisy = ['cat .git/./forge/registry.json', 'cat .git//forge/registry.json', 'cat .git/for""ge/registry.json', 'cd .git; cat forge/registry.json', 'cat .git/f*/registry.json', 'cat ~/.claude/./forge/config.json', 'cat .git/for\\ge/registry.json'];
  for (const command of noisy) {
    assert.ok(shell(command, plain.top).stdout.startsWith('event=pre-shell state=none'), command);
  }
  assert.ok(shell('ls', armed.top).stdout.startsWith('event=pre-shell state=armed'));
  const broken = copyWith({ 'pre-shell': 'throws' });
  const free = run('pre-shell', Object.assign(inputFor('pre-shell', plain.top), { tool_input: { command: 'forgectl status' } }), { entry: broken.entry });
  silent(free, 'a handler that throws where nothing is armed does not block');
});

test('a write to a forge path is denied before the armed check, in every project', () => {
  for (const cwd of [plain.top, outside]) {
    const targets = [path.join(harness.PLUGIN_ROOT, 'hooks', 'hooks.json'), path.join(armed.personal, 'config.json'), path.join(plain.top, '.git', 'forge', 'registry.json')];
    for (const target of targets) {
      const result = run('pre-write', Object.assign(inputFor('pre-write', cwd), { tool_input: { file_path: target } }));
      assert.deepStrictEqual([result.status, result.stdout], [2, ''], target);
      assert.ok(result.stderr.startsWith('forge: this path belongs to forge'), result.stderr);
    }
  }
});

test('the event name PreToolUse is mapped by the tool name', () => {
  const copy = copyWith({ 'pre-write': 'echo', 'pre-shell': 'echo', 'pre-skill': 'echo' });
  const call = (input) => run('PreToolUse', input, { entry: copy.entry }).stdout;
  assert.ok(call(inputFor('pre-write', armed.top)).startsWith('event=pre-write '));
  assert.ok(call(inputFor('pre-shell', armed.top)).startsWith('event=pre-shell '));
  assert.ok(call(Object.assign(inputFor('pre-shell', armed.top), { tool_name: 'Monitor', tool_input: { command: 'tail -f x.log', description: 'd', timeout_ms: 1000 } })).startsWith('event=pre-shell '));
  assert.ok(call(Object.assign(inputFor('pre-skill', armed.top), { tool_input: { skill: 'forge:approve' } })).startsWith('event=pre-skill '));
  for (const skill of ['approve', 'pause', 'lessons', '/Approve']) {
    assert.ok(call(Object.assign(inputFor('pre-skill', armed.top), { tool_input: { skill } })).startsWith('event=pre-skill '), 'the short name reaches the handler: ' + skill);
  }
  assert.strictEqual(call(Object.assign(inputFor('pre-skill', armed.top), { tool_input: { skill: 'other:approve' } })), '');
  const real = run('PreToolUse', inputFor('pre-write', armed.top));
  assert.strictEqual(real.status, 2);
  assert.ok(real.stderr.startsWith('forge: code is locked.'));
});

test('hook-entry.js starts no child process and loads its libraries late', () => {
  const text = fs.readFileSync(harness.ENTRY, 'utf8');
  assert.ok(!text.includes('child_process'));
  const top = text.split('\n').filter((line) => /^const .*require\(/.test(line));
  assert.deepStrictEqual(top, ["const fs = require('node:fs');", "const path = require('node:path');"]);
});
