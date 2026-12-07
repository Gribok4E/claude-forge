'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PLUGIN = path.join(__dirname, '..');
const REPO = path.join(PLUGIN, '..', '..');
const HAS_REPO = fs.existsSync(path.join(REPO, '.claude-plugin', 'marketplace.json'));
const SKIP_DIRS = new Set(['node_modules', '.git']);
const UPPER_CASE_NAMES = new Set(['SKILL.md', 'RULES.md']);
const TEXT_EXT = new Set(['', '.js', '.json', '.jsonl', '.md', '.txt', '.yml', '.yaml', '.html', '.css', '.svg', '.xml', '.trx', '.http', '.sh']);
const PLUGIN_ROOT_VAR = '${CLAUDE_PLUGIN_ROOT}/';

/** Line rules of spec 11 section 9.1 for every script. */
const LINE_RULES = [
  { id: 'shell-true', why: 'no script starts a shell: use proc.run(cmd, args)', re: /\bshell\s*:\s*true\b/ },
  { id: 'exec-sync', why: 'no shell: use proc.run(cmd, args)', re: /\bexecSync\s*\(/ },
  { id: 'exec-string', why: 'no shell: use proc.run(cmd, args)', re: /\b(?:child_process|cp)(?:['"]\))?\.exec\s*\(|\{[^}]*\bexec\b[^}]*\}\s*=\s*require\(/ },
  { id: 'tmp-literal', why: 'use os.tmpdir()', re: /['"`]\/tmp(?:\/[^'"`]*)?['"`]/ },
  { id: 'dirname-concat', why: 'use path.join(__dirname, ...)', re: /__dirname\s*\+|\$\{__dirname\}[\\/]/ },
  { id: 'env-home', why: 'use os.homedir()', re: /process\.env\.(?:HOME|USERPROFILE)\b|process\.env\[['"](?:HOME|USERPROFILE)['"]\]/ },
  { id: 'split-newline', why: 'split file text with /\\r?\\n/', re: /\.split\(\s*(['"`])\\n\1\s*\)/, pass: /(?:\berr\b|\berror\b|message|stderr|\bnormalize\(|\blf\()[^;]*\.split\(|\.split\(\s*(['"`])\\n\1\s*\)\.length\b/ },
  { id: 'os-eol', why: 'always write \\n', re: /\bos\.EOL\b|\{[^}]*\bEOL\b[^}]*\}\s*=\s*require\(/ },
  { id: 'env-dump', why: 'read named variables only', re: /JSON\.stringify\(\s*process\.env\s*[,)]|(?:console\.\w+|\.write|\.line|\.lines)\(\s*process\.env\s*[,)]/ },
];

/** Hits that were read and are safe: file -> { rule, count, why }. One more hit in the file fails with all its lines. */
const KNOWN_SAFE = {
  'scripts/commands/propose.js': { rule: 'split-newline', count: 1, why: 'every caller passes hash.normalize(text)' },
  'scripts/lib/diff.js': { rule: 'split-newline', count: 1, why: 'git diff output; a CR at the line end is removed' },
  'scripts/lib/proc.js': { rule: 'split-newline', count: 1, why: 'child output; a CR at the line end is removed' },
  'scripts/lib/results.js': { rule: 'split-newline', count: 1, why: 'a trimmed message of a result file, shortened for print' },
  'scripts/lib/secretscan.js': { rule: 'split-newline', count: 1, why: 'git diff output; a CR at the line end is removed' },
};

/** Scripts beside proc.js that load child_process, with the reason that proc.js cannot do the job. */
const CHILD_PROCESS_USERS = {
  'scripts/lib/launcher.js': 'the launcher child gets a stripped environment; proc.js always adds the environment of this process',
  'scripts/lib/proc.js': 'the one place that starts a child',
  'scripts/lib/ui-cdp.js': 'the browser pipe transport needs two extra pipes (fd 3 and 4)',
};

/** Workflow tool scripts: ES module text that the Workflow tool reads. Node never loads them. */
const WORKFLOW_FORBIDDEN = /\brequire\(|^\s*import\s|\bprocess\.|\bchild_process\b/m;

const SAMPLES = {
  'shell-true': { bad: ["spawn(cmd, args, { shell: true });", "run('x', [], {shell:true})"], good: ["const shell = false;", "// the shell guard is true to its rules"] },
  'exec-sync': { bad: ["const out = execSync('git status');"], good: ["const found = pattern.exec(text);", "execFileSync('git', ['status']);"] },
  'exec-string': { bad: ["require('child_process').exec('ls');", "cp.exec(command);", "const { exec } = require('node:child_process');", "const { spawn, exec } = require('child_process');"], good: ["const found = /a/.exec(text);", "const { execFile } = require('node:child_process');", "const { spawn, spawnSync } = require('child_process');"] },
  'tmp-literal': { bad: ["const dir = '/tmp';", 'fs.mkdtempSync("/tmp/forge-");', 'const p = `/tmp/x`;'], good: ["const dir = os.tmpdir();", "const rel = 'docs/tmp';", "path.join(root, 'tmp')"] },
  'dirname-concat': { bad: ["require(__dirname + '/lib/x');", 'const p = `${__dirname}/lib`;'], good: ["path.join(__dirname, 'lib')"] },
  'env-home': { bad: ["const home = process.env.HOME;", "process.env.USERPROFILE || ''", "process.env['HOME']"], good: ["os.homedir()", "process.env.HOMEBREW_PREFIX", "const env = { HOME: dir };"] },
  'split-newline': { bad: ["text.split('\\n')", 'fs.readFileSync(file, "utf8").split("\\n")'], good: ["text.split(/\\r?\\n/)", "text.split('\\0')", "lines.join('\\n')", "String(err.message).split('\\n')[0]", "String((err && err.message) || err).split('\\n')[0]", "r.stderr.trim().split('\\n')[0]", "hash.normalize(text).split('\\n')", "lf(text).split('\\n')", "return text.split('\\n').length;"] },
  'os-eol': { bad: ["lines.join(os.EOL)", "const { EOL } = require('node:os');"], good: ["lines.join('\\n')", "const os = require('node:os');"] },
  'env-dump': { bad: ["JSON.stringify(process.env)", "console.log(process.env);", "ctx.out.line(process.env)", "JSON.stringify(process.env, null, 2)"], good: ["const env = Object.assign({}, process.env);", "JSON.stringify(process.env.PATH)", "console.log(process.env.NODE_ENV)"] },
};

function walk(root, rel = '') {
  const found = [];
  let entries = [];
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch (err) {
    return found;
  }
  for (const entry of entries) {
    const child = rel === '' ? entry.name : rel + '/' + entry.name;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) found.push(...walk(root, child));
    } else if (entry.isFile()) {
      found.push(child);
    }
  }
  return found.sort();
}

function read(root, rel) {
  return fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');
}

function isText(root, rel) {
  if (!TEXT_EXT.has(path.extname(rel).toLowerCase()) && !rel.endsWith('.cmd')) return false;
  return !fs.readFileSync(path.join(root, ...rel.split('/'))).includes(0);
}

/** Hits of the line rules in one text: [{ rule, line }]. */
function lineHits(text, rules = LINE_RULES) {
  const hits = [];
  text.replace(/^\ufeff/, '').split(/\r?\n/).forEach((line, index) => {
    for (const rule of rules) {
      if (rule.re.test(line) && !(rule.pass && rule.pass.test(line))) hits.push({ rule: rule.id, line: index + 1 });
    }
  });
  return hits;
}

/** 'ok', 'missing' or 'case': does every part of rel exist under root with the same bytes? */
function exactState(root, rel) {
  let dir = root;
  for (const part of rel.split('/')) {
    if (part === '.' || part === '') continue;
    if (part === '..') {
      dir = path.dirname(dir);
      continue;
    }
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (err) {
      return 'missing';
    }
    if (!names.includes(part)) return names.some((name) => name.toLowerCase() === part.toLowerCase()) ? 'case' : 'missing';
    dir = path.join(dir, part);
  }
  return 'ok';
}

/** State of a relative require of a file: the best of the forms Node tries. */
function requireState(root, fromRel, request) {
  const base = path.posix.join(path.posix.dirname(fromRel), request);
  const states = [base, base + '.js', base + '.json', base + '/index.js'].map((rel) => exactState(root, rel));
  if (states.includes('ok')) return 'ok';
  return states.includes('case') ? 'case' : 'missing';
}

function relativeRequires(text) {
  const found = [];
  const pattern = /\brequire\(\s*(['"])(\.{1,2}\/[^'"]+)\1\s*\)/g;
  for (let m = pattern.exec(text); m !== null; m = pattern.exec(text)) found.push(m[2]);
  return found;
}

function pluginRootPaths(text) {
  const found = [];
  const pattern = /\$\{CLAUDE_PLUGIN_ROOT\}[\\/]([A-Za-z0-9._\-\\/]+)/g;
  for (let m = pattern.exec(text); m !== null; m = pattern.exec(text)) found.push(m[1]);
  return found;
}

/** Code spans and fenced lines of a markdown text that name forgectl: [{ line, text }]. */
function forgectlSnippets(text) {
  const found = [];
  let fenced = false;
  text.replace(/^\ufeff/, '').split(/\r?\n/).forEach((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      return;
    }
    const parts = fenced ? [line.trim()] : (line.match(/`[^`]+`/g) || []).map((span) => span.slice(1, -1).trim());
    for (const part of parts) {
      if (/\bforgectl\b/.test(part)) found.push({ line: index + 1, text: part });
    }
  });
  return found;
}

/** Why a forgectl snippet is not the plain form `forgectl <args>`, or null. */
function notPlain(snippet) {
  if (/(?:^|\s)cd\s+\S+\s*(?:&&|;)/.test(snippet)) return 'cd before the command';
  if (/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+forgectl\b/.test(snippet)) return 'env prefix';
  if (/^\$env:/i.test(snippet)) return 'env prefix';
  if (/\s&&\s|\s\|\|\s|;\s*forgectl\b/.test(snippet)) return 'two commands in one line';
  if (/\bforgectl\b.*\s\|\s/.test(snippet) || /\s\|\s+forgectl\b/.test(snippet)) return 'pipe';
  if (/\bforgectl\b.*(?:\s\d?>>?\s?\S|\s<\s)/.test(snippet)) return 'redirect';
  if (/^(?:\.[\\/]|node\s).*\bforgectl\b/.test(snippet)) return 'not the plain program name';
  return null;
}

const pluginFiles = walk(PLUGIN);
const scriptFiles = pluginFiles.filter((rel) => (rel.startsWith('scripts/') && rel.endsWith('.js')) || rel === 'bin/forgectl' || rel === 'tests/run.js');
const toolFiles = HAS_REPO ? walk(path.join(REPO, 'tools')).filter((rel) => rel.endsWith('.js')) : [];

function format(hits) {
  return hits.map((hit) => `${hit.file}:${hit.line} ${hit.rule}`).join('\n');
}

/** Drop the hits of KNOWN_SAFE. A file with another count than the list keeps all its hits. */
function withoutKnown(hits, known = KNOWN_SAFE) {
  return hits.filter((hit) => {
    const entry = known[hit.file];
    if (!entry || entry.rule !== hit.rule) return true;
    return hits.filter((other) => other.file === hit.file && other.rule === hit.rule).length !== entry.count;
  });
}

test('line rules: every rule finds its bad samples and passes its good samples', () => {
  for (const rule of LINE_RULES) {
    const sample = SAMPLES[rule.id];
    assert.ok(sample, `rule ${rule.id} has samples`);
    for (const bad of sample.bad) assert.deepStrictEqual(lineHits(bad, [rule]), [{ rule: rule.id, line: 1 }], `${rule.id} must find: ${bad}`);
    for (const good of sample.good) assert.deepStrictEqual(lineHits(good, [rule]), [], `${rule.id} must pass: ${good}`);
  }
});

test('line rules: CRLF and BOM text gives the same line numbers', () => {
  const text = '\ufeffconst a = 1;\r\nconst b = text.split(\'\\n\');\r\n';
  assert.deepStrictEqual(lineHits(text), [{ rule: 'split-newline', line: 2 }]);
});

test('scripts: no forbidden pattern of section 9.1', () => {
  assert.ok(scriptFiles.length > 50, 'the scripts were found');
  const hits = [];
  for (const rel of scriptFiles) {
    for (const hit of lineHits(read(PLUGIN, rel))) hits.push(Object.assign({ file: rel }, hit));
  }
  for (const rel of toolFiles) {
    for (const hit of lineHits(read(path.join(REPO, 'tools'), rel))) hits.push(Object.assign({ file: 'tools/' + rel }, hit));
  }
  const why = LINE_RULES.map((rule) => `${rule.id}: ${rule.why}`).join('; ');
  assert.strictEqual(format(withoutKnown(hits)), '', `forbidden patterns (${why})`);
});

test('withoutKnown: a listed hit passes, one more hit in the same file fails with all its lines', () => {
  const known = { 'a.js': { rule: 'split-newline', count: 1, why: 'x' } };
  const one = [{ file: 'a.js', line: 3, rule: 'split-newline' }];
  assert.deepStrictEqual(withoutKnown(one, known), []);
  const two = one.concat([{ file: 'a.js', line: 9, rule: 'split-newline' }]);
  assert.deepStrictEqual(withoutKnown(two, known), two);
  const other = [{ file: 'a.js', line: 3, rule: 'os-eol' }, { file: 'b.js', line: 1, rule: 'split-newline' }];
  assert.deepStrictEqual(withoutKnown(other, known), other);
});

test('scripts: only proc.js loads child_process', () => {
  const users = scriptFiles.filter((rel) => rel.startsWith('scripts/') && /require\(\s*['"](?:node:)?child_process['"]\s*\)/.test(read(PLUGIN, rel)));
  assert.deepStrictEqual(users.filter((rel) => !CHILD_PROCESS_USERS[rel]), [], 'children start through proc.run, proc.runAsync or proc.startDetached');
  for (const rel of Object.keys(CHILD_PROCESS_USERS)) {
    assert.ok(users.includes(rel), `${rel} is listed and does not load child_process: remove it from the list`);
    assert.ok(CHILD_PROCESS_USERS[rel].length > 20, `${rel}: the reason is written`);
  }
});

test('workflows: every file is a Workflow tool script, and no script or test loads one with require', () => {
  const flows = pluginFiles.filter((rel) => rel.startsWith('workflows/'));
  assert.ok(flows.length >= 5, 'the workflow scripts were found');
  for (const rel of flows) {
    assert.match(rel, /^workflows\/[a-z0-9-]+\.js$/, rel);
    const text = read(PLUGIN, rel);
    assert.match(text, /^export const meta = \{/m, `${rel}: starts with export const meta`);
    assert.ok(!WORKFLOW_FORBIDDEN.test(text), `${rel}: a workflow script holds no require, import, process or child_process`);
    assert.ok(!scriptFiles.includes(rel), `${rel}: not checked as a CommonJS script`);
  }
  const loaders = pluginFiles.filter((rel) => rel.endsWith('.js') && !rel.startsWith('workflows/'))
    .filter((rel) => relativeRequires(read(PLUGIN, rel)).some((request) => /(?:^|\/)workflows\//.test(request)));
  assert.deepStrictEqual(loaders, [], 'a workflow script is read as text, never loaded');
});

test('exactState: tells a wrong case from a missing file', () => {
  assert.strictEqual(exactState(PLUGIN, 'scripts/lib/proc.js'), 'ok');
  assert.strictEqual(exactState(PLUGIN, 'scripts/lib/Proc.js'), 'case');
  assert.strictEqual(exactState(PLUGIN, 'scripts/Lib/proc.js'), 'case');
  assert.strictEqual(exactState(PLUGIN, 'scripts/lib/no-such-module.js'), 'missing');
  assert.strictEqual(requireState(PLUGIN, 'scripts/commands/doctor.js', '../lib/proc'), 'ok');
  assert.strictEqual(requireState(PLUGIN, 'scripts/commands/doctor.js', '../lib/PROC'), 'case');
  assert.strictEqual(requireState(PLUGIN, 'scripts/commands/doctor.js', '../lib/not-built-yet'), 'missing');
  assert.deepStrictEqual(relativeRequires("const a = require('./a'); const b = require( \"../b.json\" ); require('node:fs'); require(name);"), ['./a', '../b.json']);
});

test('require paths equal the names on disk byte for byte', () => {
  const wrong = [];
  for (const rel of pluginFiles.filter((name) => name.endsWith('.js') || name === 'bin/forgectl')) {
    for (const request of relativeRequires(read(PLUGIN, rel))) {
      if (requireState(PLUGIN, rel, request) === 'case') wrong.push(`${rel}: require('${request}')`);
    }
  }
  assert.deepStrictEqual(wrong, []);
});

test('hooks.json: exec form with node, and every path exists byte for byte', () => {
  const hooks = JSON.parse(read(PLUGIN, 'hooks/hooks.json').replace(/^\ufeff/, '')).hooks;
  let count = 0;
  for (const [event, groups] of Object.entries(hooks)) {
    for (const group of groups) {
      for (const hook of group.hooks) {
        count += 1;
        assert.strictEqual(hook.type, 'command', event);
        assert.strictEqual(hook.command, 'node', `${event}: exec form, the program is node`);
        assert.ok(Array.isArray(hook.args) && hook.args.length >= 1, `${event}: args is a list`);
        assert.ok(hook.args[0].startsWith(PLUGIN_ROOT_VAR), `${event}: the script is under the plugin root`);
        const rel = hook.args[0].slice(PLUGIN_ROOT_VAR.length);
        assert.ok(!rel.includes('\\'), `${event}: forward slashes`);
        assert.strictEqual(exactState(PLUGIN, rel), 'ok', `${event}: ${rel}`);
        assert.strictEqual(exactState(PLUGIN, `scripts/hooks/${hook.args[1]}.js`), 'ok', `${event}: handler ${hook.args[1]}`);
      }
    }
  }
  assert.ok(count >= 10);
});

test('skills, agents and hooks: every ${CLAUDE_PLUGIN_ROOT} path exists byte for byte', () => {
  assert.deepStrictEqual(pluginRootPaths('node "${CLAUDE_PLUGIN_ROOT}/scripts/typed.js" approve'), ['scripts/typed.js']);
  const wrong = [];
  for (const rel of pluginFiles.filter((name) => /^(skills|agents|hooks|guides)\//.test(name) && isText(PLUGIN, name))) {
    for (const target of pluginRootPaths(read(PLUGIN, rel))) {
      const state = exactState(PLUGIN, target.replace(/\\/g, '/').replace(/[.\/]+$/, ''));
      if (state !== 'ok') wrong.push(`${rel}: ${target} (${state})`);
    }
  }
  assert.deepStrictEqual(wrong, []);
});

test('file names: lower case outside tests/fixtures and vendor', () => {
  const upper = pluginFiles.filter((rel) => !/^(tests\/fixtures|vendor)\//.test(rel))
    .filter((rel) => rel.split('/').some((part) => part !== part.toLowerCase() && !UPPER_CASE_NAMES.has(part)));
  assert.deepStrictEqual(upper, []);
});

test('file names: no two names differ only by case', () => {
  const seen = new Map();
  const clash = [];
  for (const rel of pluginFiles) {
    const key = rel.toLowerCase();
    if (seen.has(key)) clash.push(`${seen.get(key)} / ${rel}`);
    seen.set(key, rel);
  }
  assert.deepStrictEqual(clash, []);
});

test('line ends: LF in every text file, CRLF in every *.cmd', () => {
  const texts = pluginFiles.filter((rel) => !rel.startsWith('vendor/') && isText(PLUGIN, rel));
  assert.ok(texts.length > 100);
  const withCr = texts.filter((rel) => !rel.endsWith('.cmd') && read(PLUGIN, rel).includes('\r'));
  assert.deepStrictEqual(withCr, [], 'files with CR');
  const cmd = texts.filter((rel) => rel.endsWith('.cmd'));
  assert.ok(cmd.includes('bin/forgectl.cmd'));
  for (const rel of cmd) {
    const text = read(PLUGIN, rel);
    assert.ok(text.endsWith('\r\n') && !/[^\r]\n/.test(text) && !/\r(?!\n)/.test(text), `${rel}: every line ends with CRLF`);
  }
});

test('repo root: .gitattributes forces LF, and CRLF for *.cmd', { skip: HAS_REPO ? false : 'not a source checkout' }, () => {
  const text = fs.readFileSync(path.join(REPO, '.gitattributes'), 'utf8');
  assert.ok(!text.includes('\r'));
  assert.deepStrictEqual(text.split(/\r?\n/).filter(Boolean), ['* text=auto eol=lf', '*.cmd text eol=crlf', '*.png binary']);
});

test('notPlain: finds cd, env prefix, pipe, redirect and a second command', () => {
  const bad = {
    'cd docs && forgectl status': 'cd before the command',
    'FORGE_HOME=x forgectl status': 'env prefix',
    'forgectl status && forgectl next': 'two commands in one line',
    'forgectl trace --ids | grep AC': 'pipe',
    'cat spec.md | forgectl lint': 'pipe',
    'forgectl status > out.txt': 'redirect',
    'forgectl verify --final 2>&1': 'redirect',
    'forgectl note "x"; forgectl next': 'two commands in one line',
    './bin/forgectl status': 'not the plain program name',
    'node scripts/cli.js forgectl': 'not the plain program name',
  };
  for (const [snippet, reason] of Object.entries(bad)) assert.strictEqual(notPlain(snippet), reason, snippet);
  const good = [
    'forgectl propose <gate>',
    'forgectl spike start|end|list',
    'forgectl spike end <name> --result "<answer>"',
    'forgectl targets confirm [--accept "<name>" --decision D-nnn]',
    'forgectl verify --task|--milestone|--final',
    'forgectl lessons queue --kind lesson --text "<text>"',
    'forgectl',
  ];
  for (const snippet of good) assert.strictEqual(notPlain(snippet), null, snippet);
});

test('forgectlSnippets: reads code spans and fenced lines', () => {
  const text = 'Run `forgectl next`. Then `git status`.\n```\nforgectl status\nls\n```\nPlain forgectl word.\n';
  assert.deepStrictEqual(forgectlSnippets(text), [{ line: 1, text: 'forgectl next' }, { line: 3, text: 'forgectl status' }]);
});

test('guides: forgectl commands are in the plain form', () => {
  const wrong = [];
  for (const rel of pluginFiles.filter((name) => /^guides\/.*\.md$/.test(name) || name === 'rules/RULES.md')) {
    for (const snippet of forgectlSnippets(read(PLUGIN, rel))) {
      const reason = notPlain(snippet.text);
      if (reason) wrong.push(`${rel}:${snippet.line} ${reason}: ${snippet.text}`);
    }
  }
  assert.deepStrictEqual(wrong, []);
});
