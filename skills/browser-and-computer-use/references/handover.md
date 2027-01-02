# A window the user finishes

For a browser window with a step that only the user can do, such as a passkey, MitID or a CAPTCHA. Hand a filled form over to the user to submit. When the site's own skill lets you send the form after the user's word, show it to them instead, wait for that word and send it yourself. A login is such a step only when no password vault that you may read holds it. Otherwise [sign in yourself](agents-browser.md#sign-in-to-a-site-there).

## Which machine

Open it on the Mac, where the user sits. They use Omarchy and WSL headlessly, so a window there goes unseen. Four cases differ:

- **The user says they are at work.** Use the Windows desktop of the work PC. [work-pc.md](work-pc.md) says what needs a question there. Start it as [windows.md](windows.md) says, with `-LaunchArguments '--headed'`, from a native shell or from WSL through `winps -L`. Without that flag, or over SSH, which plain `winps` uses, the browser stays invisible.
- **The step needs a profile that another machine holds.** For the accounts of `account-sign-in`, use its `window`, which shows the laptop's browser on the Mac, and follow that skill's steps instead of the ones below. For any other profile, open the window on the machine that holds it, and tell the user which machine it is and why it can't be the Mac. WSL shows no window, so read [On WSL](#on-wsl) first.
- **The step belongs to the user's own accounts and Ardia holds them.** Open it in their own browser, as [user-browser.md](user-browser.md) says, and tell them the tab's title.
- **The Mac doesn't answer over SSH.** Ask the user which machine they are at.

## Hand it over

1. **Do every step you can yourself**, and stop at the one that needs the user.
2. **Save only draft content in the task folder**, because a restart or the idle timeout closes the window. Keep passwords, one-time codes and other secrets out of the copy and the handover message.
3. **Tell the user in the thread** on which machine the window is, that other windows may cover it, what to do in it, and when the timeout ends. Add `Tried: WHAT, WHERE IT STOPPED, WHY ONLY THEY CAN DO IT`.
4. **Wait in background mode** without `agent-browser`, which opens an empty page once the user has closed theirs. Run `get cdp-url` once for the port. Then read `curl -fsS --connect-timeout 5 http://127.0.0.1:PORT/json/list` on the window's machine every few seconds, for the work PC from WSL, and find your page by its `id`. Its `url` shows how far the user is. Print only the host and path, because a login address can carry a token. Read the exit code before you filter the output, because a pipe hides it:
   - **0 and the `id` is there:** the window is open.
   - **0 without the `id`, or 7:** the user has closed the window.
   - **28 from WSL:** the same, because a closed Windows port never answers there.
   - **255 from `ssh`:** the machine is asleep or offline, so keep reading.
5. **Close the session** when the task is done. A helper reports NAME to the agent that started it instead, and so on up to the agent that the user talks to, which owns the window from then on.

## On the Mac

Open the page in "Ardia for agents", the browser that agents share there. A later session then has the sign-in too:

```bash
ssh -n MAC 'zsh -lc "bun --no-env-file --config=/dev/null ~/.claude/skills/account-sign-in/scripts/agent_profiles.mjs open mac NAME \"URL\""'
```

MAC is the Mac's name in `work-across-tailscale-machines`. Leave out the `ssh` when you run there. The window stays open when the connection ends. [agents-browser.md](agents-browser.md) has the other commands, and what to do when Google or another site refuses a sign-in there. Step 4 above doesn't work with its `sign-in` command.

## On Omarchy

T3 Code runs each agent in a systemd scope and stops everything in that scope when the agent finishes. A browser started the ordinary way sits in that scope and closes with it, and unsent text is lost. `--idle-timeout` does not prevent this. Start the session in a scope of its own, with a `--unit` that matches the session name:

```bash
WAYLAND_DISPLAY=wayland-1 DISPLAY=:0 XDG_SESSION_TYPE=wayland OZONE_PLATFORM=wayland \
  systemd-run --user --scope --quiet --slice=app.slice --unit=NAME -- \
  bun --no-env-file --config=/dev/null scripts/ab_session.mjs start NAME --profile DIR --headed --idle-timeout 72h --args=--ozone-platform=wayland -- open "URL"
```

1. **Confirm that the window shows.** An agent's shell can lack the display settings above, and Chrome then loads the page without a window. `HYPRLAND_INSTANCE_SIGNATURE=$(ls -t "$XDG_RUNTIME_DIR/hypr" | head -1) hyprctl clients` lists it.
2. **Confirm the scope before you hand over.** `cat /proc/$(cat "$XDG_RUNTIME_DIR/agent-browser/NAME.pid")/cgroup` ends in `NAME.scope`. If it names a `t3code-` scope, the window will close with you.
3. **Move a window you already started.** Save only draft content as in step 2 of [Hand it over](#hand-it-over), close the session, then start it again as above. A running browser stays in the scope it started in.

`close NAME` ends the scope too.

## On WSL

While `guiApplications=false` stands in `.wslconfig` in the user's Windows home folder, WSL shows no window. When a step needs a profile that WSL holds, do it yourself on the hidden display `:99`. If only the user can do it, ask them how they want to go on.
