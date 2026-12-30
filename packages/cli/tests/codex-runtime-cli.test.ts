import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  RUNTIME_DEVICES,
  RUNTIME_PIN_FILE,
  renderRuntimePins,
} from "@dotfiles/core";
import type { RuntimePin, RuntimeTarget } from "@dotfiles/core";
import { Effect } from "effect";
import { runCli } from "../src/index.ts";

describe("codex-runtime CLI", () => {
  test("returns 0 for help and 2 for missing/unknown subcommands or bad flags", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        expect(yield* runCli(["codex-runtime"])).toBe(2);
        expect(yield* runCli(["codex-runtime", "bogus"])).toBe(2);
        expect(yield* runCli(["codex-runtime", "--help"])).toBe(0);
        expect(yield* runCli(["codex-runtime", "-h"])).toBe(0);
        expect(yield* runCli(["codex-runtime", "review", "--help"])).toBe(0);
        expect(yield* runCli(["codex-runtime", "verify", "--help"])).toBe(0);
        expect(yield* runCli(["codex-runtime", "review", "--bogus"])).toBe(2);
        expect(yield* runCli(["codex-runtime", "verify", "--bogus"])).toBe(2);
        expect(yield* runCli(["codex-runtime", "verify", "--write"])).toBe(2);
      }),
    ));

  const pinned = Object.values(RUNTIME_DEVICES).some(
    (device) =>
      device.os === process.platform && device.machine === os.machine(),
  );

  test("verify compares the bundle with this computer's pin, and exits 3 without one and 2 without a bundle", () =>
    Effect.runPromise(
      Effect.acquireUseRelease(
        Effect.sync(() =>
          fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-cr-cli-")),
        ),
        (dir) =>
          Effect.gen(function* () {
            const absentPublic = path.join(dir, "absent-public");
            expect(
              yield* runCli([
                "codex-runtime",
                "verify",
                "--public",
                absentPublic,
              ]),
            ).toBe(3);

            const publicRoot = path.join(dir, "public");
            const home = path.join(dir, "home");
            fs.mkdirSync(publicRoot, { recursive: true });
            fs.mkdirSync(home, { recursive: true });
            const pin: RuntimePin = {
              target: "linux-x64",
              version: "26.1.1",
              url: "https://persistent.oaistatic.com/codex-primary-runtime/26.1.1/codex-primary-runtime-linux-x64-26.1.1.tar.xz",
              archive: `sha256:${"a".repeat(64)}`,
              archiveBytes: 1024,
              tree: `sha256:${"b".repeat(64)}`,
              treeBytes: 2048,
              plugins: ["documents", "pdf"],
            };
            const file = Bun.SHA256.hash("text", "hex");
            const tree = `sha256:${Bun.SHA256.hash(`[["file","file","${file}",false]]`, "hex")}`;
            const verify = (treeOf: (target: RuntimeTarget) => string) => {
              const pinFor = (target: RuntimeTarget) => ({
                ...pin,
                target,
                tree: treeOf(target),
              });
              fs.writeFileSync(
                path.join(publicRoot, RUNTIME_PIN_FILE),
                renderRuntimePins([
                  pinFor("linux-x64"),
                  pinFor("darwin-arm64"),
                ]),
              );
              return runCli(
                ["codex-runtime", "verify", "--public", publicRoot],
                { HOME: home },
              );
            };
            const isHere = (target: RuntimeTarget) =>
              RUNTIME_DEVICES[target].os === process.platform &&
              RUNTIME_DEVICES[target].machine === os.machine();
            expect(yield* verify(() => tree)).toBe(pinned ? 2 : 3);

            const bundle = path.join(
              home,
              ".cache/codex-runtimes/codex-primary-runtime",
            );
            fs.mkdirSync(bundle, { recursive: true });
            fs.writeFileSync(path.join(bundle, "file"), "text");
            expect(
              yield* verify((target) => (isHere(target) ? tree : pin.tree)),
            ).toBe(pinned ? 0 : 3);
            expect(
              yield* verify((target) => (isHere(target) ? pin.tree : tree)),
            ).toBe(pinned ? 2 : 3);
          }),
        (dir) =>
          Effect.sync(() => fs.rmSync(dir, { recursive: true, force: true })),
      ),
    ));

  test("verify exits 3 on a malformed pin file", () =>
    Effect.runPromise(
      Effect.acquireUseRelease(
        Effect.sync(() =>
          fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-cr-badpin-")),
        ),
        (dir) =>
          Effect.gen(function* () {
            const publicRoot = path.join(dir, "public");
            fs.mkdirSync(publicRoot, { recursive: true });
            fs.writeFileSync(
              path.join(publicRoot, RUNTIME_PIN_FILE),
              "not = [valid toml\n",
            );
            expect(
              yield* runCli([
                "codex-runtime",
                "verify",
                "--public",
                publicRoot,
              ]),
            ).toBe(3);
          }),
        (dir) =>
          Effect.sync(() => fs.rmSync(dir, { recursive: true, force: true })),
      ),
    ));
});
