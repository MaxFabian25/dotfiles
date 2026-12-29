# How the engine changes a device

This page is for a reader who changes `packages/core`. It says how a sync and a pull deliver plugins, account homes and
home files, and which behaviour of Claude Code and Codex the design answers. The commands and their messages are in the
[root README](../../README.md).

## Aligned Claude plugins

Aligned Claude plugins load the immutable build selected by
`~/.claude/marketplaces/codex-aligned/.claude-plugin/marketplace.json`. The build contains the reviewed adaptations,
selected skills, agents, and invocation policies. Sync publishes that build, registers the directory marketplace
through Claude's native CLI, and applies the user-scope enable switch. Project and local overrides stay native-owned. A
disabled, kept-current plugin receives the new build without being enabled during delivery.

Aligned delivery requires neither an install cache nor an installation record. Sync reads the selected build's
manifest version, tree, exclusions, and invocation flags, even when native inventory omits the plugin or reports
an older installation. It accepts the loaded tree without running native install or update, copying a cache,
or changing `installed_plugins.json`. When migrating an earlier cache receipt, sync verifies the old evidence
and the loaded source, preserves the old receipt inside the new one, and leaves the historical files intact.
Local edits and concurrent source or catalog changes stop acceptance.

Superseded builds under `~/.claude/marketplaces/codex-aligned/plugins` go once no session can read them.
An applied pull that ended well notes each folder that neither the catalog nor any
entry of the install record names, in `~/.local/state/dotfiles/builds-out-of-use.json`, and a later pull removes
the ones noted before the machine last started, since every running session started after that. The start is read
from `/proc/stat` on Linux and from system uptime on macOS and Windows. Historical folders
under `~/.claude/plugins/cache/codex-aligned` remain tracked in those notes, but sync does not delete them or their
scoped native records.

## Copied installations

An ordinary copied installation keeps its cache delivery. When a release or its installation overlay changes,
sync writes a new folder beside the old one and points the app there. The [decision record](../../docs/adr/0002-new-version-folder-per-build.md)
holds the probes behind this section.

- **Codex:** the folder is named `<version>+notes.<UTC time>.<first 12 hex digits of its content's digest>` (`.notes.`
  after existing build metadata), with a time later than every earlier such folder, so it sorts above every folder of
  that version and Codex loads it.
- **Claude Code:** the name has `-` for `+`, and sync changes only the `installPath` of the plugin's user-scope entry in
  `~/.claude/plugins/installed_plugins.json`. It keeps the upstream `version`, because `claude plugin update` puts an
  entry with any other version back on the upstream folder. Every other entry stays as it is.

The sync leaves the old folder in place, so a session that started on it can go on reading it. On Codex it
[removes the folder](#old-codex-plugin-folders) once no such session runs, except on Windows, where the folder stays.
These are the known cases in which a session loses its folder:

- **On Codex on Windows, the plugin's locked version changes,** even if only in the part after `+`. The native
  `codex plugin add` that the sync runs first then removes the plugin's other version folders.
- **Codex refreshes the plugin from its catalog,** as [The personal Codex catalog](#the-personal-codex-catalog) describes.
- **On Claude Code, the session reloads its plugins,** with `/reload-plugins` or because its app asks for it. Claude Code
  then skips the folder that the sync wrote and loads the upstream version folder, without the overlay. That folder can
  hold an earlier commit of the same version. If it is missing, Claude Code copies it from the marketplace again. A
  plugin without an overlay moves to its installed release instead. A plugin of `codex-aligned` comes back whole,
  because its overlay is part of the build that the marketplace names.
- **On Codex, someone takes the newest folder away and puts it back under the same name.** A session that began on the
  older folder in between isn't recorded, so a later sync can remove that folder. When a sync puts such a folder back
  itself, it records the sessions anew.
- **On Windows, the session runs in an [account home](#account-homes).** The sync moves the folder it replaces there to
  its backup.
- **Someone edited the folder that Codex loads.** An apply moves that folder to its backup, as
  [Inspect a device](../../README.md#inspect-a-device) says.
- **Someone uninstalled the plugin from Claude Code by hand.** The next sync runs `claude plugin install`, which writes
  the release into the folder that Claude Code names, such as `<version>`, also while a session still reads an older
  release there.

On Claude Code, a sync goes on from a folder in the plugin cache that it can't account for: one edited by hand, or a
release that an interrupted sync or a hand-run `claude plugin update` left. It first copies the folder to its backup, reads the copy
back, and prints `Plugin folder backed up before the release replaces it:` with both paths. Then it writes the release
beside the folder, which stays for the sessions that run from it. After a reload, a session can load an edited
`<version>` folder again. A link, `.git` or `node_modules` in the folder still blocks the sync. So does an edit in the
build of `codex-aligned` that Claude Code runs a plugin from. An edited build in `personal-collections` blocks the sync
too, until a release brings a new build of that plugin. The sync then leaves the edited one in the checkout, without a
copy or a notice.

When Claude Code's record doesn't name the plugin, as after an uninstall by hand, the sync looks at two folders: `<version>`,
and the one that its own receipt names, whatever Claude Code called it. Each is copied or blocks the sync as above when it
holds an edit.

Claude Code deletes a version folder about two weeks after its record stopped naming it, unless a session still uses it.
An edit in such a folder goes with it, unless a sync copied the folder after that edit.

After an uninstall by hand, the next sync can write over an edit at once, without a copy or a notice:

- **The setup only turns the plugin on, without a source.** The sync has no locked version and no receipt for such a
  plugin, so it never copies its folders.
- **The plugin has no version of its own, and the edit is in neither of the two folders that the sync looks at.** Claude
  Code names the folder of such a plugin after the marketplace's version or the commit, which can differ from the locked
  version. Before the plugin's first sync there is no receipt to name that folder either. With an overlay, the receipt
  names the sync's own build, and after an update it can name a newer folder than the one with the edit.

Claude Code names the folder that it installs a release into, and the sync takes the name from Claude Code's record. It
accepts the folder only beside the plugin's other version folders and only with the bytes of the reviewed release.

A rerun that finds the app loading a folder with the reviewed bytes writes no folder. A copied installation whose
name carries the digest of the bytes it holds counts as the sync's own unedited output, so a sync that stopped
before saving its receipt leaves a folder the next sync builds on, whatever release that sync brings. An edit
changes the digest, and the sync never builds on an edited folder. On Codex the sync also notes in
`~/.codex/dotfiles/installing`, before it runs `codex plugin add` or writes a folder of its own, the digests of what it is
about to install. The note goes once the receipt is saved. After a kill in between, the next sync knows those folders by it.

The sync stages the new folder outside the plugin's folder and moves it into place with one rename, so an app sees all of
it or none. When Windows refuses that rename, the app keeps the folder it loads, which is the unadapted upstream release when the same sync installed a new
one. The sync applies the rest of the release and exits 1, and the next pull tries again. Work folders that an earlier
engine left beside a plugin it replaced in place stay where they are, and the sync names them once.

Native publisher plugins keep their publisher versions and catalog ownership.

### The personal Codex catalog

Codex reinstalls a plugin of the personal catalog whenever the version that the catalog's source gives differs
from the name of the plugin's highest version folder. Each `plugin/list` request to a Codex app server compares the
two, and where they differ Codex copies the source into a folder named for its version and deletes the plugin's other
folders. That would replace an adapted build with its unadapted release. So for each plugin of the personal
catalog in a folder the engine named, sync stages a copy of that folder in which each plugin manifest Codex may read
gives the folder's name as its version. The copy goes under `~/.agents/plugins/sources/<plugin>/`, in a folder named by
the digest of its tree, and once the new folder is in place sync points the plugin's catalog entry at it. Codex then
finds nothing to refresh, and any reinstall copies the adapted build.

While a pull installs a new upstream release with `codex plugin add`, the entry names the release, because that command
installs whatever the catalog names. The receipt records the staged copy. A pull points an entry that names anything
else at it, writes a new folder in place of a copy Codex made of it, removes the plugin's other staged copies, and stops
at an edited one as a local edit.

Codex refreshes the plugins of every marketplace outside OpenAI's curated catalogs this way, git
marketplaces included, but sync points only the personal catalog at adapted builds. So every plan, `sync --check` and
`sync --candidate` included, has a blocking row when a Codex plugin from any other marketplace would get a folder of its
own, which names the plugin and its marketplace, and a pull stops before it changes anything. Such a plugin installs
through the personal catalog instead (`via = "personal"`). Claude Code's copies are not affected.

### Old Codex plugin folders

A Codex session lists its skills by path and opens each file when it needs it. So on Linux and macOS, a sync keeps each
old version folder of a plugin for the Codex processes that can need it, and removes it when none of them runs any more.
A session resumed in a new process gets a new list from Codex. `~/.codex/dotfiles/old-plugins` holds a record for each old
folder, with those processes by PID and start time. The list covers every Codex process on the machine, whichever home it
uses. The desktop app or an app server that stays open therefore holds its folders until it is closed.

- **New content under the same version:** the old folder stays where it is.
- **A new version, or a new copy in an account home:** `codex plugin add`, or the sync itself, takes the old folders away.
  If Codex runs, the sync first copies each one into its record. Once the new version is in place, a plugin with
  `hooks/hooks.json` gets its old copy back as a real directory whenever the new folder outranks it in Codex's cache
  picker, because Codex's hook verifier rejects a symlinked plugin root (`plugin root is not a directory`). For plugins
  without hooks, and for downgrades or non-semver versions where Codex would pick or delete an old folder, the sync puts
  a link to the copy at each path that is gone. The [decision record](../../docs/adr/0002-new-version-folder-per-build.md) holds the probes.

Each `sync --apply` looks at the old folders before it applies the plan and again after it. A plugin has its turn once
its receipt and Codex name the same folder and that folder is whole, so an update that was killed keeps both. A folder
without a record is one from before these records, or from a killed update. The sync records the processes that began before
the next folder took over, by the time in that folder's name plus ten minutes for the copying. A start in the future
counts as before. On WSL it records every process, because the clock there can jump when the PC wakes. It also records
every process again when a record can't be read. When the folder that took over has gone and no sync removed it
as old, Codex can have loaded the one before it again, so the sync records that one's processes anew.

A folder whose content isn't what the receipt recorded stays, and the sync names it once. It goes after the edit is
undone, or with the plugin's next release. That sync first copies the folder to its backup, reads the copy back, and
prints `Plugin folder backed up before the release replaces it:` with both paths. Then it treats the folder like any other
old one, so a session that began on it can still read its files. A link, `.git` or `node_modules` in the folder blocks the
release instead, and so does a folder that Codex loads now and that no receipt names. An edit made through a link goes
into the copy and is deleted with it, without a backup.

When the processes can't be listed, nothing is removed and the sync prints the reason. When a folder can't be copied, or
a link whose copy is gone can't be removed, the update goes on and the sync prints that too. From the third day, each
`sync --apply` prints the size of the old folders and the processes that hold them. If an update is killed after Codex deleted a folder, the path stays empty until the next `sync --apply` has
made its plan and puts the link there.

## Account homes

An account home is a separate Codex home that another app keeps, such as each account of the Orca desktop app,
with its own plugin cache. The host profile and the private `devices/<device list>.toml` can each list them as globs
under the home folder, such as `account_homes = [".local/share/orca/codex-accounts/*/home"]`, and a sync takes both
lists. The device list is `wsl.toml` on WSL, `linux.toml` on other Linux, `macos.toml` or `windows.toml`.

When Codex starts in an account home, its `plugin/list` call installs a newer catalog version, which lacks the install
overlay and harness adaptation of the accepted `~/.codex` copy. So for each plugin a home has installed and enabled, and
for each kept-current plugin a home has installed, whatever that home's switch says, a sync copies the accepted
`~/.codex` copy into that home. It does so in place of:

- an older version, the native copy, or the sync's own earlier copy
- an earlier `~/.codex` copy, which a home that already matched holds without a copy receipt. That is another version
  folder of the plugin in `~/.codex`, or the backup an earlier engine kept when it replaced the `~/.codex` copy in place

The copy takes the name of the `~/.codex` folder when the catalog's source gives that name as its version, and the
release's version otherwise, so Codex in the home finds nothing to refresh. The sync decides which homes need a copy
after updating `~/.codex`, so a release that changes the accepted copy reaches every home in the same sync. The copies
it replaces move to the sync backup. A copy with any other file blocks the sync as a local edit. While Codex can't load
its [workspace's policy](../../README.md#exit-codes), a sync leaves a hand edit in the `~/.codex` copy alone, and the
homes then keep the copies they have. A home whose marketplace setting differs from `~/.codex` gets a note instead. A
cache that is linked to `~/.codex`, as on Windows, is already up to date.

Before a sync moves a home's old copies to its backup, it notes that in the home's copy receipt. If it is killed before the
new copy is in place, the next sync finds the note and the moved copies, and puts the new copy there. A home without both
lacks the plugin because it never had it or because someone uninstalled it. If the kill came right after the new copy was
placed, its empty work folder shows that, and the sync also respects an uninstall that follows.

A sync installs no plugin a home lacks, enables nothing, and leaves settings, credentials and roles alone. A plugin
whose hooks are `trusted` needs its hooks approved in each home as well. A sync never approves them there, also not with
[`--renew-hooks`](../../README.md#inspect-a-device), unless the home's `config.toml` is a link to the one in `~/.codex`.

## What a comparison leaves out

Claude's root `.in_use` leases and `.orphaned_at` timestamp are native cache state, not plugin content,
and a sync leaves both unread, since Claude Code writes them while it runs. This distinction applies only to
installed Claude plugins. [Copied installations](#copied-installations) says what else in such a folder blocks a
sync. A running Claude session holds back no change, also in the cases where it [loses its folder](#copied-installations). Source builds and
staged replacements remain strict raw trees.

Python writes a `__pycache__` folder beside any module it imports. Comparisons of installed, accepted
and staged trees leave out these folders and the regular files in them, as the tree digests do, so a
skill whose script was imported is not a local edit. A link or special file inside one still blocks
reconciliation. Copies from a source leave the folders out, and a replacement leaves the installed ones
with the rest of the old tree. A changed `.pyc` file therefore goes unnoticed.

## Home files and the cua-driver server

`~/.local/state/dotfiles/home-files.json` records what a pull last delivered at each path.
The comments on `deliverHomeFiles` in `src/home-files.ts` and `reconcileMcpServers` in `src/cua-mcp.ts` say how a pull
decides what it may replace. What a reader sees is under
[What a pull does with home files](../../README.md#what-a-pull-does-with-home-files) in the root README.
