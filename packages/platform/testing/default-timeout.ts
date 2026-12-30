import { vi } from "bun:test";
import { TEST_HANG_MS } from "./fixtures.ts";

// bunfig.toml preloads this file. It gives every test and hook one limit, which only ends what hangs, so no test sets
// one of its own. Bun 1.5.0 ignores `timeout` in bunfig.toml, and in a plain run setDefaultTimeout() in a preload
// reaches only the first file (https://github.com/oven-sh/bun/issues/43787).
vi.setConfig({ testTimeout: TEST_HANG_MS, hookTimeout: TEST_HANG_MS });
