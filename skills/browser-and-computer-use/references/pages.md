# Pages with `agent-browser`

`agent-browser --help` lists the commands, and `agent-browser skills get core` prints the makers' guide. Where they differ from this page, follow this page.

## The browser it starts

It starts the one that `executablePath` in `~/.agent-browser/config.json` names, so skip `agent-browser install`. That is Ardia on the Mac, Omarchy and WSL, in a new profile apart from the user's own.

- **Ardia opens a real window that nobody sees.** The page is 1280 by 720, at scale 1 and in light colours, on all three. Leave out `--user-agent`. The first page can take 40 seconds on a busy machine.
- **Its ad blocker leaves `127.0.0.1` and `localhost` alone.** Under another name, such as a preview's address, a page of ours can miss files such as `/collect` or `/gtm.js`.
- **When a site refuses `HeadlessChrome`,** which only a Chrome that you name yourself sends, pass an ordinary `--user-agent` with the installed major version on `open`.
- **When a site fails only in Ardia,** use Chrome for that task, as the next section says, and tell the user.

## Flags on `open`

Set `--profile`, `--headed`, `--user-agent`, `--args` and `--executable-path` when the session starts, through `bun --no-env-file --config=/dev/null scripts/ab_session.mjs start NAME FLAG... -- open URL`. Then use `run NAME COMMAND` and `close NAME`. It repeats the flags for you, and without them:

- **`--executable-path` is forgotten.** The next command starts the configured browser on a blank page.
- **A changed or added flag starts the browser again** on a blank page, without its session cookies.
- **After the session's helper has stopped,** the profile is gone too.

On Windows, start the session as [windows.md](windows.md) says, and repeat the flags yourself. For a session of more than an hour without a window, add `--idle-timeout TIME`.

## Work on a page

- **Known steps:** send them in one call, `agent-browser --session NAME batch --bail < steps.json`, with a file such as `[["fill", "#email", "a@example.test"], ["click", "#save"], ["wait", "--text", "Saved"]]`. End with the state that you expect. Take a snapshot first where a step depends on the page.
- **Single-key shortcuts, such as in mail:** target a named element in that batch. `press` and `keyboard type` hit whatever has focus after a failed click.
- **A page's own tool, `webmcp invoke`:** call it outside a batch. On `timed_out` it exits 0 and may still have acted, so look for the effect before you call it again.
- **`open` times out on a heavy page:** check `get url` or a snapshot before you count it as failed.
- **A loop over pages or windows:** check each exit status, assert `location.pathname` on every row, and count the distinct pages. A failed `open` leaves the previous page loaded.

## Files and paths

- **Output:** give downloads, screenshots, PDFs and recordings an explicit path in your scratch folder.
- **Profile and socket paths:** keep them short, such as a new folder under `/tmp`. A socket path must stay under 104 bytes on macOS and 108 on Linux.
- **Codex's workspace-write sandbox blocks `/tmp`,** which T3 delegates don't have: point `AGENT_BROWSER_SOCKET_DIR`, `TMPDIR`, `XDG_CONFIG_HOME` and `XDG_CACHE_HOME` at workspace folders, and pass `--executable-path`. A `/proc/PID/` path breaks Chrome's sandbox.

## Other cases

- **Set widths, layout, hover, timers, animations, downloads, PDFs, a project's Playwright (`scripts/pw_server.mjs`):** read [page-checks.md](page-checks.md). Playwright belongs to repositories that pin it.
- **An Electron app, or a Chrome with a debugging port:** read [cdp.md](cdp.md).
- **A failing command:** `agent-browser doctor`. Leave its `--fix` to the user, because it touches what other agents use.
- **"Daemon version mismatch", or `flow run` stops on a sign-in error:** read [maintenance.md](maintenance.md) before you sign in again.
