# A window the user finishes

For a browser window in which the user has to act, such as a login, MitID, a CAPTCHA or a filled form that waits for Submit.

## Which machine

Open it on the Mac, where the user sits. They use Omarchy and WSL headlessly, so a window there goes unseen. Three cases differ:

- **The user says they are at work.** Use the Windows desktop of the work PC, under its approval rules.
- **The sign-in fills a profile that another machine holds**, such as `account-sign-in`'s `window`. Open it on that machine, and name the machine when you ask the user.
- **The Mac doesn't answer over SSH.** Ask the user which machine they are at.

## On the Mac

From another machine, start the session over SSH. MAC is the Mac's name in `work-across-tailscale-machines`. The window stays open when the connection ends.

```bash
ssh -n MAC 'zsh -lc "cd ~/.claude/skills/browser-and-computer-use && bun --no-env-file --config=/dev/null scripts/ab_session.mjs start NAME --headed --idle-timeout 72h -- open URL"'
```

1. **Do every step you can yourself**, and stop at the one that needs the user.
2. **Tell the user in the thread** that the window is on the Mac, possibly behind other windows, and what to do in it.
3. **Wait in background mode** by reading `get url` every few seconds. Before each read, check that `kill -0 $(cat ~/.agent-browser/NAME.pid)` succeeds on the Mac. Once the user has closed the window, `run` would start an empty one.
4. **Close the session** when the task is done.

## On Linux

For the cases above that stay on a Linux machine. T3 Code runs each agent in a systemd scope and stops everything in that scope when the agent finishes. A browser started the ordinary way sits in that scope and closes with it, and unsent text is lost. `--idle-timeout` does not prevent this. Start the session in a scope of its own, with a `--unit` that matches the session name:

```bash
WAYLAND_DISPLAY=wayland-1 DISPLAY=:0 XDG_SESSION_TYPE=wayland OZONE_PLATFORM=wayland \
  systemd-run --user --scope --quiet --slice=app.slice --unit=NAME -- \
  bun --no-env-file --config=/dev/null scripts/ab_session.mjs start NAME --profile DIR --headed --idle-timeout 72h --args=--ozone-platform=wayland -- open URL
```

1. **Confirm that the window shows.** An agent's shell can lack the display settings above, and Chrome then loads the page without a window. On Omarchy, `HYPRLAND_INSTANCE_SIGNATURE=$(ls -t "$XDG_RUNTIME_DIR/hypr" | head -1) hyprctl clients` lists it.
2. **Move a window you already started.** Save the typed text, close the session, then start it again as above. A running browser stays in the scope it started in.
3. **Confirm the scope before you hand over.** `cat /proc/$(cat "$XDG_RUNTIME_DIR/agent-browser/NAME.pid")/cgroup` ends in `NAME.scope`. If it names a `t3code-` scope, the window will close with you.
4. **Before each later `run NAME`, check `systemctl --user is-active NAME.scope`.** If the browser has stopped, `run` starts an empty one inside your own scope.
5. **Save the typed text in the task folder**, because a restart of the computer or the idle timeout still closes the window. Tell the user when the timeout ends.

`close NAME` ends the scope too. A delegate reports NAME to its parent, which owns the window from then on.
