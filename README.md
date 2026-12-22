# Dotfiles

Reviewed configuration for Codex, Claude Code, and developer tools on macOS, native Windows, and
Linux, including WSL. Source review happens centrally. Each device reconciles a pinned release locally.

## Use one skill

Four of the agent skills here work on their own, in Claude Code, Codex and other agents that read `SKILL.md` files:

| Skill | What your agent can do with it | What it needs |
| --- | --- | --- |
| [`excel-com-wsl`](skills/excel-com-wsl/SKILL.md) | Open, recalculate and change a workbook in real desktop Excel, and read back the results and every formula error | WSL, desktop Excel on Windows, Bun |
| [`powerpoint-com-wsl`](skills/powerpoint-com-wsl/SKILL.md) | Measure a deck in real desktop PowerPoint, find words broken across lines, and export PowerPoint's own PDF | WSL, desktop PowerPoint on Windows, Bun |
| [`planted-error-checks`](skills/planted-error-checks/SKILL.md) | Test your tests: plant known mistakes in copies of the project and see which ones the tests catch | Bun, and tests written for `bun test`, for Vitest, for Python's unittest (with `unittest.main()` at the end), or as a script that prints `FAIL  name` |
| [`agent-tool-study`](skills/agent-tool-study/SKILL.md) | Compare agents or agent tools on one fixed job, with a method that keeps the comparison fair | Nothing else |

Install one into the project you are in:

```sh
bunx skills add MaxFabian25/dotfiles --skill planted-error-checks
```

Add `--global` to install it for every project. Each of these four folders has its own MIT licence, which covers that folder
alone. A skill that names a tool from this setup, such as `agent-job`, also says what to do without it.

## Contents

| Path | Purpose |
| --- | --- |
| `setup/` | Public source pins, selected skills, host choices, and reproducible build locks |
| `setup/profiles/` | Declarative host profiles (`public-default`, `headless-linux`, or custom) selecting capabilities and harnesses |
| `setup/codex-runtime.toml` | The pin for Codex's workspace runtime archive. Pulls on Linux and WSL install the pinned archive, and `codex-runtime review --write` updates the pin |
| `packages/prose/` | Owned Prose source and its release checks |
| `skills/` | Owned portable skills |
| `config/mise/config.toml` | Reviewed tool versions, the PATH entry that keeps the selected npm ahead of Node's own, and the default `BASH_ENV` for non-interactive agent bash shells, without credentials or local environment settings |
| `config/npm/npmrc.toml` | Reviewed top-level keys for each device's `~/.npmrc`. Other lines, such as registry credentials, stay local |
| `config/bun/bunfig.toml` | Reviewed keys for each device's global bun config: a one-day minimum release age in seconds, with the `@ui-sdk` packages exempt by name because bun 1.4.5 matches no scope pattern. Each device sets only these keys in `~/.bunfig.toml`, and off Windows in `~/.config/.bunfig.toml` too, which bun reads instead when `XDG_CONFIG_HOME` is set |
| `config/agent-browser/chrome.toml` | Google Chrome's install paths for each platform. Each device sets only `executablePath` in `~/.agent-browser/config.json` to an installed one, never Chrome for Testing, and a device without Google Chrome blocks its pull |
| `packages/cli/` | The Bun command-line tools for building, inspecting, reconciling, and delivering releases |
| `packages/devtools/` | Standalone tools for checking installed skills and testing skill drafts |
| `packages/*/tests/` | Tests alongside the packages they cover |

A separate private checkout contains private manifests, licensed source snapshots, user rules,
model routing, maintenance policy, and migration evidence. It is never a subtree of this repository.
Runtime caches, acceptance receipts, and backups stay on each device.

## Standalone quickstart (public-only)

You can use this repository without a private checkout. Choose one of two profiles:

- **`headless-linux`** is for a Linux server, VM or container. It writes settings for mise, npm and Bun,
  and has mise install every tool in `config/mise/config.toml`, about 7 GB in all. The tools include the Codex
  and OpenCode programs, but this profile gives no agent app any skills, plugins, rules, hooks or agents.
- **`public-default`** is for a desktop. It installs the same tools, adds plugins and skills to Claude Code and
  Codex, and points agent-browser at Google Chrome, about 8 GB in all. It needs all three apps and changes
  nothing until they are installed.

Run the steps in order, in one terminal. They are written for Debian and Ubuntu, and were tested on an empty
Debian 13 x86_64 container. Commands that start with `sudo` need an administrator. The others don't. If you are
root and the machine has no `sudo`, leave that word out.

On macOS, which was not tested, use `public-default`, get Git from `xcode-select --install`, install Google
Chrome from its website, and skip the `apt-get` commands and the Chrome download.

### 1. Install the requirements

Both profiles need Git, curl, unzip (for Bun's installer), `libatomic1` (for Node), Bun and mise. The Bun command
installs the version that `package.json` pins:

```sh
sudo apt-get update
sudo apt-get install -y ca-certificates curl git unzip libatomic1
git clone --branch tested https://github.com/MaxFabian25/dotfiles.git &&
  cd dotfiles &&
  git branch -m main &&
  git branch --set-upstream-to=origin/main
curl -fsSL https://bun.sh/install | bash -s "bun-v$(sed -n 's/.*"bun@\(.*\)".*/\1/p' package.json)"
curl -fsSL https://mise.run | sh
export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"
```

Only `public-default` also needs Google Chrome, Claude Code and Codex. For `headless-linux`, skip this block:

```sh
curl -fsSLo /tmp/google-chrome.deb "https://dl.google.com/linux/direct/google-chrome-stable_current_$(dpkg --print-architecture).deb"
sudo apt-get install -y /tmp/google-chrome.deb
curl -fsSL https://claude.ai/install.sh | bash
curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh
```

### 2. Save your profile

Run one of these two blocks. For `headless-linux`:

```sh
mkdir -p ~/.config/dotfiles
printf 'profile = "headless-linux"\n' > ~/.config/dotfiles/host.toml
```

For `public-default`:

```sh
mkdir -p ~/.config/dotfiles
printf 'profile = "public-default"\n' > ~/.config/dotfiles/host.toml
```

### 3. Preview and install

`--check` only lists the changes. On a new machine it exits 1, because there is something to install.

```sh
bun install --frozen-lockfile
bun packages/cli/src/index.ts sync --public-only --check
bun packages/cli/src/index.ts sync --public-only --apply
```

With `headless-linux`, the install ends with `In step. No differences.` and exit code 0.

With `public-default`, the first install exits 2, because Codex runs a plugin's hooks only after you trust them.
Run `codex`, sign in, and choose **Review hooks** when it says `Hooks need review` (or enter `/hooks`). Read the
command of each hook and trust the hooks. Until you do, later syncs and pulls stop here. Then install again, which
ends with exit code 0:

```sh
bun packages/cli/src/index.ts sync --public-only --apply
```

To use the tools in new terminals, activate mise. For zsh, use `activate zsh` and `~/.zshrc`:

```sh
echo 'eval "$($HOME/.local/bin/mise activate bash)"' >> ~/.bashrc
```

### 4. Update later

```sh
bun packages/cli/src/index.ts pull --public-only --update --apply
```

To run that pull every half hour, install a schedule. On Linux it needs systemd user services, which most
containers lack:

```sh
bun packages/cli/src/index.ts schedule --public-only --install
```

### Exit codes

`sync` and `pull` use the same codes:

| Code | Meaning |
| --- | --- |
| 0 | Everything is in step |
| 1 | Changes remain. This is normal for a `--check` before an install |
| 2 | Something needs you, such as a hook approval or a missing Codex or Claude Code, or an option is wrong |
| 3 | The command stopped, or couldn't read something it needs, such as Google Chrome's path. An `--apply` that is blocked before it changes anything also exits 3 |

Each row under `attention` in the output says what to do.

### Profiles and the private checkout

`--public-only` (or `DOTFILES_PUBLIC_ONLY=1`) stops the commands from looking for a private checkout at
`../dotfiles-private`. Profile selection follows `--profile <id>` > `DOTFILES_PROFILE` >
`~/.config/dotfiles/host.toml` > OS-inferred defaults. When no explicit profile is set, existing macOS, WSL, Linux, and Windows
setups keep their backward-compatible defaults.

## Inspect a device

Install Git, the Bun version pinned in `package.json`, and the native Codex and Claude Code CLIs.
Run from the root of this checkout. The command below uses a sibling private checkout. If you have
only the public checkout, omit `--private`.

```sh
bun install --frozen-lockfile
bun packages/cli/src/index.ts sync --public ./setup --private ../dotfiles-private/setup --check
```

The default is check-only, with the [exit codes](#exit-codes) listed above. When you edit a file the sync
installed and recorded, such as the rules or `~/.config/pstack/models.md`, an apply saves and verifies a copy. It prints
`Hand edit backed up before the release replaces it:` with the backup path and installs the release.
For edited plugin and loose skill folders recorded at the same path,
an apply checks for other blockers under the sync lock, then moves each edited folder to
`CODEX_HOME/sync-backups/dotfiles/<UTC stamp>/edited/`. If a move or installation fails, sync restores missing
folders and keeps backups where a replacement already exists. The log and pull receipt name both paths.
Unknown content, links, edits to shared settings and edits in a separate run folder stay in place. Hook approval
is a separate native application decision, not something this tool grants. An apply does take back Codex's
trust in the hooks of a plugin whose entry keeps them untrusted, and leaves the hooks' other settings.

An explicitly reviewed local plan can be applied with `--apply`. Backups and ownership receipts
are device-local. A successful repeated apply must leave content and receipt timestamps unchanged.
Inspect a reported blocker before retrying. Do not reset a checkout or delete a receipt to bypass it.

Personal Codex catalog exports carry explicit-only policy in their files. A changed policy gets a new
`+explicit.<digest>` version (or `.explicit.<digest>` after existing build metadata), under
`codex-exports/`; the upstream snapshot stays untouched. Fresh profile installs therefore receive the
same policy as the canonical cache. Harness adaptations remain a separate installation overlay.

A sync leaves previously loaded plugin folders intact. Aligned Claude plugins load the immutable build selected
by `~/.claude/marketplaces/codex-aligned/.claude-plugin/marketplace.json`. The build still contains the reviewed
adaptations, selected skills, agents, and invocation policies. Sync publishes that build, registers the directory
marketplace through Claude's native CLI, and applies the user-scope enable switch. Project and local overrides
stay native-owned. A disabled, kept-current plugin receives the new build without being enabled during delivery.

Aligned delivery requires neither an install cache nor an installation record. Sync reads the selected build's
manifest version, tree, exclusions, and invocation flags, even when native inventory omits the plugin or reports
an older installation. It accepts the loaded tree without running native install or update, copying a cache,
or changing `installed_plugins.json`. When migrating an earlier cache receipt, sync verifies the old evidence
and the loaded source, preserves the old receipt inside the new one, and leaves the historical files intact.
Local edits and concurrent source or catalog changes stop acceptance.

Ordinary copied installations retain their cache delivery. When a release or its installation overlay changes,
sync writes a new folder beside the old one and points the app there. On Codex the folder is named
`<version>+notes.<UTC time>.<first 12 hex digits of its content's digest>` (`.notes.` after existing build
metadata), with a time later than every earlier such folder, so it sorts above every folder of that version and
Codex loads it. For copied Claude installations the name has `-` for `+`, and sync changes only the `installPath` of the
plugin's user-scope entry in `~/.claude/plugins/installed_plugins.json`, keeping the upstream `version` and every
other entry. An isolated probe on 14 November 2026 showed `claude plugin update` putting an entry whose version is
not the upstream one back on the upstream folder. A session that started on the old folder reads it to the
end, except on Codex when the upstream version changes: the native `codex plugin add` that the sync runs first
removes the plugin's other version folders, as Codex 0.169.0-alpha.6 did in an isolated probe on 14 November
2026.

Codex also reinstalls a plugin of the personal catalog whenever the version that the catalog's source gives differs
from the name of the plugin's highest version folder. Each `plugin/list` request to a Codex app server compares the
two, and where they differ Codex copies the source into a folder named for its version and deletes the plugin's other
folders. On 17 November 2026 the Codex desktop app on Windows replaced four engine folders with their unadapted
releases that way, and Codex 0.171.0-alpha.12 did the same in an isolated probe. So for each plugin of the personal
catalog in a folder the engine named, sync stages a copy of that folder in which each plugin manifest Codex may read
gives the folder's name as its version. The copy goes under `~/.agents/plugins/sources/<plugin>/`, in a folder named by
the digest of its tree, and once the new folder is in place sync points the plugin's catalog entry at it. Codex then
finds nothing to refresh, and any reinstall copies the adapted build. While a pull installs a new upstream release
with `codex plugin add`, the entry names the release, because that command installs whatever the catalog names. The
receipt records the staged copy. A pull points an entry that names anything else at it, writes a new folder in place
of a copy Codex made of it, removes the plugin's other staged copies, and stops at an edited one as a local edit.
Codex 0.171.0-alpha.12 refreshes the plugins of every marketplace outside OpenAI's curated catalogs this way, git
marketplaces included, but sync points only the personal catalog at adapted builds. So a pull stops before it changes
anything when a Codex plugin from any other marketplace would get a folder of its own, and names the plugin and its
marketplace. Such a plugin installs through the personal catalog instead (`via = "personal"`). Claude Code's
copies are not affected.

Superseded builds under `~/.claude/marketplaces/codex-aligned/plugins` go once no session can read them.
An applied pull that ended well notes each folder that neither the catalog nor any
entry of the install record names, in `~/.local/state/dotfiles/builds-out-of-use.json`, and a later pull removes
the ones noted before the machine last started, since every running session started after that. The start is read
from `/proc/stat` on Linux and from system uptime on macOS and Windows. Historical folders
under `~/.claude/plugins/cache/codex-aligned` remain tracked in those notes, but sync does not delete them or their
scoped native records.

A rerun that finds the app loading a folder with the reviewed bytes writes no folder. A copied installation whose
name carries the digest of the bytes it holds counts as the sync's own unedited output, so a sync that stopped
before saving its receipt leaves a folder the next sync builds on, whatever release that sync brings. An edit
changes the digest, and the sync then stops rather than build on it. The sync stages the new folder outside the plugin's folder and
moves it into place with one rename, so an app sees all of it or none. When Windows refuses that rename, the
app keeps the folder it loads, which is the unadapted upstream release when the same sync installed a new one, the sync applies the rest of the release and exits 1, and the next pull tries again. Work folders that an earlier engine left beside a
plugin it replaced in place stay where they are, and the sync names them once.

Native publisher plugins keep their publisher versions and catalog ownership.

An account home is a separate Codex home that another app keeps, such as each account of the Orca desktop app,
with its own plugin cache. The private `devices/<device list>.toml`, `wsl.toml` on WSL, `linux.toml` on other Linux,
`macos.toml` or `windows.toml`, lists them as globs under the home folder,
`account_homes = [".local/share/orca/codex-accounts/*/home"]`, and a device whose file lists none has none. When Codex starts
in one, its `plugin/list` call installs a newer catalog version, which lacks the install overlay and harness
adaptation of the accepted `~/.codex` copy. So for each plugin a home has installed and enabled, and for each
kept-current plugin a home has installed, whatever that home's switch says, a sync
copies the accepted `~/.codex` copy into that home in place of an older version, the native copy, its own
earlier copy, or an earlier `~/.codex` copy, which a home that already matched holds without a copy receipt:
another version folder of the plugin in `~/.codex`, or the backup an earlier engine kept when it replaced the
`~/.codex` copy in place. The copy takes the name of the `~/.codex` folder when the catalog's
source gives that name as its version, and the release's version otherwise, so Codex in the home finds nothing to
refresh. It decides which homes need a copy after updating `~/.codex`, so a
release that changes the accepted copy reaches every home in the same sync. The copies it replaces move to
the sync backup. A copy with any other file blocks the sync as a local edit. A home whose marketplace
setting differs from `~/.codex` gets a note instead. A sync installs no plugin a home lacks, enables nothing, and leaves settings, credentials
and roles alone. A cache that is linked to `~/.codex`, as on Windows, is already up to date. A plugin
whose hooks are `trusted` blocks the sync until its hooks are approved in each home as well; a sync
never approves them.

Claude's root `.in_use` leases and `.orphaned_at` timestamp are native cache state, not plugin content,
and a sync leaves both unread, since Claude Code writes them while it runs. This distinction applies only to
installed Claude plugins. Other unknown entries and links still block reconciliation. A running Claude
session holds back no change, since the sync leaves the folder it runs from as it is. Source builds and staged replacements remain strict raw trees.

Python writes a `__pycache__` folder beside any module it imports. Comparisons of installed, accepted
and staged trees leave out these folders and the regular files in them, as the tree digests do, so a
skill whose script was imported is not a local edit. A link or special file inside one still blocks
reconciliation. Copies from a source leave the folders out, and a replacement leaves the installed ones
with the rest of the old tree. A changed `.pyc` file therefore goes unnoticed.

## Review source changes

The entry in `setup` describes the intended source, selection, policy, and host placement. Its lock
records verified build outputs. Change only reviewed entries, then preview and verify their locks.

```sh
bun packages/cli/src/index.ts lock --public ./setup --private ../dotfiles-private/setup \
  --output ../dotfiles-build-review --entry prose
bun packages/cli/src/index.ts lock --public ./setup --private ../dotfiles-private/setup \
  --output ../dotfiles-build-review --entry prose --write
bun packages/cli/src/index.ts build --public ./setup --private ../dotfiles-private/setup \
  --output ../dotfiles-build-review --package prose
```

For intentionally edited owned sources, add `--refresh-owned` when previewing and writing the lock.
Never use that flag to accept unexplained installed drift. The daily maintainer skill in the private
checkout owns source review, freezes, holds, discovery choices, and compatibility monitoring.
Device pulls do not select upstream updates or new defaults.

The `build` command builds only packages with a managed install. Add `--unmanaged` to also build each package that no
install manages and that Codex installs through the engine, with its engine and codex-aligned installs switched
on. A package that only a host marketplace installs stays out. The option prints each built version and digest,
so two runs, one before and one after a change to a builder, show whether the change altered what those
packages build.

## Deliver a paired release

A change lands as a GitHub pull request, in this repository, in the private one, or in both. Work in a
worktree of `origin/main`, never in the checkout a device pulls into, because a pull needs that one clean.
Install the [native pre-push check](.githooks/README.md) in the canonical checkout to check outgoing refs
against the private denylist. Before opening or editing a pull request, separately run
`bun --no-env-file packages/cli/src/index.ts leaks --private ../dotfiles-private --message PR_TEXT_FILE`
over its title and description.
Keep GitHub push protection enabled. Open the pull request with
`gh pr create`, and merge it with `gh pr merge --squash` once its required checks pass, the public half
first when a change has both. CI runs the suite on Linux, macOS and Windows here, and on a
self-hosted runner in the private repository.

When a setup entry changes, refresh its `setup/lock.toml` entry before committing. Replace `NAME` with
the entry name and `OUT` with a scratch folder. Add `--refresh-owned` when an owned skill or package's
files changed. The candidate check reports whether this device's pull would stop on the change.

```sh
bun packages/cli/src/index.ts lock --public setup --private ../dotfiles-private/setup \
  --output OUT --entry NAME --write
bun packages/cli/src/index.ts sync --candidate --public setup --private ../dotfiles-private/setup
```

A device installs the newest commit on `main` whose full test run passed there. In each repository CI moves the
`tested` branch to that commit, only ever forward. With `--update`, a pull fetches `main` and `tested` together,
even in a single-branch clone. It fetches the private repository first and the public one second.
It fast-forwards each clean trailing checkout's `main` to `origin/tested` and says how many newer commits
on `main` are waiting for tests. If a clean checkout is already ahead of `origin/tested` along `origin/main`
(for example after an IDE auto-pull), the pull leaves that checkout on `main` and reads `origin/tested`
from `.git`. A dirty checkout, another branch, a local unpushed commit or a missing `tested` branch still
stops the update.

`pull` uses the private checkout you name with `--private`. If you omit that flag, it looks for the
setup directory named by `AGENT_SETUP_PRIVATE`, then for a sibling `dotfiles-private/setup`.
`--public-only` skips both. Once a pull has verified the commits, it checks out temporary copies of
those `origin/tested` revisions for the preview or installation. If you edit a file or run `git pull` in the meantime, the installer
keeps reading the files named by the receipt. Each copy uses the original checkout's `node_modules`
directory so that installed dependencies remain available after the pull removes the copies. The hosts
still find their plugin builds in the original public checkout.

`pull --apply` requires each checkout to be clean, on `main`, and either at `origin/tested` or cleanly ahead of it on `origin/main`.
When installing both repositories, a pull checks the private release on the server before and after it reads
the public release. The private commit must be the same both times. This also applies without `--update`,
when the pull checks the two releases online but leaves the checkouts in place. If the releases have changed,
run `pull --update --apply` to get the pair together.

Private CI tests with the public `tested` branch. So a pull never installs a private commit without the public
commit it needs, though it can install a public commit before the private commit that goes with it. A public change
that removes something waits until the private `tested` branch no longer uses it.

If a private lock does not match the new public commit yet, `pull --update` keeps the pair that the device already has,
moves neither checkout and says which entries wait. It does so only when both checkouts are at the pair that was last
installed in full, so a device never goes back to an older one. The new public commit's own `lock --check --json` decides that. The
wait ends when the private half reaches `tested`. A device that has missed a public commit for more than a day goes on
instead, so that the sync stops and names a forgotten private half. It also goes on when the check itself fails.
[A model](packages/core/tests/tested-release.test.ts) walks the orders of a few merges, test runs and pulls.

If the tests fail, fix the failure or rerun the job. If the branch is missing in a new repository, find the
latest successful full run on `main` and use its exact commit in place of `COMMIT` to create the branch:

```sh
git fetch origin && git push origin COMMIT:refs/heads/tested
```

A pull trusts what GitHub holds on `main`, a merged pull request included, and checks no signature.
Whoever can write to either repository on GitHub can therefore change what every device installs. The
user chose this on 15 November 2026, over an SSH signature pinned on each device, so that changes can
land through GitHub's merge button.

```sh
bun packages/cli/src/index.ts pull --root . --private ../dotfiles-private --update --apply
```

On Linux and macOS, a pull that sync did not block also copies each file under the private checkout's
`config/agent-env/home/` to the same path under the home folder, with the source's executable bit.
It saves each copy it replaces under `~/.local/state/dotfiles/home-file-backups/`, and
`~/.local/state/dotfiles/home-files.json` records what a pull last delivered at each path. A copy that was edited
on the device after a delivery is backed up first: the pull writes the edit to a new file in that run's backup
folder, reads it back, prints `Home file edited by hand, backed up:` with the path and the backup, and then
installs the release. A path the record does not name, as on a first pull, is taken over only where its file
already matches; other content there stays, and the pull prints `Home file left as it is`, applies the rest,
records the pair and exits 1. A pull removes no file that a release dropped from that folder. Without `--apply`
it prints `Home file to deliver` for each file and exits 1.

After the home files, a Linux or macOS pull points the `cua-driver` MCP server of Claude Code (`~/.claude.json`) and Codex
(`~/.codex/config.toml`) at `~/.local/bin/cua-driver-defaults` when the private `config/cua-driver/mcp.toml` says
`wrapper = true` and that wrapper is there, and back at the driver otherwise. Each host registers the
server by hand, so the pull writes only its command and `CUA_DRIVER_BIN`, and only from the driver run with `mcp` to
the wrapper with that driver in `CUA_DRIVER_BIN`, and back. It writes `~/.claude.json` under Claude Code's own lock
folder, `~/.claude.json.lock`, and saves each file under `~/.local/state/dotfiles/mcp-server-backups/` before its first
change. A server in another shape, or a file a Claude process holds locked, stays as it is: the pull prints
`MCP server left as it is` and exits 1. Without `--apply` it prints `MCP server to point` and exits 1. A pull writes
the whole `cua-driver` entry of OpenCode and Antigravity. On Linux and macOS it runs that wrapper once it is there, and
on Windows the driver itself with `--legacy-mcp`, which makes newer drivers list their separate tools.

A private test file runs by itself, as `python -I -B FILE`, so it needs its own `sys.path` line for a module
beside it, and `unittest.main()` at its end.

After a pull that changed skills or packages, run `bun packages/devtools/src/skill-listing.ts` to check
that Claude Code lists skills with their descriptions. For a skill description change, measure how often
Claude Code and Codex load the installed skills for a set of prompts. Measure the draft first, then
release and run the same prompts again after the pull.

```sh
bun packages/devtools/src/skill-triggers.ts QUERIES.json OUT.json
bun packages/devtools/src/codex-triggers.ts QUERIES.json OUT.json
```

On Linux, `bun packages/devtools/src/skill-draft.ts DRAFT_SKILL.md -- COMMAND` runs either tool with
the draft in place of the installed copy and leaves the installed files unchanged. Add `--new` before
`--` to test a skill that is not installed yet.

Preview a half-hourly local pull schedule:

```sh
bun packages/cli/src/index.ts schedule --root . --private ../dotfiles-private
```

Add `--install` to enable it after the pair and the device check pass.
macOS uses a LaunchAgent, Windows a per-user Scheduled Task, and Linux
a systemd user timer. WSL requires an available systemd user session. Keep the previous maintenance
owner active until the corresponding device handoff is verified, then retire its overlapping writes.

Daily source review and local delivery are separate jobs. Creating these files does not install either
schedule or authorise publishing private content.

## Dependency updates

[Dependabot](.github/dependabot.yml) checks GitHub Actions and the root Bun workspace dependencies
weekly. Version-update PRs wait until a release is one day old. Dependabot
security updates use a separate repository setting and bypass that wait and the weekly schedule.
The normal PR checks and merge controls apply. Dependabot does not update setup source pins or mise tool pins.

## Pin Codex's workspace runtime on Linux

On macOS and Windows, the Codex app downloads OpenAI's workspace runtime and registers the
`openai-primary-runtime` plugin catalog inside it. On Linux and WSL, a pull does both from
`setup/codex-runtime.toml`. The pull unpacks exactly the pinned archive at
`~/.cache/codex-runtimes/codex-primary-runtime`, the only path Codex accepts that catalog from, and
registers the catalog. When the pin moves, the same pull replaces the runtime and adds its plugins again,
because Codex keeps an installed plugin at its old version.

`~/.local/state/dotfiles/codex-runtime.json` records each file the pull unpacked, with its size, inode, and
modification and change times, so a later pull re-reads only the files where one of those moved. Any write moves
the change time, even one that puts the modification time back. A runtime folder that this device did
not install, or one edited since, stops the pull until you move it aside. A folder identical to the pin is the
exception, and the pull records it as its own. The `__pycache__` folders that Python writes inside the runtime
are not compared.

```sh
bun packages/cli/src/index.ts codex-runtime review    # compare the pin with OpenAI's LATEST.json
bun packages/cli/src/index.ts codex-runtime verify    # re-hash this device's runtime against the pin
```

`review` exits 1 when OpenAI has published a different archive. To pin it, run `review --write` with `--public`
and `--private` set to a release worktree's `setup` folders. It downloads and unpacks the archive, checks that
every plugin carries the runtime's version, and rewrites the pin. It runs only on Linux, such as WSL, because the
archive holds paths that differ only in case. It writes only into a linked worktree, because an uncommitted change
in a main checkout would stop every pull. Without `--write`, `review` runs on any platform.

## Verify changes

On the first run for a pull request, CI checks the whole tree for type, lint, formatting and setup errors.
It uses the merge commit to select affected tests and their dependants. For example, a change to the Prose
plugin also runs the tests that install it. A missing comparison or an unfamiliar path runs every suite.

CI runs every suite on reruns, pushes to `main` and manual runs. Only a passing push or manual run on `main` can
advance `tested`, the branch that devices install.

Run type checking, linting, formatting checks, Effect Doctor, tests, and planted-fault checks:

```sh
bun run verify
```

To run only the Bun test suite:

```sh
bun run test
```

Use `packages/cli/src/index.ts` for setup commands and the standalone scripts shown above for skill
checks. The `setup/` trees remain the source of configuration; lower-level modules implement it.

## Source rights

Owned sources and third-party inputs retain their existing notices and licences. A source pin or
private snapshot does not grant redistribution rights. Licensed course content belongs only in the
private companion and its authorised local installations.
