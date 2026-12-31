## Paired checkout

The paired private checkout is the sibling `dotfiles-private`, or the `dotfiles-private` worktree you made for the same change.

## TypeScript and Effect 4

Before writing or editing Effect 4 TypeScript in `packages/` or `scripts/`, read `node_modules/effect/AGENTS.md`. Use `@dotfiles/platform/testing` (`makeTempDir`, `removeTempDir`, `withTempDir`, `NULL_DEVICE`, `isolatedGitEnv`) for portable test folders and cleanup instead of direct `fs.mkdtempSync`. Run `bun run verify` after changes.

## Agent skills

### Issue tracker

Issues about this repository live in its own GitHub Issues, `MaxFabian25/dotfiles`, which are public. File an issue in `MaxFabian25/dotfiles-private` when it concerns that repository, or when it can't be written without private details.

### Triage labels

Give each new issue one state label. Follow `docs/agents/triage-labels.md` in the paired private checkout.

### Where docs go

[`README.md`](README.md) says how to use and release the setup. [`packages/core/README.md`](packages/core/README.md) says how the engine changes a device, `docs/adr/` holds decisions, and each skill holds how to do its job. State a fact in one of them and link to it from the others. `bun run doctor` fails on a sentence of 14 words or more that stands in two files, and on a link or path into a folder that `temporaryPaths` in `.effect-docs.json` names.

### Domain docs

Single-context, shared with the private repository. Keep private material (hosts, accounts, credentials, private projects, course content) out of this repository; put those in the paired private checkout. Before changing a setup entry or file, check `GLOSSARY.md`, `docs/adr/`, and the paired private checkout's `skills/maintain-dotfiles/references/preservation.md` and `maintenance/` records (proceed silently if absent). Flag conflicts with existing ADRs.

## Coding standards and review

Before writing or changing code, tests, hooks or secret filters here, running a probe, or reviewing a change, read [`docs/agents/coding-standards.md`](docs/agents/coding-standards.md).

## Goal

[GOALS.md](GOALS.md) has the aim of this project. Where you have the command `agent ops goals`, read what it prints before you choose between two ways or propose new work.
