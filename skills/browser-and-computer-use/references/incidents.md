# Dated evidence behind the rules of this skill

## Folders inside the workspace for a Codex workspace-write sandbox

With these a delegated Codex task opened and read a page on 7 November 2026.

On 11 December 2026 two Sol delegates that T3 ran with full access set them anyway. To keep the paths short, they pointed them at `/proc/$$/cwd` on WSL and `/proc/$$/fd/9` on Omarchy. On both machines Chrome stopped with `Zygote process exited prematurely with exit code -1 (namespace sandbox)`. The same commands without the variables opened the page on both machines. From a Claude Code session, `TMPDIR` and `XDG_CONFIG_HOME` on `/proc/$$/cwd` together reproduced the failure, and each one alone did not.

## A short path for a Chrome profile or a socket

On 7 November 2026 a Chrome whose profile sat deep in a project folder died with `Socket path too long`.

## Launch flags on a running session

On 23 December 2026, with agent-browser 0.45.1 on macOS, a headless session on a throwaway `--profile` got commands without that flag. Chrome kept its process ID, the page, localStorage and session storage. Adding `--idle-timeout` kept them too. Adding `--user-agent` or `--args`, or passing another `--profile`, relaunched Chrome on `about:blank`; on the same profile a cookie with a lifetime and localStorage survived, and a session cookie did not. When the session's daemon was stopped, the next command without `--profile` started a browser that did not hold the profile's localStorage.

## A page's own tool that times out

On 29 December 2026, with agent-browser 0.45.1 on macOS, a tool on a local test page raised a counter and then took longer than its limit. `webmcp invoke` reported `timed_out` and exited 0, the counter stood at 1, and `batch --bail` ran the next step.

## Archive copies of a page behind a bot wall

On 9 November 2026 an exact-URL Internet Archive address returned the page. On 11 November 2026 `https://archive.org/wayback/available?url=<url>` returned a dated copy with status 200 for 7 of 8 pages that refused curl and WebFetch.

## A headed session on the hidden display for a bot wall

On 14 November 2026 an agent-browser `--headed` session on `:99` opened a page; that no window showed on the user's desktop follows from the display and was not checked there. Whether it passes the same walls as a visible window was not tested.

## An ordinary Chrome for a bot wall

On 24 December 2026 twelve public pages that refuse agents were loaded twice each on the Mac. Chrome started the ordinary way showed the real page in 39 of 48 loads, headless `agent-browser` with Chrome's user agent in 39 of 96, and `agent-browser --headed` in 8 of 24. The sign that made the difference is `navigator.webdriver`: Chrome sets it when it starts with `--headless`, `--enable-automation` or `--remote-debugging-port=0`. Ardia went from 90 of 96 to 9 of 24 when that sign was switched on. The user then chose "Yes, for signed-out reading only (Recommended)". The same evening `plain_page.mjs` read 10 of the 12 on the Mac and on the Omarchy laptop, and 6 of 6 on WSL. Glassdoor and Reddit refused.

## Ardia in Chrome's place

On 24 December 2026 the user chose to replace Chrome with Ardia in stages: the Mac first, Omarchy and WSL once a low-risk account stays signed in, and Windows once Ardia is signed and has the `ardia` command there. Chrome stays installed. During the setup seven `ssh` calls without a session name left seven helpers running, and the next command failed with "Connection reset by peer". Closing them fixed it.

Installing the command also wrote its makers' skill, `ardia`, into the agents' skill folders. An agent removed it, because its description claims all web reading for the browser where the user is signed in. The user answered "that sounds positive, no?". So the skill is installed on the Mac, and Ardia goes first there, also for ordinary pages.

On 25 December 2026 the user dropped the wait for Omarchy and WSL: "I just think it's stupid to be so careful? So unnecessary", "Just roll it out" and "We can always switch back to chrome if we don't like it". On Omarchy that day, 8 of 16 headless starts of Ardia 0.2.53 gave a page of 0 by 0, and none of Chrome's 6, so `ardia-agent` opens a window on a hidden display instead. An agent then reported that Ardia on Linux shows `cua-driver` only a window's title, and kept LinkedIn on Chrome. The user asked "are you sure this isn't just a config issue?". It was one: Ardia registers two accessibility apps, and without a session bus only the page's is left. The same day Ardia became the laptop's default browser, with the `ardia` command and its skill.

## A user agent that says `HeadlessChrome`

On 13 November 2026 personal Outlook answered HTTP 500 to it and loaded with Chrome's ordinary one.

## An `open` that times out on a heavy page

On 13 November 2026 Outlook's page went on loading after `open` failed with "CDP command timed out: Page.navigate" or "no response came back".

## Chrome on the user's own Linux profile while the keyring is locked

On 18 November 2026 a Chrome started on that profile while the keyring was locked deleted every cookie it couldn't decrypt and signed the user out of every site.

## Electron apps with no accessibility tree, such as the Claude desktop app

On 11 November 2026 its window returned no tree, a background pixel click worked, and text arrived only in the foreground. Foreground `type_text` stopped after 224 of 799 characters when the user clicked another window.

## Foreground input on Windows

On 11 November 2026 a WinForms text box received "av" for a background Ctrl+A and Ctrl+V. On 12 November 2026 three scrolls sent while another window was in front reached that window, and text typed again after a lagging screenshot landed twice.

On 15 November 2026 the user chose 5 idle minutes over 15 for `win-presence --away-after`, accepting that a user reading the screen gives no input.

## A tree walk that outlasts the driver's default budget

On 24 November 2026 a walk of a small Chrome page of 647 nodes took 2.6 to 3.4 seconds on WSL, through the shared server on `:99` while eight runtimes ran and through a lone runtime on a private display alike, so the other runtimes did not slow it.

## Slow first screenshots on WSL

On 23 November 2026, in one site's rendered-page check with Playwright's Chromium, the first full-page screenshot at 390 px took 4.7 s, 70.2 s, 98.5 s and 99.2 s in four of five runs with the default launch, and the other run failed with "Unable to capture screenshot". With the GPU off it took 55 to 67 ms in five runs. On 22 November 2026 `--in-process-gpu` (94 s) and `--use-angle=swiftshader` (93 s) did not help. The first screenshot of `agent-browser` took 81 to 356 ms in six runs on 23 November 2026, and 173 to 225 ms in three full-page runs at 390 px on 22 December 2026 with 0.45.1.

## Attaching to the user's Chrome

On 10 November 2026, on WSL with agent-browser 0.42.0, one attach raised two prompts. The same day an attach to a Chrome that showed only its New Tab page opened a second blank tab that stayed behind. On 11 November 2026 a prompt nobody approved stayed on screen until the user cancelled it.

## Remote debugging left switched on

On 23 December 2026 the user decided that agents switch remote debugging off themselves after an approved connection, where the skill had only asked them to offer it.

The same day it was measured with Chrome 159 and agent-browser 0.45.1 on throwaway profiles, on macOS, on Windows from WSL, and on WSL's hidden display `:99`. On 24 December 2026 it was measured on Linux with native Wayland windows.

- Chrome keeps the setting as `devtools.remote_debugging.user-enabled` in `Local State`. An approved connection can open `chrome://inspect` and press the box.
- The press closed port 9222 within a second and cut both open connections, the other program's included. `Local State` showed the change 2 to 9 seconds later, and `DevToolsActivePort` stayed behind.
- A second connection kept the setting on in all three places, and was named by its program or its agent-browser session.
- `Target.getTargets` did not list other programs' connections, so the scripts read the system's socket table.
- A running Chrome ignored an edit of `Local State` and wrote its own value as it quit. A closed Chrome started with the edited value.
- A prompt whose program had gone stayed on screen, also after the setting was off, and held no connection.
- On 2 January 2027 this was tried with two prompts in a throwaway Chrome on Linux. While the older prompt's program waited, the system's socket table named it on Chrome's port. Once it was killed, the prompt stayed and the table named nobody. After a Cancel on that prompt, `attach --approve` attached with its own. It also did with the older prompt still open, and left that one alone. A Cancel on a prompt whose program still waited ended that program's attach. macOS and Windows weren't tried.
- On 2 January 2027 both ways to switch it on were tried in a throwaway Chrome on Windows, from WSL. A closed Chrome took over the setting that `remote_debugging.mjs on` had saved, and opened its port within about a second of its start. In a running one, `set_value` put the inspect page's address into a new tab in the background, `return` in the foreground opened it, and a background click ticked the box. The broker then connected both times after its own prompt was allowed.
- The same day `chrome-broker.mjs stop` reported "STILL ON" although the setting was off. A closed port on Windows doesn't refuse a connection from WSL, it never answers, and the read-back took no answer for an open port. It now reads Windows' socket table.
- On WSL two closes at the same moment each saw the other's connection, and both left the setting on. With one lock per profile folder, held until the script's own connection is gone, the last one switched it off. The system freed the lock when its holder was killed, also on `/mnt/c`, and a child process of the holder did not keep it.
- After Cancel Chrome answered `403`. With `--auto-connect` agent-browser then raised two more prompts by itself, and `attach --approve` pressed them and attached. With Chrome's exact address as `--cdp` it raised one prompt and failed at once on a Cancel, but waited 5 seconds for the approval, where `--auto-connect` waits 20.
- On macOS a SIGTERM during a waiting attach ended only agent-browser's launcher. The program behind it kept the prompt open and started the session again, so the script now ends the whole process group.
- On 24 December 2026 an `ssh` connection to another machine had the same port number as the script's own connection. It was counted as a second user of Chrome, so the setting stayed on. The scripts now compare addresses as well as port numbers.
- The same day, at a load of 20 to 35 on a laptop with 4 cores, 1 of 3 attaches to a Chrome that had just started was approved within the 5 seconds, and remote debugging was switched off after each failure. The approver asked for the 265 parts of Chrome's window one at a time. It now asks for up to 32 at once. In a Chrome that had been open for a while, at a load of 23 to 29, all 12 approvals then took under 3 seconds, and 1 of 12 took 5.5 seconds the old way.

## WSLg windows

- On 6 November 2026 background clicks brought a chat app's 3,385-byte reply and three files back from a WSLg window, with no click steps from the user.
- On 7 November 2026 `bring_to_front` restored a minimised WSLg window, and an agent pressed an "Allow remote debugging?" prompt there by pixel.
- On 11 November 2026 a long socket path made `cua-driver serve` exit 1.
- On 15 November 2026 remote debugging was switched on in the user's Chrome on `:0` for the first time. In the background a pixel click put the caret in the address bar, but `ctrl,a`, `ctrl,v` and Return went to the page, so the paste joined the old address and nothing opened. In the foreground the inspect page opened, and the setting was already on in the user's Default profile. With `cua-driver.exe call --session NAME` the next call found no screenshot. On a Chrome started with `--force-renderer-accessibility`, `ab_session.mjs attach --approve=PID NAME` attached and pressed each prompt itself.
- On 24 November 2026, in a throwaway Chrome on `:99`, foreground `type_text` by pixel filled a field and AT-SPI read the value back, and the same call by `element_token` failed.

## `read_page.mjs` on a Hyprland desktop

On 14 November 2026, in a systemd user unit given only `PATH` and `HOME`, it read the front pages of the FT and The Economist while the user's focused window stayed focused. A Chrome started that day with neither `ACCESSIBILITY_ENABLED=1` nor the desktop's AT-SPI switch showed accessibility tools no page, and every `cua-driver` exit turned that switch off.

## The broker's own "Allow remote debugging?" prompt

On 24 November 2026 the user said "Just use cua-driver to click allow, no?" and later "I thought I had already established that in scenarios like that, we use computer use to click the allow button", after agents had asked them to press the prompt their own broker start raised. From 24 to 26 November agents pressed it by UIA token with `cua-driver.exe`. On 26 November one prompt's tree answered only after a 6-second budget, and by the click Chrome had closed the connection, so a second `start` was needed; another prompt's tree answered within a 90-second budget, and that click connected.

## The user's own Chrome on the Mac and the Omarchy laptop

On 11 December 2026 the user chose fewer prompts for personal browser use. On their personal machines, the Mac and the Omarchy laptop, agents can read the sites the task needs in the user's Chrome and open a visible window without asking. Vendor approvals and new grants still need the user. This reverses, for those machines, the per-task and per-site approval and the 14 November 2026 choice "Allow :99 unasked", which still asked before a window on the user's desktop. The work PC, which the employer manages, kept its approval rules until 2 January 2027.

## The user's own Chrome on the work PC

On 2 January 2027 the user chose that a request that needs a site is the yes for it there too. The agent opens their Chrome, does the work and says so. It still asks before it opens other sites, installs something or gives a program new rights. Until then an agent asked there in each task, and a yes covered only the sites that the user named.

## The earlier exception for `e-conomic-ledger-read`

The choice of 2 January 2027 above covers this one. On 14 November 2026 the user approved opening or attaching to their own Chrome profile for read-only `e-conomic-ledger-read` searches without asking first, provided the agent states that it did so in the same message.

## The machine for a window the user acts in

On 24 December 2026 an agent opened a MitID login on the Omarchy laptop's screen. The user answered that every headed browser in which they have to step in belongs on the Mac, "Because the Mac is the one I use headed." At work they use the Windows desktop of the work PC. Otherwise they use Omarchy and WSL only headlessly.

The same day this was measured:

- A window started on the Mac over `ssh` from Omarchy stayed open after the connection ended, because the daemon's parent was then `launchd`.
- On Omarchy, an agent's shell had no `WAYLAND_DISPLAY`. `--headed` then reported a loaded page, while `hyprctl clients` listed no window. With `WAYLAND_DISPLAY` and `DISPLAY` alone, Chrome exited with "The platform failed to initialize". It opened with the settings that [handover.md](handover.md) now gives.
- `kill -0` on the daemon kept succeeding after the page was closed, and after Chrome had quit. The next `get url` then opened an empty page. Chrome on the Mac also listed a new tab beside the page, so an empty list is no sign either. The page's `id` was gone in the first case, and the port refused the connection in the second.

## A window left open for the user

On 22 December 2026, on the Omarchy laptop, a T3 Code delegate left filled forms open for the user. systemd stopped the delegate's scope when it finished, Chrome closed two seconds later, and the unsent text was lost. A window then started with `systemd-run --user --scope` outlived the agent that opened it. A side-by-side test the same day gave the same result: when the starting agent's unit stopped, the plain session's daemon ended, and the separate one stayed with its typed text.

## A D-Bus session of its own on the shared runtime folder

On 22 December 2026 at 11:14, on WSL, a reviewer started a `dbus-run-session` with the usual `XDG_RUNTIME_DIR`. Its accessibility bus replaced the socket `/run/user/1000/at-spi/bus`, and when it ended it left a dead one. Until the service was restarted at 11:28, a newly started `cua-driver` saw windows but nothing in them. A server that had been connected before did not reconnect after the restart. Two such sessions on one scratch folder gave the same result.

## A first page of one table

On 30 December 2026 four agents read 234 runs since 25 December. Of 120 runs that drove a page or an app directly, 28 had read none of this skill's texts, and the middle one had 3,833 words in view. `agent-browser`'s own guide showed no benefit: 6 of 152 commands failed after reading it, and 3 of 112 without. The first page went from 2,207 words to about 350 because of that.

- **The wrong browser cost most.** In 11 runs, for about 37 minutes, an agent looked for a sign-in where it wasn't.
- **`--executable-path` was forgotten.** With agent-browser 0.45.1, the next command without it started the configured browser on `about:blank`.
- **`ardia` without a command word opened the user's browser.** It happened twice that day: with `--help-all`, and with an empty `--port`.
- **`ardia computer` on Linux was cua-driver 0.73.1,** where 0.89.0 was installed. The two differ in 34 tools.

## A Chrome profile opened in Ardia

On 26 December 2026 Ardia 0.2.53 on the Mac couldn't read the cookies of a Chrome 159 profile, and removed them. Open a Chrome profile in Ardia only as a copy.

## A window for each agent

In a tab hidden behind another in its window, a click took 5 seconds in Ardia, and in Chrome 4 of 4 clicks got lost.
