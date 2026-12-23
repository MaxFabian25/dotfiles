# A sync writes each plugin build into a new version folder

A sync never writes into the plugin folder an app has loaded. It writes the new build into a version folder of its own and points the app there, so that a new build doesn't change the files under a running session. [The engine's page](../../packages/core/README.md#copied-installations) says how it does this, and when a session loses its old folder all the same.

The names and catalog entries it uses answer what the two apps were seen to do:

- **Claude Code, 14 November 2026, isolated probe:** `claude plugin update` put an install entry whose version is not the upstream one back on the upstream folder. So the entry keeps the upstream version.
- **Claude Code 2.1.357, 23 December 2026, isolated probe on macOS and Linux:** with a session running, `claude plugin uninstall --keep-data` left the upstream version folder in place, and `claude plugin install` replaced it. The session then read a reference file of the new release beside a skill text of the old one. After `/reload-plugins`, a session that had started on the sync's folder ran from the upstream one. On macOS, a session on a directory marketplace whose entry moved to another build folder kept its build, and got the whole new one after a reload.
- **Codex 0.169.0-alpha.6, 14 November 2026, isolated probe:** `codex plugin add` of a new upstream version removed the plugin's other version folders.
- **Codex desktop app on Windows, 17 November 2026:** its plugin refresh replaced four adapted folders with their unadapted releases. Codex 0.171.0-alpha.12 did the same in an isolated probe, for every marketplace outside OpenAI's curated catalogs. So the personal catalog points at a staged copy of the adapted build.
