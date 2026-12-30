# Check public pushes

The native Git `pre-push` hook runs `bun --no-env-file packages/cli/src/index.ts leaks --pre-push` with the private denylist before Git sends a push.
It checks every non-deletion ref in Git's push input, including branches other than `HEAD` and annotated tag
messages. A private string removed by a later commit still blocks the push. A ref held by another remote does
not exempt that history. The scanner reads the destination's advertised refs and excludes the published
history whose objects are available locally. If it cannot read those refs, it stops the push. This adds one
read of the destination to each push. A destination with no refs requires a scan of the whole reachable history.

The hook then runs `scripts/refresh.ts --check` on the pushed commits. A skill script bundle or a setup lock that no
longer matches its source also stops the push, and `bun run refresh` rebuilds and refreshes it. So does an owned skill
or package that can't be installed, such as one whose folder is missing, and its author has to repair that. This step
runs the code of the worktree that you push from, because a branch can change how the setup is written. It does so only
when the push sends exactly the commit checked out there, `scripts/` and `packages/` have no uncommitted edits, and
`node_modules` is there. Every other push, such as one that only deletes a ref, gets the canonical checkout's code. So
commit first, and push a branch that changes the setup's format from its own worktree, by itself.

## Install in a canonical checkout

Keep the public checkout at `dotfiles` and the private one at its sibling `dotfiles-private`.
Run `bun install --frozen-lockfile` in the public checkout to install its Bun dependencies.

First inspect the existing hook setting with `git config --show-origin --get-all core.hooksPath`.
Exit 1 with no output means that Git uses its default hooks directory. Inspect that directory with
`git rev-parse --git-path hooks`. Preserve active hooks before changing the setting. A new `core.hooksPath`
replaces the directory Git reads, so an existing hook needs to be retained in the selected directory.

When there are no other active hooks, run this in the canonical public checkout, using a POSIX shell or
Git Bash on native Windows:

```sh
git config --local core.hooksPath "$(pwd -P)/.githooks"
```

The absolute path keeps linked worktrees on the canonical hook. The hook finds that checkout through
Git's common directory, then runs `bun` against its `packages/cli/src/index.ts` and `node_modules`.
It reads the scanner from the canonical checkout and checks the refs being pushed from the current worktree.
It stops the push when the runtime or required private input is missing or unreadable. Deletion-only pushes
need no denylist because they publish no new objects. Uncommitted files are outside the push scan.

## Keep the other publication checks

The hook cannot read a pull request's future title or description. Scan that text separately before opening
or editing the pull request:

```sh
bun --no-env-file packages/cli/src/index.ts leaks --private ../dotfiles-private --message PR_TEXT_FILE
```

The scan also looks for the display names that only the private setup has. It passes the name of somebody else's project
when each package with that name is built from GitHub repositories of other people that anyone can read. It asks GitHub
about them without a sign-in, and only when it found a hit. Name whole checkouts with `--public` and `--private`,
because the scan refuses a folder inside one.

Keep GitHub push protection enabled. It catches supported credential patterns, while this hook uses the
private denylist. Like other local Git hooks, the pre-push check can be bypassed with `--no-verify`.

## Verify without publishing a private string

Run `bun --no-env-file test packages/core/tests/pre-push.test.ts` from the repository root. The tests
create local bare remotes and synthetic denylists. They verify rejected pushes and unchanged remote
refs, including a push from a linked worktree whose nearby private checkout is a decoy. No test
deliberately sends a private string to GitHub.
