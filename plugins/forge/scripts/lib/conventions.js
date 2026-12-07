'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { git } = require('./git');

const RULE_ORDER = ['repo-config-and-ci', 'repo-written-rules', 'user-claude-md', 'neighbour-code', 'forge-recipe'];
const SUBJECTS = 200;
const MIN_COMMITS = 20;
const SHARE = 0.8;
const MAX_FILE = 256 * 1024;
const MAX_CI_LINES = 20;
const FORMATS = [
  { id: 'conventional', re: /^(feat|fix|chore|docs|refactor|test|build|ci|perf|style|revert)(\([^)]+\))?!?: \S/ },
  { id: 'ticket-prefix', re: /^\[?[A-Z][A-Z0-9]+-\d+\]?[: ]\s*\S/ },
];

function readSmall(file) {
  try {
    if (fs.statSync(file).size > MAX_FILE) return null;
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    return null;
  }
}

function namesIn(dir) {
  try {
    return fs.readdirSync(dir).sort();
  } catch (err) {
    return [];
  }
}

function isDir(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch (err) {
    return false;
  }
}

// #region Commit format

/** The message format of a list of commit subjects: { id: 'conventional' | 'ticket-prefix' | 'none', share?, reason? }. */
function messageFormat(subjects) {
  const plain = (subjects || []).filter((subject) => !/^(Merge|Revert) /.test(subject));
  if (plain.length < MIN_COMMITS) return { id: 'none', reason: `fewer than ${MIN_COMMITS} commits` };
  for (const format of FORMATS) {
    const share = plain.filter((subject) => format.re.test(subject)).length / plain.length;
    if (share >= SHARE) return { id: format.id, share: Math.round(share * 100) };
  }
  return { id: 'none', reason: 'no pattern in 80% of the last commits' };
}

/** True when a subject follows the format id. Merge and revert commits always pass. */
function followsFormat(id, subject) {
  const format = FORMATS.find((item) => item.id === id);
  return !format || /^(Merge|Revert) /.test(subject) || format.re.test(subject);
}

function lastSubjects(top, ref) {
  const r = git(top, ['log', '-n', String(SUBJECTS), '--format=%s', ref || 'HEAD']);
  return r.code === 0 ? r.stdout.split(/\r?\n/).filter((line) => line !== '') : [];
}

// #endregion

// #region Tools

function packageScripts(top) {
  const text = readSmall(path.join(top, 'package.json'));
  if (text === null) return null;
  try {
    const scripts = JSON.parse(text).scripts;
    return scripts && typeof scripts === 'object' ? scripts : {};
  } catch (err) {
    return {};
  }
}

function scriptCommand(scripts, names) {
  const name = names.find((item) => scripts && typeof scripts[item] === 'string');
  if (!name) return '';
  return name === 'test' ? 'npm test' : `npm run ${name}`;
}

function firstNamed(names, test) {
  return names.find((name) => test(name)) || null;
}

function nodeTools(top, names, add) {
  const scripts = packageScripts(top);
  const eslint = firstNamed(names, (name) => /^eslint\.config\.[cm]?[jt]s$/.test(name) || /^\.eslintrc(\.[a-z]+)?$/.test(name));
  const prettier = firstNamed(names, (name) => /^\.prettierrc(\.[a-z]+)?$/.test(name) || /^prettier\.config\.[cm]?[jt]s$/.test(name));
  if (eslint) add('lint', 'eslint', eslint, scriptCommand(scripts, ['lint']));
  if (prettier) add('format', 'prettier', prettier, scriptCommand(scripts, ['format:check', 'format']));
  if (names.includes('tsconfig.json')) add('build-warnings', 'tsc', 'tsconfig.json', scriptCommand(scripts, ['typecheck', 'tsc', 'build']));
  if (scripts && typeof scripts.test === 'string') add('unit-tests', 'npm test', 'package.json', 'npm test');
  if (scripts && typeof scripts.coverage === 'string') add('coverage', 'npm run coverage', 'package.json', 'npm run coverage');
}

function dotnetTools(top, names, add, notes) {
  const dotnet = names.includes('global.json') || names.includes('Directory.Build.props') || names.some((name) => /\.(sln|slnx|csproj)$/.test(name));
  if (names.includes('.editorconfig')) add('format', dotnet ? 'dotnet format' : 'editorconfig', '.editorconfig', dotnet ? 'dotnet format --verify-no-changes' : '');
  if (names.includes('.globalconfig')) add('lint', 'analyzer config', '.globalconfig', '');
  const props = names.includes('Directory.Build.props') ? readSmall(path.join(top, 'Directory.Build.props')) : null;
  if (props !== null && /<TreatWarningsAsErrors>\s*true/i.test(props)) add('build-warnings', 'dotnet build', 'Directory.Build.props', 'dotnet build');
  if (props !== null && /<(AnalysisLevel|EnforceCodeStyleInBuild|EnableNETAnalyzers)>/i.test(props)) add('lint', 'dotnet analyzers', 'Directory.Build.props', 'dotnet build');
  if (names.includes('global.json')) notes.push('global.json pins the .NET SDK: use this SDK');
}

function ciOf(top) {
  const out = [];
  const dir = path.join(top, '.github', 'workflows');
  const files = namesIn(dir).filter((name) => /\.ya?ml$/.test(name)).map((name) => `.github/workflows/${name}`);
  for (const name of ['azure-pipelines.yml', '.gitlab-ci.yml']) if (fs.existsSync(path.join(top, name))) files.push(name);
  for (const file of files) {
    const text = readSmall(path.join(top, ...file.split('/')));
    if (text === null) continue;
    const lines = [];
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*-?\s*(?:run|script|bash|pwsh|powershell):\s*(\S.*)$/.exec(line);
      if (m && !/^[|>][+-]?$/.test(m[1].trim()) && lines.length < MAX_CI_LINES) lines.push(m[1].trim().slice(0, 200));
    }
    out.push({ file, lines });
  }
  return out;
}

/**
 * The rule map of a repo: detect(top) -> { tools: [{ check, tool, config, command, source }], commitFormat, ci: [{ file, lines }], notes }.
 * It reads marker files and the last commit subjects. It runs no code of the repo.
 */
function detect(top) {
  const names = namesIn(top);
  const tools = [];
  const notes = [];
  const add = (check, tool, config, command) => {
    if (!tools.some((item) => item.check === check && item.tool === tool)) tools.push({ check, tool, config, command: command || '', source: config });
  };
  dotnetTools(top, names, add, notes);
  nodeTools(top, names, add);
  if (names.includes('stryker-config.json')) add('mutation', 'stryker', 'stryker-config.json', '');
  if (names.includes('.gitleaks.toml')) add('secrets', 'gitleaks', '.gitleaks.toml', 'gitleaks detect --no-banner');
  if (isDir(path.join(top, '.husky'))) notes.push('.husky/ holds git hooks: a commit runs them');
  const ci = ciOf(top);
  if (ci.length === 0) notes.push('no CI file found');
  return { tools, commitFormat: messageFormat(lastSubjects(top)), ci, notes };
}

// #endregion

module.exports = { RULE_ORDER, detect, messageFormat, followsFormat, lastSubjects };
