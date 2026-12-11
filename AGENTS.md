## Paired checkout

The paired private checkout is the sibling `dotfiles-private`, or the `dotfiles-private` worktree you made for the same change.

## TypeScript and Effect 4

Before writing or editing Effect 4 TypeScript in `packages/platform`, `packages/core`, `packages/cli`, `packages/devtools`, or `scripts`, read `node_modules/effect/AGENTS.md`. Run `bun run verify` after changes.

## Agent skills

### Issue tracker

Issues live in the GitHub Issues of `MaxFabian25/dotfiles-private`, not this public repository's. Pass `--repo MaxFabian25/dotfiles-private` to every `gh issue` command; this public repository's Issues stay unused.

### Triage labels

None: the private tracker is a flat backlog, so agents apply no triage label to an issue. `/triage`, run by name, uses the five canonical roles in the paired private checkout.

### Domain docs

Single-context, shared with the private repository. Keep private material (hosts, accounts, credentials, private projects, course content) out of this repository; put those in the paired private checkout. Before changing a setup entry or file, check `GLOSSARY.md`, `docs/adr/`, and the paired private checkout's `skills/maintain-dotfiles/references/preservation.md` and `maintenance/` records (proceed silently if absent). Flag conflicts with existing ADRs.

## Coding standards and review

- **Outside reads fail.** Every new or changed read outside the process (vault, network, subprocess, file another program writes) must handle failure and timeout, propagate the tool's own error text to the caller's log, and have a test covering the failure.
- **A fix has a test that fails without it.** A branch added for a reported fault, and its call site, must be covered by a test that fails when the branch is removed.
- **A filter that withholds secrets only adds checks.** Changes to secret/PII filters or credential-denying hooks must keep every existing check running on the same input and add a side-by-side test against the prior filter or fixture (random input plus known secret forms). Any narrowing requires explicit user approval named in the test (approved 2026-11-15: credential hook exempts one-use files saved by a host's private input card for cross-machine sign-in routes).
- **A probe isolates its subject.** Probes outside `tests/run.py` must use throwaway `HOME` and working folder, an allowlisted environment (no thread ID, pool key, real lock, or `agent-op` on `PATH`), a loopback-only network namespace (e.g. `bwrap --unshare-all`) for network-capable binaries, overrides for all documented config locations (system dirs, `APPDATA`, `LOCALAPPDATA`), and before/after checks on the real home. Exception (approved 2026-11-14): read-only probes measuring real-account-only behaviour may run on WSL or Omarchy (never Windows) if the report notes it ran against the real account.
- **A timing test waits on the event.** Use a fake clock or wait on the event itself (helper file or process exit), never fixed sleeps or wall-clock margins.
- **A test is portable.** Must pass on WSL, macOS runner, Windows, and the main checkout: compare resolved paths (macOS symlinked temp, Windows 8.3 `~1`; reproduce macOS on WSL via a symlinked `HOME/.cache/dotfiles-tests`), pin `sys.platform` for Linux-only behaviour, use single-quoted TOML strings for Windows paths (`\U` escapes), write fixtures with `newline='\n'` or bytes, wrap paths in `re.escape` in regexes, build paths with `pathlib`, skip executable-bit checks on Windows, and list tracked files with `git ls-files` instead of walking gitignored directories (`node_modules`, `.sync`).
- **A hook that steers agents denies.** Refuse the call rather than printing a warning, match narrowly so override flags stay rare, and pass only on unfakeable evidence (e.g. `git diff --stat`), never magic words. When the hook itself crashes, times out or is missing, it lets the call through; only the credential guard fails closed (owner's choice, 2026-12-11).
- **Review protocol.** Report findings with file, line, breaking input/state, impact, and whether they hold release ("No findings" if none). First review holds on wrong results in use, regressions, or violations above; from the second review on, missing tests, wording readings, or synthetic-only inputs go under "Listed, not holding" (security defences hold only on attacks named in the first brief). Closure checks use a fresh reviewer reading the prior review, author answers, and subsequent diff. Name review files without "report", "summary", "findings", or "analysis" (e.g. `review-1.md`). Manually inspect hook commands inside JSON/TOML and scripts under private `setup/snapshots/`.
