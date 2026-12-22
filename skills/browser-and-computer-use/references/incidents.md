# Dated evidence behind rules in SKILL.md

## Folders inside the workspace for a Codex workspace-write sandbox

With these a delegated Codex task opened and read a page on 7 November 2026.

On 11 December 2026 two Sol delegates that T3 ran with full access set them anyway. To keep the paths short, they pointed them at `/proc/$$/cwd` on WSL and `/proc/$$/fd/9` on Omarchy. On both machines Chrome stopped with `Zygote process exited prematurely with exit code -1 (namespace sandbox)`. The same commands without the variables opened the page on both machines. From a Claude Code session, `TMPDIR` and `XDG_CONFIG_HOME` on `/proc/$$/cwd` together reproduced the failure, and each one alone did not.

## A short path for a Chrome profile or a socket

On 7 November 2026 a Chrome whose profile sat deep in a project folder died with `Socket path too long`.

## A headed session on the hidden display for a bot wall

On 14 November 2026 an agent-browser `--headed` session on `:99` opened a page; that no window showed on the user's desktop follows from the display and was not checked there. Whether it passes the same walls as a visible window was not tested.

## A user agent that says `HeadlessChrome`

On 13 November 2026 personal Outlook answered HTTP 500 to it and loaded with Chrome's ordinary one.

## An `open` that times out on a heavy page

On 13 November 2026 Outlook's page went on loading after `open` failed with "CDP command timed out: Page.navigate" or "no response came back".

## Chrome on the user's own Linux profile while the keyring is locked

On 18 November 2026 a Chrome started on that profile while the keyring was locked deleted every cookie it couldn't decrypt and signed the user out of every site.

## Electron apps with no accessibility tree, such as the Claude desktop app

On 11 November 2026 its window returned no tree, a background pixel click worked, and text arrived only in the foreground.

## Foreground input on Windows

On 12 November 2026 three scrolls sent while another window was in front reached that window, and text typed again after a lagging screenshot landed twice.

## The broker's own "Allow remote debugging?" prompt

On 24 November 2026 the user said "Just use cua-driver to click allow, no?" and later "I thought I had already established that in scenarios like that, we use computer use to click the allow button", after agents had asked them to press the prompt their own broker start raised. From 24 to 26 November agents pressed it by UIA token with `cua-driver.exe`. On 26 November one prompt's tree answered only after a 6-second budget, and by the click Chrome had closed the connection, so a second `start` was needed; another prompt's tree answered within a 90-second budget, and that click connected.

## The user's own Chrome on the Mac and the Omarchy laptop

On 11 December 2026 the user chose fewer prompts for personal browser use. On their personal machines, the Mac and the Omarchy laptop, agents can read the sites the task needs in the user's Chrome and open a visible window without asking. Vendor approvals and new grants still need the user. This reverses, for those machines, the per-task and per-site approval and the 14 November 2026 choice "Allow :99 unasked", which still asked before a window on the user's desktop. The work PC, which the employer manages, keeps its existing approval rules.

## Standing exception for `e-conomic-ledger-read`

On 14 November 2026 the user approved opening or attaching to their own Chrome profile for read-only `e-conomic-ledger-read` searches without asking first, provided the agent states that it did so in the same message.

## A window left open for the user

On 22 December 2026, on the Omarchy laptop, a T3 Code delegate left filled forms open for the user. systemd stopped the delegate's scope when it finished, Chrome closed two seconds later, and the unsent text was lost. A window then started with `systemd-run --user --scope` outlived the agent that opened it. A side-by-side test the same day gave the same result: when the starting agent's unit stopped, the plain session's daemon ended, and the separate one stayed with its typed text.

## A D-Bus session of its own on the shared runtime folder

On 22 December 2026 at 11:14, on WSL, a reviewer started a `dbus-run-session` with the usual `XDG_RUNTIME_DIR`. Its accessibility bus replaced the socket `/run/user/1000/at-spi/bus`, and when it ended it left a dead one. Until the service was restarted at 11:28, a newly started `cua-driver` saw windows but nothing in them. A server that had been connected before did not reconnect after the restart. Two such sessions on one scratch folder gave the same result.
