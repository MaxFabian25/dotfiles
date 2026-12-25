# `cua-driver` from the command line

The driver's own `cua-driver` skill documents its tools, and `cua-driver describe <tool>` prints a tool's arguments. This page has what differs on the user's machines. All agents on a machine share one driver, so a window that you didn't open or a recording that you didn't start may belong to another agent.

- **Call.** On macOS and Linux run `cua-driver-defaults call <tool> '<json>'`, also where the vendor's skill shows `cua-driver call`. It starts the driver when none runs, and gives reads the longer budget that [computer-use.md](computer-use.md) names. On Windows run `cua-driver call <tool>` with the JSON on standard input.
- **Session.** Put the same short `session` label, one that no other agent would choose, into the JSON of every call. An element token, and a pixel click from a screenshot, work only in the session that read them. A call without a label runs in a throwaway session, which refuses the token as stale and the click with `screenshot_context_missing`. After five idle minutes the label works again, but read the window anew first, because its old tokens and screenshots are gone.
- **Picture.** Add `--screenshot-out-file <path>` to a call that returns one, then open that file. Without the option the picture fills the answer as base64 text.
- **Several steps.** Send known steps in one `run_steps` call. For a `run_script` flow, write the script to a file and run `bun --no-env-file --config=/dev/null scripts/cua-js.mjs <file>` on macOS and Linux, or `bun --no-env-file --config=NUL scripts/cua-js.mjs <file>` on Windows. It prints only the script's console output and return value, or its error with the script line; `--calls` adds the per-call log.
- **Recording.** The driver makes one recording at a time, and a second `start_recording` takes over from the first without a word. Ask `get_recording_state` first, and wait while one runs that isn't yours.
- **Browser pages.** The command line also offers the driver's `browser_*` tools, which the user chose to hide. Use Ardia or `agent-browser`, as the skill says.
- **No driver runs.** `cua-driver-defaults call list_windows '{}'` starts it on macOS and Linux, and `cua-driver autostart kick` on Windows. When that doesn't help, `cua-driver doctor` says what is missing. Leave `cua-driver serve` and `cua-driver stop` alone, because the driver answers the other agents too. When the driver was started anew, read your window again.
- **The MCP server.** An agent that has the `cua-driver` MCP server, such as Codex, can use its tools as well. Keep to one of the two in a flow, because on Linux the server is a driver of its own, which doesn't know the shared one's sessions.

On macOS the CuaDriver app holds the rights to the screen and the controls. If `cua-driver permissions status` says that one is missing, run `cua-driver permissions grant`, and ask the user to approve the macOS prompt that it waits on.

Chrome's Save As dialog on Windows is a separate top-level window with its own PID, so send `press_key` `return` to that window, then confirm the file on disk, because the effect reports as unverifiable.
