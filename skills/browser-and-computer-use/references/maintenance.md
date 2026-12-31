# Maintenance

This skill lives in `skills/browser-and-computer-use` in `dotfiles`. Keep the first page at one table and its rules: a new case gets a row or a line on the page behind a row. Read [incidents.md](incidents.md) before you change or drop a rule, and refresh the reviewed source lock before the devices sync.

## Versions, upgrades and updates

Tool versions live in `config/mise/config.toml`, and Google Chrome's install paths in `config/agent-browser/chrome.toml`; host-specific integrations stay in the private configuration. `agent-browser` says `latest` there, because the job that updates cua-driver also installs each agent-browser release within minutes. On WSL, Omarchy and the Mac an open session goes on with the version that started it, so sessions can stay open. On Windows the update waits until no browser of an agent is open, so close yours when you are done. Leave existing Chrome for Testing downloads in place, because other sessions may still use them. After a new release, run `agent-browser doctor --offline --quick` on each host and reread `agent-browser skills get core` for changed guidance. On Linux, after an agent-browser or Chrome upgrade and after a change to `scripts/ab_session.mjs`, `scripts/approve_attach.mjs` or `scripts/remote_debugging.mjs`, also run `bun --no-env-file --config=/dev/null scripts/attach_selftest.mjs`, which opens a Chrome window on the desktop for about a minute. Its `--help` says what it tests and how to read the result. Recheck the Windows download workaround when a release fixes #1659. Preserve native computer-use integrations independently of browser updates. A job updates cua-driver every hour, so don't update it by hand. Updating in `config/cua-driver/README.md` in the private dotfiles repository says what the job checks and what to do when a release fails.

## Measuring a CLI workflow change

To measure a CLI workflow change, run `bun --no-env-file --config=/dev/null <skill-dir>/benchmarks/benchmark.mjs --output <new-scratch-directory>`. On native Windows, use `--config=NUL`. The [probe](../benchmarks/benchmark.mjs) uses a synthetic local form, five interleaved trials per workflow, exact saved-state checks, and owned-session teardown. Its results cover that local flow and CLI bytes only. Keep the CLI's default waits; tune a slower task from its own evidence.

## A saved flow stops on a sign-in error

When `agent-browser flow run` stops with `auth_expired`, `session_required`, `credential_not_sendable` or `request_signed`, or its replay cannot find an element or runs out of time, the flow may have run in a session that is not signed in, while the task is signed in elsewhere. Without `--session`, for example, it runs in the session `default`.

1. Open the site where this task is signed in to it: in the session it signed in with, or in a new one with its profile or saved state. Sign in only if the page shows the account signed out there too. Leave other sessions as they are, because they may hold a sign-in to another site.
2. If the flow only reads, rerun it once in that session. If it writes, check on the page whether the change went through, and make it there if it did not.
3. If the rerun stops as well, do the task on the page. The account may lack access, or the flow cannot send what the site needs.

## Daemon version mismatch

- "Daemon version mismatch detected, restarting" means two agent-browser versions drove one session. The restart closes its pages and drops every sign-in kept only for that browser session, such as a login held in a session cookie, with no error on the page. On WSL, Omarchy and the Mac the installed command picks the version that started the session, so there it means that something started another copy by its path, or named the session only in a file given with `--config`. On Windows, an agent shell started before an upgrade keeps the old CLI first on its `PATH`. Before signing in again, compare `agent-browser --version` across each launcher the task uses, such as the shell, PowerShell and Python's `shutil.which`, and call one binary by its path, such as the mise shim.
