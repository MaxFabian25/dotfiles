# Interactive HTML PR workbench

Read this file for `visual-pr`'s default HTML workbench mode. Command paths below are relative to this skill's folder (`../../` reaches the plugin root from `skills/visual-pr/`).

## Step 1. Scaffold deterministically with `pr_canvas.py`

Never hand-copy giant diffs into JSON. Generate the structured `diffs.json` and starter `body.html` workbench in one command:

```bash
# For an open GitHub PR:
python3 ../../scripts/pr_canvas.py --pr 123 --repo owner/repo --out-dir /abs/path/pr-work

# Or for an unpushed local branch against origin/main:
python3 ../../scripts/pr_canvas.py --local --base origin/main --cwd /abs/path/repo --out-dir /abs/path/pr-work
```

`pr_canvas.py` automatically classifies files (`core`, `tests`, `mechanical`), computes `+additions`/`-deletions`, extracts changed-file import edges into a `[data-vk-graph]` dependency map when files reference each other, and writes `diffs.json` plus a starter `body.html` wrapped in `[data-vk-workbench]`.

## Step 2. Add reviewer narrative and inline callouts

Edit the generated `body.html` to turn raw file cards into a peer walkthrough:

1. **Summary panel:** insert a short `<section class="vk-panel">` below the generated `<header>` with 2 to 4 plain-English sentences explaining what changed, why, and the main risk.
2. **Narrative order:** reorder `core` `details.vk-card` blocks by story order (entry point -> core logic -> persistence), keeping `tests` and `mechanical` collapsed.
3. **Pseudocode and gotchas:** add a concise `.vk-code` pseudocode block and `.vk-callout-warn` above dense diffs, and optionally add a `data-vk-sequence` or `data-vk-fsm` block when the PR alters protocol flow or state transitions.
4. **Line-anchored comments:** edit or extend the existing `<script id="vk-comments-json" type="application/json">` block (or add one if absent) mapping diff keys to `[{"line": 44, "side": "new", "author": "Review", "text": "..."}]` to pin notes directly below specific diff lines.
5. **Review checklist:** tailor the 3 to 5 `.vk-checklist` items to concrete invariants the reviewer should verify.

## Step 3. Compile, verify, and show

```bash
python3 ../../scripts/build.py \
  --input /abs/path/pr-work/body.html \
  --diffs /abs/path/pr-work/diffs.json \
  --output /abs/path/pr-work/pr-walkthrough.html \
  --title "PR #123 walkthrough" \
  --style nova \
  --mode t3

python3 ../../scripts/check.py --browser /abs/path/pr-work/pr-walkthrough.html
```

Pass `--style vega` for quieter monochrome chrome on dense code, or `--mode standalone` when opening in a desktop browser (which enables the built-in Light/Dark + style bar and a wider 980 px canvas; split diffs work in both modes whenever the container is 600 px or wider).

In T3 Code, verify with `html_preview` (if it times out twice, inspect with headless Chromium screenshots via `agent-browser` at 728 px and 390 px) and display inline with `html_render` using the returned `contentHeight`. Outside T3 Code, open `pr-walkthrough.html` in a browser.

## Workbench capabilities

- **Syntax highlighting:** automatic zero-dependency tokenization for TS/JS, Python, Rust, Go, CSS, HTML, JSON, TOML, SQL, and Bash.
- **View and noise controls:** live toolbar switches Unified vs Split diff (auto-unified under 600 px), Hide imports, Hide whitespace, category filter chips (`All` / `Core` / `Tests` / `Mechanical`), live filename search, moved-block highlighting, `Reviewed` checkboxes with progress counter in `sessionStorage`, and `j`/`k` keyboard navigation.
