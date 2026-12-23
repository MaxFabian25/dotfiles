# Visual plugin

Thin owned skill pack for Codex, Claude Code, and Antigravity backed by the standalone Effect 4 + `@effect/ui` CLI repository [`MaxFabian25/effect-visual`](https://github.com/MaxFabian25/effect-visual).

## Skills

- **`show-me`** (model-invoked): Explains how things work with concise sketches, annotated figures, worked examples and charts. In a thread, [one or two small pictures sit between the paragraphs of the reply](plugin/skills/show-me/references/thread.md). A page to share holds the full explanation, which also works on paper, with optional controls to explore a different case.
- **`visual-pr`** (explicit-only): Explains a pull request on a page that somebody who reads no code can follow from top to bottom. This is the default for a pull request of any size since 22 December 2026. The interactive workbench with the diffs is made only when somebody asks for it. A third form is a concise GitHub Markdown description.

## Runtime dependency

HTML visuals and pull request pages require the `effect-visual` CLI on `PATH`, installed from `MaxFabian25/effect-visual`. Pages that explain a pull request need a version whose `effect-visual schema` lists `explanation`. Run `effect-visual schema` to check the available models and blocks. The examples below need a version that lists `Braking`, `Threshold`, and `Figure`.

## Try an explanation

Ask “How much does a little extra speed matter?” Show Me can [compare two runs](plugin/skills/show-me/references/braking.json) at the spot where one car stops. Change the faster start from 90 km/h to 81 km/h and recompile. The speed at that spot falls from about 65 km/h to 45 km/h. See [how to choose and check a comparison](plugin/skills/show-me/references/comparisons.md).

Choose one of [six illustrated examples](plugin/skills/show-me/references/figures.md). Follow the [authoring guide](plugin/skills/show-me/references/html-kit.md) to compile it for T3 and as an offline file. For example, [completing the square](plugin/skills/show-me/references/derivation.json) shows exactly where the extra nine square units go.

The [shift comparison](plugin/skills/show-me/references/workweek.json) shows how a four-hour and a five-hour minimum change the best plan for 22 hours. Try a different schedule and use **Copy current scenario** to bring a trial back to chat.

For other questions, [check a calculation or compare plans](plugin/skills/show-me/references/decisions-and-data.md), [follow a value through a system or explore a scene](plugin/skills/show-me/references/html-kit.md#choose-a-scene) or [find a design example to study](plugin/skills/show-me/references/design-sources.md).

## Tests

From the repository root:

```bash
bun --no-env-file test packages/visual/tests
```
