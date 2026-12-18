# Visual plugin

Thin owned skill pack for Codex, Claude Code, and Antigravity backed by the standalone Effect 4 + `@effect/ui` CLI repository [`MaxFabian25/effect-visual`](https://github.com/MaxFabian25/effect-visual).

## Skills

- **`show-me`** (model-invoked): Explains how things work with concise sketches, annotated figures, worked examples and charts. The reader can follow the full explanation on paper and use optional controls to explore a different case.
- **`visual-pr`** (explicit-only): Generates either an interactive Effect UI pull-request workbench via `effect-visual pr` or a concise GitHub Markdown pull-request description.

## Runtime dependency

HTML visuals and PR workbenches require the `effect-visual` CLI on `PATH` (installed from `MaxFabian25/effect-visual` with Bun `1.4.5`). Run `effect-visual schema` to print the supported `VisualDocument` JSON blocks. The illustrated examples need a version that lists `Figure`.

## Try an explanation

Choose one of [six illustrated examples](plugin/skills/show-me/references/figures.md). Follow the [authoring guide](plugin/skills/show-me/references/html-kit.md) to compile it for T3 and as an offline file. For example, [completing the square](plugin/skills/show-me/references/derivation.json) shows exactly where the extra nine square units go.

The [shift comparison](plugin/skills/show-me/references/workweek.json) shows how a four-hour and a five-hour minimum change the best plan for 22 hours. Try a different schedule and use **Copy current scenario** to bring a trial back to chat.

For other questions, [check a calculation or compare plans](plugin/skills/show-me/references/decisions-and-data.md), [follow a value through a system or explore a scene](plugin/skills/show-me/references/html-kit.md#choose-a-scene) or [find a design example to study](plugin/skills/show-me/references/design-sources.md).

## Tests

From the repository root:

```bash
bun --no-env-file test packages/visual/tests
```
