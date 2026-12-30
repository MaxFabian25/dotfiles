# Programs and system dialogs with `cua-driver`

On macOS and Linux run `cua-driver-defaults call TOOL 'JSON'`, also where the makers' skill shows `cua-driver call`. On Windows see [windows.md](windows.md), and from WSL to a Windows program [work-pc.md](work-pc.md). `cua-driver list-tools` names the tools and `cua-driver describe TOOL` prints the arguments of one. Leave `ardia computer` alone: it's the same driver, in an older version on Linux.

```bash
cua-driver-defaults call launch_app '{"session":"invoice-7f3a","name":"gcr-viewer","additional_arguments":["/home/me/a.crt"]}'
cua-driver-defaults call get_window_state '{"session":"invoice-7f3a","pid":844,"window_id":10725}' --screenshot-out-file SCRATCH/shot.png
cua-driver-defaults call run_steps '{"session":"invoice-7f3a","pid":844,"window_id":10725,"steps":[{"tool":"click","args":{"element_token":"s00000005:7"}},{"tool":"press_key","args":{"key":"enter"}}],"observe":{}}'
cua-driver-defaults call end_session '{"session":"invoice-7f3a"}'
```

- **Session.** Put the same label, one that no other agent would choose, into every call. An element token or a pixel click works only in the session that read it. Without a label the driver answers "stale" or `screenshot_context_missing`. After five idle minutes, read the window again first. End yours when you are done, because an update of the driver waits for it.
- **Start.** When `launch_app` answers without a window, `list_windows` with the `pid` finds it a moment later. A program can open with its last contents, so clear or note them first. Quit what you started, on the Mac with `invoke_menu` and `"path":["Calculator","Quit Calculator"]`.
- **Read.** A token is the read's `snapshot_id` and the element's row, so row `[7]` is `s00000005:7`. Check `truncated` in a read's result before you trust a missing row. Narrow it with `query`, raise `max_elements`, or pass `timeout_ms` 10000. The driver's own settings hold the same limit on macOS and Linux, so reads inside `run_script` get it too. Check `timeout_ms` in a read's result, and pass 10000 yourself when it says less. A picture shows only what is in view, while the text can hold parts that are scrolled away.
- **After an action** read the window again. A click that worked can answer `"effect": "unverifiable"`.
- **Several known steps** go into one `run_steps` call. For a `run_script` flow, write the script to a file and run `bun --no-env-file --config=/dev/null scripts/cua-js.mjs <file>` on macOS and Linux, or `bun --no-env-file --config=NUL scripts/cua-js.mjs <file>` on Windows.

## Rules

Before any private input, confirm the intended application, dialog and field without exposing the value. If uncertain, have the user complete that step through the approved private prompt. Confirm the result before continuing. Never repeat uncertain input.

- Before a sensitive screenshot or accessibility-tree read, confirm that the view contains only the requested records. If unsure, read the specific field or stop.
- A loop that polls a window or page checks each step's exit status, and that the window ID or URL is still its target, before it counts the result. A failed capture that copies the last image makes a dead window look idle.
- Leave a window the user already has open as it is, even when it is stuck. To get past a stuck state such as a PIN dialog, open a temporary window of your own, because a reload can leave theirs blank.
- All agents on a machine share one driver. A window that you didn't open, or a recording that you didn't start, may be another agent's. Ask `get_recording_state` before you record, because a second recording takes over from the first. Leave `cua-driver serve` and `cua-driver stop` alone.
- Press a local prompt that your action raised, and say so, when it grants only what the user approved. When it grants more, explain that and wait for a yes.
- Within approved access, verify disabled or locked controls and visible sign-in state before recommending a route.
- Web pages go through `ardia` or `agent-browser`, not the driver's `browser_*` tools, which the user chose to hide. `launch_app` with `urls` puts a tab into the user's front window.

## When it doesn't answer

- **No driver runs:** `cua-driver-defaults call list_windows '{}'` starts it, and `cua-driver autostart kick` on Windows. When that doesn't help, `cua-driver doctor` says what is missing. After a new start, read your window again.
- **macOS:** the CuaDriver app holds the rights to the screen and the controls. When `cua-driver permissions status` says that one is missing, run `cua-driver permissions grant`, and ask the user to approve the prompt.
- **A blank picture of a window behind others** can come from a program that works. Bring the window to the front with `bring_to_front` or its taskbar button and capture again before you look for a fault in the program. A minimized window gives no picture at all. (On 9 November 2026 a Windows app's pictures from the background held only its three window buttons, through two restarts, until the window came into view.)
- **Linux, windows without contents, or an app in a D-Bus session of its own:** read [wsl-linux-apps.md](wsl-linux-apps.md).
