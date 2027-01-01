# Dotfiles

Reviewed configuration for Codex, Claude Code, and developer tools on macOS, native Windows, and
Linux, including WSL. Source review happens centrally. Each device reconciles a pinned release locally.

## Use one skill

Four of the agent skills here work on their own, in Claude Code, Codex and other agents that read `SKILL.md` files:

| Skill | What your agent can do with it | What it needs |
| --- | --- | --- |
| [`excel-com-wsl`](skills/excel-com-wsl/SKILL.md) | Open, recalculate and change a workbook in real desktop Excel, and read back the results and every formula error | WSL, desktop Excel on Windows, Bun |
| [`powerpoint-com-wsl`](skills/powerpoint-com-wsl/SKILL.md) | Measure a deck in real desktop PowerPoint, find words broken across lines, and export PowerPoint's own PDF | WSL, desktop PowerPoint on Windows, Bun |
| [`planted-error-checks`](skills/planted-error-checks/SKILL.md) | Test your tests: plant known mistakes in copies of the project and see which ones the tests catch | Bun, `bwrap` on Linux, and tests written for `bun test`, for Vitest, for Python's unittest (with `unittest.main()` at the end), as a script that prints `FAIL  name`, or in Blood, with `blood` on `PATH` |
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
| `setup/` | Public source pins, selected skills, host choices, and build locks of other people's sources |
| `setup/profiles/` | Declarative host profiles (`public-default`, `headless-linux`, or custom) selecting capabilities and harnesses |
| `setup/codex-runtime.toml` | The pins for [Codex's workspace runtime](#pin-codexs-workspace-runtime) |
| `setup/retired.toml` | Optional, in the public or the private setup: per app, the plugins (`NAME@MARKETPLACE`) and marketplaces that every sync uninstalls. A sync leaves any other plugin that the setup does not name as it is |
| [`packages/prose/`](packages/prose/README.md) | The Prose plugin (`prose`, `charts`, `decks`) and its release checks |
| [`packages/visual/`](packages/visual/README.md) | The Visual plugin (`show-me`, `visual-pr`) and its tests |
| `skills/` | Owned portable skills |
| `packages/skills/` | The TypeScript source and tests of the skills' scripts. `bun run refresh` builds the `.mjs` files in `skills/` from it |
| `config/mise/config.toml` | Reviewed tool versions, except `agent-browser`, which follows the newest release, and the default `BASH_ENV` for non-interactive agent bash shells, without credentials or local environment settings |
| `config/npm/npmrc.toml` | Reviewed top-level keys for each device's `~/.npmrc`. Other lines, such as registry credentials, stay local |
| `config/bun/bunfig.toml` | Reviewed keys for each device's global bun config: a one-day minimum release age in seconds, with the `@ui-sdk` packages exempt by name. Each device sets only these keys in `~/.bunfig.toml`, and off Windows in `~/.config/.bunfig.toml` too, which bun reads instead when `XDG_CONFIG_HOME` is set |
| `config/agent-browser/chrome.toml` | Google Chrome's install paths and, on macOS and Linux, the launcher of Ardia, from which each device sets `executablePath`, and no other key, in `~/.agent-browser/config.json`. A device keeps the one that it names, and one without any of them blocks its pull |
| [`packages/core/`](packages/core/README.md) | The engine that builds, compares and applies a release, and how it changes a device |
| `packages/cli/` | The Bun command-line tools for building, inspecting, reconciling, and delivering releases |
| `packages/devtools/` | Standalone tools for checking installed skills and testing skill drafts |
| `packages/*/tests/` | Tests alongside the packages they cover |

A separate private checkout contains private manifests, licensed source snapshots, user rules,
model routing, maintenance policy, and migration evidence. It is never a subtree of this repository.
Runtime caches, acceptance receipts, and backups stay on each device.

## Standalone quickstart (public-only)

You can use this repository without a private checkout. Choose one of two profiles:

- **`headless-linux`** is for a Linux server, VM or container. It writes settings for mise, npm and Bun,
  and has mise install every tool in `config/mise/config.toml`, about 5.5 GB in all. The tools include the Codex
  and OpenCode programs, but this profile gives no agent app any skills, plugins, rules, hooks or agents.
- **`public-default`** is for a desktop. It installs the same tools, adds plugins and skills to Claude Code and
  Codex, and points agent-browser at Google Chrome, about 6.5 GB in all. It needs all three apps and changes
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
  git branch -m main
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

To get each release within minutes, install a schedule. Most containers can't run one.
[Schedule local pulls](#schedule-local-pulls) says what each platform needs:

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

The `exit` field that `sync --json` and `drift --json` print holds the same code. `drift` also counts what no entry
names and what wasn't checked, so its code can be higher than that of `sync --check`.

Two commands end with another code than this one. `sync --candidate` ends with 0 when only changes remain, because it asks
whether a release can be installed. With `--ending FILE`, a sync ends with 0 once it has written the file, and the file's
`status` holds the code from the table.

Each row under `attention` in the output says what to do. `not checked` counts what
depends on the account that Codex is signed in to, and doesn't change the code:

- **Online plugins that Codex couldn't look up,** for example because ChatGPT rejected its sign-in. A sync leaves their
  settings as they are and does the rest.
- **Models that the account doesn't offer.** A sync installs the models file anyway. Only a `--candidate` whose models
  file differs from the installed one stops, so that a misspelled model isn't released.
- **A workspace policy that Codex can't load.** A Codex signed in to a Business, Enterprise or Edu account first loads its
  workspace's policy. While it can't, for example after a rejected sign-in, it refuses to read its configuration and to
  list or add plugins. A sync then installs everything else. It leaves Codex's plugins, their agents, their marketplaces,
  the switches of their skills and the pinned Codex runtime as they are. A pull that approves Codex's own hooks leaves a
  changed hook unapproved, so Codex doesn't run it until a pull after the next sign-in approves it. A broken
  `config.toml` still stops a sync, and a pull still fails over a fault in any other hooks. A fault in the hooks of a
  Codex home without its policy shows only in the first pull after the sign-in.

### Profiles and the private checkout

`--public-only` (or `DOTFILES_PUBLIC_ONLY=1`) stops the commands from looking for a private checkout at
`../dotfiles-private` or `../private`. Profile selection follows `--profile <id>` > `DOTFILES_PROFILE` >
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
An edited folder in Claude Code's plugin cache gets the same copy, under
`CODEX_HOME/sync-backups/dotfiles/<UTC stamp>/copied/`, but not when the setup only turns the plugin on and
names no source to install it from. [The engine's page](packages/core/README.md#copied-installations) says what happens to
the folder, and which edits still get no copy or stop a sync.
For edited Codex plugin folders and loose skill folders recorded at the same path,
an apply checks for other blockers under the sync lock, then moves each edited folder to
`CODEX_HOME/sync-backups/dotfiles/<UTC stamp>/edited/`. If a move or installation fails, sync restores missing
folders and keeps backups where a replacement already exists. The log and pull receipt name both paths.
The apps delete the installed copies of a plugin that they uninstall, and the clone of a marketplace that they remove.
So before an apply uninstalls anything that `setup/retired.toml` names, it copies those folders, edited or not, to
`CODEX_HOME/sync-backups/dotfiles/retired/` and reads each copy back. That goes for the installed copies of a retired
plugin, in Codex as in Claude Code, for its builds of `codex-aligned`, and for the clone of a retired marketplace. For
Claude Code it also covers `NAME.bak` and `NAME.json` beside the clone, and the installed copies of all the marketplace's
plugins. The apply prints `Retired and backed up before it is deleted:` with both paths. If a copy fails, it stops before
the first uninstall. The name of a copy ends in a digest of its contents, so a repeated apply uses the copy that is
there. Where a link stands in place of one of these folders, the apply copies nothing, because the apps delete only the
link.
Other unknown content, links, edits to shared settings and edits in a separate run folder stay in place.

Codex runs a plugin's hooks only while it trusts them, and drops that trust when any file of the plugin changes. A sync
gives no plugin its first trust. It takes the trust back from a plugin whose entry keeps its hooks untrusted, and leaves
the hooks' other settings. `sync --apply --renew-hooks` also renews the trust that an update of the plugin ended, but
only when the installed plugin is exactly what the release holds and Codex trusted all its hooks before. It reads the
plugin again after Codex has named the content to trust, so an edit made meanwhile gets no trust. Neither does a plugin
with a `__pycache__` folder, which a comparison leaves out. A trust that you take away meanwhile stays away. Hooks that
still wait for trust then hold back nothing else of the release, and the sync exits 2. A pull with a private checkout
passes `--renew-hooks`, because [pulls trust what is on `main`](docs/adr/0001-pulls-trust-main-on-github.md). A pull
without one doesn't, so there you trust changed hooks in Codex yourself.

An explicitly reviewed local plan can be applied with `--apply`. Backups and ownership receipts
are device-local. A successful repeated apply must leave content and receipt timestamps unchanged.
Inspect a reported blocker before retrying. Do not reset a checkout or delete a receipt to bypass it.

Personal Codex catalog exports carry explicit-only policy in their files. A changed policy gets a new
`+explicit.<digest>` version (or `.explicit.<digest>` after existing build metadata), under
`codex-exports/`; the upstream snapshot stays untouched. Fresh profile installs therefore receive the
same policy as the canonical cache. Harness adaptations remain a separate installation overlay.

A sync writes each new plugin build into a folder of its own and points the app there.
[Copied installations](packages/core/README.md#copied-installations) says when a running session loses the folder it
started on. When Windows refuses to move the new folder into place, the sync applies the rest of the release and exits 1,
and the next pull tries again. [Inspect a device](#inspect-a-device) says what a sync does with an edited plugin
copy. Python's `__pycache__` folders and Claude's own lease files don't count as edits.

A sync stops when Git can't fetch a plugin's source, such as a repository that the machine has no access to. When a machine
doesn't need a package, list it in the host profile under `skip_packages`, and no sync there fetches it. Home files that
the machine's own programs hold go under `skip_home_files`, each with its path below the home folder.

An account home is a separate Codex home that another app keeps. When the device file or the host profile lists one
under `account_homes`, a sync updates plugins already installed there, and [Account homes](packages/core/README.md#account-homes)
says which. It installs no plugin that the home lacks, and enables and approves nothing in it.

[How the engine changes a device](packages/core/README.md) has the folder names, the catalog entries and what counts as
an edit.

## Review source changes

The entry in `setup` describes the intended source, selection, policy, and host placement. For an entry from somebody
else's source, `setup/lock.toml` records the verified build outputs. Change only reviewed entries, then
[refresh their locks](#deliver-a-paired-release). For the skills and packages that these repositories own, the engine
[works those digests out from the files](docs/adr/0003-own-entries-store-no-checksum.md), so nothing is stored.
The daily maintainer skill in the private checkout owns source review, freezes, holds, discovery choices, and
compatibility monitoring. Device pulls do not select upstream updates or new defaults.

To see what one package builds:

```sh
bun packages/cli/src/index.ts build --public ./setup --private ../dotfiles-private/setup \
  --output ../dotfiles-build-review --package prose
```

The `build` command builds only packages with a managed install. Add `--unmanaged` to also build each package that no
install manages and that Codex installs through the engine, with its engine and codex-aligned installs switched
on. A package that only a host marketplace installs stays out. The option prints each built version and digest,
so two runs, one before and one after a change to a builder, show whether the change altered what those
packages build.

### Follow a source in a feed

A file in `setup/feeds/` follows a source and holds what was last looked at. `feeds scan` compares the two, and
`feeds mark-reviewed` writes down what you looked at. Most feeds follow a Git repository by its commits. One with
`source = "skills-index"` follows a site that publishes a JSON list of its skills with a SHA-256 for each file:

```toml
source = "skills-index"
repository = "https://example.org/.well-known/skills.json"

[[subscriptions]]
id = "all"
path = "."
mode = "discovery"

[subscriptions.reviewed_files]
"my-skill/SKILL.md" = "<SHA-256>"
```

- **What the list must hold.** Each entry under `skills` has a `slug`, a `url` and a `sha256` for its `SKILL.md`, and
  under `files` a `name`, a `url` and a `sha256` for each further file. An outage, a redirect, an empty list or one bad
  entry makes the whole source fail, and the scan then reports no change.
- **What counts as news.** A file that changed, came or went, if `path` and `exclude` cover it. A new skill therefore
  shows only in a subscription whose `path` covers it, such as `"."`, whatever `discover_skills` says. A person decides
  on all of it, because a checksum doesn't show what changed.
- **Start a new feed** with an empty `[subscriptions.reviewed_files]` table. The first scan then lists every file as
  added, and marking it fills the table.
- **Where a file stood that is gone.** The report takes `/skills/SLUG/FILE` on the same site as its address.
  `mark-reviewed` writes each address that differs from this into `[subscriptions.reviewed_urls]`.
- **Mark it from the scan that you looked at.** The command asks the site nothing and takes the checksums from
  `feed-checksums.json` in that folder:

  ```sh
  bun packages/cli/src/index.ts feeds scan --feed FEED --out DIR
  bun packages/cli/src/index.ts feeds mark-reviewed --feed FEED --subscription ID --scan DIR
  ```

  It also writes `reviewed_at`, the time of that scan, and refuses an older scan later on. It refuses a folder whose
  files come from several scans, such as two that ran into it at the same time.

## Deliver a paired release

A change lands as a GitHub pull request, in this repository, in the private one, or in both. Work in a
worktree of `origin/main`, never in the checkout a device pulls into, because a pull needs that one clean.
Install the [native pre-push check](.githooks/README.md) in the canonical checkout. Before you open or edit a pull
request, [scan its title and description](.githooks/README.md#keep-the-other-publication-checks) too. Open the pull request with
`gh pr create`, and merge it with `gh pr merge --squash` once its required checks pass, the public half
first when a change has both. CI runs the suite on Linux, macOS and Windows here, and on a
self-hosted runner in the private repository.

When a setup entry or a skill's script changes, run `bun run refresh` before committing. It rebuilds the stale script
bundles and refreshes the stale locks of both repositories, and its first line names the ones that it covers.
`bun run refresh -- --check` only reports them, and the pre-push check stops on
those of this repository. An edit to an owned skill or package needs neither.

To refresh the lock of one entry yourself, leave out `--write` first to preview the change. Replace `NAME` with the entry
name, `OUT` with an empty folder outside the repository, and `../dotfiles-private` with your private checkout when it is
not the sibling folder. The candidate check reports whether this device's pull would stop on the change. It builds each
plugin, agent role and app folder that the device hasn't installed in this form yet, in a temporary folder, and compares
it with the lock. It can't see what only an installation meets, such as a program that Codex or Claude Code
refuses to install, or a version folder beside an installed plugin that no pull wrote. The
[install rehearsal](#rehearse-an-installation) sees those that a computer without changes of its own can meet.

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
(for example after `git pull origin main`), the pull leaves that checkout on `main` and reads `origin/tested`
from `.git`. A dirty checkout, another branch, a local unpushed commit or a missing `tested` branch still
stops the update.

With `--update`, a pull also makes `main` in both checkouts track a branch that origin doesn't have. A plain
`git pull` there then stops with an error and moves nothing, also during a rollback. To read code that isn't
installed yet, run `git fetch`, then `git show origin/main:PATH`.

The private repository can also have a branch named `live`, and a pull then installs that commit in place of `tested`.
CI can move `live` ahead of `tested` and set it back when the full test run fails. A pull follows it both ways: the
private checkout goes back with `git reset --keep`, the older release is installed, and the home files that only the
newer one had are removed, except those that someone edited since. Data that the newer release wrote elsewhere stays.
Delete `live` on GitHub to go back to `tested` alone.

`pull` uses the private checkout you name with `--private`. If you omit that flag, it looks for the
setup directory named by `AGENT_SETUP_PRIVATE`, then for a sibling `dotfiles-private/setup`, and last for a
sibling `private/setup` when the public checkout's own folder is named `public`, which is how a release worktree is laid out.
`--public-only` skips all three. Once a pull has verified the commits, it checks out temporary copies of
the selected `origin/tested` or private `origin/live` revisions for the preview or installation. If you edit a file or run `git pull` in the meantime, the installer
keeps reading the files named by the receipt. Each copy uses the original checkout's `node_modules`
directory so that installed dependencies remain available after the pull removes the copies. The hosts
still find their plugin builds in the original public checkout.

`pull --apply` requires each checkout to be clean, on `main`, and either at the selected release or cleanly ahead of it on `origin/main`.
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

A pull trusts what GitHub holds on `main` and checks no signature, so whoever can write to either repository there can
change what every device installs. [The decision record](docs/adr/0001-pulls-trust-main-on-github.md) says why.

```sh
bun packages/cli/src/index.ts pull --root . --private ../dotfiles-private --update --apply
```

### What a pull does with home files

On Linux and macOS, a pull that sync did not block also copies each file under the private checkout's
`config/agent-env/home/` to the same path under the home folder. It removes no file that a release dropped from that
folder. Backups of what it replaces go under `~/.local/state/dotfiles/home-file-backups/`. It prints:

- `Home file edited by hand, backed up:` with the path and the backup, when a delivered copy was edited on the device.
  The release is installed over it.
- `Home file left as it is`, when a path that no pull delivered holds other content. The pull applies the rest, records
  the pair and exits 1.
- `Home file to deliver`, without `--apply`, for each file. The pull exits 1.

On Linux, a pull that changed a file under `.config/systemd/user/` then runs `systemctl --user daemon-reload` once, so
that systemd uses the new units. It enables, starts and restarts none, so a running service keeps its old settings until
it starts again. When the reload fails, the pull prints `systemd still uses the old user units` with the command, does the
rest and exits 1, and the next pull tries again.

After the home files, a Linux or macOS pull points the `cua-driver` MCP server of Claude Code (`~/.claude.json`) and Codex
(`~/.codex/config.toml`) at `~/.local/bin/cua-driver-defaults` when the private `config/cua-driver/mcp.toml` says
`wrapper = true` and that wrapper is there, and back at the driver otherwise. Each host registers the server by hand, so
the pull owns only its command and `CUA_DRIVER_BIN`. In Codex's `disabled_tools` it also adds the names of
`cua_browser_tools` from the private `config/mcp-tool-filters/filters.json`, and it removes none. It saves each file under
`~/.local/state/dotfiles/mcp-server-backups/` before its first change. A server in another shape keeps its command, and a file
a Claude process holds locked stays as it is: the pull prints `MCP server left as it is` and exits 1. Without `--apply` it prints
`MCP server to point`, `MCP server to remove` or `MCP server to hide` and exits 1.

`server = false` in the same `mcp.toml` takes the server out of both, after the same backup, once the wrapper is there. For OpenCode and
Antigravity a pull writes the whole `cua-driver` entry while `mcp` in their private `setup.toml` names it: on Linux and
macOS the wrapper once it is there, and on Windows the driver itself. An empty `mcp = []` takes the entry out again once
the wrapper is there, so never on Windows, and without the key a pull leaves it alone.

### Warnings about another version

A program or file that comes first can hide what a release installed. A pull with `--apply` therefore checks for that
once the tools are installed, and prints these warnings. The check moves and deletes nothing, and a warning doesn't
change the pull's exit code.

- **`Not what the release chose: a new login shell runs …`** names a program whose version differs from the one in
  `~/.config/mise/config.toml`, with both versions and both paths. The pull starts the account's login shell once, takes
  its `PATH`, and asks a program for its version only where the path alone doesn't settle it. An order that only
  interactive startup files set stays unseen, and so does a shell that inherits its `PATH` from a program that already
  runs: it can find another version until that program restarts.
- **`Docker runs …`** says the same about the copy of a plugin that Docker takes first.
  **`Docker takes its plugin … first, but can't run it`** means that Docker doesn't look for a second copy, and
  **`Docker's plugin … leads to …`** names a link whose target is gone. The pull looks in `~/.docker/cli-plugins` and
  in the folders that `cliPluginsExtraDirs` in `~/.docker/config.json` names. Link a plugin to mise's shim, which follows
  the chosen version.
- **`Git reads ~/.gitconfig after …`** appears when that file exists beside `~/.config/git/config`, and says how to move its
  settings.
- **`Chosen versions not checked`** gives the reason, such as a login shell that didn't finish within 20 seconds.

When another copy comes first on purpose, turn mise's copy off on that device. Pulls never write this file:

```toml
# ~/.config/mise/config.local.toml
[settings]
disable_tools = ["docker-compose"]
```

### Check the skills after a pull

After a pull that changed skills or packages, run `bun packages/devtools/src/skill-listing.ts` to check
that Claude Code lists skills with their descriptions. For a skill description change, measure how often
Claude Code and Codex load the installed skills for a set of prompts. Measure the draft first, then
release and run the same prompts again after the pull.

```sh
bun packages/devtools/src/skill-triggers.ts QUERIES.json OUT.json
bun packages/devtools/src/codex-triggers.ts QUERIES.json OUT.json
```

`codex-triggers.ts` sends its prompts through the launcher of the Codex pool, `~/.local/bin/t3-codex-pool`,
and runs only in WSL. It ignores `CODEX_CLI` and any other `codex`. Only `--summary` works elsewhere.

Both tools count a run that reaches its tool or time limit before it uses the skill as cut off, apart from
hits and misses. Repeat only those runs with a higher limit than the default of 5 tool calls:

```sh
bun packages/devtools/src/skill-triggers.ts --rerun-cut-off OUT.json NEW.json --max-tools 10
bun packages/devtools/src/codex-triggers.ts --rerun-cut-off OUT.json NEW.json --max-tools 10
```

`codex-triggers.ts --summary OUT.json` prints the summary of saved results again. It also reads the
results of earlier versions, which didn't record which runs were cut off, and gives no rate for them.

A rerun measures the description that is installed at that moment, so repeat the runs before the
description changes, and for a draft put `skill-draft.ts` in front again.

On Linux, `bun packages/devtools/src/skill-draft.ts DRAFT_SKILL.md -- COMMAND` runs either tool with
the draft in place of the installed copy and leaves the installed files unchanged. Add `--new` before
`--` to test a skill that is not installed yet.

### Schedule local pulls

Preview the local schedule:

```sh
bun packages/cli/src/index.ts schedule --root . --private ../dotfiles-private
```

Add `--install` to enable it after the pair and the device check pass. It has two jobs:

- **The pull** runs every half hour. It installs the newest release and repairs what has changed on the device since.
- **The look** (`dotfiles look`) asks origin every two minutes which releases have passed their tests. It starts the
  pull when one of them is new to the device. A release that failed to install gets its next try from the half-hourly
  run. Windows has no look.

macOS uses two LaunchAgents, `dev.dotfiles.pull` and `dev.dotfiles.look`. Linux uses two systemd user timers,
`dotfiles-pull.timer` and `dotfiles-look.timer`, and requires an available systemd user session, on WSL too. Windows
uses a per-user Scheduled Task. While the pull's timer or LaunchAgent is stopped, the look starts nothing, so stopping
that one is enough for quiet hours.

A pull never changes the installed schedule. On Linux and macOS, it prints `The installed schedule is not the one that this
release writes` when a release changed it, with the command that installs the new one. Its exit code stays the same. On
Windows, run the command with `--install` again after such a release.

Daily source review and local delivery are separate jobs. Creating these files does not install either
schedule or authorise publishing private content.

## Dependency updates

[Dependabot](.github/dependabot.yml) checks GitHub Actions and the root Bun workspace dependencies
weekly. Version-update PRs wait until a release is one day old. Dependabot
security updates use a separate repository setting and bypass that wait and the weekly schedule.
The normal PR checks and merge controls apply. Dependabot does not update setup source pins or mise tool pins, nor
the Effect toolchain and the `effect-config` packages, which a sync from `effect-config` updates together.

## Pin Codex's workspace runtime

OpenAI's workspace runtime holds the programs that Codex makes Word, PDF, PowerPoint and Excel files with, and the
`openai-primary-runtime` plugin catalog. A pull installs it on Linux x64, WSL included, and on Macs with Apple
silicon. `setup/codex-runtime.toml` pins one version, with an archive for each of the two. The pull unpacks exactly
the pinned archive at `~/.cache/codex-runtimes/codex-primary-runtime`, the only path Codex accepts that catalog
from, and registers the catalog. When the pin moves, the same pull replaces the runtime and adds its plugins again,
because Codex keeps an installed plugin at its old version. A Mac needs `xz` for it, which Homebrew installs.

OpenAI's desktop app keeps its own runtime at the same path, and replaces any version but the one its server names.
Set `workspace_dependencies = false` under `[features]` in Codex's `config.toml` on a computer that has the app.
The app then leaves the folder alone, and only the pull writes it. Codex's command line does not read that setting.
On Windows, where a pull installs no runtime, leave the setting out.

`~/.local/state/dotfiles/codex-runtime.json` records each file the pull unpacked, with its size, inode, and
modification and change times, so a later pull re-reads only the files where one of those moved. Any write moves
the change time, even one that puts the modification time back. A runtime folder that this device did
not install, or one edited since, stops the pull until you move it aside. A folder identical to the pin is the
exception, and the pull records it as its own. The `__pycache__` folders that Python writes inside the runtime
are not compared.

The pull takes write permission from everything inside the runtime, so a command that reaches into it by mistake fails
with "Permission denied". Only the top folder, so that you can move the runtime aside, and the `__pycache__` folders
stay writable. A runtime that is open gets the same from the next pull. To delete one that you moved aside, or to
change or delete a folder that you copied out of it, first run `chmod -R u+w` on it.

```sh
bun packages/cli/src/index.ts codex-runtime review    # compare both pins with OpenAI's LATEST.json files
bun packages/cli/src/index.ts codex-runtime verify    # re-hash this device's runtime against its pin
```

`review` exits 1 when OpenAI has published another version for both targets. While the two differ, it says so and
exits 0, because the pins move together. To pin the new version, run `review --write` with `--public` and
`--private` set to a release worktree's `setup` folders. It downloads and unpacks one archive after the other,
checks that every plugin carries the runtime's version and that both archives offer the same plugins, and rewrites
the file. It runs only on Linux, such as WSL, because the Linux archive holds paths that differ only in case. It writes only into a linked worktree, because an uncommitted change
in a main checkout would stop every pull. Without `--write`, `review` runs on any platform.

## Verify changes

CI merges a pull request into the newest `main`, checks the whole tree for type, lint, formatting and setup errors,
and runs the tests that the change can affect. `scripts/test-scope.ts` selects them. For example, a change to the Prose
plugin also runs the tests that install it. A missing comparison or an unfamiliar path runs every test.

A test that has already passed on the same system doesn't run again until something changes that it can read. This holds
for a later push to a pull request and for `main` after the merge. A test that reads a new place needs that place in
`scripts/test-scope.ts`. Every test runs once a day and in a manual run on `main`, which finds what the selection
misses. `bunx --no-install effect-config tests --list` names what would run for your change.

`tested`, the branch that devices install, moves to a commit on `main` once its run has passed on all three systems.
While the newest run on `main` fails, an open issue says so.

Run type checking, linting, formatting checks, Effect Doctor, and tests:

```sh
bun run verify
```

To run only the Bun test suite:

```sh
bun run test
```

To run one test file, start Bun in the repository root or in a package's folder, for example
`bun test packages/core/tests/test-scope.test.ts`. On Windows, use `bun run test:paths FILE`. A test is stopped
after 20 minutes, which only ends one that hangs, so no test sets a limit of its own.

Tests run with an empty home folder and without your session's variables, so they can't change your files or see your
keys. `packages/platform/testing/isolated-run.ts` starts the run that way, lists the variables that stay, and removes the
folder afterwards. Outside CI, runs share what Bun translated, in `~/.cache/test-translations`. `bun test --parallel`
needs that start too, so use `bun run test:paths` with files or folders.

Use `packages/cli/src/index.ts` for setup commands and the standalone scripts shown above for skill
checks. The `setup/` trees remain the source of configuration; lower-level modules implement it.

### Rehearse an installation

`bun run install:rehearse` fails when a release can't be installed over the one that devices have now. It installs
`origin/tested` into an empty home folder with the real Codex and Claude Code, then your last commit twice. The second
time, nothing may be left to change. CI runs it on Linux for each change that a device installs, so `tested` doesn't move
to a release that every pull would stop at. It takes about a minute and a half and downloads both programs. Run
`git fetch` first, because it takes `origin/tested` as your checkout has it.

- **The private half** is a small one that the program writes, with skill rows by name and by path. Give the real one
  with `--private CHECKOUT --profile NAME`. It then names the entries that it leaves out because their source needs a
  sign-in.
- **A hook that is new in the release** counts as approved, because a person has to approve it once on each device.
- **It doesn't see** what a pull does besides the sync, such as home files and services, what only macOS or Windows
  meets, Codex's workspace runtime, and what depends on a device's own changes. It also misses a device without a
  browser and a wrong path in `chrome.toml`, because it brings an empty browser of its own.

When it fails, the rows above its last message say what the second installation still wanted to change. To try another
pair of releases, use `--public-base`, `--public-head`, `--private-base` and `--private-head`, each with a revision.

## Source rights

Owned sources and third-party inputs retain their existing notices and licences. A source pin or
private snapshot does not grant redistribution rights. Licensed course content belongs only in the
private companion and its authorised local installations.
