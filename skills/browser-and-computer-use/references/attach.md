# Attach to the user's running Chrome

- **The user's request is the yes to attach,** on every computer, for the sites that it needs. Say in the same message that you attached. What still needs a question on the work PC stands in [work-pc.md](work-pc.md).
- **When Chrome is closed,** `bun --no-env-file --config=/dev/null scripts/remote_debugging.mjs on` switches remote debugging on for its next start. Then start it yourself. For the Chrome on Windows, follow [work-pc.md](work-pc.md).
- **Press Allow only on the prompt that your own connection raised.** For Cancel, see [An older prompt](#an-older-prompt).
- **Before you start Chrome on the user's own profile on Linux,** run `bun --no-env-file --config=/dev/null scripts/chrome_keyring.mjs check`. On exit 1 follow its recovery instructions. Where it names an unlock service, start that service yourself and repeat the check before asking for a password. Start Chrome only on exit 0, because a locked keyring wipes every sign-in. Keep `--use-mock-keychain` and `--password-store=basic` off that profile.
- **Before you pass a profile folder to `--profile`,** check that the user's Chrome isn't running on it.
- **To check a sign-in without Chrome,** copy `Default/Cookies` to a scratch folder and look for the session cookie's name, such as LinkedIn's `li_at`.

## Attach

To attach to the user's running Chrome with `--auto-connect`, on macOS or Linux, start the session with `bun --no-env-file --config=/dev/null scripts/ab_session.mjs attach <name>`, which pins it to a new `about:blank` tab, because without the pin a tab the user opens takes over the session and your next read is of their page. Run `bun --no-env-file --config=/dev/null scripts/ab_session.mjs` with no command for its commands, its exit statuses and what its `close` does. Each new attach raises the prompt again, so hold one session across a block of work and batch the steps that need it. On Linux, approve the prompts yourself with `bun --no-env-file --config=/dev/null scripts/ab_session.mjs attach --approve <name>`. It works only on a Chrome that shows accessibility tools its windows: one started with `--force-renderer-accessibility` and with `ACCESSIBILITY_ENABLED=1` in its environment, unless the desktop's AT-SPI switch was on as it started, as Omarchy's app launcher starts the user's Chrome. When it exits 4, its message names what that Chrome lacks, and the attach raised no prompt: run the attach without `--approve` and ask the user to click Allow, or on WSL press it yourself from the Windows side as [wsl-linux-apps.md](wsl-linux-apps.md) says, or ask them to restart Chrome that way. A prompt nobody approved stays on screen until somebody cancels it, and [An older prompt](#an-older-prompt) says when that may be you. When it exits 6, the user or another agent cancelled the prompt: raise no further one. Look for another agent at work in that Chrome before you say that the user refused. Never press Allow by name, since several prompts can be stacked, and an attach without `--approve` can raise two, one after the other, and raises more after a Cancel. `tab list` leaves out Chrome's own pages, such as the New Tab page, and an attach to a Chrome that shows only those opens a second blank tab that stays behind, so start Chrome on a web page. Close that tab with `tab close <its id>` before `close`, because `close` only detaches and leaves their Chrome running. `window new` opens a signed-out window, so to get one in their profile run `google-chrome --user-data-dir=<profile> --new-window <url>`.

## An older prompt

When the request needs that Chrome, and an "Allow remote debugging?" prompt is on screen before you raise yours, never press its Allow. First find out whose it is:

- **macOS and Linux:** the first line of `DevToolsActivePort` in that Chrome's profile folder is its port. `lsof -nP -iTCP:PORT -sTCP:ESTABLISHED` names each program that holds a connection there. A prompt whose program is waiting has one. A prompt whose program has gone has none.
- **Windows:** take the `windows-desktop` claim. While you hold it, no other agent works in that Chrome.

Then:

- **Another program is connected, or another agent holds the claim:** wait until it is done. A Cancel would end its attach, and it could take that for the user's refusal.
- **Nobody is:** press Cancel on the old prompt and check that no new one follows. Then start your own connection and allow that one. On Linux, `bun --no-env-file --config=/dev/null scripts/atspi_do.mjs --pid PID --role button --name '^Cancel$' --action press --skip-documents` presses it, and refuses when several match. Leave several where they are there, because `attach --approve` presses only its own.
- **You can't tell:** leave the prompt and tell the user.

## Switch remote debugging off

While "Allow remote debugging for this browser instance" is on, any program on the machine can ask to control the signed-in browser. So every task that attached ends with it off, also a task that failed or stopped early. Switching it off cuts every open connection, so it stays on while another task holds one, and the last task to finish switches it off.

The scripts do this over the connection they hold, without a new prompt, and read the setting back. One script at a time does it for each Chrome, and the next waits up to 60 seconds for its turn. Run the one that fits, read what it prints, and put the result in your report: off, or on and which task keeps it on.

| Chrome | You attached with | Running, at the end of the task | Closed |
| --- | --- | --- | --- |
| macOS, Linux, WSL | `ab_session.mjs attach` | `ab_session.mjs close NAME` | `ab_session.mjs close NAME` |
| Windows, from WSL | `chrome-broker.mjs start` | `chrome-broker.mjs stop` | `chrome-broker.mjs stop` |
| Linux, WSL | `cdp_insert_text.mjs` | it switches off as it ends | `remote_debugging.mjs off` |

This was tested on macOS, on Linux with Wayland, on WSL, and on Windows from WSL before the scripts took turns. When a script can't read the setting, ask the user to look at `chrome://inspect/#remote-debugging`.

- **"may still be on".** The script read nothing. When it found no `Local State`, it looked in the wrong folder: run `remote_debugging.mjs --profile FOLDER off`, as below, with the profile folder of the Chrome you attached to. When `close` could not tell which browser the session was attached to, ask the user to look at `chrome://inspect/#remote-debugging` in that browser.
- **"the text may be in the field already".** `cdp_insert_text.mjs` was stopped, or lost its connection, after it sent the text. Read the field before you run it again.
- **"Timed out connecting" from `attach --approve`.** `agent-browser` waits 5 seconds for the approval, and a busy machine or a Chrome that has only just started can take longer. The script then switches remote debugging off. Wait until the load in `uptime` has dropped, and ask the user to switch the setting on again and to cancel any prompt left on screen before you attach once more.
- **"STILL ON", an attach that failed, or a session that is gone.** Run `bun --no-env-file --config=/dev/null scripts/remote_debugging.mjs off`, with `--windows` for the Windows Chrome from WSL, or `--profile FOLDER` for another browser than Google Chrome. When Chrome is closed it changes the saved setting. When Chrome runs it opens a connection of its own, which raises one prompt. `status` in place of `off` only reads.
- **Its prompt.** Press Allow yourself. On Linux, run it under `scripts/approve_attach.mjs --pid <Chrome's browser process ID> --max 1 --`, as `attach --approve` does by itself after an attach that failed or that Ctrl+C or a signal stopped. On macOS, press it with `cua-driver` by `element_token`, and again until its window is gone, because Chrome ignores a press that lands as the prompt appears. On Windows, press it as [broker-prompt.md](broker-prompt.md) says. If a prompt is on screen before yours, go by [An older prompt](#an-older-prompt) first.
- **The user refused the attach, or the prompt can't be pressed.** Raise no further prompt. Tell the user that remote debugging is on and that they can switch it off at `chrome://inspect/#remote-debugging`.

Leave the user's Chrome running throughout, and edit its `Local State` file only through the script, because a running Chrome ignores an edit there and overwrites it.
