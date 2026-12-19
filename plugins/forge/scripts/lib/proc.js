'use strict';
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;
const DEFAULT_KILL_GRACE_MS = 2000;
const PIPE_WAIT_MS = 2000;
const TASKKILL_TIMEOUT_MS = 10000;
const TIMEOUT_CODE = 124;
const NOT_STARTED_CODE = 127;
const SIGNAL_CODE = 128;
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function envValue(env, name) {
  if (env[name] !== undefined) return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

function mergeEnv(extra, platform) {
  const env = { ...process.env };
  for (const [name, value] of Object.entries(extra || {})) {
    if (platform === 'win32') {
      for (const key of Object.keys(env)) {
        if (key.toUpperCase() === name.toUpperCase()) delete env[key];
      }
    }
    if (value === undefined || value === null) delete env[name];
    else env[name] = String(value);
  }
  return env;
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch (err) {
    return false;
  }
}

function findBatchFile(cmd, env, cwd) {
  const exts = (envValue(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const names = [...(path.extname(cmd) ? [cmd] : []), ...exts.flatMap((ext) => [cmd + ext.toLowerCase(), cmd + ext])];
  const dirs = /[\\/]/.test(cmd)
    ? [cwd || '']
    : (envValue(env, 'PATH') || '').split(';').map((dir) => dir.replace(/^"(.*)"$/, '$1')).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const file = dir ? path.resolve(dir, name) : name;
      if (isFile(file)) return /\.(cmd|bat)$/i.test(file) ? file : null;
    }
  }
  return null;
}

/** Find how to start cmd: resolveCommand(cmd, env, platform, cwd) -> { file, prefixArgs }. On win32 a .cmd or .bat goes through cmd.exe. */
function resolveCommand(cmd, env = process.env, platform = process.platform, cwd) {
  const batch = platform === 'win32' ? findBatchFile(cmd, env, cwd) : null;
  if (!batch) return { file: cmd, prefixArgs: [] };
  return { file: envValue(env, 'ComSpec') || 'cmd.exe', prefixArgs: ['/d', '/s', '/c', batch] };
}

function quoteCmdArg(arg) {
  const quoted = String(arg).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  return `"${quoted}"`.replace(CMD_META, '^$1');
}

/** Build the real spawn call: buildSpawn(cmd, args, env, platform, cwd) -> { file, args, verbatim }. */
function buildSpawn(cmd, args, env = process.env, platform = process.platform, cwd) {
  const resolved = resolveCommand(cmd, env, platform, cwd);
  if (resolved.prefixArgs.length === 0) return { file: cmd, args: [...args], verbatim: false };
  const batch = resolved.prefixArgs[3].replace(CMD_META, '^$1');
  // cmd.exe parses the line itself, so every argument is quoted here and Node must not quote again.
  const line = [batch, ...args.map(quoteCmdArg)].join(' ');
  return { file: resolved.file, args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
}

function toResult(raw, started) {
  let code = raw.status;
  let stderr = raw.stderr || '';
  if (raw.timedOut) {
    code = TIMEOUT_CODE;
  } else if (raw.error) {
    code = raw.started ? 1 : NOT_STARTED_CODE;
    stderr += (stderr && !stderr.endsWith('\n') ? '\n' : '') + raw.error.message + '\n';
  } else if (typeof code !== 'number') {
    code = SIGNAL_CODE;
  }
  return {
    code,
    signal: raw.signal || null,
    stdout: raw.stdout || '',
    stderr,
    timedOut: Boolean(raw.timedOut),
    durationMs: Date.now() - started,
  };
}

/** Run a program and wait: run(cmd, args, { cwd, env, input, timeoutMs, maxBuffer }) -> { code, signal, stdout, stderr, timedOut, durationMs }. */
function run(cmd, args = [], options = {}) {
  const started = Date.now();
  const env = mergeEnv(options.env, process.platform);
  const plan = buildSpawn(cmd, args, env, process.platform, options.cwd);
  const r = spawnSync(plan.file, plan.args, {
    cwd: options.cwd,
    env,
    input: options.input,
    timeout: options.timeoutMs,
    maxBuffer: options.maxBuffer || DEFAULT_MAX_BUFFER,
    killSignal: 'SIGKILL',
    encoding: 'utf8',
    windowsHide: true,
    windowsVerbatimArguments: plan.verbatim,
  });
  const timedOut = Boolean(r.error && r.error.code === 'ETIMEDOUT');
  return toResult({ ...r, timedOut, started: Boolean(r.pid) }, started);
}

function openLog(logFile) {
  if (!logFile) return null;
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  return fs.openSync(logFile, 'a');
}

/**
 * Start a program that outlives this process: startDetached(cmd, args, { cwd, env, logFile }) -> { pid }.
 * @remarks Nothing waits for the program. Its output goes to logFile, or nowhere. Throws ESTART when it cannot start.
 */
function startDetached(cmd, args = [], options = {}) {
  const env = mergeEnv(options.env, process.platform);
  const plan = buildSpawn(cmd, args, env, process.platform, options.cwd);
  const log = openLog(options.logFile);
  let child;
  try {
    child = spawn(plan.file, plan.args, {
      cwd: options.cwd,
      env,
      detached: true,
      stdio: ['ignore', log === null ? 'ignore' : log, log === null ? 'ignore' : log],
      windowsHide: true,
      windowsVerbatimArguments: plan.verbatim,
    });
  } finally {
    if (log !== null) fs.closeSync(log);
  }
  child.on('error', () => {});
  if (!Number.isInteger(child.pid)) throw fail('ESTART', `could not start ${cmd}`);
  child.unref();
  return { pid: child.pid };
}

function lineSplitter(onLine, source) {
  let rest = '';
  return {
    push(chunk) {
      const parts = (rest + chunk).split('\n');
      rest = parts.pop();
      for (const part of parts) onLine(part.replace(/\r$/, ''), source);
    },
    end() {
      if (rest !== '') onLine(rest.replace(/\r$/, ''), source);
      rest = '';
    },
  };
}

/** Run a program without blocking: run options plus { logFile, onLine(line, source), killGraceMs }. A timeout kills the whole process tree. */
function runAsync(cmd, args = [], options = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const env = mergeEnv(options.env, process.platform);
    const plan = buildSpawn(cmd, args, env, process.platform, options.cwd);
    const maxBuffer = options.maxBuffer || DEFAULT_MAX_BUFFER;
    const raw = { status: null, signal: null, stdout: '', stderr: '', timedOut: false, error: null, started: false };
    let log = null;
    let timer = null;
    let pipeTimer = null;
    let size = 0;
    let done = false;
    let child = null;

    function finish() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(pipeTimer);
      if (log !== null) fs.closeSync(log);
      resolve(toResult(raw, started));
    }

    function stop() {
      killTree(child.pid, { graceMs: options.killGraceMs }).then(() => {
        // A process that left the group may still hold the pipes: do not wait for it.
        const giveUp = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
        }, 1000);
        giveUp.unref();
      });
    }

    try {
      if (options.logFile) {
        fs.mkdirSync(path.dirname(options.logFile), { recursive: true });
        log = fs.openSync(options.logFile, 'a');
      }
      child = spawn(plan.file, plan.args, {
        cwd: options.cwd,
        env,
        stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        // POSIX: an own process group, so killTree reaches the grandchildren too.
        detached: process.platform !== 'win32',
        windowsHide: true,
        windowsVerbatimArguments: plan.verbatim,
      });
    } catch (err) {
      raw.error = err;
      finish();
      return;
    }

    raw.started = Boolean(child.pid);
    for (const source of ['stdout', 'stderr']) {
      const splitter = options.onLine ? lineSplitter(options.onLine, source) : null;
      child[source].setEncoding('utf8');
      child[source].on('data', (chunk) => {
        if (log !== null && !done) {
          try {
            fs.writeSync(log, chunk);
          } catch {
            try {
              fs.closeSync(log);
            } catch {}
            log = null;
          }
        }
        if (splitter) splitter.push(chunk);
        if (raw.error) return;
        size += Buffer.byteLength(chunk);
        if (size > maxBuffer) {
          raw.error = fail('ENOBUFS', `output is larger than maxBuffer (${maxBuffer} bytes)`);
          stop();
          return;
        }
        raw[source] += chunk;
      });
      child[source].on('end', () => splitter && splitter.end());
    }
    if (child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(options.input);
    }
    if (options.timeoutMs > 0 && child.pid) {
      timer = setTimeout(() => {
        raw.timedOut = true;
        stop();
      }, options.timeoutMs);
    }
    child.on('error', (err) => {
      raw.error = raw.error || err;
      if (!child.pid) finish();
    });
    child.on('exit', (code, signal) => {
      raw.status = code;
      raw.signal = signal;
      // A background process started by the child (a build server) may keep the pipes open: do not wait for it for ever.
      pipeTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
      }, PIPE_WAIT_MS);
    });
    child.on('close', (code, signal) => {
      raw.status = code;
      raw.signal = signal;
      finish();
    });
  });
}

function signalTree(pid, signal) {
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, signal);
      return true;
    } catch (err) {
      continue;
    }
  }
  return false;
}

/** Kill a process and its children: killTree(pid, { graceMs }) -> Promise. POSIX needs the child to lead its own process group. */
function killTree(pid, options = {}) {
  // A pid of 0 or 1 would turn into a signal for every process of the user.
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
    throw fail('EPID', `killTree: unsafe pid ${String(pid)}`);
  }
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: TASKKILL_TIMEOUT_MS });
    return Promise.resolve();
  }
  const deadline = Date.now() + (options.graceMs >= 0 ? options.graceMs : DEFAULT_KILL_GRACE_MS);
  signalTree(pid, 'SIGTERM');
  return new Promise((resolve) => {
    function check() {
      if (!signalTree(pid, 0)) return resolve();
      if (Date.now() >= deadline) {
        signalTree(pid, 'SIGKILL');
        return resolve();
      }
      return setTimeout(check, 25);
    }
    check();
  });
}

module.exports = { run, runAsync, startDetached, killTree, resolveCommand, buildSpawn };
