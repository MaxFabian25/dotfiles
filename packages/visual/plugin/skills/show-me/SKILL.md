---
name: show-me
description: Explain the current topic visually with concise diagrams, code-shape sketches, or compiled interactive HTML visuals.
disable-model-invocation: false
---

# Show me

Help the user understand the current topic visually. Pick the smallest view that makes the point clear, place each visual beside the brief prose it supports, and keep only the calls, files, states, and boundaries that answer the question.

## Choose the medium

- **Text blocks** for short logic, call order, component trees, shallow file layout, or focused diffs.
- **Compiled interactive HTML** for architecture graphs, sequence diagrams, interactive state machines, data charts, explorable parameter playgrounds, before/after comparisons, or UI mockups. In T3 Code, Mermaid renders as raw code and `open` shows nothing, so compile declarative Visual Kit HTML and show it via `html_preview` and `html_render`.
- **Mermaid** only in Markdown destinations that render it natively (such as GitHub PRs or docs).

## Concise text views

- **Algorithm or control flow** as pseudocode (`text` block).
- **Runtime call flow** as an indented call tree (`text` block).
- **UI structure** as a component tree with module paths and hooks (`tsx` block).
- **File responsibility** as a shallow file tree (`text` block).
- **Focused changes** as a `diff` block matching the shape that changed (component tree, file layout, call tree, or pseudocode); show the complete target block when most of it is new.

## Interactive HTML visuals

When the topic benefits from an interactive diagram, state machine, sequence scrubber, chart, playground, or comparison, read [references/html-kit.md](references/html-kit.md) before writing HTML.

1. Write a concise inner HTML fragment using declarative `data-vk-*` blocks (`graph`, `sequence`, `fsm`, `chart`, `playground`, `compare`, `stepper`) rather than hand-coding SVG strings or CSS boilerplate.
2. Compile one self-contained HTML file with `python3 ../../scripts/build.py --input body.html --output out.html --title "..."` (auto-detects features from `data-vk-*` attributes; resolve paths relative to this skill's folder; pass `--mode standalone` outside T3 Code).
3. Verify the output with `python3 ../../scripts/check.py out.html` (add `--browser` for rendered contrast, overflow, and 12 px SVG checks when `agent-browser` is available).
4. In T3 Code, inspect with `html_preview` (if it times out twice, inspect with headless Chromium screenshots via `agent-browser` at 728 px and 390 px) and show with `html_render` using the returned `contentHeight`. Outside T3 Code, open `out.html` in the browser.

Done when the visual answers the question with real labels and data, passes `check.py`, and renders cleanly at both desktop (728 px) and mobile (390 px) widths.
