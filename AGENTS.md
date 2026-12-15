## Paired checkout

The paired private checkout is the sibling `dotfiles-private`, or the `dotfiles-private` worktree you made for the same change.

## TypeScript and Effect 4

Before writing or editing Effect 4 TypeScript in `packages/platform`, `packages/core`, `packages/cli`, `packages/devtools`, or `scripts`, read `node_modules/effect/AGENTS.md`. Use `@dotfiles/platform/testing` (`makeTempDir`, `removeTempDir`, `withTempDir`, `NULL_DEVICE`, `isolatedGitEnv`) for portable test folders and cleanup instead of direct `fs.mkdtempSync`. Run `bun run verify` after changes.

## Agent skills

### Issue tracker

Issues live in the GitHub Issues of `MaxFabian25/dotfiles-private`, not this public repository's. Pass `--repo MaxFabian25/dotfiles-private` to every `gh issue` command; this public repository's Issues stay unused.

### Triage labels

None: the private tracker is a flat backlog, so agents apply no triage label to an issue. `/triage`, run by name, uses the five canonical roles in the paired private checkout.

### Domain docs

Single-context, shared with the private repository. Keep private material (hosts, accounts, credentials, private projects, course content) out of this repository; put those in the paired private checkout. Before changing a setup entry or file, check `GLOSSARY.md`, `docs/adr/`, and the paired private checkout's `skills/maintain-dotfiles/references/preservation.md` and `maintenance/` records (proceed silently if absent). Flag conflicts with existing ADRs.

## Coding standards and review

Before writing or changing code, tests, hooks or secret filters here, running a probe, or reviewing a change, read [`docs/agents/coding-standards.md`](docs/agents/coding-standards.md).
