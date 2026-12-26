# Own skills and packages store no checksum

The engine works out the digest, the built version and the lock of an entry whose source is `local` each time it reads the setup. No file stores them. Entries from other people's sources keep their lock in `setup/lock.toml`, because it notices a source that changes under the same pin.

Until 26 December 2026, each own entry had its digest in its own file and again in `setup/lock.toml`. Any two pull requests that touched one skill clashed in those lines, also when their real changes fitted together. Of the pairs of pull requests that were open that day, one in ten clashed only there.

What the stored values protected, and what does it now:

- **A change in a checkout that no commit has.** A sync would have installed it. The sync and the drift check now ask Git, and stop with an `uncommitted` row. `sync --candidate` leaves the row out, because it runs in a worktree that is being changed. A pull copies both releases out of Git, so it never sees such a change.
- **An installed copy that somebody edited.** The receipt of the last sync shows it, as before. The digests are the same as the stored ones were, so receipts from before the change still match.
- **A build that came out differently on another machine.** The packages from other people's sources still show that, because the same code builds them. For an own package, a sync compares the build that it installs with the one it worked out when it started.
- **A skill description over the length limit.** Locking an entry checked it. Reading the setup now does, and so do the tests on every pull request.

Commits from before the change still hold the old lines. The engine reads past them, so that it can compare with an older commit and install a private release from before the change. The tests fail when such a line is on a new commit.
