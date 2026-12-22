---
name: visual-pr
description: Explain a pull request on a page by its idea and its outcome, without code. On request, make a diff workbench or a visual GitHub Markdown description instead.
disable-model-invocation: true
---

# Visual PR

The reader owns the project, reads no code, and wants to understand the change well enough to judge it. Give them the idea, how the parts work together, the outcome and the limits.

## Choose the output

- **Explanation page (default, for a pull request of any size):** read [references/explanation.md](references/explanation.md). One HTML file to read from top to bottom, with nothing to click. It works in a thread viewer, offline in a browser, on paper and as a GitHub pull request artifact.
- **Diff workbench (only when the user asks for the diffs, a code review page or the workbench):** read [references/workbench.md](references/workbench.md). An interactive page with every changed file, its diff and the review comments. A large pull request alone is no reason to choose it.
- **GitHub Markdown description (`--github`, or when asked to write or update the text of the pull request):** read [references/github-pr.md](references/github-pr.md).

## Gather the facts first

Read the description, the complete diff, the linked issue, the reviews and enough of the surrounding code to say what happened before and what happens now. Prefer T3 Code's `pull_request_*` tools when available, otherwise `gh pr view` and `gh api`.
