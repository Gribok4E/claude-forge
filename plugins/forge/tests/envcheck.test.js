'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const envcheck = require('../scripts/lib/envcheck');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-envcheck-')));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const bin = path.join(root, 'my bin');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'mytool'), '#!/bin/sh\n');
fs.writeFileSync(path.join(bin, 'wintool.CMD'), '@echo off\r\n');
fs.mkdirSync(path.join(bin, 'adir'));

const ENV = { PATH: [path.join(root, 'none'), bin].join(path.delimiter) };

/** A fake of proc.run: it records every call and answers from a table by image name. */
function fakeRun(answers, calls) {
  return (cmd, args, options) => {
    calls.push({ cmd, args, timeoutMs: options.timeoutMs });
    const answer = answers[args[args.length - 1]];
    if (answer instanceof Error) throw answer;
    return answer || { code: 1, stdout: '', stderr: 'Error response from daemon: No such image' };
  };
}

function row(name, kind, extra) {
  return Object.assign({ name, kind, needed: 'must', here: null }, extra);
}

test('envcheck: a command that is on PATH is here, an absent one is not; nothing is started', () => {
  const calls = [];
  const out = envcheck.check([row('mytool', 'command'), row('notthere', 'command'), row('adir', 'command'), row('mytool --version', 'command')], { env: ENV, run: fakeRun({}, calls) });
  assert.deepStrictEqual(out.map((item) => [item.name, item.here, item.found]), [['mytool', true, 'on PATH'], ['notthere', false, null], ['adir', false, null], ['mytool --version', true, 'on PATH']]);
  assert.deepStrictEqual(calls, [], 'a command row starts no process');
  assert.strictEqual(out[0].needed, 'must', 'the other cells are kept');
});

test('envcheck: findCommand searches PATH only, with PATHEXT on Windows and a folder with a space', () => {
  assert.strictEqual(envcheck.findCommand('mytool', ENV, 'linux'), path.join(bin, 'mytool'));
  assert.strictEqual(envcheck.findCommand('wintool', ENV, 'linux'), null);
  assert.strictEqual(path.basename(envcheck.findCommand('wintool', { Path: `"${bin}"`, PATHEXT: '.EXE;.CMD' }, 'win32')).toLowerCase(), 'wintool.cmd');
  for (const name of ['', '  ', './mytool', path.join(bin, 'mytool'), null]) assert.strictEqual(envcheck.findCommand(name, ENV, 'linux'), null);
  assert.strictEqual(envcheck.findCommand('mytool', {}, 'linux'), null);
});

test('envcheck: an image is asked with "docker image inspect" only; present, absent, docker not running', () => {
  const calls = [];
  const answers = {
    'redis:7.4.1': { code: 0, stdout: 'sha256:abc\n', stderr: '' },
    'down:1': { code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?' },
    'nodocker:1': { code: 127, stdout: '', stderr: '' },
    'slow:1': { code: 124, timedOut: true, stdout: '', stderr: '' },
    'throws:1': new Error('spawn failed'),
  };
  const rows = ['redis:7.4.1', 'absent:2', 'down:1', 'nodocker:1', 'slow:1', 'throws:1'].map((name) => row(name, 'image'));
  const out = envcheck.check(rows, { env: ENV, timeoutMs: 1234, run: fakeRun(answers, calls) });
  assert.deepStrictEqual(out.map((item) => [item.here, item.found]), [[true, 'in the local image store'], [false, null], [false, 'docker not running'],
    [false, 'docker not running'], [false, 'docker not running'], [false, 'docker not running']]);
  for (const call of calls) {
    assert.strictEqual(call.cmd, 'docker');
    assert.deepStrictEqual(call.args.slice(0, 4), ['image', 'inspect', '--format', '{{.Id}}']);
    assert.strictEqual(call.timeoutMs, 1234);
  }
  assert.strictEqual(calls.length, 6);
});

test('envcheck: it never starts a download: no pull, no run, no install in any call', () => {
  const calls = [];
  const rows = [row('redis:7', 'image'), row('playwright chromium', 'browser', { here: true }), row('left-pad', 'package', { here: false }), row('npm', 'command'),
    row('--pull=always', 'image'), row('a b:1', 'image')];
  const out = envcheck.check(rows, { env: ENV, run: fakeRun({}, calls) });
  assert.strictEqual(calls.length, 1, 'only the plain image row reaches docker');
  assert.ok(calls.every((call) => !call.args.some((arg) => /pull|run|install|create|load|build/.test(arg))));
  assert.deepStrictEqual(out.slice(1, 3).map((item) => [item.here, item.found, item.unchecked]), [[true, null, true], [false, null, true]], 'browser and package: the cell is copied');
  assert.deepStrictEqual(out.slice(4).map((item) => [item.here, item.found]), [[false, 'not checked'], [false, 'not checked']]);
});

test('envcheck: missing lists the rows that are not here; unchecked rows are left out; empty input is fine', () => {
  const out = envcheck.check([row('mytool', 'command'), row('gone', 'command'), row('pkg', 'package', { here: false })], { env: ENV, run: fakeRun({}, []) });
  assert.deepStrictEqual(envcheck.missing(out), ['gone']);
  assert.deepStrictEqual(envcheck.check(undefined), []);
  assert.deepStrictEqual(envcheck.check([]), []);
});
