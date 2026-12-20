import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { nodeExecutable } from "./runtimes.ts";

test("the Node leg cannot run Bun under a second name", () => {
  expect(() => nodeExecutable(process.execPath)).toThrow("expected Node.js");
});

test("a missing Node launcher reports the startup error", () => {
  const missing = join(import.meta.dirname, "missing-bin", "node");
  expect(() => nodeExecutable(missing)).toThrow(/ENOENT/u);
});
