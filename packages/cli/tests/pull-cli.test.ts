import { HANG_MS } from "@dotfiles/platform/testing";
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect, Schema } from "effect";
import { Ending, STEPS } from "@dotfiles/core";
import { runCli } from "../src/index.ts";
import {
  clone,
  commit,
  ENV,
  gitIn,
  Pair,
  readPullRun,
  recordingBunSync,
  tempRoot,
} from "../../core/tests/pull-fixtures.ts";

const CLI = path.resolve(import.meta.dir, "../src/index.ts");
const SYNC_ENTRY = "packages/cli/src/index.ts";
const decodeEnding = Schema.decodeUnknownSync(Ending, {
  onExcessProperty: "error",
});

describe("dotfiles pull and dotfiles schedule arguments", () => {
  test("refuse an unknown flag, a wait that is no number of seconds, stray args, and invalid schedule flags", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        expect(yield* runCli(["pull", "--bogus"])).toBe(2);
        expect(yield* runCli(["sync", "--apply", "--install-root", "/p"])).toBe(
          2,
        );
        expect(yield* runCli(["sync", "--check", "--install-root", "/p"])).toBe(
          2,
        );
        expect(
          yield* runCli([
            "sync",
            "--candidate",
            "--ending",
            "/r",
            "--install-root",
            "/p",
          ]),
        ).toBe(2);
        for (const refused of ["nan", "-1", "inf", "Infinity"]) {
          expect(yield* runCli(["pull", "--wait", refused])).toBe(2);
        }
        expect(yield* runCli(["pull", "--wait=-1"])).toBe(2);
        expect(yield* runCli(["pull", "stray"])).toBe(2);
        expect(
          yield* runCli(["pull", "--public-only", "--private", "/p"]),
        ).toBe(2);
        expect(
          yield* runCli(["schedule", "--public-only", "--private", "/p"]),
        ).toBe(2);
        expect(yield* runCli(["schedule", "--private", "/p", "--apply"])).toBe(
          2,
        );
      }),
    ));
});

describe("dotfiles pull argument parsing", () => {
  const ending = (
    args: ReadonlyArray<string>,
    home: string,
    env: Readonly<Record<string, string>> = {},
  ) => {
    const child = Bun.spawnSync(
      [process.execPath, CLI, "pull", "--json", ...args],
      {
        env: { ...ENV, HOME: home, USERPROFILE: home, ...env },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const read = decodeEnding(JSON.parse(child.stdout.toString()));
    expect(child.exitCode).toBe(read.exitCode);
    return read;
  };

  test("a setup folder given for a checkout is refused, and the checkout is named", () => {
    const dir = tempRoot("dotfiles-pull-setup-folder-");
    try {
      const checkout = path.join(dir, "checkout");
      const setup = path.join(checkout, "setup");
      fs.mkdirSync(setup, { recursive: true });
      for (const [flag, ...others] of [
        ["--private"],
        ["--root", "--public-only"],
      ] as const) {
        expect(ending([flag, setup, ...others], dir)).toMatchObject({
          exitCode: 2,
          stop: `${flag} takes a whole checkout, and ${setup} is its setup folder · name ${checkout} instead`,
        });
      }
      // A checkout can have the name too. This one stops later, because it is no Git repository.
      fs.mkdirSync(path.join(setup, "setup"));
      expect(
        ending(["--root", setup, "--public-only"], dir).stop,
      ).not.toContain("takes a whole checkout");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const source of ["sibling", "environment"] as const) {
    test(`pull verifies the ${source} checkout and records the private revision it installs`, () => {
      const pair = new Pair();
      try {
        const seen = path.join(pair.root, "sync-args.json");
        commit(
          pair.publicOrigin,
          SYNC_ENTRY,
          recordingBunSync(
            0,
            `const setup = process.argv[process.argv.indexOf("--private") + 1];
             fs.writeFileSync(${JSON.stringify(seen)}, fs.readFileSync(setup + "/rules/example"));`,
          ),
        );
        gitIn(pair.public, "pull", "-q", "--ff-only");
        const tested = commit(
          pair.privateOrigin,
          "setup/rules/example",
          "tested",
        );
        pair.setTested(pair.privateOrigin, tested);
        const newer = commit(pair.privateOrigin, "setup/rules/example", "next");
        const tree = clone(
          pair.root,
          pair.privateOrigin,
          source === "sibling" ? "dotfiles-private" : "another-checkout",
        );
        const setup = path.join(tree, "setup");
        const env = {
          AGENT_SETUP_PRIVATE: source === "environment" ? setup : "",
          DOTFILES_PUBLIC_ONLY: "",
        };
        const args = ["--root", pair.public, "--apply"];
        for (const update of [[], ["--update"]]) {
          const applied = ending([...args, ...update], pair.home, env);
          expect(applied.exitCode).toBe(0);
          expect(fs.readFileSync(seen, "utf8")).toBe("tested");
          expect(
            JSON.parse(fs.readFileSync(pair.receipt, "utf8")),
          ).toMatchObject({
            private: tested,
          });
        }
        pair.setTested(pair.privateOrigin, newer);
        expect(ending([...args, "--update"], pair.home, env).exitCode).toBe(0);
        expect(fs.readFileSync(seen, "utf8")).toBe("next");
        expect(JSON.parse(fs.readFileSync(pair.receipt, "utf8"))).toMatchObject(
          {
            private: newer,
          },
        );
        commit(tree, "setup/rules/example", "local-unpushed");
        fs.rmSync(seen, { force: true });
        for (const update of [[], ["--update"]]) {
          const stopped = ending([...args, ...update], pair.home, env);
          expect(stopped.exitCode).toBe(3);
          expect(fs.existsSync(seen)).toBe(false);
        }
      } finally {
        pair.dispose();
      }
    });
  }

  test("pull refuses an ambiguous private path unless public-only is explicit", () => {
    const pair = new Pair();
    try {
      const env = {
        AGENT_SETUP_PRIVATE: pair.private,
        DOTFILES_PUBLIC_ONLY: "",
      };
      const args = ["--root", pair.public, "--apply"];
      const refused = ending(args, pair.home, env);
      expect(refused.exitCode).toBe(2);
      expect(refused.stop).toContain("AGENT_SETUP_PRIVATE");
      expect(fs.existsSync(pair.receipt)).toBe(false);
      const seen = path.join(pair.root, "public-only.json");
      commit(
        pair.publicOrigin,
        SYNC_ENTRY,
        recordingBunSync(
          0,
          `fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2)));`,
        ),
      );
      const explicit = ending(
        [...args, "--update", "--public-only"],
        pair.home,
        env,
      );
      expect(explicit.exitCode).toBe(0);
      const flags = Schema.decodeUnknownSync(Schema.Array(Schema.String), {
        onExcessProperty: "error",
      })(JSON.parse(fs.readFileSync(seen, "utf8")));
      expect(flags).toContain("--public-only");
      expect(flags).not.toContain("--private");
      expect(JSON.parse(fs.readFileSync(pair.receipt, "utf8"))).toMatchObject({
        private: null,
      });
    } finally {
      pair.dispose();
    }
  });

  test.skipIf(process.platform === "win32")(
    "pull installs twice through the registered checkout and refuses a different one",
    () => {
      const pair = new Pair();
      try {
        commit(pair.publicOrigin, ".gitignore", "claude/\n");
        commit(
          pair.publicOrigin,
          "setup/setup.toml",
          "schema = 1\npublic = true\n",
        );
        commit(pair.privateOrigin, "setup/rules/AGENTS.md", "Released.\n");
        commit(
          pair.publicOrigin,
          SYNC_ENTRY,
          `const child = Bun.spawnSync([process.execPath, ${JSON.stringify(CLI)}, ...process.argv.slice(2)], {stdio: ["ignore", "inherit", "inherit"]});
           process.exit(child.exitCode ?? 1);`,
        );
        const host = path.join(pair.home, "host");
        fs.mkdirSync(path.join(pair.home, ".codex"), { recursive: true });
        fs.writeFileSync(
          host,
          `#!/bin/sh\necho '{"installed":[],"available":[]}'\n`,
          { mode: 0o700 },
        );
        fs.writeFileSync(
          path.join(pair.home, ".codex", "config.toml"),
          "[features]\nremote_plugin = false\n",
        );
        const registry = path.join(
          pair.home,
          ".claude",
          "plugins",
          "known_marketplaces.json",
        );
        fs.mkdirSync(path.dirname(registry), { recursive: true });
        const register = (engine: string) => {
          const folder = path.join(engine, "claude");
          fs.writeFileSync(
            registry,
            JSON.stringify({
              "personal-collections": {
                source: { source: "directory", path: folder },
                installLocation: folder,
              },
            }),
          );
        };
        const install = (...args: string[]) =>
          ending(
            [
              "--root",
              pair.public,
              "--private",
              pair.private,
              "--apply",
              ...args,
            ],
            pair.home,
            { CODEX_CLI: host, CLAUDE_CLI: host },
          );
        register(pair.public);
        const first = install("--update", "--run-id", "registered");
        expect(first.exitCode).toBe(0);
        expect(readPullRun(pair, "registered")).toMatchObject({
          configApplied: true,
        });
        const rules = path.join(pair.home, ".codex", "AGENTS.md");
        expect(fs.readFileSync(rules, "utf8")).toBe("Released.\n");
        expect(install().exitCode).toBe(0);
        register(path.join(pair.root, "another"));
        expect(install("--run-id", "other").exitCode).toBe(3);
        const refused = readPullRun(pair, "other");
        if (refused.status === "running") {
          throw new Error("the pull exited without finishing its receipt");
        }
        expect(refused.summary).toContain(
          "this device installs from the checkout",
        );
      } finally {
        pair.dispose();
      }
    },
  );

  test("a usage error exits 2 and is named one, and --help exits 0", () => {
    const pair = new Pair();
    try {
      for (const args of [
        ["--wait", ""],
        ["--wait=x"],
        ["--wait=-1"],
        ["--update=yes"],
        ["--wait"],
        ["--bogus"],
        ["--"],
      ]) {
        expect(ending(args, pair.home)).toMatchObject({
          status: "usage-error",
          exitCode: 2,
        });
      }
      expect(ending(["--wait=-1"], pair.home).stop).toContain(
        "give a number of seconds, zero or more",
      );
      for (const args of [["--help"], ["-h"]]) {
        expect(ending(args, pair.home)).toMatchObject({
          status: "help",
          exitCode: 0,
        });
      }
      expect(ending(["--wait", "x", "--help"], pair.home).status).toBe(
        "usage-error",
      );
    } finally {
      pair.dispose();
    }
  });

  test("invalid run IDs are refused before a pull can write any state", () => {
    const pair = new Pair();
    try {
      for (const args of [
        ["--run-id", "../escape"],
        ["--run-id=a/b"],
        ["--run-id", "a\\b"],
        ["--run-id", ".."],
        ["--run-id", ""],
        ["--run-id=CON"],
        ["--run-id", "bad\n"],
        ["--run-id", "a".repeat(97)],
        ["--run-id", "../escape", "--run-id", "safe"],
        ["--run-id"],
      ]) {
        const refused = ending(
          ["--root", pair.public, "--apply", ...args],
          pair.home,
        );
        expect(refused).toMatchObject({
          status: "usage-error",
          exitCode: 2,
        });
        expect(refused.stop).toContain("--run-id");
      }
      expect(fs.existsSync(pair.state)).toBe(false);
    } finally {
      pair.dispose();
    }
  });

  test("--flag=value accepts a leading-hyphen value and --wait reads numeric seconds", () => {
    const pair = new Pair();
    try {
      commit(pair.public, SYNC_ENTRY, recordingBunSync(0));
      // A root named -1 is no checkout, so that pull stops at its clean check, after the parse took the value.
      const negative = ending(["--root=-1", "--wait", "0"], pair.home);
      expect(negative.status).toBe("stopped");
      expect(negative.steps.map((step) => step.step)).toEqual(["lock"]);
      const numeric = ending(
        ["--root", pair.public, "--private", pair.private, "--wait", "1000"],
        pair.home,
      );
      expect(numeric.status).not.toBe("usage-error");
      expect(numeric.steps.map((step) => step.step).slice(0, 2)).toEqual([
        "lock",
        "clean",
      ]);
    } finally {
      pair.dispose();
    }
  });

  test("--flag=value syntax is accepted for pull options", () => {
    const pair = new Pair();
    try {
      commit(pair.public, SYNC_ENTRY, recordingBunSync(0));
      const read = ending(
        [`--root=${pair.public}`, `--private=${pair.private}`, "--wait=0"],
        pair.home,
      );
      expect(read.status).not.toBe("usage-error");
      expect(read.steps.map((step) => step.step).slice(0, 2)).toEqual([
        "lock",
        "clean",
      ]);
    } finally {
      pair.dispose();
    }
  });
});

describe("dotfiles pull end to end", () => {
  test("with --json, stdout holds only the ending, and the sync's own report goes to stderr", async () => {
    const pair = new Pair();
    try {
      const report = {
        managedChanges: 3,
        blockingIssues: 0,
        summary:
          "Managed changes: 3; blocking issues: 0; unmanaged differences left untouched: 0.",
        attention: [],
      };
      commit(
        pair.public,
        SYNC_ENTRY,
        recordingBunSync(1, 'console.log("the sync reports to stdout");', {
          report,
        }),
      );
      const child = Bun.spawnSync(
        [
          process.execPath,
          CLI,
          "pull",
          "--root",
          pair.public,
          "--private",
          pair.private,
          "--wait",
          "0",
          "--json",
          "--run-id",
          "needs-changes",
        ],
        {
          env: { ...ENV, HOME: pair.home, USERPROFILE: pair.home },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const ending = decodeEnding(JSON.parse(child.stdout.toString()));
      expect(child.exitCode).toBe(1);
      expect(child.exitCode).toBe(ending.exitCode);
      expect(ending.status).toBe("changes-remain");
      expect(readPullRun(pair, "needs-changes")).toMatchObject({
        ...report,
        status: "changes_remain",
        exitCode: 1,
        stage: "sync",
        configApplied: false,
        toolsInstalled: false,
      });
      expect(ending.steps.map((step) => step.step)).toEqual([
        "lock",
        "clean",
        "sync",
        "home-files",
      ]);
      expect(child.stderr.toString()).toContain("the sync reports to stdout");
      expect(fs.existsSync(path.join(pair.state, "pull.lock"))).toBe(true);
      expect(fs.existsSync(path.join(pair.state, "pull.lock.holder"))).toBe(
        false,
      );
    } finally {
      pair.dispose();
    }
  });

  test("pull --update --apply completes the release and its run-ID receipt using the selected checkout's sync", async () => {
    const pair = new Pair();
    try {
      const seen = path.join(pair.root, "sync-argv.json");
      const inputs = path.join(pair.root, "sync-inputs.json");
      const nextCommit = commit(
        pair.publicOrigin,
        SYNC_ENTRY,
        recordingBunSync(
          0,
          `import * as path from "node:path";
           const read = (flag, name) => fs.readFileSync(path.join(process.argv[process.argv.indexOf(flag) + 1], "..", name), "utf8");
           fs.writeFileSync(${JSON.stringify(inputs)}, JSON.stringify([read("--public", "content"), read("--private", "note")]));
           fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2)), "utf8");`,
        ),
      );
      const privateCommit = commit(
        pair.privateOrigin,
        "note",
        "next private release",
      );
      const child = Bun.spawnSync(
        [
          process.execPath,
          CLI,
          "pull",
          "--root",
          pair.public,
          "--private",
          pair.private,
          "--update",
          "--apply",
          "--run-id=Release_01",
          "--wait",
          "0",
          "--json",
        ],
        {
          env: { ...ENV, HOME: pair.home, USERPROFILE: pair.home },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const ending = decodeEnding(JSON.parse(child.stdout.toString()));
      expect(child.exitCode).toBe(0);
      expect(ending.exitCode).toBe(0);
      expect(ending.status).toBe("in-step");
      expect(ending.stop).toBeNull();
      expect(ending.steps.map((step) => step.step)).toContain("update");
      expect(ending.steps.map((step) => step.step)).toContain("sync");
      expect(ending.steps.map((step) => step.step)).toContain("receipt");
      const args = Schema.decodeUnknownSync(Schema.Array(Schema.String), {
        onExcessProperty: "error",
      })(JSON.parse(fs.readFileSync(seen, "utf8")));
      expect(args[0]).toBe("sync");
      expect(args).toContain("--apply");
      expect(JSON.parse(fs.readFileSync(inputs, "utf8"))).toEqual([
        "first",
        "next private release",
      ]);
      expect(pair.head(pair.public)).toBe(nextCommit);
      expect(JSON.parse(fs.readFileSync(pair.receipt, "utf8"))).toMatchObject({
        public: nextCommit,
        private: privateCommit,
        toolsInstalled: true,
      });
      const receipt = readPullRun(pair, "Release_01");
      expect(receipt).toMatchObject({
        runId: "Release_01",
        status: "done",
        stage: "complete",
        exitCode: 0,
        public: nextCommit,
        private: privateCommit,
        configApplied: true,
        toolsInstalled: true,
        managedChanges: 0,
        blockingIssues: 0,
        attention: [],
      });
      if (receipt.status === "running") {
        throw new Error("the pull exited without finishing its receipt");
      }
      expect(Date.parse(receipt.finishedAt)).toBeGreaterThanOrEqual(
        Date.parse(receipt.startedAt),
      );
    } finally {
      pair.dispose();
    }
  });

  test.skipIf(process.platform === "win32")(
    "a SIGTERM during the sync stops it, exits 143 and leaves no holder note and no record folder behind",
    async () => {
      const pair = new Pair();
      try {
        const started = path.join(pair.root, "sync-started");
        commit(
          pair.public,
          SYNC_ENTRY,
          `import * as fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(started)}, "1");\nawait Bun.sleep(3_600_000);\n`,
        );
        const child = Bun.spawn(
          [
            process.execPath,
            CLI,
            "pull",
            "--root",
            pair.public,
            "--private",
            pair.private,
            "--run-id",
            "signal-test",
            "--wait",
            "0",
          ],
          {
            env: { ...ENV, HOME: pair.home, USERPROFILE: pair.home },
            stdout: "ignore",
            stderr: "pipe",
          },
        );
        const deadline = Date.now() + HANG_MS;
        while (!fs.existsSync(started) && Date.now() < deadline) {
          await Bun.sleep(50);
        }
        expect(fs.existsSync(started)).toBe(true);
        expect(fs.existsSync(path.join(pair.state, "pull.lock.holder"))).toBe(
          true,
        );
        const running = readPullRun(pair, "signal-test");
        expect(running).toMatchObject({
          status: "running",
          pid: child.pid,
          public: pair.head(pair.public),
          private: pair.privateInitial,
        });
        child.kill("SIGTERM");
        expect(await child.exited).toBe(143);
        expect(readPullRun(pair, "signal-test")).toMatchObject({
          status: "stopped",
          pid: running.pid,
          startedAt: running.startedAt,
          exitCode: 143,
          stage: "sync",
          configApplied: false,
          toolsInstalled: false,
          summary: `Pull interrupted (exit 143) · ${STEPS.pullAgain()}`,
        });
        expect(await new Response(child.stderr).text()).not.toContain(
          "Dotfiles pull stopped",
        );
        expect(fs.existsSync(path.join(pair.state, "pull.lock.holder"))).toBe(
          false,
        );
        expect(fs.readdirSync(path.join(pair.state, "sync-endings"))).toEqual(
          [],
        );
      } finally {
        pair.dispose();
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "a SIGHUP during the sync stops it, exits 129 and leaves no holder note and no record folder behind",
    async () => {
      const pair = new Pair();
      try {
        const started = path.join(pair.root, "sync-started");
        commit(
          pair.public,
          SYNC_ENTRY,
          `import * as fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(started)}, "1");\nawait Bun.sleep(3_600_000);\n`,
        );
        const child = Bun.spawn(
          [
            process.execPath,
            CLI,
            "pull",
            "--root",
            pair.public,
            "--private",
            pair.private,
            "--wait",
            "0",
          ],
          {
            env: { ...ENV, HOME: pair.home, USERPROFILE: pair.home },
            stdout: "ignore",
            stderr: "pipe",
          },
        );
        const deadline = Date.now() + HANG_MS;
        while (!fs.existsSync(started) && Date.now() < deadline) {
          await Bun.sleep(50);
        }
        expect(fs.existsSync(started)).toBe(true);
        expect(fs.existsSync(path.join(pair.state, "pull.lock.holder"))).toBe(
          true,
        );
        child.kill("SIGHUP");
        expect(await child.exited).toBe(129);
        expect(await new Response(child.stderr).text()).not.toContain(
          "Dotfiles pull stopped",
        );
        expect(fs.existsSync(path.join(pair.state, "pull.lock.holder"))).toBe(
          false,
        );
        expect(fs.readdirSync(path.join(pair.state, "sync-endings"))).toEqual(
          [],
        );
      } finally {
        pair.dispose();
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "a SIGTERM at pull exit preserves the stopped result after the sync group was signalled first",
    async () => {
      const pair = new Pair();
      try {
        const signalOnExit = path.join(pair.root, "signal-on-exit.ts");
        fs.writeFileSync(
          signalOnExit,
          'process.on("exit", () => process.kill(process.pid, "SIGTERM"));\n',
        );
        const started = path.join(pair.root, "sync-started");
        commit(
          pair.public,
          SYNC_ENTRY,
          `import * as fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(`${started}.part`)}, String(process.pid));\nfs.renameSync(${JSON.stringify(`${started}.part`)}, ${JSON.stringify(started)});\nawait Bun.sleep(3_600_000);\n`,
        );
        const child = Bun.spawn(
          [
            process.execPath,
            "--preload",
            signalOnExit,
            CLI,
            "pull",
            "--root",
            pair.public,
            "--private",
            pair.private,
            "--wait",
            "0",
            "--json",
          ],
          {
            env: { ...ENV, HOME: pair.home, USERPROFILE: pair.home },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const deadline = Date.now() + HANG_MS;
        while (!fs.existsSync(started) && Date.now() < deadline) {
          await Bun.sleep(20);
        }
        expect(fs.existsSync(started)).toBe(true);
        const holder = path.join(pair.state, "pull.lock.holder");
        expect(fs.existsSync(holder)).toBe(true);
        const syncPid = Number(fs.readFileSync(started, "utf8").trim());
        process.kill(-syncPid, "SIGTERM");
        const code = await child.exited;
        expect(fs.existsSync(holder)).toBe(false);
        expect(fs.readdirSync(path.join(pair.state, "sync-endings"))).toEqual(
          [],
        );
        const ending = decodeEnding(await new Response(child.stdout).json());
        expect(ending).toMatchObject({ status: "stopped", exitCode: 3 });
        expect(child.signalCode).toBeNull();
        expect(code).toBe(ending.exitCode);
      } finally {
        pair.dispose();
      }
    },
  );

  test("schedule without --install names the files it would install", async () => {
    const pair = new Pair();
    try {
      const child = Bun.spawnSync(
        [
          process.execPath,
          CLI,
          "schedule",
          "--root",
          pair.public,
          "--private",
          pair.private,
          "--json",
        ],
        {
          env: { ...ENV, HOME: pair.home, USERPROFILE: pair.home },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const ending = decodeEnding(JSON.parse(child.stdout.toString()));
      if (Bun.which("bun") === null) {
        expect([child.exitCode, ending.stop]).toEqual([
          3,
          "Install bun before scheduling dotfiles",
        ]);
        return;
      }
      expect([child.exitCode, ending.status]).toEqual([0, "in-step"]);
      expect(child.stderr.toString()).toContain("would install ");
      expect(fs.existsSync(path.join(pair.home, ".config"))).toBe(false);
    } finally {
      pair.dispose();
    }
  });

  test("schedule stops with exit 3 when bun is not on PATH", async () => {
    const pair = new Pair();
    try {
      const child = Bun.spawnSync(
        [
          process.execPath,
          CLI,
          "schedule",
          "--root",
          pair.public,
          "--private",
          pair.private,
          "--json",
        ],
        {
          env: {
            ...ENV,
            HOME: pair.home,
            USERPROFILE: pair.home,
            PATH: "",
            NODEFAULTCURRENTDIRECTORYINEXEPATH: "1",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const ending = decodeEnding(JSON.parse(child.stdout.toString()));
      expect([child.exitCode, ending.stop]).toEqual([
        3,
        "Install bun before scheduling dotfiles",
      ]);
    } finally {
      pair.dispose();
    }
  });

  test("DOTFILES_PUBLIC_ONLY=1 conflicts cleanly with --private across CLI commands and unknown --profile emits no Effect stack trace", async () => {
    const pair = new Pair();
    try {
      const envWithPublicOnly = {
        ...ENV,
        HOME: pair.home,
        USERPROFILE: pair.home,
        DOTFILES_PUBLIC_ONLY: "1",
      };
      for (const argv of [
        ["feeds", "audit", "--private", path.join(pair.private, "setup")],
        ["sync", "--private", path.join(pair.private, "setup")],
        ["drift", "--private", path.join(pair.private, "setup")],
        ["pull", "--root", pair.public, "--private", pair.private],
        ["schedule", "--root", pair.public, "--private", pair.private],
      ]) {
        const child = Bun.spawnSync([process.execPath, CLI, ...argv], {
          env: envWithPublicOnly,
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(child.exitCode).toBe(2);
        expect(child.stderr.toString()).toContain(
          "--public-only cannot be combined with --private",
        );
      }

      const unknownProfile = Bun.spawnSync(
        [
          process.execPath,
          CLI,
          "sync",
          "--public-only",
          "--profile",
          "does-not-exist",
        ],
        {
          env: { ...ENV, HOME: pair.home, USERPROFILE: pair.home },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(unknownProfile.exitCode).toBe(3);
      const stderr = unknownProfile.stderr.toString();
      expect(stderr).toContain('Unknown host profile "does-not-exist"');
      expect(stderr).not.toContain("at resolveHostProfile");
    } finally {
      pair.dispose();
    }
  });
});
