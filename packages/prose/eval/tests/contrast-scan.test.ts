import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { withTempDir } from "@dotfiles/platform/testing";

const SCRIPT = path.resolve(import.meta.dir, "../contrast-scan.ts");

test("a delivery without a files folder isn't called checked, and the next one still is", () =>
  withTempDir("contrast-scan-", (root) => {
    fs.mkdirSync(path.join(root, "task/A"), { recursive: true });
    fs.mkdirSync(path.join(root, "task/B/files"), { recursive: true });
    fs.writeFileSync(path.join(root, "task/B/files/a.css"), "p{color:#eee}\n");
    const scan = (...letters: ReadonlyArray<string>) => {
      const done = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          SCRIPT,
          ...letters.map((letter) => path.join(root, "task", letter)),
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      return [done.exitCode, done.stdout.toString()] as const;
    };
    const [status, said] = scan("A", "B");
    expect(said).toContain(
      "== task/A  no files folder, so nothing was checked\n== task/B  background #ffffff  1 occurrences below 3:1\n",
    );
    expect(status).toBe(1);
    expect(scan("B")[0]).toBe(0);
  }));
