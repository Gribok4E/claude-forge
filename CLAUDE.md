# Rules for changes of forge itself

This file is for people, and for Claude, who change the plugin. Users of forge do not need it.

## Layout

- The repository is a marketplace with one plugin: `plugins/forge/`.
- `scripts/commands/<command>.js`: one module per `forgectl` command. `scripts/lib/<name>.js`: shared code.
- `scripts/hooks/<event>.js`: one handler per hook event. `scripts/doctor/<check>.js`: one file per doctor check.
- Programs that Node starts directly: `scripts/cli.js`, `scripts/typed.js`, `scripts/hook-entry.js`, `scripts/ui-server.js`, `scripts/wave-step.js`.
- `guides/`, `skills/`, `agents/`, `templates/`, `rules/`, `recipes/`: text and data that the scripts read.
- `workflows/<name>.js`: scripts for the Workflow tool. They are ES module text, not CommonJS. Never `require` one and never run `node --check` on one.
- `vendor/`: files of other projects, with their source and licence. The name and line-end rules do not apply there.
- `tests/<module>.test.js`: one test file per module. Fixtures: `tests/fixtures/<area>/`.
- Skill and agent files are written from `rules/catalogue.json`. After a change run `catalogue.renderAll(cat)` and write the files. Never edit them by hand.
- Every file has one owner area. Do not edit a file of another area in the same change.

## Code

- Node 22 or newer, CommonJS, built-in modules only. No npm dependency.
- Small plain functions. An error carries a `code`.
- Very few comments. One short doc comment on an exported function is enough.
- The model proposes, scripts decide. A gate is an exit code of `forgectl`, never a file that the model edits.
- Fail closed where forge is armed. Be silent and fast where it is not.
- Forge installs nothing, pushes nothing and never weakens a setting of the user. `tests/no-weaken.test.js` checks it.

## Every system

`tests/portability.test.js` checks these rules.

- Start a child with `proc.run`, `proc.runAsync` or `proc.startDetached`. No shell, no `execSync`. Only the files listed in the test load `child_process`.
- Build paths with `path.join`. Home is `os.homedir()`, temp is `os.tmpdir()`.
- Compare paths with `paths.same` or `paths.isInside`, never as raw text.
- Split file text with `/\r?\n/` and remove a BOM first. Write `\n` only.
- Read named environment variables only. Never print the environment or raw hook input.
- File names are lower case. A `require` path equals the name on disk byte for byte.
- Paths with spaces must work.

## Text

- Plain English for a reader who is not a native speaker. Short sentences. No filler.
- A skill has at most 40 lines. A guide has at most 150 lines. A command prints at most 40 lines.
- Guides name commands in the plain form `forgectl <args>`: no `cd`, no pipe, no redirect.
- No user name, e-mail, home path or machine name in any file.
- Committed documents carry facts only, never an order for Claude.

## Tests

- Run all: `node plugins/forge/tests/run.js`. Run some: `node plugins/forge/tests/run.js <part of a file name>`.
- Write the test first. Each test file passes alone.
- A test works in a temp folder (`tests/helpers/repo.js`, `tests/helpers/store.js`).
- A test never touches this repository, the real home folder or the network. Point `HOME` and `CLAUDE_CONFIG_DIR` to a temp folder.
- A test that needs `claude` or `docker` skips with a printed reason.
- Switches for a test run: `FORGE_DOCKER_TESTS=0` skips the tests that start real containers. `FORGE_TEST_CLAUDE=1` also runs the tests that start the `claude` CLI. `FORGE_STAGE_CHECK=1` fails when a file that the catalogue lists up to the stage of `plugin.json` is missing: use it at the end of a stage.
- `tests/walk.test.js` walks one feature through the real CLI and the real hooks. Add a step there when a new command or gate is built. Its last test lists the built steps that are not walked yet.
- Break the module on purpose and see the test fail before you trust it.
- CI (`.github/workflows/test.yml`) runs all tests in 4 jobs: macOS, Windows and Linux on Node 24, and Linux on Node 22, the floor of `engines`. Every job must be green. macOS and Windows run one Node only: GitHub often has no free macOS runner, and a Windows job takes about 35 minutes, so its limit is 60.
- CI sets `TEMP` and `TMP` to the runner temp folder. The default temp path on the Windows runner is a short 8.3 name (`RUNNER~1`), and git prints the long name, so path checks would fail.

## Sessions

- Normal sessions load only the installed release. The checkout is loaded only by script tests and by headless runs on fixture repositories.
- Do not change files under `~/.claude` from a session in this repository.

## Release

The user makes the release. Forge sessions never push and never make a tag on their own.

1. Work on a branch of the source checkout.
2. Raise `version` in `plugins/forge/.claude-plugin/plugin.json`. Add `### <version>` with the changes to the README. List each change of `hooks/` and `scripts/`.
3. Merge to `main`. Run `node tools/release.js`.
4. Push `main` and the tag yourself. Run `node tools/release.js --verify-install`.
5. Update your own install like every user: README, section "Update".

A test fails when plugin files changed since the last tag and `version` did not.
`engines` in `plugin.json` names the lowest Claude Code version. Raise it only after a probe run on the new version.
