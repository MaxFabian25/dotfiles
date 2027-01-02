# The work PC, and accounts of the employer

The employer manages this PC, Windows and WSL alike. Its accounts and its security software are at stake.

## What needs a yes

**The user's request is the yes for the sites that it needs,** also when they only say "do it for me". Open their Chrome there, attach to it and do the work. Say so in the same message, and name the sites that you used in your report. When the request needs mail or chat that only this PC has, read it there in the same way. Say so before you change computer or profile.

Ask first before you:

- open any other site in their Chrome. In a profile of its own it needs no question.
- install something on Windows.
- give a program a new right. Remote debugging for your own connection is part of the yes, because it is off again at the end.

Sending, posting and changing need the user's request, as everywhere. Foreground input while the user sits there keeps its question, as [windows.md](windows.md) says. The employer's accounts keep their own rules, and this yes opens none of them.

## The user's Chrome on Windows, from WSL

Use `chrome-broker.mjs`, not a DevTools client of your own. It holds one connection, so the user sees one prompt, and it hides secrets in its replies.

1. Read [broker-prompt.md](broker-prompt.md), and check whether a prompt is open already.
2. Take the `windows-desktop` claim, as `work-across-tailscale-machines` says.
3. Run `bun --no-env-file --config=/dev/null scripts/chrome-broker.mjs start --who NAME`, then `open URL --who NAME`. Give both the NAME of your claim. Exit 3 means that another task holds the claim, and names it.
4. Run `stop` when you are done, also after a failure. It switches remote debugging off. Report what it read back.

`--help` lists the rest.

## Other routes

- **Your own `agent-browser` session on Windows:** start it as [windows.md](windows.md) says.
- **A Windows program, from WSL:** `cua-driver.exe call TOOL`, with the JSON on standard input. Its guide is `/mnt/c/Users/USER/.claude/skills/cua-driver/WINDOWS.md`. For input, see [windows.md](windows.md).
- **A Linux program in WSL:** see [wsl-linux-apps.md](wsl-linux-apps.md).

## Rules

- **Send input only through the driver.** Raw input, such as `xdotool type`, goes to whichever window has focus. So does `cua-driver.exe` in the foreground, which can still report success. Stop after the first input without a visible effect, and find out where it went.
- **Test the network from Windows with PowerShell:** `powershell.exe -NoProfile -Command '(Test-NetConnection example.com -Port 443).TcpTestSucceeded'`. Use no `curl.exe` or `Invoke-WebRequest`, because the security software cut the PC off over them.
- **When Windows Chrome loads nothing,** test the network that way, then try `plain_page.mjs` on WSL. The two have separate networks and profiles.
