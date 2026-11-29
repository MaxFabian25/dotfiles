---
name: visual-pr
description: Generate an interactive HTML pull-request workbench or a visual GitHub Markdown PR description.
disable-model-invocation: true
---

# Visual PR

Explain a pull request clearly so a reviewer sees why the change exists, how the changed files connect, and which lines deserve close scrutiny.

## Choose the output mode

- **Interactive HTML PR workbench (default):** read [references/html-canvas.md](references/html-canvas.md). Uses `effect-visual pr` to generate a self-contained `@effect/ui` walkthrough with syntax-highlighted unified/split diffs, moved-code detection, changed-file dependency graph, fuzzy file search, category filters, reviewed-file progress tracking, and inline reviewer comments.
- **GitHub Markdown PR description (`--github`, or when asked to write or update the PR body on GitHub):** read [references/github-pr.md](references/github-pr.md). Writes a tight Markdown PR body using native GitHub Mermaid and structural `diff` outlines, then updates the PR via `pull_request_*` tools or `gh pr edit`.

## Gather PR context first

- Prefer `effect-visual pr` for the HTML workbench (fetches metadata, paginated files, review comments, and static import edges deterministically via `gh api` or `--local` git diff).
- For GitHub Markdown descriptions, prefer T3 Code `pull_request_*` tools when available, otherwise `gh pr view` and `gh api`.
- Read the complete diff and enough surrounding code to order files by reviewer narrative (core behaviour changes first, tests and mechanical edits after).
