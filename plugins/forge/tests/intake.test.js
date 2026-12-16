'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { ctxFor, envFor, touchAlive, approveFixture, isolateGit, SESSION } = require('./helpers/store');
const store = require('../scripts/lib/store');
const cache = require('../scripts/lib/cache');
const drafts = require('../scripts/lib/drafts');
const paths = require('../scripts/lib/paths');
const intake = require('../scripts/commands/intake');
const tierLib = require('../scripts/lib/tier');
const { makeWorld, forgectl } = require('./fixtures/03-intake-discover-spec/world');

isolateGit();

const SHAPE_S = 'features=1,req=2,areas=1,data=none,contract=add,component=no,ui=none,routes=yes';
const SHAPE_M = 'features=1,req=4,areas=2,data=additive,contract=add,component=no,ui=none,routes=yes';
const SHAPE_L = 'features=3,req=9,areas=3,data=additive,contract=add,component=yes,ui=none';
const SLUG = 'fin-1234-invoice-export';
const CODE = { 'src/App.cs': 'class App {}\n', 'README.md': '# app\n' };

const cleanups = [];
test.after(() => cleanups.forEach((fn) => fn()));

function repoWith(options) {
  const repo = makeRepo(Object.assign({ files: CODE, branch: 'develop' }, options));
  cleanups.push(repo.cleanup);
  return repo;
}

function run(repo, argv, options) {
  const chunks = [];
  const opts = Object.assign({ command: 'intake', origin: 'cli', stream: { write(text) { chunks.push(String(text)); return true; } } }, options);
  const ctx = ctxFor(repo, opts);
  let code;
  let err = '';
  try {
    code = intake.run(ctx, argv);
    if (!Number.isInteger(code)) code = 0;
  } catch (cause) {
    if (!Number.isInteger(cause.exit)) throw cause;
    code = cause.exit;
    err = cause.message;
  }
  ctx.out.finish();
  return { code, err, lines: chunks.join('').split('\n').slice(0, -1), ctx };
}

function line(result, key) {
  return result.lines.find((item) => item.startsWith(key)) || null;
}

const NO_PROGRAM = 'intake arm --item works on the branch of a program (tier L), in a checkout that forgectl wt add made for the item or, for a stacked start, on the branch of a feature of that program. A branch with no forge record works only when the repository has exactly one program. This branch has none of them.';
const ARM_BASE = { '--slug': SLUG, '--title': 'Invoice export', '--tier': 'S', '--depth': 'standard', '--shape': SHAPE_S, '--ticket': 'FIN-1234' };

/** The arm call of the sample; a flag of the base list in extra replaces its value. */
function armArgs(extra, base) {
  const values = Object.assign({}, base || ARM_BASE);
  const rest = [];
  const list = extra || [];
  for (let i = 0; i < list.length; i += 1) {
    if (Object.prototype.hasOwnProperty.call(values, list[i]) && i + 1 < list.length) {
      values[list[i]] = list[i + 1];
      i += 1;
    } else {
      rest.push(list[i]);
    }
  }
  const args = ['arm'];
  for (const key of Object.keys(values)) if (values[key] !== null) args.push(key, values[key]);
  return args.concat(rest);
}

function control(repo) {
  const ctx = ctxFor(repo);
  return ctx.feature ? ctx.feature.control : null;
}

function events(repo, type) {
  return store.events(ctx0(repo), { type });
}

function ctx0(repo) {
  return ctxFor(repo);
}

function registryOf(repo) {
  return store.registry.read(ctxFor(repo).controlRoot).branches;
}

function sha256(file) {
  return 'sha256:' + crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function saveDoctor(repo, results) {
  const ctx = ctxFor(repo);
  cache.put(ctx, 'doctor', { v: 1, t: ctx.now().toISOString(), forge: ctx.version, repo: paths.repoHash(ctx.repo), quick: false, results });
}

// #region check

test('check: an existing repo on the default branch gives the report, the proposal and the arm command; nothing is written', () => {
  const repo = repoWith({ files: Object.assign({ 'CLAUDE.md': 'rules\n', '.editorconfig': 'root = true\n' }, CODE) });
  repo.write('notes with space.txt', 'x\n');
  const head = repo.git(['rev-parse', 'HEAD']);
  const before = repo.git(['status', '--porcelain']);
  const result = run(repo, ['check', '--ticket', 'FIN-1234', '--title', 'Invoice export', '--shape', SHAPE_S]);
  assert.strictEqual(result.code, 0, result.err);
  assert.strictEqual(result.lines[0], 'intake check: OK (1 warning)');
  assert.strictEqual(line(result, 'repo'), `repo        existing, top ${repo.top}, branch develop (default), HEAD ${head.slice(0, 7)}`);
  assert.strictEqual(line(result, 'base'), `base        develop at ${head.slice(0, 7)}, no remote`);
  assert.strictEqual(line(result, 'dirty'), 'dirty       1 file (stored at arm; forge does not touch them)');
  assert.strictEqual(line(result, 'docs'), 'docs        docs/ ok (not sparse, no docs site, no markdown lint in CI)');
  assert.strictEqual(line(result, 'rules'), 'rules       CLAUDE.md, .editorconfig');
  assert.strictEqual(line(result, 'doctor'), 'doctor      WARN: not run in the last 12 hours. The user can type /forge:doctor');
  assert.strictEqual(line(result, 'proposal'), `proposal    slug ${SLUG}  branch feature/${SLUG}`);
  assert.strictEqual(line(result, 'tier'), 'tier        S standard  <- 1 feature, at most 3 requirements, 1 area, no data change, no new component, no new screens (provisional)');
  assert.strictEqual(line(result, 'next'),
    `next        forgectl intake arm --slug ${SLUG} --title "Invoice export" --tier S --depth standard --shape ${SHAPE_S} --ticket FIN-1234`);
  assert.ok(result.lines.length <= 40);
  assert.strictEqual(repo.git(['status', '--porcelain']), before);
  assert.deepStrictEqual(registryOf(repo), {});
  assert.strictEqual(repo.git(['branch', '--list']).split('\n').length, 1);
});

test('check: without a shape and a title it says what is missing; a doctor run from the cache is reported', () => {
  const repo = repoWith();
  saveDoctor(repo, [{ name: 'git', status: 'ok', line: 'git 2.50', fix: '' }, { name: 'node', status: 'warn', line: 'old', fix: 'update' }]);
  const result = run(repo, ['check']);
  assert.strictEqual(result.code, 0);
  assert.strictEqual(result.lines[0], 'intake check: OK');
  assert.strictEqual(line(result, 'doctor'), 'doctor      ok (cached, 1 warning)');
  assert.match(line(result, 'proposal'), /^proposal    slug \d{8}-<words of the title>  branch feature\/\d{8}-<words of the title>$/);
  assert.match(line(result, 'tier'), /^tier        not proposed: pass --shape features=1,req=1,areas=1,data=none,contract=none,component=no,ui=none,routes=no,files=2,lines=20$/);
  assert.match(line(result, 'next'), /^next        forgectl intake check --title "<title>" --shape <shape>/);
});

test('check: the quick hint, the split advice and the deep recommendation are printed', () => {
  const repo = repoWith();
  const quick = run(repo, ['check', '--shape', 'features=1,req=1,areas=1,data=none,contract=none,component=no,ui=none,files=2,lines=20']);
  assert.match(line(quick, 'hint'), /\/forge:quick/);
  const deep = run(repo, ['check', '--title', 'Two things', '--shape', 'features=2,req=4,areas=2,data=migrate,contract=break,component=no,ui=none,tags=money']);
  assert.match(line(deep, 'tier'), /^tier        M standard  <- /);
  assert.match(line(deep, 'depth'), /^depth       deep is recommended \(money rule; existing data is migrated; breaking contract change\)\. Ask the user/);
  assert.match(line(deep, 'next'), /--tier M --depth standard /);
});

test('check: refusals with their exact text (no repo, detached, rebase, active feature, failed doctor)', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-intake-')));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const plain = path.join(root, 'plain');
  fs.mkdirSync(plain);
  const env = { FORGE_HOME: path.join(root, 'forge-home'), CLAUDE_CODE_SESSION_ID: SESSION };
  for (const sub of ['check', 'arm']) {
    const none = run(plain, sub === 'check' ? ['check'] : armArgs(), { env });
    assert.strictEqual(none.code, 1);
    assert.strictEqual(none.err, 'Not a git repository. For a new product: ask the user, run "git init -b main", then run intake check again.');
  }

  const detached = repoWith();
  detached.git(['checkout', '-q', '--detach']);
  assert.deepStrictEqual([run(detached, ['check']).code, run(detached, ['check']).err], [1, 'HEAD is detached. Switch to a branch first.']);

  const rebase = repoWith();
  fs.mkdirSync(path.join(rebase.top, '.git', 'rebase-merge'));
  assert.strictEqual(run(rebase, ['check']).err, 'A rebase is in progress. Finish or abort it first.');
  assert.strictEqual(run(rebase, armArgs()).err, 'A rebase is in progress. Finish or abort it first.');

  const active = repoWith();
  assert.strictEqual(run(active, armArgs(['--stay'])).code, 0);
  const again = run(active, ['check']);
  assert.strictEqual(again.code, 1);
  assert.strictEqual(again.err, `Branch develop already has the feature ${SLUG} (discover). Type /forge:start to resume it, or switch branch.`);
  assert.strictEqual(run(active, armArgs(['--stay', '--slug', 'fin-1234-other'])).err, again.err);

  const sick = repoWith();
  saveDoctor(sick, [{ name: 'git', status: 'fail', line: 'git was not found', fix: 'install git 2.40 or newer' }]);
  const failed = run(sick, ['check']);
  assert.strictEqual(failed.code, 1);
  assert.strictEqual(failed.err, 'Doctor failed: git: git was not found. Fix: install git 2.40 or newer. Run /forge:doctor.');
  assert.strictEqual(run(sick, armArgs()).err, failed.err);
});

test('check: a saved hooks-alive failure does not refuse while a hook is alive now, the same rule as the machine line of /forge:start', () => {
  const entrylib = require('../scripts/lib/entrylib');
  const repo = repoWith();
  saveDoctor(repo, [{ name: 'hooks-alive', status: 'fail', line: 'no hook has ever run in this repository', fix: 'start a new session' }]);
  const cold = run(repo, ['check']);
  assert.deepStrictEqual([cold.code, cold.err], [1, 'Doctor failed: hooks-alive: no hook has ever run in this repository. Fix: start a new session. Run /forge:doctor.']);
  touchAlive(repo);
  const ctx = ctxFor(repo);
  assert.strictEqual(entrylib.machine(ctx).fail, null);
  assert.strictEqual(entrylib.failedCheck(ctx, { results: [{ name: 'hooks-alive', status: 'fail' }] }), null);
  const warm = run(repo, ['check']);
  assert.strictEqual(warm.code, 0, warm.err);
  assert.ok(warm.lines.some((line) => /^doctor\s+ok \(cached\)$/.test(line)) || warm.lines.join('\n').includes('ok (cached)'), warm.lines.join('\n'));
});

test('check: a bad shape is exit 2 with one line per error; unknown flags and sub-commands are exit 2', () => {
  const repo = repoWith();
  const bad = run(repo, ['check', '--shape', 'features=1,req=0,areas=1,data=some,contract=add,component=no,ui=none']);
  assert.strictEqual(bad.code, 2);
  assert.deepStrictEqual(bad.lines, ['intake check: bad --shape', 'req must be a whole number >= 1', 'data must be one of: none, additive, migrate',
    '<shape>: features=1,req=1,areas=1,data=none,contract=none,component=no,ui=none,routes=no,files=2,lines=20 (optional: routes, tags=money+state, files, lines)']);
  assert.strictEqual(run(repo, ['check', '--nope']).code, 2);
  assert.strictEqual(run(repo, ['check', '--ticket']).code, 2);
  assert.strictEqual(run(repo, ['check', '--ticket', 'A', '--ticket', 'B']).code, 2);
  assert.strictEqual(run(repo, ['explode']).code, 2);
  assert.strictEqual(run(repo, []).code, 2);
});

test('check: blocking findings are ASK lines (unborn branch, docs site, no default branch)', () => {
  const unborn = repoWith({ files: null, branch: 'main' });
  const first = run(unborn, ['check']);
  assert.strictEqual(first.code, 0);
  assert.strictEqual(first.lines[0], 'intake check: ASK (1 question, 1 warning)');
  assert.strictEqual(line(first, 'repo'), `repo        new, top ${unborn.top}, branch main (default), no commit yet`);
  assert.ok(first.lines.includes('ASK: Unborn branch (no commit yet). Ask the user, then pass --first-commit to intake arm.'));

  const site = repoWith({ files: Object.assign({ 'mkdocs.yml': 'site_name: x\n' }, CODE) });
  const second = run(site, ['check']);
  assert.ok(second.lines.includes('ASK: docs/ is published as a docs site (mkdocs.yml). Ask the user for another folder and pass --docs <dir> (suggested: specs).'));
  assert.strictEqual(line(run(site, ['check', '--docs', 'specs']), 'docs'), 'docs        specs/ chosen by the user (note: a docs site: mkdocs.yml)');

  const trunk = repoWith({ branch: 'trunk' });
  const third = run(trunk, ['check']);
  assert.ok(third.lines.includes('ASK: No default branch found. Ask the user for the base branch and pass --base <branch>.'));
  assert.strictEqual(line(run(trunk, ['check', '--base', 'trunk']), 'base').startsWith('base        trunk at '), true);
});

test('check: an old fetch is a warning', () => {
  const repo = repoWith();
  repo.git(['remote', 'add', 'origin', 'https://example.invalid/x.git']);
  const file = path.join(repo.top, '.git', 'FETCH_HEAD');
  fs.writeFileSync(file, '');
  const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  fs.utimesSync(file, old, old);
  assert.match(line(run(repo, ['check']), 'base'), /, last fetch 3 days ago {2}WARN: ask the user to pull first$/);
});

// #endregion

// #region arm

test('arm: the record, the event, the branch and the dirty set; no file in the working tree', () => {
  const repo = repoWith();
  repo.write('src/App.cs', 'class App { int x; }\n');
  repo.write('notes with space.txt', 'x\n');
  const head = repo.git(['rev-parse', 'HEAD']);
  const before = repo.git(['status', '--porcelain', '-uall']);
  const idea = "Export invoices; O'Brien wants $(csv) > file";
  drafts.save(envFor(repo).FORGE_HOME, SESSION, { skill: 'start', text: idea, cwd: repo.top });
  const result = run(repo, armArgs());
  assert.strictEqual(result.code, 0, result.err);
  assert.deepStrictEqual(result.lines, [
    'intake arm: OK',
    `feature     ${SLUG} "Invoice export"  tier S (provisional)  depth standard`,
    `branch      feature/${SLUG} (new, from develop ${head.slice(0, 7)})`,
    `docs        docs/${SLUG}/   rules: docs/domain.md`,
    'gates       spec, finish',
    'locked      code edits are blocked until the gates are approved. Off switch: /forge:pause',
    'sources     domain, code, ticket FIN-1234',
    'dirty       2 files stored; forge does not touch them',
    `idea        saved (${idea.length} characters)`,
    'next        forgectl next',
  ]);
  assert.strictEqual(repo.git(['rev-parse', '--abbrev-ref', 'HEAD']), 'feature/' + SLUG);
  assert.strictEqual(repo.git(['rev-parse', 'HEAD']), head);
  assert.strictEqual(repo.git(['status', '--porcelain', '-uall']), before);
  assert.strictEqual(fs.existsSync(path.join(repo.top, 'docs')), false);

  const c = control(repo);
  assert.deepStrictEqual(
    [c.feature, c.branch, c.kind, c.program, c.tier, c.depth, c.repoType, c.docsPath, c.domainPath, c.ticket, c.state],
    [SLUG, 'feature/' + SLUG, 'feature', null, 'S', 'standard', 'existing', 'docs/' + SLUG, 'docs/domain.md', 'FIN-1234', 'armed'],
  );
  assert.deepStrictEqual(c.base, { ref: 'develop', sha: head });
  assert.deepStrictEqual(c.dirtyAtIntake.slice().sort(), ['notes with space.txt', 'src/App.cs']);
  assert.strictEqual(c.idea, idea);
  assert.deepStrictEqual(c.sessions, [SESSION]);
  assert.strictEqual(c.extra.title, 'Invoice export');
  assert.strictEqual(c.extra.tierBy, 'rule');
  assert.strictEqual(c.extra.tracker, 'jira');
  assert.strictEqual(c.extra.docsRoot, 'docs');
  assert.deepStrictEqual(c.extra.sources, ['domain', 'code', 'ticket']);
  assert.deepStrictEqual(c.extra.stack, ['dotnet']);
  assert.deepStrictEqual(c.extra.shape, { tags: [], features: 1, req: 2, areas: 1, data: 'none', contract: 'add', component: 'no', ui: 'none', routes: 'yes' });
  assert.match(c.extra.intakeAt, /^\d{4}-\d\d-\d\dT/);
  assert.deepStrictEqual(c.extra.dirtyHashes, {
    'src/App.cs': sha256(path.join(repo.top, 'src', 'App.cs')),
    'notes with space.txt': sha256(path.join(repo.top, 'notes with space.txt')),
  });
  const armed = events(repo, 'feature.armed');
  assert.strictEqual(armed.length, 1);
  assert.strictEqual(armed[0].by, 'cli');
  assert.strictEqual(registryOf(repo)['feature/' + SLUG].feature, SLUG);
  assert.strictEqual(drafts.take(envFor(repo).FORGE_HOME, SESSION, 'start'), null);
  assert.strictEqual(ctxFor(repo).state().phase, 'discover');
});

test('arm: a title with shell characters is exit 2 and nothing is written', () => {
  const repo = repoWith();
  const result = run(repo, armArgs(['--title', "O'Brien; rm"]));
  assert.strictEqual(result.code, 2);
  assert.match(result.err, /^intake arm: --title must match /);
  assert.deepStrictEqual(registryOf(repo), {});
  assert.strictEqual(repo.git(['branch', '--list']).split('\n').length, 1);
  assert.strictEqual(repo.git(['status', '--porcelain']), '');
  for (const args of [['--tier', 'X'], ['--depth', 'deeper'], ['--tracker', 'trello'], ['--branch', 'a', '--stay'], ['--ticket', 'A B'], ['--docs', '../x'], ['--branch', 'bad..name']]) {
    assert.strictEqual(run(repo, armArgs(args)).code, 2, args.join(' '));
  }
  assert.strictEqual(run(repo, ['arm', '--slug', SLUG]).code, 2);
  assert.deepStrictEqual(registryOf(repo), {});
});

test('arm: refusals for the slug, the docs folder, the tier, the branch and the depth', () => {
  const repo = repoWith();
  const slugText = 'Slug must match [a-z0-9-]{3,40} and start with the ticket key or a date.';
  assert.deepStrictEqual([run(repo, armArgs(['--slug', 'Bad_Slug'])).code, run(repo, armArgs(['--slug', 'Bad_Slug'])).err], [1, slugText]);
  assert.strictEqual(run(repo, armArgs(['--slug', 'invoice-export'])).err, slugText);
  assert.strictEqual(run(repo, armArgs(['--slug', 'registry'])).err, slugText);
  assert.strictEqual(run(repo, armArgs(['--slug', 'fin-1234-' + 'x'.repeat(40)])).err, slugText);

  const low = run(repo, armArgs(['--shape', SHAPE_M]));
  assert.strictEqual(low.code, 1);
  assert.strictEqual(low.err,
    'The rule gives tier M (4 requirements (S: at most 3); 2 areas (S: 1); data change: additive). A lower tier needs the user: ask, then pass --tier S --user-chose.');
  assert.strictEqual(run(repo, armArgs(['--depth', 'deep'])).err, 'Tier S has no depth "deep". Use --depth standard, or a higher tier.');

  repo.git(['branch', 'feature/' + SLUG]);
  assert.strictEqual(run(repo, armArgs()).err, `Branch feature/${SLUG} exists. Use --branch <other> or switch to it and use --stay.`);
  repo.git(['branch', '-D', 'feature/' + SLUG]);

  repo.write(`docs/${SLUG}/old.md`, 'old\n');
  assert.strictEqual(run(repo, armArgs()).err, `docs/${SLUG}/ already exists. Pick another slug.`);
  assert.deepStrictEqual(registryOf(repo), {});
  assert.strictEqual(repo.git(['rev-parse', '--abbrev-ref', 'HEAD']), 'develop');
});

test('arm: a lower tier with --user-chose is stored as chosen by the user; a higher tier needs no flag', () => {
  const low = repoWith();
  const result = run(low, armArgs(['--shape', SHAPE_M, '--user-chose']));
  assert.strictEqual(result.code, 0, result.err);
  assert.strictEqual(line(result, 'feature'), `feature     ${SLUG} "Invoice export"  tier S (provisional, chosen by the user; the rule gives M)  depth standard`);
  assert.deepStrictEqual([control(low).tier, control(low).extra.tierBy], ['S', 'user']);

  const high = repoWith();
  const up = run(high, armArgs(['--tier', 'M', '--depth', 'deep']));
  assert.strictEqual(up.code, 0, up.err);
  assert.strictEqual(line(up, 'gates'), 'gates       spec, design, plan, finish');
  assert.deepStrictEqual([control(high).tier, control(high).depth, control(high).extra.tierBy], ['M', 'deep', 'user']);
});

test('arm: ASK findings need their flag (unborn, docs path, base)', () => {
  const unborn = repoWith({ files: null, branch: 'main' });
  const args = armArgs(['--slug', '20261206-shop', '--title', 'Shop', '--tier', 'M', '--shape', SHAPE_M, '--ticket', null]);
  assert.deepStrictEqual([run(unborn, args).code, run(unborn, args).err], [1, 'Unborn branch: pass --first-commit after the user agreed.']);
  const made = run(unborn, args.concat('--first-commit'));
  assert.strictEqual(made.code, 0, made.err);
  assert.strictEqual(unborn.git(['log', '--format=%s', 'main']), 'chore: start repository');
  const c = control(unborn);
  assert.deepStrictEqual([c.repoType, c.tier, c.branch, c.ticket], ['new', 'M', 'feature/20261206-shop', null]);
  assert.deepStrictEqual(c.base, { ref: 'main', sha: unborn.git(['rev-parse', 'main']) });
  assert.deepStrictEqual(c.extra.sources, ['domain']);
  assert.strictEqual(c.extra.tracker, 'none');
  assert.strictEqual(line(made, 'branch'), `branch      feature/20261206-shop (new, from main ${c.base.sha.slice(0, 7)}, first commit made)`);

  const site = repoWith({ files: Object.assign({ 'mkdocs.yml': 'site_name: x\n' }, CODE) });
  assert.strictEqual(run(site, armArgs()).err, 'docs/ is published as a docs site (mkdocs.yml). Ask the user for another folder and pass --docs <dir> (suggested: specs).');
  const chosen = run(site, armArgs(['--docs', 'specs']));
  assert.strictEqual(chosen.code, 0, chosen.err);
  assert.strictEqual(line(chosen, 'docs'), `docs        specs/${SLUG}/   rules: specs/domain.md`);
  assert.deepStrictEqual([control(site).docsPath, control(site).domainPath, control(site).extra.docsRoot], ['specs/' + SLUG, 'specs/domain.md', 'specs']);

  const trunk = repoWith({ branch: 'trunk' });
  assert.strictEqual(run(trunk, armArgs()).err, 'No default branch found. Pass --base <branch>.');
  assert.strictEqual(run(trunk, armArgs(['--base', 'nope'])).err, 'Base branch nope was not found. Pass --base <branch> with an existing branch.');
  const based = run(trunk, armArgs(['--base', 'trunk']));
  assert.strictEqual(based.code, 0, based.err);
  assert.strictEqual(control(trunk).base.ref, 'trunk');
  assert.strictEqual(control(trunk).branch, 'feature/' + SLUG);
});

test('arm: on a branch that is not the default it stays; the base is the merge base', () => {
  const repo = repoWith();
  const base = repo.git(['rev-parse', 'HEAD']);
  repo.git(['switch', '-q', '-c', 'fix/thing']);
  repo.write('src/Other.cs', 'class Other {}\n');
  repo.commit('work');
  const result = run(repo, armArgs());
  assert.strictEqual(result.code, 0, result.err);
  assert.strictEqual(line(result, 'branch'), `branch      fix/thing (current; base develop ${base.slice(0, 7)})`);
  assert.deepStrictEqual([control(repo).branch, control(repo).base], ['fix/thing', { ref: 'develop', sha: base }]);
  assert.strictEqual(repo.git(['rev-parse', '--abbrev-ref', 'HEAD']), 'fix/thing');
});

test('arm: tier L writes a program record', () => {
  const repo = repoWith();
  const result = run(repo, ['arm', '--slug', '20261206-billing', '--title', 'Billing', '--tier', 'L', '--depth', 'standard', '--shape', SHAPE_L]);
  assert.strictEqual(result.code, 0, result.err);
  assert.strictEqual(line(result, 'gates'), 'gates       product');
  assert.match(line(result, 'locked'), /^locked      no: a program does not lock code/);
  assert.deepStrictEqual([control(repo).kind, control(repo).tier], ['program', 'L']);
});

test('arm: a store failure takes the new branch away again and keeps the draft', () => {
  const repo = repoWith();
  drafts.save(envFor(repo).FORGE_HOME, SESSION, { skill: 'start', text: 'the idea', cwd: repo.top });
  const real = store.arm;
  store.arm = () => { throw Object.assign(new Error('disk is full'), { code: 'ENOSPC' }); };
  try {
    assert.throws(() => run(repo, armArgs()), /disk is full/);
  } finally {
    store.arm = real;
  }
  assert.strictEqual(repo.git(['rev-parse', '--abbrev-ref', 'HEAD']), 'develop');
  assert.strictEqual(repo.git(['branch', '--list']).split('\n').length, 1);
  assert.strictEqual(drafts.take(envFor(repo).FORGE_HOME, SESSION, 'start').text, 'the idea');
});

test('arm: a large dirty set and a long idea still fit one event', () => {
  const repo = repoWith();
  for (let i = 0; i < 120; i += 1) repo.write(`scratch/some-long-folder-name/file-number-${String(i).padStart(3, '0')}.txt`, 'x' + i);
  drafts.save(envFor(repo).FORGE_HOME, SESSION, { skill: 'start', text: 'word '.repeat(700), cwd: repo.top });
  const result = run(repo, armArgs());
  assert.strictEqual(result.code, 0, result.err);
  const c = control(repo);
  assert.ok(c.dirtyAtIntake.length > 0 && c.dirtyAtIntake.length < 120);
  assert.ok(Object.keys(c.extra.dirtyHashes).length <= c.dirtyAtIntake.length);
  assert.match(line(result, 'dirty'), new RegExp(`^dirty       WARN: 120 files, only the first ${c.dirtyAtIntake.length} are stored`));
  assert.ok(c.idea.length <= 603 && c.idea.endsWith('...'));
  assert.match(line(result, 'idea'), /^idea        saved \(the first 600 of 3499 characters\)$/);
  assert.ok(JSON.stringify(events(repo, 'feature.armed')[0]).length < 4000);
});

test('arm --item: needs the program module, a program on the branch and a start that is allowed', () => {
  const repo = repoWith();
  const itemBase = { '--slug': '20261206-invoices', '--title': 'Invoices', '--tier': 'M', '--depth': 'standard', '--shape': SHAPE_M, '--item': 'F-02' };
  const item = armArgs([], itemBase);
  assert.strictEqual(run(repo, item).err, NO_PROGRAM);
  assert.strictEqual(run(repo, ['arm', '--slug', '20261206-billing', '--title', 'Billing', '--tier', 'L', '--depth', 'standard', '--shape', SHAPE_L, '--stay']).code, 0);
  assert.strictEqual(run(repo, item.concat('--stay')).code, 2);
  assert.strictEqual(run(repo, armArgs(['--item', 'f2'], itemBase)).code, 2);
  const calls = [];
  const head = repo.git(['rev-parse', 'HEAD']);
  intake.deps.program = null;
  try {
    assert.strictEqual(run(repo, item).err, 'intake arm --item is not in this version of forge (the program module is missing).');
    intake.deps.program = { checkStart: (ctx, id, sha) => { calls.push([ctx.feature.name, id, sha]); return { ok: false, missing: ['F-01'], msg: 'F-02 depends on F-01, which is not on develop yet.' }; } };
    assert.strictEqual(run(repo, item).err, 'F-02 depends on F-01, which is not on develop yet.');
    assert.deepStrictEqual(registryOf(repo).develop.kind, 'program');
    intake.deps.program = { checkStart: () => ({ ok: true, missing: [], msg: '' }) };
    assert.strictEqual(run(repo, armArgs(['--tier', 'L', '--shape', SHAPE_L], itemBase)).code, 2);
    const result = run(repo, item);
    assert.strictEqual(result.code, 0, result.err);
    assert.strictEqual(line(result, 'program'), 'program     20261206-billing, roadmap item F-02');
  } finally {
    intake.deps.program = undefined;
  }
  assert.deepStrictEqual(calls, [['20261206-billing', 'F-02', head]]);
  const c = control(repo);
  assert.deepStrictEqual([c.feature, c.kind, c.program, c.extra.roadmapItem, c.branch], ['20261206-invoices', 'feature', '20261206-billing', 'F-02', 'feature/20261206-invoices']);
  assert.deepStrictEqual(c.base, { ref: 'develop', sha: head });
});

test('arm --item: the slug must end with the item slug and the branch is feature/<item slug>', () => {
  const repo = repoWith();
  assert.strictEqual(run(repo, ['arm', '--slug', '20261206-billing', '--title', 'Billing', '--tier', 'L', '--depth', 'standard', '--shape', SHAPE_L, '--stay']).code, 0);
  const itemBase = { '--slug': '20261206-export', '--title': 'Invoices', '--tier': 'M', '--depth': 'standard', '--shape': SHAPE_M, '--item': 'F-02' };
  const seen = [];
  intake.deps.program = {
    checkStart: () => ({ ok: true, missing: [], msg: '' }),
    programOf: (ctx) => { seen.push(ctx.feature.name); return { name: ctx.feature.name }; },
    roadmapOf: () => ({ items: [{ id: 'F-01', slug: 'platform' }, { id: 'F-02', slug: 'invoices' }] }),
  };
  try {
    const wrong = run(repo, armArgs([], itemBase));
    assert.strictEqual(wrong.code, 1);
    assert.match(wrong.err, /^The slug of the roadmap item F-02 must end with "invoices", for example \d{8}-invoices\. Forge finds a finished item by that name\.$/);
    assert.strictEqual(repo.git(['branch', '--show-current']), 'develop', 'nothing was changed');
    const ok = run(repo, armArgs(['--slug', 'fin-12-invoices', '--ticket', 'FIN-12'], Object.assign({ '--ticket': null }, itemBase)));
    assert.strictEqual(ok.code, 0, ok.err);
  } finally {
    intake.deps.program = undefined;
  }
  assert.deepStrictEqual(seen, ['20261206-billing', '20261206-billing']);
  const c = control(repo);
  assert.deepStrictEqual([c.feature, c.branch, c.extra.roadmapItem, c.extra.stackedOn], ['fin-12-invoices', 'feature/invoices', 'F-02', undefined]);
});

test('arm --item on the branch of a feature of the program: a stacked start stores the branch and its tip', () => {
  const repo = repoWith();
  assert.strictEqual(run(repo, ['arm', '--slug', '20261206-billing', '--title', 'Billing', '--tier', 'L', '--depth', 'standard', '--shape', SHAPE_L, '--stay', '--docs', 'specs']).code, 0);
  const itemBase = { '--title': 'Invoices', '--tier': 'M', '--depth': 'standard', '--shape': SHAPE_M };
  const calls = [];
  intake.deps.program = { checkStart: (ctx, id, sha) => { calls.push([ctx.feature.name, id, sha]); return { ok: true, missing: [], msg: '' }; } };
  let second;
  let tip;
  try {
    assert.strictEqual(run(repo, armArgs([], Object.assign({ '--slug': '20261206-invoices', '--item': 'F-01' }, itemBase))).code, 0);
    repo.write('src/Invoices.cs', 'class Invoices {}\n');
    tip = repo.commit('invoices');
    second = run(repo, armArgs([], Object.assign({ '--slug': '20261206-payments', '--item': 'F-02' }, itemBase)));
  } finally {
    intake.deps.program = undefined;
  }
  assert.strictEqual(second.code, 0, second.err);
  assert.deepStrictEqual(calls[1], ['20261206-invoices', 'F-02', tip]);
  assert.strictEqual(line(second, 'program'), 'program     20261206-billing, roadmap item F-02');
  assert.strictEqual(line(second, 'stacked'), `stacked     on feature/20261206-invoices at ${tip.slice(0, 7)}. After that branch is merged, forgectl status prints the rebase command for the user.`);
  const c = control(repo);
  assert.deepStrictEqual([c.feature, c.program, c.branch, c.docsPath], ['20261206-payments', '20261206-billing', 'feature/20261206-payments', 'specs/20261206-payments']);
  assert.deepStrictEqual(c.extra.stackedOn, { branch: 'feature/20261206-invoices', tip });
  assert.strictEqual(registryOf(repo)['feature/20261206-invoices'].feature, '20261206-invoices', 'the record of the dependency stays');
});

test('arm --item in a feature checkout of forgectl wt add: the program comes from slots.json and the branch is kept', () => {
  const repo = repoWith();
  assert.strictEqual(run(repo, ['arm', '--slug', '20261206-billing', '--title', 'Billing', '--tier', 'L', '--depth', 'standard', '--shape', SHAPE_L, '--stay']).code, 0);
  const head = repo.git(['rev-parse', 'HEAD']);
  const slotTop = path.join(repo.root, 'repo-invoices');
  const strayTop = path.join(repo.root, 'repo-stray');
  repo.git(['worktree', 'add', '-q', '-b', 'feature/invoices', slotTop, 'develop']);
  repo.git(['worktree', 'add', '-q', '-b', 'feature/stray', strayTop, 'develop']);
  const slot = { top: slotTop, root: repo.root };
  const row = { slot: 1, path: slotTop, branch: 'feature/invoices', item: 'F-02', program: '20261206-billing' };
  const slotsFile = path.join(ctxFor(repo).controlRoot, 'slots.json');
  fs.writeFileSync(slotsFile, JSON.stringify({ v: 1, slots: [row] }));
  const itemBase = { '--slug': '20261206-invoices', '--title': 'Invoices', '--tier': 'M', '--depth': 'standard', '--shape': SHAPE_M, '--item': 'F-02' };
  const calls = [];
  const checkedRun = run(slot, ['check', '--shape', SHAPE_M, '--title', 'Invoices']);
  assert.strictEqual(checkedRun.code, 0, checkedRun.err);
  assert.strictEqual(line(checkedRun, 'program'), 'program     20261206-billing: this is the feature checkout of the roadmap item F-02 (slot 1). Start it with --item F-02; its tier is S or M.');
  assert.match(line(checkedRun, 'next'), / --item F-02$/);
  assert.strictEqual(line(run({ top: strayTop, root: repo.root }, ['check', '--shape', SHAPE_M, '--title', 'Invoices']), 'program'), null);
  assert.strictEqual(run(slot, armArgs([], itemBase)).err, 'The gate product is not approved. Run forgectl propose product. Then the user types the line that it prints.', 'the real program module finds the program');
  intake.deps.program = { checkStart: (ctx, id, sha, options) => { calls.push([options, ctx.feature, ctx.repo.top === fs.realpathSync(slotTop), id, sha]); return { ok: true, missing: [], msg: '' }; } };
  let result;
  try {
    assert.strictEqual(run({ top: strayTop, root: repo.root }, armArgs([], itemBase)).err, NO_PROGRAM);
    assert.strictEqual(run(slot, armArgs(['--item', 'F-03'], itemBase)).err, 'This checkout was made for the roadmap item F-02, not for F-03. Pass --item F-02, or start F-03 in its own checkout.');
    assert.strictEqual(run(slot, armArgs(['--branch', 'feature/other'], itemBase)).err, 'This checkout already has the branch of F-02 (feature/invoices): do not pass --branch.');
    fs.writeFileSync(slotsFile, JSON.stringify({ v: 1, slots: [Object.assign({}, row, { branch: 'feature/moved' })] }));
    assert.strictEqual(run(slot, armArgs([], itemBase)).err, 'This checkout was made for the branch feature/moved, but it is on feature/invoices. Switch back to feature/moved first.');
    fs.writeFileSync(slotsFile, JSON.stringify({ v: 1, slots: [Object.assign({}, row, { program: '20261206-gone' })] }));
    assert.strictEqual(run(slot, armArgs([], itemBase)).err, NO_PROGRAM);
    fs.writeFileSync(slotsFile, JSON.stringify({ v: 1, slots: [row] }));
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(registryOf(repo)['feature/invoices'], undefined, 'no refusal wrote a record');
    result = run(slot, armArgs([], itemBase));
  } finally {
    intake.deps.program = undefined;
  }
  assert.strictEqual(result.code, 0, result.err);
  assert.deepStrictEqual(calls, [[{ program: '20261206-billing' }, null, true, 'F-02', head]]);
  assert.strictEqual(line(result, 'program'), 'program     20261206-billing, roadmap item F-02');
  assert.strictEqual(line(result, 'checkout'), 'checkout    feature checkout, slot 1');
  assert.match(line(result, 'branch'), /^branch      feature\/invoices \(current; base develop /);
  const c = control(slot);
  assert.deepStrictEqual([c.feature, c.kind, c.program, c.branch, c.extra.roadmapItem, c.extra.stackedOn, c.docsPath], ['20261206-invoices', 'feature', '20261206-billing', 'feature/invoices', 'F-02', undefined, 'docs/20261206-invoices']);
  assert.strictEqual(c.home, fs.realpathSync(slotTop));
  assert.deepStrictEqual([registryOf(repo).develop.kind, registryOf(repo)['feature/invoices'].feature], ['program', '20261206-invoices']);
  assert.strictEqual(control(repo).kind, 'program', 'the program record of the main checkout stays');
});

test('arm --item on a branch with no record (branch model host): the only program of the repository is used', () => {
  const realProgram = require('../scripts/lib/program');
  const repo = repoWith();
  repo.git(['switch', '-q', '-c', 'program/billing']);
  assert.strictEqual(run(repo, ['arm', '--slug', '20261206-billing', '--title', 'Billing', '--tier', 'L', '--depth', 'standard', '--shape', SHAPE_L, '--stay', '--docs', 'specs']).code, 0);
  repo.git(['switch', '-q', 'develop']);
  const head = repo.git(['rev-parse', 'HEAD']);
  const itemBase = { '--slug': '20261206-invoices', '--title': 'Invoices', '--tier': 'M', '--depth': 'standard', '--shape': SHAPE_M, '--item': 'F-02' };
  assert.strictEqual(run(repo, armArgs([], itemBase)).err, 'The gate product is not approved. Run forgectl propose product. Then the user types the line that it prints.', 'the real program module finds the program by name');
  const calls = [];
  const stub = (names) => ({
    programNames: () => names,
    checkStart: (ctx, id, sha, options) => { calls.push([options, ctx.feature, id, sha]); return { ok: true, missing: [], msg: '' }; },
    programOf: (ctx, options) => realProgram.programOf(ctx, options),
    roadmapOf: (ctx, program) => { calls.push(['roadmap', program.name]); return { items: [{ id: 'F-02', slug: 'invoices' }] }; },
  });
  let result;
  try {
    intake.deps.program = stub([]);
    assert.strictEqual(run(repo, armArgs([], itemBase)).err, NO_PROGRAM);
    intake.deps.program = stub(['20261206-billing', '20261207-shop']);
    assert.strictEqual(run(repo, armArgs([], itemBase)).err, 'This repository has 2 programs (20261206-billing, 20261207-shop) and this branch belongs to none of them. Start the item on the branch of its program, or in a checkout that forgectl wt add made for it.');
    intake.deps.program = stub(['20261206-gone']);
    assert.strictEqual(run(repo, armArgs([], itemBase)).err, NO_PROGRAM);
    assert.strictEqual(calls.length, 0);
    intake.deps.program = stub(['20261206-billing']);
    assert.match(run(repo, armArgs(['--slug', '20261206-export'], itemBase)).err, /^The slug of the roadmap item F-02 must end with "invoices"/);
    calls.length = 0;
    result = run(repo, armArgs([], itemBase));
  } finally {
    intake.deps.program = undefined;
  }
  assert.strictEqual(result.code, 0, result.err);
  assert.deepStrictEqual(calls, [[{ program: '20261206-billing' }, null, 'F-02', head], ['roadmap', '20261206-billing']]);
  assert.strictEqual(line(result, 'program'), 'program     20261206-billing, roadmap item F-02');
  assert.strictEqual(line(result, 'checkout'), null);
  const c = control(repo);
  assert.deepStrictEqual([c.feature, c.kind, c.program, c.branch, c.extra.roadmapItem, c.extra.stackedOn, c.docsPath], ['20261206-invoices', 'feature', '20261206-billing', 'feature/invoices', 'F-02', undefined, 'specs/20261206-invoices']);
  assert.deepStrictEqual(c.base, { ref: 'develop', sha: head });
  assert.strictEqual(registryOf(repo)['program/billing'].kind, 'program', 'the program record stays');
});

test('a quick record on the branch: check names it, arm replaces it, a new branch leaves it', () => {
  const quick = require('../scripts/lib/quick');
  const repo = repoWith();
  repo.git(['switch', '-q', '-c', 'work']);
  const started = quick.start(ctxFor(repo, { command: 'quick', origin: 'cli' }), {});
  assert.strictEqual(registryOf(repo).work.kind, 'quick');
  const checkedRun = run(repo, ['check', '--shape', SHAPE_S, '--title', 'Invoice export', '--ticket', 'FIN-1234']);
  assert.strictEqual(checkedRun.code, 0, checkedRun.err);
  assert.strictEqual(line(checkedRun, 'quick'), `quick       the quick change ${started.feature} is on this branch. A feature that stays on this branch replaces it.`);
  const result = run(repo, armArgs());
  assert.strictEqual(result.code, 0, result.err);
  assert.strictEqual(line(result, 'quick'), `quick       the quick change ${started.feature} is closed: this feature replaces it on the branch`);
  assert.deepStrictEqual([registryOf(repo).work.feature, registryOf(repo).work.kind], [SLUG, 'feature']);
  assert.deepStrictEqual([control(repo).feature, control(repo).kind, control(repo).branch], [SLUG, 'feature', 'work']);
  assert.match(run(repo, armArgs(['--slug', 'fin-1234-other'])).err, /^Branch work already has the feature fin-1234-invoice-export/);

  const kept = repoWith();
  kept.git(['switch', '-q', '-c', 'work']);
  const before = quick.start(ctxFor(kept, { command: 'quick', origin: 'cli' }), {});
  fs.mkdirSync(path.join(kept.top, 'docs', SLUG), { recursive: true });
  assert.strictEqual(run(kept, armArgs()).code, 1, 'a refused arm');
  assert.deepStrictEqual([registryOf(kept).work.feature, registryOf(kept).work.kind], [before.feature, 'quick'], 'the quick record stays after a refused arm');

  const other = repoWith();
  assert.throws(() => quick.start(ctxFor(other, { command: 'quick', origin: 'cli' }), {}), (err) => err.code === 'EPROTECTED');
  other.git(['switch', '-q', '-c', 'quick/side']);
  const onSide = quick.start(ctxFor(other, { command: 'quick', origin: 'cli' }), {});
  other.git(['switch', '-q', 'develop']);
  const moved = run(other, armArgs());
  assert.strictEqual(moved.code, 0, moved.err);
  assert.strictEqual(line(moved, 'quick'), null);
  assert.deepStrictEqual([registryOf(other)['quick/side'].feature, registryOf(other)['feature/' + SLUG].feature], [onSide.feature, SLUG]);
});

// #endregion

// #region set, retier, confirm

test('set, retier and confirm need a feature (exit 3)', () => {
  const repo = repoWith();
  for (const argv of [['set', '--depth', 'deep'], ['retier', '--shape', SHAPE_M], ['confirm']]) {
    const result = run(repo, argv);
    assert.strictEqual(result.code, 3, argv.join(' '));
    assert.strictEqual(result.err, 'forgectl: no forge feature on branch "develop". The user starts one with /forge:start <idea>');
  }
});

test('set: sources, tracker, ticket and depth; the refusals', () => {
  const repo = repoWith();
  assert.strictEqual(run(repo, armArgs(['--tier', 'M'])).code, 0);
  const added = run(repo, ['set', '--source-add', 'pages', '--source-add', 'external:billing-db', '--source-remove', 'code', '--tracker', 'github']);
  assert.strictEqual(added.code, 0, added.err);
  assert.deepStrictEqual(added.lines, ['intake set: OK', 'tracker     github', 'sources     domain, ticket, pages, external:billing-db']);
  assert.deepStrictEqual(control(repo).extra.sources, ['domain', 'ticket', 'pages', 'external:billing-db']);
  assert.strictEqual(control(repo).extra.tracker, 'github');
  assert.deepStrictEqual(events(repo, 'feature.updated').pop().data, { extra: { sources: ['domain', 'ticket', 'pages', 'external:billing-db'], tracker: 'github' } });

  assert.deepStrictEqual([run(repo, ['set', '--source-remove', 'domain']).code, run(repo, ['set', '--source-remove', 'domain']).err], [1, 'The source "domain" is always required.']);
  assert.strictEqual(run(repo, ['set', '--source-add', 'external:Bad Name']).code, 2);
  assert.strictEqual(run(repo, ['set', '--source-add', 'wiki']).code, 2);
  assert.strictEqual(run(repo, ['set']).code, 2);

  const deep = run(repo, ['set', '--depth', 'deep']);
  assert.deepStrictEqual(deep.lines, ['intake set: OK', 'depth       deep']);
  assert.strictEqual(control(repo).depth, 'deep');
  assert.deepStrictEqual(events(repo, 'feature.raised').pop().data, { depth: 'deep', from: 'standard', reasons: ['the user asked for deep'] });
  assert.strictEqual(run(repo, ['set', '--depth', 'standard']).err, 'The depth is deep. This version of forge cannot lower it.');

  const ticket = run(repo, ['set', '--ticket', 'FIN-9']);
  assert.strictEqual(ticket.code, 0, ticket.err);
  assert.strictEqual(line(ticket, 'ticket'), 'ticket      FIN-9');
  assert.strictEqual(control(repo).extra.ticket, 'FIN-9');
  assert.strictEqual(control(repo).ticket, 'FIN-9', 'the fold copies extra.ticket to control.ticket');

  const kind = run(repo, ['set', '--product-kind', 'cli']);
  assert.deepStrictEqual(kind.lines, ['intake set: OK', 'product     cli']);
  assert.strictEqual(control(repo).extra.productKind, 'cli');
  assert.deepStrictEqual(events(repo, 'feature.updated').pop().data, { extra: { productKind: 'cli' } });
  assert.strictEqual(run(repo, ['set', '--product-kind', 'web']).code, 2);

  approveFixture(ctxFor(repo), 'spec', { 'docs/x/spec.md': 'sha256:00' });
  assert.strictEqual(run(repo, ['set', '--source-add', 'pages']).err, 'The spec is approved. Sources and depth change through /forge:change.');
});

test('set: tier S cannot go deep', () => {
  const repo = repoWith();
  assert.strictEqual(run(repo, armArgs()).code, 0);
  assert.strictEqual(run(repo, ['set', '--depth', 'deep']).err, 'Tier S has no depth "deep". Raise the tier first: forgectl intake retier --shape <shape>.');
});

test('retier: the rule runs again; the tier goes up, never down; the shape is stored', () => {
  const repo = repoWith();
  assert.strictEqual(run(repo, armArgs()).code, 0);
  const up = run(repo, ['retier', '--shape', SHAPE_M]);
  assert.strictEqual(up.code, 0, up.err);
  assert.deepStrictEqual(up.lines, [
    'intake retier: OK',
    'tier        M (was S)  <- 4 requirements (S: at most 3); 2 areas (S: 1); data change: additive',
    'gates       spec, design, plan, finish',
    'next        forgectl next',
  ]);
  assert.deepStrictEqual([control(repo).tier, control(repo).extra.tierBy, control(repo).extra.shape.req], ['M', 'rule', 4]);
  assert.deepStrictEqual(events(repo, 'feature.raised').pop().data,
    { tier: 'M', from: 'S', reasons: ['4 requirements (S: at most 3)', '2 areas (S: 1)', 'data change: additive'] });

  const down = run(repo, ['retier', '--shape', SHAPE_S]);
  assert.strictEqual(down.code, 0, down.err);
  assert.strictEqual(down.lines[1], 'tier        M stays: the rule now gives S, and this version of forge cannot lower a tier after arming');
  assert.deepStrictEqual([control(repo).tier, control(repo).extra.shape.req, events(repo, 'feature.raised').length], ['M', 2, 1]);

  assert.strictEqual(run(repo, ['retier', '--shape', SHAPE_M, '--tier', 'S']).err,
    'The rule gives tier M (4 requirements (S: at most 3); 2 areas (S: 1); data change: additive). A lower tier is not possible after arming.');
  assert.strictEqual(run(repo, ['retier', '--shape', SHAPE_M, '--tier', 'S', '--user-chose']).code, 2);
  const big = run(repo, ['retier', '--shape', SHAPE_L]);
  assert.strictEqual(big.code, 1);
  assert.match(big.err, /^The rule gives tier L \(3 features that can ship alone\)\. A feature cannot become a program\./);
  assert.strictEqual(control(repo).tier, 'M');
  assert.strictEqual(run(repo, ['retier']).code, 2);
  assert.strictEqual(run(repo, ['retier', '--shape', 'req=x']).code, 2);

  const deep = run(repo, ['retier', '--shape', 'features=1,req=4,areas=2,data=migrate,contract=break,component=no,ui=none']);
  assert.match(line(deep, 'depth'), /^depth       deep is recommended \(existing data is migrated; breaking contract change\)\. Ask the user, then run: forgectl intake set --depth deep$/);
});

test('retier: by the wish of the user the tier may go above the rule; after the spec approval it is refused', () => {
  const repo = repoWith();
  assert.strictEqual(run(repo, armArgs()).code, 0);
  const up = run(repo, ['retier', '--shape', SHAPE_S, '--tier', 'M']);
  assert.strictEqual(up.lines[1], 'tier        M (was S)  <- chosen by the user; the rule gives S');
  assert.deepStrictEqual([control(repo).tier, control(repo).extra.tierBy], ['M', 'user']);
  approveFixture(ctxFor(repo), 'spec', { 'docs/x/spec.md': 'sha256:00' });
  const after = run(repo, ['retier', '--shape', SHAPE_M]);
  assert.deepStrictEqual([after.code, after.err], [1, 'The tier is part of the approved spec. Type /forge:change tier M.']);
});

test('confirm: records the playback with the hash of the decisions; a red decisions lint refuses', () => {
  const w = makeWorld();
  cleanups.push(w.repo.cleanup);
  const ok = run(w.repo, ['confirm']);
  assert.strictEqual(ok.code, 0, ok.err);
  assert.deepStrictEqual(ok.lines.slice(0, 2), ['intake confirm: OK', 'playback    confirmed, tier M']);
  const event = store.events(ctxFor(w.repo), { type: 'playback.confirmed' }).pop();
  const text = w.repo.read(w.docPath('decisions'));
  assert.deepStrictEqual(event.data, { decisionsHash: require('../scripts/lib/hash').docHash(text), tier: 'M', shape: null });
  assert.ok(Number.isInteger(ctxFor(w.repo).feature.control.playback));

  const red = makeWorld();
  cleanups.push(red.repo.cleanup);
  red.edit('decisions', '- rollout: answered (D-008)', '- rollout:');
  const refused = run(red.repo, ['confirm']);
  assert.strictEqual(refused.code, 1);
  assert.match(refused.err, /^forgectl lint decisions is red: \d+ problems?\.$/);
  assert.strictEqual(store.events(ctxFor(red.repo), { type: 'playback.confirmed' }).length, 0);

  const none = repoWith();
  assert.strictEqual(run(none, armArgs(['--tier', 'M'])).code, 0);
  assert.strictEqual(run(none, ['confirm']).err, `docs/${SLUG}/decisions.md does not exist. Write the decisions first (forgectl guide discover).`);
  assert.strictEqual(run(none, ['confirm', '--now']).code, 2);
});

// #endregion

// #region CLI

test('cli: intake needs live hooks before a feature exists; check and arm run through forgectl', () => {
  const repo = repoWith();
  const dead = forgectl({ repo }, ['intake', 'check']);
  assert.strictEqual(dead.code, 3);
  assert.match(dead.err, /forge hooks are not running/);
  touchAlive(repo);
  const check = forgectl({ repo }, ['intake', 'check', '--ticket', 'FIN-1234', '--title', 'Invoice export', '--shape', SHAPE_S]);
  assert.strictEqual(check.code, 0, check.err);
  assert.match(check.lines[0], /^intake check: OK/);
  assert.ok(check.lines.length <= 40);
  touchAlive(repo);
  const bad = forgectl({ repo }, ['intake'].concat(armArgs(['--title', "O'Brien; rm"])));
  assert.strictEqual(bad.code, 2);
  touchAlive(repo);
  const arm = forgectl({ repo }, ['intake'].concat(armArgs(['--session', 'other-session-7'])));
  assert.strictEqual(arm.code, 0, arm.err);
  assert.strictEqual(arm.lines[0], 'intake arm: OK');
  assert.deepStrictEqual(control(repo).sessions, ['other-session-7']);
  touchAlive(repo);
  const help = forgectl({ repo }, ['help', 'intake']);
  assert.match(help.out, /^usage: forgectl intake check /);
  const example = /<shape>: (\S+) \(optional/.exec(help.out);
  assert.ok(example, 'the help shows the shape format');
  assert.strictEqual(tierLib.formatShape(tierLib.parseShape(example[1])), example[1], 'the shape example of the help parses');
});

// #endregion
