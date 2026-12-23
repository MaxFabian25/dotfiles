# Diff workbench

Workbenches are generated and compiled by the `effect-visual` CLI (`MaxFabian25/effect-visual`).

## Step 1. Extract the PR spec deterministically

Never hand-copy diffs into JSON. Generate the typed `VisualDocument` spec (`pr.json`) in one command:

```bash
# For an open GitHub PR:
effect-visual pr --pr 123 --repo owner/repo --workbench --out-spec /abs/path/pr.json

# Or for an unpushed local branch against origin/main:
effect-visual pr --local --base origin/main --cwd /abs/path/repo --workbench --out-spec /abs/path/pr.json
```

`effect-visual pr --workbench` classifies files (`core`, `tests`, `mechanical`), counts `+additions`/`-deletions`, extracts changed-file import edges into the `PrWorkbench` dependency graph when files reference each other, and attaches existing GitHub review comments.

## Step 2. Enrich the `PrWorkbench` spec for peer review

Edit the generated `pr.json` (`blocks[0]` of `_tag: "PrWorkbench"`) before compiling:

1. **Summary:** add 2 to 4 plain-English strings to `summary` explaining what changed, why, and the main risk.
2. **Narrative order:** reorder `core` entries in `files` by story order (entry point -> core logic -> persistence).
3. **File notes and line-anchored comments:** add concise `note` strings on dense files and append `{"line": 44, "side": "new", "author": "Review", "text": "..."}` entries to `file.comments` to pin notes directly below specific diff lines.
4. **Supplemental diagrams:** prepend or append `Sequence`, `Fsm`, `Compare`, or `Panel` blocks in `blocks` when the PR alters protocol flow, state transitions, or latency/cost tradeoffs.
5. **Review checklist:** tailor `checklist` to 3 to 5 concrete invariants the reviewer should verify.

## Step 3. Compile, verify, and show

```bash
effect-visual compile \
  --input /abs/path/pr.json \
  --output /abs/path/pr-walkthrough.html \
  --style vega \
  --mode standalone \
  --check

effect-visual check --browser /abs/path/pr-walkthrough.html
```

- Use `--style vega` for quieter monochrome chrome on dense code.
- Leave every patch in `pr.json`, also on a very large PR. The page opens only the core files and leaves tests and mechanical files closed. The reader can filter files by category and name, hide imports and whitespace, and move between files with `j` and `k`.
- Look at it in a browser at 1280, 728 and 390 px. In the thread, say in a few sentences what the change does and which part deserves a close look, and link the file. The workbench is a page: it needs the width and height of a browser window.
