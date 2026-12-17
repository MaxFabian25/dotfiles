# Visual plugin

Thin owned skill pack for Codex, Claude Code, and Antigravity backed by the standalone Effect 4 + `@effect/ui` CLI repository [`MaxFabian25/effect-visual`](https://github.com/MaxFabian25/effect-visual).

## Skills

- **`show-me`** (model-invoked): Explains code, architecture, protocols, state machines, data, and tradeoffs with concise text views or self-contained Effect UI HTML visuals compiled via `effect-visual`.
- **`visual-pr`** (explicit-only): Generates either an interactive Effect UI pull-request workbench via `effect-visual pr` or a concise GitHub Markdown pull-request description.

## Runtime dependency

Interactive HTML visuals and PR workbenches require the `effect-visual` CLI on `PATH` (installed from `MaxFabian25/effect-visual` with Bun `1.4.5`). Run `effect-visual schema` to print the supported `VisualDocument` JSON blocks.

## Try an explanation

Follow the [authoring guide](plugin/skills/show-me/references/html-kit.md) to compile the [shift comparison](plugin/skills/show-me/references/workweek.json) for T3 and as an offline file. Raise the daily minimum from four hours to five. Which plan covers the most days within 22 hours? Why can no rearrangement cover all five? Use **Copy current scenario** to bring a trial back to chat.

For other questions, [check a calculation or compare plans](plugin/skills/show-me/references/decisions-and-data.md), [follow a value through a system or explore a scene](plugin/skills/show-me/references/html-kit.md#choose-a-scene) or [find a design example to study](plugin/skills/show-me/references/design-sources.md).

## Tests

From the repository root:

```bash
bun --no-env-file test packages/visual/tests
```
