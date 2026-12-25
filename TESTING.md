---
test-case-list: "test-cases/<task>.yaml"
guarded-files:
  - "apps/box-storage/src/**/*.ts"
  - "apps/financy-forecast/src/**/*.ts"
  - "apps/mail-agent/src/**/*.ts"
  - "apps/sst/src/**/*.ts"
  - "packages/yt-notes-scripts/src/**/*.ts"
  - "!**/*.test.ts"
  - "!**/*.e2e.ts"
  - "!**/generated/**"
  - "!**/routeTree.gen.ts"
  - "!**/src/hooks/**"
---

# Testing in this monorepo

A change to a file under `guarded-files` starts with a list of test cases; the
skill `test-cases` says how (in the kims repository
`code/test-cases/skill/SKILL.md`). How to write a test here (`mock.module`,
`now()`, no `describe`) is in `AGENTS.md`, section "Bun Test spezifische
Erkenntnisse".

## The command

From the folder of the app or package, not from the root, with the report named
after the task. This is an app; it is the same for `packages/yt-notes-scripts`:

```sh
mkdir -p ../../tmp
cd apps/sst
bun test --reporter=junit --reporter-outfile=../../tmp/<task>.xml
```

- Bun does not create the folder of the report. Without it the tests pass and
  the report is missing.
- The list and `caselist.py` use paths from the root of the repository
  (`apps/sst/src/lib/title-truncation.ts`), the report uses paths from the
  package. A test outside `describe` is therefore called
  `src/lib/title-truncation.test.ts::<name>`, one inside it `<describe>::<name>`.
- Work in two packages needs two reports with different names. `caselist.py`
  takes `--report` more than once.
- The scripts `test` of `apps/sst` and `apps/mail-agent` only print that there
  are no tests. Both have some: use `bun test`, not `bun run test`. For the same
  reason `bun run ci` does not run them.
- `bun test` checks no types. Before the commit run `bun run ci` in the root.

## Kinds of test, cheapest first

1. **Call the function**, next to the code in `*.test.ts`. Rules, parsing, the
   text of a prompt, the arguments of a command. Most tests are of this kind.
2. **Call it with the outside replaced.** `mock.module` stands in for the
   database, Clerk, TanStack Start or the call of a language model. It has to
   come before the import of the code under test, otherwise the real module is
   loaded. Shows what our code hands over and what it does with the answer.
3. **Real files and a real `git`** in a scratch folder
   (`git-commit-helper.test.ts`, `enrich-pipeline.test.ts`). Needed when the
   promise is what lies on disk or in the history afterwards.
4. **A real program against a local server**
   (`caption-cached-download.integration.test.ts`). Is skipped when `yt-dlp` is
   not installed, and a skipped test settles no case.

A rule inside a `.tsx` file has no test here, there is no kind that renders a
component. Move the rule into a `.ts` file beside it and test it there, as
`apps/sst/src/lib/title-truncation.ts` does.

## Test data

- Everything is made up in the test. No real transcripts, mails or names.
- Never touch: the Obsidian vaults, the mailbox, the databases, and YouTube or a
  language model over the network.
- `*.e2e.ts` in `packages/yt-notes-scripts` (`bun run test:db`) writes to the
  database in `DATABASE_URL`, which can be the live one. `bun test` leaves these
  files out. Run them only when the person you work for says so.
- A scratch vault lies in a folder of its own, never directly in `tmpdir()`: the
  link check of the enrichment reads every file in the folder above the vault.
  `scratchVault()` in `enrich-pipeline.test.ts` builds one.

## What is not tested here

- Looks, layout and components (`*.tsx`) and hooks: try them in the browser.
- `apps/rest-server`, `apps/switch-test`, `packages/db`, `packages/tools` and
  `packages/video-service` have no tests and need no list.
- The result of a language model or a transcription. What we send and how we
  read the answer is tested.
