# Interactive HTML PR workbench

Read this file for `visual-pr`'s default HTML workbench mode. Workbenches are generated and compiled by the `effect-visual` CLI (`MaxFabian25/effect-visual`).

## Step 1. Extract the PR spec deterministically

Never hand-copy diffs into JSON. Generate the typed `VisualDocument` spec (`pr.json`) in one command:

```bash
# For an open GitHub PR:
effect-visual pr --pr 123 --repo owner/repo --out-spec /abs/path/pr.json

# Or for an unpushed local branch against origin/main:
effect-visual pr --local --base origin/main --cwd /abs/path/repo --out-spec /abs/path/pr.json
```

`effect-visual pr` classifies files (`core`, `tests`, `mechanical`), counts `+additions`/`-deletions`, extracts changed-file import edges into the `PrWorkbench` dependency graph when files reference each other, and attaches existing GitHub review comments.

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
  --mode t3 \
  --check

effect-visual check --browser /abs/path/pr-walkthrough.html
```

- Use `--style vega` for quieter monochrome chrome on dense code (or `nova` default).
- If `effect-visual compile` warns that `t3` mode exceeds 512 KB on a very large PR, collapse mechanical/generated patches in `pr.json` or pass `--mode standalone` to open in a full desktop browser.
- In T3 Code, verify with `html_preview` (if it times out twice, inspect with headless Chromium screenshots via `agent-browser` at 728 px and 390 px) and display inline with `html_render` using the returned `contentHeight` (capped at 2000 px). Outside T3 Code, open `pr-walkthrough.html` in a browser.

## Workbench capabilities

- **Syntax highlighting:** zero-dependency pure-TypeScript tokenizer rendered as `@effect/ui` `h.span` nodes across TS/JS, Python, Rust, Go, CSS, HTML, JSON, TOML, SQL, and Bash.
- **View and noise controls:** Unified vs Split diff, Hide imports (preserving exact line numbers and commented import lines), Hide whitespace, category chips (`All` / `Core` / `Tests` / `Mechanical`), `fuzzyFilter` live filename search, moved-block highlighting, per-file `Reviewed` checkboxes with progress counter, and `j`/`k` card navigation.
