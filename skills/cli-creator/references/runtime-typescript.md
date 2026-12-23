# TypeScript (Effect 4 on Bun) CLI setup

Use this reference after choosing TypeScript on Bun. Check that `bun` is available (`command -v bun`) and inspect existing repo conventions before scaffolding.

Use Effect 4 on Bun for the capabilities the task needs:

- `bun` as the runtime, package manager (`bun.lock`), and formatter (`bun fmt`).
- `bun test` for tests.
- `effect` (Effect 4) for typed services, error handling, and `Schema` (imported from `effect`) for external payload and config validation.
- Native `fetch`, Effect's HTTP client, the official SDK, or an existing HTTP helper for API calls.
- `bun build` (or `bun build --compile`) to bundle or compile the CLI, plus a `package.json` `bin` entry when packaged.
- `effect-tsgo tsc --noEmit` for typechecking.

Document installation via `bun build` into `~/.local/bin` (a compiled binary or a small `bun` wrapper) or `bun link`.
