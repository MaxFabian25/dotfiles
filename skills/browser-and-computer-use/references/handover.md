# A window the user finishes

For a browser window that stays open for the user after your turn, such as a filled form that waits for their CAPTCHA or Submit.

On Linux, T3 Code runs each agent in a systemd scope and stops everything in that scope when the agent finishes. A browser started the ordinary way sits in that scope and closes with it, and unsent text is lost. `--idle-timeout` does not prevent this. Start the session in a scope of its own, with a `--unit` that matches the session name:

```bash
systemd-run --user --scope --quiet --slice=app.slice --unit=NAME -- \
  bun --no-env-file --config=/dev/null scripts/ab_session.mjs start NAME --profile DIR --headed --idle-timeout 72h -- open URL
```

1. **Move a window you already started.** Save the typed text, close the session, then start it again as above. A running browser stays in the scope it started in.
2. **Confirm the scope before you hand over.** `cat /proc/$(cat "$XDG_RUNTIME_DIR/agent-browser/NAME.pid")/cgroup` ends in `NAME.scope`. If it names a `t3code-` scope, the window will close with you.
3. **Before each later `run NAME`, check `systemctl --user is-active NAME.scope`.** If the browser has stopped, `run` starts an empty one inside your own scope.
4. **Save the typed text in the task folder**, because a restart of the computer or the idle timeout still closes the window. Tell the user when the timeout ends.

`close NAME` ends the scope too. A delegate reports NAME to its parent, which owns the window from then on.
