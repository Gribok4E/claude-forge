'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, ctxFor, envFor, touchAlive, isolateGit, SESSION } = require('./helpers/store');
const store = require('../scripts/lib/store');
const hash = require('../scripts/lib/hash');
const brief = require('../scripts/commands/brief');

isolateGit();

const REAL = path.join(__dirname, '..');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge brief test ')));
const repos = [];
test.after(() => {
  for (const repo of repos) repo.cleanup();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const BRIEFS = {
  reviewer: `'use strict';
module.exports = {
  role: 'reviewer',
  build(ctx, args) {
    return {
      mode: args.mode || 'spec',
      base: 'deadbee',
      sections: {
        task: ['Review the diff against the spec items below.'],
        inputs: ['Range: ' + (args.range || 'none'), 'Gate: ' + (args.gate || 'none'), 'Feature: ' + ctx.feature.name],
        limits: ['Write nothing.'],
        output: ['<blocker|default|note> | <IDs> | <scenario>'],
      },
    };
  },
};
`,
  'test-author': `'use strict';
module.exports = {
  role: 'test-author',
  build(ctx, args) {
    return { mode: 'acceptance', sections: { task: ['Write the tests of ' + (args.task || 'the milestone') + '.'], inputs: ['AC-001.1 the export has a header row'], limits: ['Write only test files.'], output: ['STATUS: <DONE|BLOCKED>'] } };
  },
};
`,
  builder: `'use strict';
module.exports = {
  role: 'builder',
  build() {
    return { mode: 'task', base: 'abcdef1234', sections: { task: ['Build the task card.'], inputs: ['T-001'], limits: ['Only the files of the card.'], output: ['STATUS: <DONE|BLOCKED>'] } };
  },
};
`,
  scout: `'use strict';
module.exports = {
  role: 'scout',
  build(ctx, args) {
    const inputs = [];
    const count = args.part === 'big' ? 200 : 2;
    for (let i = 0; i < count; i += 1) inputs.push('search word ' + i);
    return { mode: 'facts', sections: { task: ['Find: ' + (args.part || 'the entry point')], inputs, limits: [], output: ['FACTS\\r\\n- <fact> | <path:line>'] } };
  },
};
`,
  'spec-checker': `'use strict';
module.exports = { role: 'spec-checker', build() { return { mode: 'spec', sections: { task: 'one string', inputs: [], limits: [], output: [] } }; } };
`,
};

function put(base, rel, text) {
  const file = path.join(base, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

/** A copy of the plugin scripts, rules and templates in a temp folder, with fixture brief modules. */
function makePlugin(name, options) {
  const opts = Object.assign({ briefs: BRIEFS, template: true }, options);
  const plugin = path.join(root, name);
  for (const dir of ['scripts', 'rules', 'lessons']) fs.cpSync(path.join(REAL, dir), path.join(plugin, dir), { recursive: true });
  fs.rmSync(path.join(plugin, 'scripts', 'briefs'), { recursive: true, force: true });
  put(plugin, '.claude-plugin/plugin.json', '{"name":"forge","version":"1.0.0"}\n');
  if (opts.template === true) put(plugin, 'templates/brief.md', fs.readFileSync(path.join(REAL, 'templates', 'brief.md'), 'utf8'));
  else if (typeof opts.template === 'string') put(plugin, 'templates/brief.md', opts.template);
  for (const role of Object.keys(opts.briefs)) put(plugin, `scripts/briefs/${role}.js`, opts.briefs[role]);
  return plugin;
}

const plugin = makePlugin('plugin copy');

function collector() {
  const chunks = [];
  return { write(text) { chunks.push(text); return true; }, lines: () => chunks.join('').split('\n').slice(0, -1) };
}

function armed(options) {
  const repo = makeRepo({ files: { 'src/a.js': 'let a = 1;\n' } });
  repos.push(repo);
  const opts = Object.assign({ pluginRoot: plugin, roles: null }, options);
  if (opts.roles) put(envFor(repo).FORGE_HOME, 'config.json', JSON.stringify({ v: 1, roles: opts.roles }) + '\n');
  const ctx = armFixture(repo, { ctx: { pluginRoot: opts.pluginRoot } });
  return { repo, ctx };
}

/** Run the command in this process: { code, lines, error }. */
function call(repo, argv, options) {
  const stream = collector();
  const ctx = ctxFor(repo, Object.assign({ pluginRoot: plugin, stream, maxLines: brief.maxLines, origin: 'cli', command: 'brief' }, options));
  try {
    const code = brief.run(ctx, argv);
    ctx.out.finish();
    return { code, lines: stream.lines(), error: null, ctx };
  } catch (error) {
    return { code: error.exit === undefined ? null : error.exit, lines: stream.lines(), error, ctx };
  }
}

function briefEvents(ctx) {
  ctx.reload();
  return store.events(ctx, { type: 'brief.written' });
}

function briefFiles(ctx) {
  const dir = path.join(ctx.feature.dir, 'briefs');
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

function childEnv(repo) {
  const env = {};
  for (const key of Object.keys(process.env)) {
    if (!/^(GIT_|CLAUDE_|FORGE_)/i.test(key)) env[key] = process.env[key];
  }
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(tmp, { recursive: true });
  return Object.assign(env, {
    HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp, FORGE_HOME: envFor(repo).FORGE_HOME,
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CLAUDE_CODE_SESSION_ID: SESSION,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  });
}

function forgectl(repo, args) {
  const result = spawnSync(process.execPath, [path.join(plugin, 'scripts', 'cli.js'), ...args], {
    cwd: repo.top, env: childEnv(repo), encoding: 'utf8', windowsHide: true, timeout: 60000,
  });
  return { code: result.status, out: result.stdout, err: result.stderr, lines: result.stdout.split('\n').slice(0, -1) };
}

test('brief: writes the file and prints the path, the agent and the prompt', () => {
  const { repo, ctx } = armed();
  const first = call(repo, ['reviewer', '--range', 'main..HEAD', '--mode', 'security']);
  assert.strictEqual(first.code, 0, first.error && first.error.stack);
  const file = path.join(ctx.feature.dir, 'briefs', 'reviewer-1.md');
  const text = fs.readFileSync(file, 'utf8');
  const count = text.replace(/\n$/, '').split('\n').length;
  assert.deepStrictEqual(first.lines, [
    `brief reviewer-1 | ${count} lines | ${file}`,
    'agent: forge:reviewer',
    'prompt (copy it exactly):',
    'brief: ' + file,
  ]);
  assert.strictEqual(text, [
    '# Brief reviewer-1', '',
    '## Task', 'Role: reviewer. Mode: security.', 'Review the diff against the spec items below.', '',
    '## Inputs', 'Range: main..HEAD', 'Gate: none', 'Feature: feat', '',
    '## Limits', 'Write nothing.', '',
    '## Lessons', ...text.split('## Lessons\n')[1].split('\n\n## Output')[0].split('\n'), '',
    '## Output', '<blocker|default|note> | <IDs> | <scenario>', '',
  ].join('\n'));
  const lessons = text.split('## Lessons\n')[1].split('\n\n## Output')[0].split('\n');
  assert.ok(lessons.every((line) => line === 'none' || line.startsWith('- ')), 'the lessons part is "none" or a list');
  const events = briefEvents(ctx);
  assert.strictEqual(events.length, 1);
  assert.deepStrictEqual(events[0].data, {
    id: 'reviewer-1', role: 'reviewer', agent: 'forge:reviewer', lines: count, hash: hash.docHash(text), base: null,
  });
});

test('brief: every call gets the next number, a taken file is never written again', () => {
  const { repo, ctx } = armed();
  assert.strictEqual(call(repo, ['reviewer']).code, 0);
  fs.writeFileSync(path.join(ctx.feature.dir, 'briefs', 'reviewer-7.md'), 'kept\n');
  const next = call(repo, ['reviewer', '--gate', 'finish']);
  assert.match(next.lines[0], /^brief reviewer-8 \| \d+ lines \| /);
  assert.deepStrictEqual(briefFiles(ctx), ['reviewer-1.md', 'reviewer-7.md', 'reviewer-8.md']);
  assert.strictEqual(fs.readFileSync(path.join(ctx.feature.dir, 'briefs', 'reviewer-7.md'), 'utf8'), 'kept\n');
  assert.match(fs.readFileSync(path.join(ctx.feature.dir, 'briefs', 'reviewer-8.md'), 'utf8'), /^# Brief reviewer-8\n[\s\S]*\nGate: finish\n/);
});

test('brief: a number taken by another call at the same moment is skipped, its file stays', () => {
  const dir = path.join(root, 'race', 'briefs');
  const asked = [];
  const racing = {
    role: 'scout',
    textFor(id) {
      asked.push(id);
      if (id === 'scout-1') fs.writeFileSync(path.join(dir, 'scout-1.md'), 'written by the other call\n');
      return `# Brief ${id}\n`;
    },
  };
  const written = brief.writeBrief(dir, racing);
  assert.deepStrictEqual(asked, ['scout-1', 'scout-2']);
  assert.strictEqual(written.id, 'scout-2');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'scout-1.md'), 'utf8'), 'written by the other call\n');
  assert.strictEqual(fs.readFileSync(written.file, 'utf8'), '# Brief scout-2\n');
});

test('brief: the base line is printed only for roles with their own worktree', () => {
  const { repo, ctx } = armed();
  const head = repo.git(['rev-parse', 'HEAD']);
  const author = call(repo, ['test-author', '--task', 'T-001']);
  assert.strictEqual(author.code, 0, author.error && author.error.stack);
  assert.strictEqual(author.lines.length, 5);
  assert.strictEqual(author.lines[1], 'agent: forge:test-author');
  assert.strictEqual(author.lines[4], 'base: ' + head);
  const builder = call(repo, ['builder', '--task', 'T-001']);
  assert.strictEqual(builder.lines[4], 'base: abcdef1234', 'a base of the module wins over HEAD');
  const reviewer = call(repo, ['reviewer']);
  assert.strictEqual(reviewer.lines.length, 4);
  assert.ok(!reviewer.lines.some((line) => line.startsWith('base:')), 'the reviewer shares the checkout: no base line');
  const bases = briefEvents(ctx).map((event) => event.data.base);
  assert.deepStrictEqual(bases, [head, 'abcdef1234', null]);
});

test('brief: the role map names the mapped agent and the brief carries the role rules', () => {
  const { repo, ctx } = armed({ roles: { reviewer: 'my-reviewer' } });
  const mapped = call(repo, ['reviewer']);
  assert.strictEqual(mapped.code, 0, mapped.error && mapped.error.stack);
  assert.strictEqual(mapped.lines[1], 'agent: my-reviewer');
  const text = fs.readFileSync(path.join(ctx.feature.dir, 'briefs', 'reviewer-1.md'), 'utf8');
  assert.match(text, /## Limits\nRules of the forge role "reviewer": You cannot ask the user\./);
  assert.strictEqual(briefEvents(ctx)[0].data.agent, 'my-reviewer');
  const plain = armed();
  call(plain.repo, ['reviewer']);
  assert.doesNotMatch(fs.readFileSync(path.join(plain.ctx.feature.dir, 'briefs', 'reviewer-1.md'), 'utf8'), /Rules of the forge role/);
});

test('brief: a mapped role that writes files is refused and nothing is written', () => {
  const { repo, ctx } = armed({ roles: { 'test-author': 'my-author' } });
  const result = call(repo, ['test-author', '--task', 'T-001']);
  assert.strictEqual(result.code, 1);
  assert.strictEqual(result.error.message, 'Role "test-author" is mapped to "my-author", but that role cannot be mapped (it writes files).');
  assert.deepStrictEqual(briefFiles(ctx), []);
  assert.deepStrictEqual(briefEvents(ctx), []);
});

test('brief: a brief over 150 lines is refused and nothing is written', () => {
  const { repo, ctx } = armed();
  const big = call(repo, ['scout', '--part', 'big']);
  assert.strictEqual(big.code, 1);
  assert.match(big.error.message, /^The brief is over 150 lines \((\d+)\)\. Narrow it: --task, --range or --part\.$/);
  assert.ok(Number(/\((\d+)\)/.exec(big.error.message)[1]) > 200);
  assert.deepStrictEqual(big.lines, []);
  assert.deepStrictEqual(briefFiles(ctx), []);
  assert.deepStrictEqual(briefEvents(ctx), []);
  const small = call(repo, ['scout', '--part', 'the', 'export', 'handler']);
  assert.strictEqual(small.code, 0, small.error && small.error.stack);
  const text = fs.readFileSync(path.join(ctx.feature.dir, 'briefs', 'scout-1.md'), 'utf8');
  assert.match(text, /\nFind: the export handler\n/);
  assert.match(text, /## Limits\nnone\n/, 'an empty section prints none');
  assert.match(text, /## Output\nFACTS\n- <fact> \| <path:line>\n$/, 'CRLF inside a section line becomes two lines');
  assert.ok(text.split('\n').length - 1 <= 150);
});

test('brief: --inline prints the brief text in place of the path', () => {
  const { repo, ctx } = armed();
  const result = call(repo, ['test-author', '--task', 'T-002', '--inline']);
  assert.strictEqual(result.code, 0, result.error && result.error.stack);
  const file = path.join(ctx.feature.dir, 'briefs', 'test-author-1.md');
  const text = fs.readFileSync(file, 'utf8').replace(/\n$/, '').split('\n');
  assert.strictEqual(result.lines[2], 'prompt (copy it exactly):');
  assert.strictEqual(result.lines[3], brief.INLINE_MARK);
  assert.deepStrictEqual(result.lines.slice(4, 4 + text.length), text);
  assert.match(result.lines[result.lines.length - 1], /^base: [0-9a-f]{40}$/);
  assert.ok(!result.lines.includes('brief: ' + file), 'no path line in the prompt');
  assert.ok(text.includes('Write the tests of T-002.'));
});

test('brief: refusals with exit 1', () => {
  const { repo, ctx } = armed();
  const noModule = call(repo, ['attacker']);
  assert.strictEqual(noModule.code, 1);
  assert.strictEqual(noModule.error.message, 'No brief module for role "attacker".');
  const bare = makeRepo({ files: { 'a.txt': 'a\n' } });
  repos.push(bare);
  const noFeature = call(bare, ['reviewer']);
  assert.strictEqual(noFeature.code, 1);
  assert.strictEqual(noFeature.error.message, 'No forge feature on this branch.');
  const broken = call(repo, ['spec-checker']);
  assert.strictEqual(broken.code, null, 'a broken module is an internal error, not a refusal');
  assert.strictEqual(broken.error.code, 'EBRIEF');
  assert.deepStrictEqual(briefFiles(ctx), []);
});

test('brief: without a feature the attacker gets the paper brief as text, with no file and no event', () => {
  const withAttacker = makePlugin('plugin paper', {
    briefs: Object.assign({}, BRIEFS, { attacker: fs.readFileSync(path.join(REAL, 'scripts', 'briefs', 'attacker.js'), 'utf8') }),
  });
  const bare = makeRepo({ files: { 'a.txt': 'a\n' } });
  repos.push(bare);
  for (const argv of [['attacker'], ['attacker', '--mode', 'paper', '--part', 'the export']]) {
    const paper = call(bare, argv, { pluginRoot: withAttacker });
    assert.strictEqual(paper.code, 0, paper.error && paper.error.stack);
    assert.match(paper.lines[0], /^brief attacker-paper \| \d+ lines \| not stored \(no feature\)$/);
    assert.strictEqual(paper.lines[1], 'agent: forge:attacker');
    assert.strictEqual(paper.lines[2], 'prompt (copy it exactly):');
    assert.strictEqual(paper.lines[3], brief.INLINE_MARK);
    assert.strictEqual(paper.lines[4], '# Brief attacker-paper');
    assert.ok(paper.lines.includes('Role: attacker. Mode: paper.'));
    assert.ok(!paper.lines.some((line) => line !== brief.INLINE_MARK && /^(brief|base): /.test(line)), 'no path line and no base line');
    assert.strictEqual(paper.lines.includes('Attack only this part: the export'), argv.length > 1);
  }
  const forge = path.join(bare.top, '.git', 'forge');
  const left = fs.existsSync(forge) ? fs.readdirSync(forge, { recursive: true }).map(String) : [];
  assert.deepStrictEqual(left.filter((name) => /briefs|ledger/.test(name)), [], 'nothing is stored');
  const refused = [
    [['attacker', '--mode', 'spec'], 'No forge feature on this branch. Without a feature the role "attacker" has only the mode "paper".'],
    [['attacker', '--gate', 'spec'], 'No forge feature on this branch. --gate needs a feature.'],
    [['attacker', '--task', 'T-001'], 'No forge feature on this branch. --task needs a feature.'],
    [['reviewer', '--mode', 'paper'], 'No forge feature on this branch.'],
    [['scout'], 'No forge feature on this branch.'],
  ];
  for (const [argv, text] of refused) {
    const no = call(bare, argv, { pluginRoot: withAttacker });
    assert.strictEqual(no.code, 1, argv.join(' '));
    assert.strictEqual(no.error.message, text);
    assert.deepStrictEqual(no.lines, []);
  }
  const cli = spawnSync(process.execPath, [path.join(withAttacker, 'scripts', 'cli.js'), 'brief', 'attacker'], {
    cwd: bare.top, env: childEnv(bare), encoding: 'utf8', windowsHide: true, timeout: 60000,
  });
  assert.strictEqual(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /^brief attacker-paper \| \d+ lines \| not stored \(no feature\)\n/);
});

test('brief: with a feature the attacker brief is stored as before', () => {
  const withAttacker = makePlugin('plugin paper 2', {
    briefs: Object.assign({}, BRIEFS, { attacker: fs.readFileSync(path.join(REAL, 'scripts', 'briefs', 'attacker.js'), 'utf8') }),
  });
  const { repo, ctx } = armed({ pluginRoot: withAttacker });
  const result = call(repo, ['attacker', '--mode', 'paper'], { pluginRoot: withAttacker });
  assert.strictEqual(result.code, 0, result.error && result.error.stack);
  assert.match(result.lines[0], /^brief attacker-1 \| \d+ lines \| .*attacker-1\.md$/);
  assert.deepStrictEqual(briefFiles(ctx), ['attacker-1.md']);
  assert.strictEqual(briefEvents(ctx).length, 1);
});

test('brief: usage errors with exit 2', () => {
  const { repo, ctx } = armed();
  const cases = [
    [[], /usage: forgectl brief <role>/],
    [['nosuch'], /unknown role "nosuch"\. Roles: scout, spec-checker, /],
    [['../reviewer'], /unknown role/],
    [['reviewer', '--force'], /unknown option "--force"/],
    [['reviewer', 'extra'], /unknown option "extra"/],
    [['reviewer', '--task'], /--task needs a value/],
    [['reviewer', '--task', 'T-1'], /bad value for --task: "T-1"/],
    [['reviewer', '--range', 'main'], /bad value for --range/],
    [['reviewer', '--range', '--exec..x'], /--range needs a value/],
    [['reviewer', '--gate', 'Spec;rm'], /bad value for --gate/],
    [['reviewer', '--part'], /--part needs a text/],
    [['reviewer', '--task', 'T-001', '--gate', 'spec'], /use only one of --task, --gate/],
    [['reviewer', '--round', '0'], /bad value for --round: "0"/],
    [['reviewer', '--round'], /--round needs a value/],
    [['reviewer', '--lens', 'Tests;rm'], /bad value for --lens/],
    [['reviewer', '--refute', 'FD-7'], /bad value for --refute/],
    [['reviewer', '--refute', 'FD-007', 'FD-009'], /unknown option "FD-009"/],
  ];
  for (const [argv, pattern] of cases) {
    const result = call(repo, argv);
    assert.strictEqual(result.code, 2, argv.join(' '));
    assert.match(result.error.message, pattern);
  }
  assert.deepStrictEqual(briefFiles(ctx), []);
});

test('brief: --round, --lens and --refute reach the brief module; a module never gets a key that was not given', () => {
  const args = brief.parseArgs(['reviewer', '--round', '2', '--lens', 'correctness+tests/1', '--refute', 'FD-007,FD-009', '--range', 'main..HEAD']);
  assert.strictEqual(args.round, 2);
  assert.strictEqual(args.lens, 'correctness+tests/1');
  assert.deepStrictEqual(args.refute, ['FD-007', 'FD-009']);
  assert.strictEqual(args.range, 'main..HEAD');
  const plain = brief.parseArgs(['reviewer']);
  assert.deepStrictEqual([plain.round, plain.lens, plain.refute], [null, null, null]);
  const echo = `'use strict';
module.exports = { role: 'reviewer', build(ctx, args) { return { sections: { task: [JSON.stringify(args)], inputs: [], limits: [], output: [] } }; } };
`;
  const own = makePlugin('plugin echo', { briefs: { reviewer: echo } });
  const { repo, ctx } = armed({ pluginRoot: own });
  const taskLine = (n) => JSON.parse(fs.readFileSync(path.join(ctx.feature.dir, 'briefs', `reviewer-${n}.md`), 'utf8').split('\n')[4]);
  assert.strictEqual(call(repo, ['reviewer', '--mode', 'refute', '--round', '3', '--lens', 'security', '--refute', 'FD-012'], { pluginRoot: own }).code, 0);
  assert.deepStrictEqual(taskLine(1), { task: null, gate: null, range: null, part: null, mode: 'refute', inline: false, round: 3, lens: 'security', refute: ['FD-012'] });
  assert.strictEqual(call(repo, ['reviewer', '--part', 'tests'], { pluginRoot: own }).code, 0);
  assert.deepStrictEqual(Object.keys(taskLine(2)), ['task', 'gate', 'range', 'part', 'mode', 'inline']);
});

test('brief: the headings come from templates/brief.md; a broken template falls back to the built-in headings', () => {
  const shipped = fs.readFileSync(path.join(REAL, 'templates', 'brief.md'), 'utf8');
  const headings = shipped.split(/\r?\n/).filter((line) => line.startsWith('#'));
  assert.deepStrictEqual(headings, ['# Brief <id>', '## Task', '## Inputs', '## Limits', '## Lessons', '## Output']);
  assert.ok(shipped.split('\n').length <= 20);
  const moved = makePlugin('plugin moved', { template: '# Brief <id>\n\n## Output\nhint\n\n## Task\n\n## Inputs\n\n## Limits\n\n## Lessons\n' });
  const one = armed({ pluginRoot: moved });
  assert.strictEqual(call(one.repo, ['reviewer'], { pluginRoot: moved }).code, 0);
  const order = fs.readFileSync(path.join(one.ctx.feature.dir, 'briefs', 'reviewer-1.md'), 'utf8').split('\n').filter((line) => line.startsWith('#'));
  assert.deepStrictEqual(order, ['# Brief reviewer-1', '## Output', '## Task', '## Inputs', '## Limits', '## Lessons']);
  assert.doesNotMatch(fs.readFileSync(path.join(one.ctx.feature.dir, 'briefs', 'reviewer-1.md'), 'utf8'), /hint/);
  const none = makePlugin('plugin no template', { template: '# Brief <id>\n\n## Task\n' });
  const two = armed({ pluginRoot: none });
  assert.strictEqual(call(two.repo, ['reviewer'], { pluginRoot: none }).code, 0);
  const fallback = fs.readFileSync(path.join(two.ctx.feature.dir, 'briefs', 'reviewer-1.md'), 'utf8').split('\n').filter((line) => line.startsWith('#'));
  assert.deepStrictEqual(fallback, ['# Brief reviewer-1', '## Task', '## Inputs', '## Limits', '## Lessons', '## Output']);
});

test('brief: through the CLI it prints four lines and appends one event', () => {
  const { repo, ctx } = armed();
  const before = store.events(ctx).length;
  const ok = forgectl(repo, ['brief', 'reviewer', '--range', 'main..HEAD']);
  assert.strictEqual(ok.code, 0, ok.err);
  assert.strictEqual(ok.lines.length, 4);
  assert.match(ok.lines[0], /^brief reviewer-1 \| \d+ lines \| .*reviewer-1\.md$/);
  assert.strictEqual(ok.lines[3], 'brief: ' + path.join(ctx.feature.dir, 'briefs', 'reviewer-1.md'));
  ctx.reload();
  const added = store.events(ctx).slice(before);
  assert.strictEqual(added.filter((event) => event.type === 'brief.written').length, 1);
  assert.ok(added.every((event) => event.type === 'brief.written' || event.type === 'lesson.loaded'), 'no extra cmd.run');
  assert.ok(added.every((event) => event.cmd === 'brief'));
  touchAlive(repo);
  const unknown = forgectl(repo, ['brief', 'nosuch']);
  assert.strictEqual(unknown.code, 2);
  assert.match(unknown.err, /unknown role "nosuch"/);
  assert.strictEqual(unknown.out, '');
  const missing = forgectl(repo, ['brief', 'attacker']);
  assert.strictEqual(missing.code, 1);
  assert.strictEqual(missing.err, 'No brief module for role "attacker".\n');
  const bare = makeRepo({ files: { 'a.txt': 'a\n' } });
  repos.push(bare);
  const noFeature = forgectl(bare, ['brief', 'reviewer']);
  assert.strictEqual(noFeature.code, 1);
  assert.strictEqual(noFeature.err, 'No forge feature on this branch.\n');
});
