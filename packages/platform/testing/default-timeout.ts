import { vi } from "bun:test";

// bunfig.toml preloads this file. Tests that run Git, a browser or other child processes take longer than Bun's
// default of 5 seconds on a busy machine, above all on Windows. Bun 1.5.0 ignores `timeout` in bunfig.toml, and in a
// plain run setDefaultTimeout() in a preload reaches only the first file (https://github.com/oven-sh/bun/issues/43787).
const LIMIT_MS = 60_000;
vi.setConfig({ testTimeout: LIMIT_MS, hookTimeout: LIMIT_MS });
