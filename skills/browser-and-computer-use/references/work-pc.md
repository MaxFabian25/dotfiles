# The work PC, and accounts of the employer

The employer manages this PC, Windows and WSL alike. Its accounts and its security software are at stake.

## What needs a yes

**The user's request is the yes for the sites that it needs,** also when they only say "do it for me". Open their Chrome there and do the work. For paywalled news, follow [read-page.md](read-page.md) and skip the broker and remote debugging. For other sites, attach as below. Say so in the same message. When the request needs mail or chat that only this PC has, read it there in the same way. Say so before you change computer or profile.

A site that the work can't be finished without is one that the request needs, also when it turns up on the way, such as the sign-in page that a site leads to. One that would only be handy is another site. Name both kinds in your report.

Ask first before you:

- open another site in their Chrome. In a profile of its own it needs no question.
- install something on Windows.
- give a program a new right. Opening Chrome and switching remote debugging on for the task are part of the yes, because the work can't be done without them and the setting goes off again at the end.

Sending, posting and changing need the user's request, as everywhere. Foreground input while the user sits there keeps its question, as [windows.md](windows.md) says. The employer's accounts keep their own rules, and this yes opens none of them.

## The user's Chrome on Windows, from WSL

Use `chrome-broker.mjs`, not a DevTools client of your own. It holds one connection, so the user sees one prompt, and it hides secrets in its replies.

1. Read [broker-prompt.md](broker-prompt.md), and check whether a prompt is open already.
2. Take the `windows-desktop` claim, as `work-across-tailscale-machines` says.
3. Run `bun --no-env-file --config=/dev/null scripts/remote_debugging.mjs --windows on`. It works when Chrome takes connections already or is closed with a saved setting.
4. If Chrome is closed, start it with `(cd /mnt/c && /mnt/c/Windows/System32/cmd.exe /d /c start "" chrome about:blank </dev/null)`. If debugging is off, including when the setting has never been saved, [tick the box](#switch-remote-debugging-on-in-a-running-chrome). Before step 5, check that `bun --no-env-file --config=/dev/null scripts/remote_debugging.mjs --windows status` shows `"port":"accepts connections"`.
5. Run `bun --no-env-file --config=/dev/null scripts/chrome-broker.mjs start --who NAME`, then `open URL --who NAME`. Give both the NAME of your claim. Exit 3 means that another task holds the claim, and names it.
6. Run `stop` when you are done, also after a failure or while your broker is still connecting after a timeout. If the user refused or you cannot press the prompt, raise no further prompt. Otherwise, if no broker started or `stop` exits 5, follow [Switch remote debugging off](attach.md#switch-remote-debugging-off) with `--windows`. Report what stayed on or what you read back.

`--help` lists the rest.

### Switch remote debugging on in a running Chrome

A running Chrome reads its saved setting only as it starts, and a command line can't open the page with the box. Leave their Chrome open, because a restart can lose what they typed. Use the Windows `cua-driver.exe` with one `session` in every call:

1. Click `Button "New Tab"` by `element_token`, and read the window again.
2. The next step is foreground input, so first follow the bullet on it in [windows.md](windows.md). Ask when the user is present or their presence is unknown.
3. Call `bring_to_front`. Then send one `run_steps` with `set_value` of `chrome://inspect/#remote-debugging` on `Edit "Address and search bar"`, and `press_key` `return` on the same token with `delivery_mode` `foreground`.
4. Read the window again and click `CheckBox "Allow remote debugging for this browser instance"` when it shows `selected=false`. Close that tab with its own `Button "Close"`.
5. `remote_debugging.mjs --windows status` then shows `"port":"accepts connections"`. `saved` follows some seconds later.

## Other routes

- **Your own `agent-browser` session on Windows:** start it as [windows.md](windows.md) says.
- **A Windows program, from WSL:** `cua-driver.exe call TOOL`, with the JSON on standard input. Its guide is `/mnt/c/Users/USER/.claude/skills/cua-driver/WINDOWS.md`. For input, see [windows.md](windows.md).
- **A Linux program in WSL:** see [wsl-linux-apps.md](wsl-linux-apps.md).

## Rules

- **Send input only through the driver.** Raw input, such as `xdotool type`, goes to whichever window has focus. So does `cua-driver.exe` in the foreground, which can still report success. Stop after the first input without a visible effect, and find out where it went.
- **Test the network from Windows with PowerShell:** `powershell.exe -NoProfile -Command '(Test-NetConnection example.com -Port 443).TcpTestSucceeded'`. Use no `curl.exe` or `Invoke-WebRequest`, because the security software cut the PC off over them.
- **When Windows Chrome loads nothing,** test the network that way, then try `plain_page.mjs` on WSL. The two have separate networks and profiles.
