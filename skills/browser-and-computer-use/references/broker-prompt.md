# The Windows Chrome broker

## Its "Allow remote debugging?" prompt

Press the "Allow remote debugging?" prompt that your own `start` raised yourself, with the Windows `cua-driver.exe` from WSL, and don't ask, because the user's request is the yes, as [attach.md](attach.md) says. Before `start`, run `cua-driver.exe call list_windows '{}'`: if a window titled "Allow remote debugging?" is already open, go by [An older prompt](attach.md#an-older-prompt). With the `windows-desktop` claim in your hands you press its `Button "Cancel"`, and check that the window is gone before you run `start`. While `start` waits (up to 2 minutes), find the new window of that title, read it with `get_window_state` with `timeout_ms` `90000`, because its tree answers slowly, and click its `Button "Allow"` by `element_token`, giving the same `session` in both calls' JSON. The click reports its effect as `unverifiable`, so take `start`'s `connected` as the proof. If `start` reports `connected` before you click, send no click; if it reports that Chrome closed the connection, run `start` again and press its new prompt.

## What else it can do

`chrome-broker.mjs --help` has the arguments.

- **Finish an OAuth sign-in** in a `--new-context` page with a session that only the user's profile holds: `hand-over`, or `catch` when your own script must use the redirect. Once `status SOURCE` shows `watching`, wait for the user to select Authorize on the provider's page.
- **Save a download,** such as a private key, into a folder of your choosing: `download-dir`.
- **Run a script of your own before the site's scripts,** such as one that turns off a browser feature that the site would call: `open --init-script`.
