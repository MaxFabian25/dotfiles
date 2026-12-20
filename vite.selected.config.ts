import { lstatSync } from "node:fs";
import { escapePath } from "tinyglobby";
import { defineConfig } from "vite-plus";
import base, { bunTests } from "./vite.config.ts";

const start = process.argv.indexOf("--");
if (start < 0 || start === process.argv.length - 1)
  throw new Error("Expected selected test paths after --");

// Vitest's positional filters match substrings, even in unrelated packages.
const include = process.argv.slice(start + 1).map((path) => {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) throw new Error("Missing selected test: " + path);
  if (entry.isDirectory()) return escapePath(path) + "/" + bunTests;
  if (entry.isFile()) return escapePath(path);
  throw new Error("Expected a test file or directory: " + path);
});

export default defineConfig({
  ...base,
  test: { ...base.test, include },
});
