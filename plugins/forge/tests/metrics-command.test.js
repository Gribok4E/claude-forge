'use strict';
const { allowPlanted } = require('./helpers/typed-lessons');
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const command = require('../scripts/commands/metrics');

const CLI = path.join(__dirname, '..', 'scripts', 'cli.js');
const SEVEN = fs.readFileSync(path.join(__dirname, 'fixtures', '08-learn', 'metrics-7.jsonl'), 'utf8');
const roots = [];
test.after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

/** A temp world with no git repo: a personal folder (with an optional metrics.jsonl) and a working folder with a space in its name. */
function world(text) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge metrics '));
  roots.push(root);
  const personal = path.join(root, 'forge-home');
  const cwd = path.join(root, 'no repo');
  for (const dir of [personal, cwd, path.join(root, 'home'), path.join(root, 'tmp')]) fs.mkdirSync(dir, { recursive: true });
  if (text !== undefined) fs.writeFileSync(path.join(personal, 'metrics.jsonl'), text);
  return { root, personal, cwd };
}

function childEnv(w) {
  const env = {};
  for (const key of Object.keys(process.env)) {
    if (!/^(GIT_|CLAUDE_|FORGE_)/i.test(key)) env[key] = process.env[key];
  }
  const home = path.join(w.root, 'home');
  const tmp = path.join(w.root, 'tmp');
  return Object.assign(env, {
    HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp, FORGE_HOME: w.personal, CLAUDE_CONFIG_DIR: path.join(w.root, 'claude'),
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_CEILING_DIRECTORIES: w.root,
  });
}

function forgectl(w, args) {
  const result = spawnSync(process.execPath, [CLI, 'metrics', ...args], { cwd: w.cwd, env: childEnv(w), encoding: 'utf8', windowsHide: true, timeout: 60000 });
  const lines = result.stdout.split(/\r?\n/).slice(0, -1).filter((line) => !line.startsWith('check: '));
  return { code: result.status, out: lines.join('\n'), err: result.stderr, lines };
}

/** Run the command module in this process with a fake ctx. */
function run(w, argv) {
  const lines = [];
  const ctx = { personal: w.personal, personalDir: w.personal, repo: null, feature: null, out: { line: (text) => lines.push(text), lines: (list) => lines.push(...list) } };
  let code;
  let error = null;
  try {
    code = command.run(ctx, argv);
  } catch (err) {
    error = err;
  }
  return { code, lines, error };
}

function snapshot(dir) {
  return fs.readdirSync(dir).sort().map((name) => {
    const stat = fs.statSync(path.join(dir, name));
    return `${name}:${stat.size}:${stat.mtimeMs}`;
  }).join('|');
}

const feature = (n, extra) => Object.assign({
  v: 1, rec: 'feature', t: '2026-12-01T10:00:00.000Z', repo: 'a1b2c3d4', feature: String(n).padStart(8, '0'), tier: 'M', tasks: 10, milestones: 2,
  gates: { proposed: 6, first_pass: 4, rejected: 2 }, rework: 1, verify_red: 1, findings: { review: 2, attack: 0, human: 0, escape: 0 }, agents: 10,
  corrections: 1, incidents: { total: 4, unexplained: 0, repeat: 1 }, idle: [], minutes: { build: 100 },
}, extra);
const jsonl = (list) => list.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join('\n') + '\n';

test('module shape: name, usage and needs let it run anywhere', () => {
  assert.strictEqual(command.name, 'metrics');
  assert.match(command.usage, /^forgectl metrics \[--tier S\|M\|L\] \[--last <n>\]$/);
  assert.deepStrictEqual(command.needs, { repo: false, feature: false, alive: 'never' });
  assert.ok(command.summary.length > 10 && command.summary.length < 120);
});

test('view: the CLI prints the trend table of the fixture outside a repo and writes nothing', () => {
  const w = world(SEVEN);
  const before = snapshot(w.personal);
  const result = forgectl(w, []);
  assert.strictEqual(result.code, 0, result.err);
  assert.match(result.lines[0], /^forge metrics: 7 features \(tier M: 6, tier S: 1\)\. Numbers come from scripts, not from the model\.$/);
  assert.match(result.lines[1], /^tier M, n=6 +last 3 +all 6 +trend$/);
  const row = result.lines.find((line) => line.startsWith('gates approved at first try'));
  assert.match(row, /^gates approved at first try +\d+% +\d+% +(up|down|flat)$/);
  assert.strictEqual(result.lines.filter((line) => /(up|down|flat)$/.test(line)).length, 8, result.out);
  assert.ok(result.lines.some((line) => /^tier S, n=1: .*\(no trend below 5 features\)$/.test(line)), result.out);
  assert.ok(result.lines.length <= 40);
  assert.strictEqual(snapshot(w.personal), before, 'the personal folder is not changed');
  assert.strictEqual(fs.readFileSync(path.join(w.personal, 'metrics.jsonl'), 'utf8'), SEVEN);
});

test('no-file: no metrics.jsonl prints one line, exit 0, and creates nothing', () => {
  const w = world();
  const result = forgectl(w, []);
  assert.strictEqual(result.code, 0, result.err);
  assert.deepStrictEqual(result.lines, ['forge metrics: no finished feature yet']);
  assert.deepStrictEqual(fs.readdirSync(w.personal).filter((name) => name === 'metrics.jsonl'), []);
});

test('no-folder: a personal folder that does not exist is not created', () => {
  const w = world();
  fs.rmSync(w.personal, { recursive: true, force: true });
  const result = run(w, []);
  assert.strictEqual(result.code, 0);
  assert.deepStrictEqual(result.lines, ['forge metrics: no finished feature yet']);
  assert.strictEqual(fs.existsSync(w.personal), false);
});

test('bad-lines: broken lines are skipped and counted, CRLF is read', () => {
  const text = jsonl([feature(1), '{broken', feature(2), 'not json at all', { v: 2, rec: 'feature' }]).replace(/\n/g, '\r\n');
  const result = forgectl(world(text), []);
  assert.strictEqual(result.code, 0, result.err);
  assert.match(result.lines[0], /^forge metrics: 2 features \(tier M: 2\)/);
  assert.strictEqual(result.lines[result.lines.length - 1], 'skipped 3 bad lines');
  assert.strictEqual(result.lines.some((line) => /(up|down|flat)$/.test(line)), false, 'no trend below 5 features');
});

test('--tier: only the features of one tier; a tier with no feature prints the empty line', () => {
  const w = world(SEVEN);
  const onlyS = forgectl(w, ['--tier', 'S']);
  assert.strictEqual(onlyS.code, 0, onlyS.err);
  assert.match(onlyS.lines[0], /^forge metrics: 1 feature \(tier S: 1\)/);
  assert.strictEqual(onlyS.lines.some((line) => line.startsWith('tier M')), false);
  const lower = forgectl(w, ['--tier', 'm']);
  assert.match(lower.lines[0], /^forge metrics: 6 features \(tier M: 6\)/);
  assert.deepStrictEqual(forgectl(w, ['--tier', 'L']).lines, ['forge metrics: no finished feature yet']);
});

test('--last: only the newest n features; below 5 there is no trend', () => {
  const w = world(jsonl([1, 2, 3, 4, 5, 6, 7, 8].map((n) => feature(n))));
  const all = forgectl(w, []);
  assert.match(all.lines[0], /^forge metrics: 8 features/);
  assert.match(all.lines[1], /^tier M, n=8 /);
  const six = forgectl(w, ['--last', '6']);
  assert.match(six.lines[1], /^tier M, n=6 /);
  const three = forgectl(w, ['--last', '3', '--tier', 'M']);
  assert.match(three.lines[0], /^forge metrics: 3 features/);
  assert.match(three.lines[1], /^tier M, n=3: .*no trend below 5 features/);
});

test('later-record-wins: a second record of one feature replaces the first', () => {
  const text = jsonl([feature(1, { rework: 1 }), feature(2), feature(1, { rework: 7 })]);
  const result = forgectl(world(text), []);
  assert.match(result.lines[0], /^forge metrics: 2 features/);
  assert.match(result.lines[1], /, 8 rework, /);
});

test('never-loaded: active personal lessons that no feature loaded are named', () => {
  const lessonsFile = fs.readFileSync(path.join(__dirname, 'fixtures', '08-learn', 'lessons-ok.md'), 'utf8');
  const six = [1, 2, 3, 4, 5, 6].map((n) => feature(n));
  const loaded = (id) => ({ v: 1, rec: 'lesson', t: '2026-12-01T10:00:00.000Z', ev: 'loaded', id, feature: '00000001' });

  const w = world(jsonl(six.concat([loaded('L-b2e631')])));
  assert.strictEqual(forgectl(w, []).lines.some((line) => line.startsWith('lessons: ')), false, 'no lessons file, no line');
  fs.writeFileSync(path.join(w.personal, 'lessons.md'), lessonsFile);
  allowPlanted(w.personal);
  const result = forgectl(w, []);
  assert.strictEqual(result.code, 0, result.err);
  const line = result.lines.find((item) => item.startsWith('lessons: '));
  assert.match(line, /^lessons: \d+ never loaded in 6 features \(L-[0-9a-f]{6}.*\): narrow the tags or retire$/);
  assert.strictEqual(line.includes('L-b2e631'), false, 'a loaded lesson is not named');
  assert.strictEqual(line.includes('L-f48e43'), false, 'a retired lesson is not named');
  assert.strictEqual(fs.readFileSync(path.join(w.personal, 'lessons.md'), 'utf8'), lessonsFile);

  const few = world(jsonl(six.slice(0, 5)));
  fs.writeFileSync(path.join(few.personal, 'lessons.md'), lessonsFile);
  assert.strictEqual(forgectl(few, []).lines.some((item) => item.startsWith('lessons: ')), false, 'below 6 features there is no line');
});

test('usage errors: exit 2, one line on stderr, nothing on stdout', () => {
  const w = world(SEVEN);
  const cases = [
    [['--tier', 'X'], /^metrics: --tier is S, M or L$/],
    [['--tier'], /^metrics: usage: forgectl metrics/],
    [['--last', '0'], /^metrics: --last is a number from 1 to 999$/],
    [['--last', 'abc'], /^metrics: --last is a number from 1 to 999$/],
    [['--last', '1000'], /^metrics: --last is a number from 1 to 999$/],
    [['--strange'], /^metrics: usage: forgectl metrics/],
    [['list'], /^metrics: usage: forgectl metrics/],
    [['--tier', 'M', '--tier', 'S'], /^metrics: usage: forgectl metrics/],
  ];
  for (const [args, text] of cases) {
    const inner = run(w, args);
    assert.ok(inner.error, args.join(' '));
    assert.strictEqual(inner.error.exit, 2, args.join(' '));
    assert.match(inner.error.message, text);
    assert.deepStrictEqual(inner.lines, []);
  }
  const real = forgectl(w, ['--tier', 'X']);
  assert.strictEqual(real.code, 2);
  assert.strictEqual(real.out, '');
  assert.match(real.err, /^metrics: --tier is S, M or L\r?\n$/);
});

test('private: the output holds no repo hash, no feature hash and no path', () => {
  const w = world(SEVEN);
  const result = forgectl(w, []);
  assert.strictEqual(result.out.includes('a1b2c3d4'), false);
  assert.strictEqual(result.out.includes(w.root), false);
  assert.strictEqual(/0000000\d/.test(result.out), false);
});

test('big file: a file over the size limit of the reader is treated as no data, with no crash', () => {
  const line = JSON.stringify(feature(1, { pad: 'x'.repeat(1024 * 1024) })) + '\n';
  const w = world(line.repeat(9));
  const result = run(w, []);
  assert.strictEqual(result.code, 0);
  assert.strictEqual(result.lines[0], 'forge metrics: no finished feature yet');
});
