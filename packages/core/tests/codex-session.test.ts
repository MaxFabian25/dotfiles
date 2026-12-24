import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { withTempDirEffect } from "@dotfiles/platform/testing";
import { Effect } from "effect";
import { withCodex } from "../src/codex-session.ts";

const SRC = path.resolve(import.meta.dir, "../src");
const PATH = process.env["PATH"];
const SIGNALS = [
  ["SIGHUP", 129],
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Wait for a file with a whole line. The test's own limit ends a wait for one that never comes. */
const textOf = async (file: string) => {
  while (
    !fs.existsSync(file) ||
    !fs.readFileSync(file, "utf8").endsWith("\n")
  ) {
    await Bun.sleep(10);
  }
  return fs.readFileSync(file, "utf8").trim();
};

/** Run a program that asks a Codex which never answers, send it the signal, and see what is left. The program catches
 * the failure and notes that it carried on. */
const stopped = (signal: NodeJS.Signals, ask: string) =>
  Effect.runPromise(
    withTempDirEffect("codex-signal-", (dir) =>
      Effect.promise(async () => {
        const codex = path.join(dir, "codex");
        const pids = path.join(dir, "pids");
        const carriedOn = path.join(dir, "carried-on");
        // Codex and a tool server of its own. Neither ends when its input does.
        fs.writeFileSync(
          codex,
          `#!/bin/sh\nsleep 60 &\necho $$ $! > ${pids}\nwait\n`,
          { mode: 0o755 },
        );
        const program = path.join(dir, "program.ts");
        fs.writeFileSync(
          program,
          `import * as fs from ${JSON.stringify("node:fs")};
const { Effect } = await import(${JSON.stringify(Bun.resolveSync("effect", SRC))});
const { hooksList } = await import(${JSON.stringify(Bun.resolveSync("@dotfiles/platform/codex", SRC))});
const { withCodex } = await import(${JSON.stringify(path.join(SRC, "codex-session.ts"))});
const { runCodexAppServerRpc } = await import(${JSON.stringify(path.join(SRC, "pstack-runtime.ts"))});
const cli = [${JSON.stringify(codex)}];
try { await ${ask}; } catch {}
fs.writeFileSync(${JSON.stringify(carriedOn)}, "");`,
        );
        const running = Bun.spawn(
          [
            process.execPath,
            "--no-env-file",
            `--config=${os.devNull}`,
            program,
          ],
          {
            env: { HOME: dir, PATH, CODEX_CLI: codex },
            stdio: ["ignore", "ignore", "ignore"],
          },
        );
        const started = (await textOf(pids)).split(" ").map(Number);
        running.kill(signal);
        const code = await running.exited;
        const left = started.filter(alive);
        for (const pid of left) {
          process.kill(pid, "SIGKILL");
        }
        return { code, left: left.length, on: fs.existsSync(carriedOn) };
      }),
    ),
  );

describe.skipIf(process.platform === "win32")("a signal to the caller", () => {
  test.each(SIGNALS)("%s stops Codex and what it started", async (signal) => {
    const { left } = await stopped(
      signal,
      `Effect.runPromise(withCodex({ cli, codexHome: undefined, clientName: "test", limit: "1 minute" }, (codex) => codex.ask(hooksList([]))))`,
    );
    expect(left).toBe(0);
  });

  test.each(SIGNALS)(
    "%s ends a program in runCodexAppServerRpc, also one that catches every rejection",
    async (signal, status) => {
      expect(
        await stopped(
          signal,
          `runCodexAppServerRpc({ requests: [{ method: "hooks/list", params: {} }] })`,
        ),
      ).toEqual({ code: status, left: 0, on: false });
    },
  );
});

test("Git settings that Codex can't be given are a failure that the caller can handle", async () => {
  const failure = await Effect.runPromise(
    withCodex(
      {
        cli: ["codex"],
        codexHome: undefined,
        env: { GIT_CONFIG_COUNT: "-1" },
        clientName: "test",
        limit: "1 minute",
      },
      () => Effect.void,
    ).pipe(Effect.flip),
  );
  expect(failure.message).toBe(
    "Codex did not start (GIT_CONFIG_COUNT cannot be negative)",
  );
});
