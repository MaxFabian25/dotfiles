# Maintenance

## Versions, upgrades and updates

Tool versions live in `config/mise/config.toml`; host-specific integrations stay in the private configuration. Every host runs the installed Google Chrome through `executablePath` in `~/.agent-browser/config.json`. The dotfiles pull manages only that key, chosen from Google's install paths in `config/agent-browser/chrome.toml`, and blocks on a host without Google Chrome. Leave existing Chrome for Testing downloads in place, because other sessions may still use them. Before upgrading agent-browser, finish or hand back all live sessions. Afterwards, run `agent-browser doctor --offline --quick` on each host and reread `agent-browser skills get core` for changed guidance. On Linux, after an agent-browser or Chrome upgrade and after a change to `scripts/ab_session.mjs` or `scripts/approve_attach.mjs`, also run `bun --no-env-file --config=/dev/null scripts/attach_selftest.mjs`. It attaches five times to a throwaway Chrome profile of its own, which opens a Chrome window on the desktop for about a minute, and exits 0 when every attach worked. The scripts' unit tests run against stand-ins, so only this shows that a new Chrome or agent-browser still behaves as they expect. Recheck the Windows download workaround when a release fixes #1659. Preserve native computer-use integrations independently of browser updates. Update cua-driver by the steps under Updating in `config/cua-driver/README.md` in the private dotfiles repository, and never run `cua-driver update --apply` or the vendor's install script directly on WSL or Windows. As read in the vendor's install scripts on 10 November 2026, they stop every running `cua-driver` process on the machine, which cuts the driver connection of other agent sessions, and on Windows they download with PowerShell web cmdlets, which the user's rules forbid on that PC.

## Measuring a CLI workflow change

To measure a CLI workflow change, run `bun --no-env-file --config=/dev/null <skill-dir>/benchmarks/benchmark.mjs --output <new-scratch-directory>`. On native Windows, use `--config=NUL`. The [probe](../benchmarks/benchmark.mjs) uses a synthetic local form, five interleaved trials per workflow, exact saved-state checks, and owned-session teardown. Its results cover that local flow and CLI bytes only. Keep the CLI's default waits; tune a slower task from its own evidence.

## A saved flow stops on a 401 or 403

For `credential_not_sendable` or `request_signed`, do the task on the page: the flow cannot send what the site needs, and signing in again does not help.

For `auth_expired` or `session_required`, look at the page before you sign in again. Through 0.45.1, `auth_expired` covers a run with no browser open, a signed-out account and an account without access. Later releases report the first as `session_required`. `agent-browser session list` cannot tell them apart, because the failed run itself starts the session that it lists.

1. If this task had not opened the site before the run, close the task's session, because the run may have opened a signed-out browser of its own.
2. Open the site in this task's own session, with the profile it uses, and see whether the account is signed in.
3. If it is signed out, sign in.
4. Rerun the flow once. If it stops the same way while the page shows the account signed in, the account probably lacks access, so continue on the page.

Rerun only a flow that reads. After a flow that writes, check on the page whether the change went through.

## Daemon version mismatch

- "Daemon version mismatch detected, restarting" means two agent-browser versions drove one session. The restart closes its pages and drops every sign-in kept only for that browser session, such as a login held in a session cookie, with no error on the page. An agent shell started before an upgrade keeps the old CLI first on its `PATH`, so before signing in again, compare `agent-browser --version` across each launcher the task uses, such as the shell, PowerShell and Python's `shutil.which`, and call one binary by its path, such as the mise shim.
