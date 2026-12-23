# A sync writes each plugin build into a new version folder

A sync never writes into the plugin folder an app has loaded. It writes the new build into a version folder of its own and points the app there, so that a running session can read its old folder to the end. Codex is the exception when the upstream version changes, because its own `codex plugin add` then removes the old folder. How the sync does this is in [the engine's page](../../packages/core/README.md#copied-installations).

The names and catalog entries it uses answer what the two apps were seen to do:

- **Claude Code, 14 November 2026, isolated probe:** `claude plugin update` put an install entry whose version is not the upstream one back on the upstream folder. So the entry keeps the upstream version.
- **Codex 0.169.0-alpha.6, 14 November 2026, isolated probe:** `codex plugin add` of a new upstream version removed the plugin's other version folders.
- **Codex desktop app on Windows, 17 November 2026:** its plugin refresh replaced four adapted folders with their unadapted releases. Codex 0.171.0-alpha.12 did the same in an isolated probe, for every marketplace outside OpenAI's curated catalogs. So the personal catalog points at a staged copy of the adapted build.
