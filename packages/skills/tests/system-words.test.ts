import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Effect, FileSystem, PlatformError } from "effect";
import { makeTempDir, removeTempDir } from "@dotfiles/platform/testing";
import { systemWords } from "../src/lib/system-words.ts";

// The words for a write or a copy that fails, with this machine's own files.
const fails = (
  work: (
    files: FileSystem.FileSystem,
  ) => Effect.Effect<unknown, PlatformError.PlatformError>,
) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap(work),
    Effect.flip,
    Effect.map(systemWords),
    Effect.provide(BunFileSystem.layer),
    Effect.runPromise,
  );

test.skipIf(!fs.existsSync("/dev/full"))(
  "a full disk is named as one, with the file that didn't fit",
  async () => {
    const dir = makeTempDir("system-words-");
    try {
      const from = path.join(dir, "from");
      fs.writeFileSync(from, "text");
      // The system names both files of a copy, and none of a write.
      expect(await fails((files) => files.copyFile(from, "/dev/full"))).toBe(
        `ENOSPC: no space left on device, copyfile '${from}' -> '/dev/full'`,
      );
      expect(
        await fails((files) => files.writeFileString("/dev/full", "text")),
      ).toBe("ENOSPC: no space left on device, write (/dev/full)");
    } finally {
      removeTempDir(dir);
    }
  },
);

test("an error without the system's words keeps its own message", () => {
  const error = PlatformError.badArgument({
    module: "FileSystem",
    method: "remove",
    description: "no such option",
  });
  expect(systemWords(error)).toBe("FileSystem.remove: no such option");
  expect(systemWords(new Error("another"))).toBe("another");
});
