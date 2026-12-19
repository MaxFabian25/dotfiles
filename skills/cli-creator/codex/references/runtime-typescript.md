# TypeScript (Effect 4 on Bun) CLI setup

Use this reference after choosing TypeScript on Bun. Check that `bun` is available and inspect existing repo conventions before scaffolding. If required tooling is missing, use another suitable installed runtime or obtain authorization to install it.

Use Effect 4 on Bun for the capabilities the task needs:

- `bun` as the runtime, package manager (`bun.lock`), and formatter (`bun fmt`).
- Vitest through Vite+ for tests (`vite-plus`, run as `bun --bun vp test run`), with `it.effect` from `@effect/vitest` for Effect code.
- `effect` (Effect 4) for typed services, error handling, and `Schema` (imported from `effect`) for external payload and config validation.
- Native `fetch`, Effect's HTTP client, the official SDK, or an existing HTTP helper for API calls.
- `bun build` (or `bun build --compile`) to bundle or compile the CLI, plus a `package.json` `bin` entry when packaged.
- `effect-tsgo tsc --noEmit` for typechecking.

Document installation via `bun build` into `~/.local/bin` (a compiled binary or a small `bun` wrapper) or `bun link`. Verify that the installed command finds its runtime and packaged files outside the source directory.
