'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const proc = require('../scripts/lib/proc');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge proc test '));
const stray = [];
test.after(() => {
  for (const pid of stray) {
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, 'SIGKILL');
      } catch (err) {
        continue;
      }
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});
const node = process.execPath;

function script(name, source) {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, source);
  return file;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

async function waitDead(pids, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end && pids.some(alive)) await new Promise((r) => setTimeout(r, 50));
  return pids.filter(alive);
}

const TREE = `
const { spawn } = require('child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
console.log('pids ' + process.pid + ' ' + child.pid);
setInterval(() => {}, 1000);
`;

test('run: exit code and output of a node child', () => {
  const r = proc.run(node, ['-e', 'console.log("out"); console.error("err"); process.exit(3)']);
  assert.strictEqual(r.code, 3);
  assert.strictEqual(r.signal, null);
  assert.strictEqual(r.stdout.trim(), 'out');
  assert.strictEqual(r.stderr.trim(), 'err');
  assert.strictEqual(r.timedOut, false);
  assert.ok(r.durationMs >= 0);
});

test('run: stdin input, cwd with a space and env merged over process.env', () => {
  const cwd = path.join(tmp, 'work dir');
  fs.mkdirSync(cwd);
  const code = 'let s = ""; process.stdin.on("data", (d) => s += d).on("end", () => console.log(JSON.stringify([s, process.cwd(), process.env.FORGE_T, !!process.env.PATH])))';
  const r = proc.run(node, ['-e', code], { input: 'hello\r\nworld', cwd, env: { FORGE_T: 'x y' } });
  assert.strictEqual(r.code, 0);
  const [input, childCwd, value, hasPath] = JSON.parse(r.stdout);
  assert.strictEqual(input, 'hello\r\nworld');
  assert.strictEqual(fs.realpathSync(childCwd), fs.realpathSync(cwd));
  assert.strictEqual(value, 'x y');
  assert.strictEqual(hasPath, true);
});

test('run: arguments with spaces and quotes arrive unchanged', () => {
  const args = ['a b', 'c"d', '$HOME', '%PATH%', 'e&f', ''];
  const r = proc.run(node, ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', ...args]);
  assert.deepStrictEqual(JSON.parse(r.stdout), args);
});

test('run: a missing program gives 127 and never throws', () => {
  const r = proc.run('forge-no-such-program-xyz', ['a']);
  assert.strictEqual(r.code, 127);
  assert.match(r.stderr, /forge-no-such-program-xyz/);
  assert.strictEqual(r.stdout, '');
  assert.strictEqual(r.timedOut, false);
});

test('run: timeout stops a sleeping child', () => {
  const r = proc.run(node, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 400 });
  assert.strictEqual(r.timedOut, true);
  assert.strictEqual(r.code, 124);
  assert.ok(r.durationMs < 5000);
});

test('run: output over maxBuffer is a failure, not a throw', () => {
  const r = proc.run(node, ['-e', 'process.stdout.write("x".repeat(100000))'], { maxBuffer: 1000 });
  assert.notStrictEqual(r.code, 0);
  assert.match(r.stderr, /maxBuffer|ENOBUFS/);
});

test('runAsync: exit code, output and stdin', async () => {
  const code = 'let s = ""; process.stdin.on("data", (d) => s += d).on("end", () => { console.log("got " + s); console.error("warn"); process.exit(2); })';
  const r = await proc.runAsync(node, ['-e', code], { input: 'abc' });
  assert.strictEqual(r.code, 2);
  assert.strictEqual(r.stdout.trim(), 'got abc');
  assert.strictEqual(r.stderr.trim(), 'warn');
  assert.strictEqual(r.timedOut, false);
  assert.strictEqual(r.signal, null);
});

test('runAsync: a missing program gives 127', async () => {
  const r = await proc.runAsync('forge-no-such-program-xyz', []);
  assert.strictEqual(r.code, 127);
  assert.match(r.stderr, /forge-no-such-program-xyz/);
});

test('runAsync: a full log leaves child output available', async (t) => {
  const logFile = path.join(tmp, 'full.log');
  const original = fs.writeSync;
  const write = t.mock.method(fs, 'writeSync', (fd, chunk, ...args) => {
    if (chunk === 'first' || chunk === 'second') throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    return original(fd, chunk, ...args);
  });
  const r = await proc.runAsync(node, ['-e', "process.stdout.write('first'); process.stderr.write('second')"], { logFile });
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.stdout, 'first');
  assert.strictEqual(r.stderr, 'second');
  assert.strictEqual(write.mock.calls.filter(({ arguments: args }) => ['first', 'second'].includes(args[1])).length, 1);
});

test('runAsync: logFile gets all output and onLine gets each line', async () => {
  const logFile = path.join(tmp, 'logs dir', 'run.log');
  const seen = [];
  const code = 'process.stdout.write("one\\r\\ntwo\\nthr"); setTimeout(() => { process.stdout.write("ee"); console.error("bad"); }, 100)';
  const r = await proc.runAsync(node, ['-e', code], { logFile, onLine: (line, source) => seen.push(source + ':' + line) });
  assert.strictEqual(r.code, 0);
  assert.deepStrictEqual(seen.filter((l) => l.startsWith('stdout:')), ['stdout:one', 'stdout:two', 'stdout:three']);
  assert.deepStrictEqual(seen.filter((l) => l.startsWith('stderr:')), ['stderr:bad']);
  const log = fs.readFileSync(logFile, 'utf8');
  assert.match(log, /one\r\ntwo\nthree/);
  assert.match(log, /bad/);
  await proc.runAsync(node, ['-e', 'console.log("second run")'], { logFile });
  const again = fs.readFileSync(logFile, 'utf8');
  assert.ok(again.startsWith(log) && /second run/.test(again), 'the log file is appended, not replaced');
});

test('runAsync: timeout kills the child and its grandchild', async () => {
  let pids = [];
  const r = await proc.runAsync(node, [script('tree.js', TREE)], {
    timeoutMs: 1500,
    onLine: (line) => {
      if (line.startsWith('pids ')) stray.push(...(pids = line.split(' ').slice(1).map(Number)));
    },
  });
  assert.strictEqual(r.timedOut, true);
  assert.strictEqual(r.code, 124);
  assert.strictEqual(pids.length, 2, 'the child printed both pids before the timeout');
  assert.deepStrictEqual(await waitDead(pids, 5000), []);
});

test('runAsync: a child that ignores SIGTERM is killed after the wait', { skip: process.platform === 'win32', timeout: 15000 }, async () => {
  const code = 'process.on("SIGTERM", () => {}); console.log("pid " + process.pid); setInterval(() => {}, 1000)';
  let pid = 0;
  const r = await proc.runAsync(node, ['-e', code], {
    timeoutMs: 1000,
    killGraceMs: 300,
    onLine: (line) => {
      if (line.startsWith('pid ')) stray.push(pid = Number(line.slice(4)));
    },
  });
  assert.strictEqual(r.timedOut, true);
  assert.ok(pid > 0);
  assert.deepStrictEqual(await waitDead([pid], 5000), []);
});

test('runAsync: returns when the child is gone but a background process still holds the pipes', { timeout: 20000 }, async () => {
  const code = `
    const { spawn } = require('child_process');
    const bg = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true });
    bg.unref();
    console.log('bg ' + bg.pid);
    process.exit(0);`;
  let pid = 0;
  const started = Date.now();
  const r = await proc.runAsync(node, [script('background.js', code)], {
    onLine: (line) => {
      if (line.startsWith('bg ')) stray.push(pid = Number(line.slice(3)));
    },
  });
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.timedOut, false);
  assert.match(r.stdout, /^bg \d+/);
  assert.ok(pid > 0);
  assert.ok(Date.now() - started < 10000, 'runAsync did not wait for the background process');
});

test('killTree: stops a running tree and refuses unsafe pids', async () => {
  let pids = [];
  let resolvePids;
  const ready = new Promise((r) => { resolvePids = r; });
  const running = proc.runAsync(node, [script('tree2.js', TREE)], {
    onLine: (line) => {
      if (line.startsWith('pids ')) {
        stray.push(...(pids = line.split(' ').slice(1).map(Number)));
        resolvePids();
      }
    },
  });
  await ready;
  await proc.killTree(pids[0]);
  const r = await running;
  assert.notStrictEqual(r.code, 0);
  assert.strictEqual(r.timedOut, false);
  assert.deepStrictEqual(await waitDead(pids, 5000), []);
  for (const bad of [0, 1, -5, process.pid, NaN, '12']) {
    assert.throws(() => proc.killTree(bad), { code: 'EPID' });
  }
});

test('resolveCommand: win32 finds a .cmd on a fake PATH and goes through cmd.exe', () => {
  const bin = path.join(tmp, 'fake bin');
  const other = path.join(tmp, 'other');
  fs.mkdirSync(bin);
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(bin, 'npm.cmd'), '@echo off\r\n');
  fs.writeFileSync(path.join(bin, 'old.bat'), '@echo off\r\n');
  fs.writeFileSync(path.join(bin, 'tool.exe'), '');
  fs.writeFileSync(path.join(bin, 'both.exe'), '');
  fs.writeFileSync(path.join(bin, 'both.cmd'), '');
  const env = { Path: [other, `"${bin}"`].join(';'), PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: 'C:\\Windows\\system32\\cmd.exe' };

  const npm = proc.resolveCommand('npm', env, 'win32');
  assert.strictEqual(npm.file, 'C:\\Windows\\system32\\cmd.exe');
  assert.deepStrictEqual(npm.prefixArgs, ['/d', '/s', '/c', path.join(bin, 'npm.cmd')]);
  assert.deepStrictEqual(proc.resolveCommand('npm.cmd', env, 'win32'), npm);
  assert.deepStrictEqual(proc.resolveCommand('old', env, 'win32').prefixArgs, ['/d', '/s', '/c', path.join(bin, 'old.bat')]);
  assert.deepStrictEqual(proc.resolveCommand(path.join(bin, 'npm'), env, 'win32'), npm);
  assert.deepStrictEqual(proc.resolveCommand('./npm', env, 'win32', bin), npm);

  assert.deepStrictEqual(proc.resolveCommand('tool', env, 'win32'), { file: 'tool', prefixArgs: [] });
  assert.deepStrictEqual(proc.resolveCommand('both', env, 'win32'), { file: 'both', prefixArgs: [] });
  assert.deepStrictEqual(proc.resolveCommand('missing', env, 'win32'), { file: 'missing', prefixArgs: [] });
  assert.strictEqual(proc.resolveCommand('npm', { PATH: bin }, 'win32').file, 'cmd.exe');
  for (const platform of ['darwin', 'linux']) {
    assert.deepStrictEqual(proc.resolveCommand('npm', env, platform), { file: 'npm', prefixArgs: [] });
  }
});

test('buildSpawn: win32 .cmd gets one quoted command line, other commands stay as they are', () => {
  const bin = path.join(tmp, 'quote bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'npx.cmd'), '');
  const env = { PATH: bin };
  const plan = proc.buildSpawn('npx', ['run', 'a b', 'x&y', 'say "hi"', '%PATH%', 'end\\'], env, 'win32');
  assert.strictEqual(plan.file, 'cmd.exe');
  assert.strictEqual(plan.verbatim, true);
  assert.deepStrictEqual(plan.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.strictEqual(plan.args.length, 4);
  const line = plan.args[3];
  assert.ok(line.startsWith('"') && line.endsWith('"'));
  assert.ok(line.includes('^"run^" ^"a^ b^" ^"x^&y^" ^"say^ \\^"hi\\^"^" ^"^%PATH^%^" ^"end\\\\^"'), line);
  assert.ok(!/(^|[^^])[&%]/.test(line.slice(1, -1)), 'no bare & or % is left for cmd.exe');

  assert.deepStrictEqual(proc.buildSpawn('git', ['a b'], env, 'win32'), { file: 'git', args: ['a b'], verbatim: false });
  assert.deepStrictEqual(proc.buildSpawn('npx', ['a b'], env, 'linux'), { file: 'npx', args: ['a b'], verbatim: false });
});

test('startDetached: the program runs without a waiting parent and writes to the log file', { timeout: 20000 }, async () => {
  const out = path.join(tmp, 'detached out.txt');
  const log = path.join(tmp, 'logs', 'detached.log');
  const code = 'require("fs").writeFileSync(process.argv[1], process.env.FORGE_DETACHED_T + " " + process.cwd()); console.log("to the log")';
  const started = proc.startDetached(node, ['-e', code, out], { cwd: tmp, env: { FORGE_DETACHED_T: 'here' }, logFile: log });
  assert.ok(Number.isInteger(started.pid) && started.pid > 0);
  stray.push(started.pid);
  assert.deepStrictEqual(await waitDead([started.pid], 10000), []);
  assert.strictEqual(fs.readFileSync(out, 'utf8'), 'here ' + fs.realpathSync(tmp));
  assert.strictEqual(fs.readFileSync(log, 'utf8').trim(), 'to the log');
});
