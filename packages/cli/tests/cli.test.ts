import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { withTempDir } from "@dotfiles/platform/testing";
import { Effect } from "effect";
import { checkoutGivenAsRoot } from "../../core/src/description-toml.ts";
import { CLI_COMMAND_NAMES, runCli } from "../src/index.ts";
import { dig, ENV, tempRoot } from "../../core/tests/pull-fixtures.ts";

describe("runCli", () => {
  test("prints every accepted top-level command and exits 0 for --help, -h, and help", () => {
    const cliEntry = path.resolve(import.meta.dir, "../src/index.ts");
    const cliSource = fs.readFileSync(cliEntry, "utf8");
    const runCliSource = cliSource.slice(
      cliSource.indexOf("export const runCli"),
    );
    const inlineDispatched = [
      ...runCliSource.matchAll(/(?:command\s*===\s*|case\s+)"([^"]+)"/gu),
    ]
      .map((match) => match[1] ?? "")
      .filter((name) => name !== "-h" && name !== "--help" && name !== "help");
    const allAccepted = [
      ...new Set([...CLI_COMMAND_NAMES, ...inlineDispatched]),
    ];

    for (const flag of ["--help", "-h", "help"]) {
      const child = Bun.spawnSync([process.execPath, cliEntry, flag], {
        env: ENV,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(child.exitCode).toBe(0);
      expect(child.stderr.toString()).toBe("");
      const helpOut = child.stdout.toString();
      expect(helpOut).toContain("usage: dotfiles [-h]");
      for (const command of allAccepted) {
        expect(helpOut).toMatch(new RegExp(`^  ${command}\\b`, "mu"));
      }
    }
  });

  test("returns 0 for version, 2 for invalid arguments, and 3 for a leak check without --private", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        expect(yield* runCli(["version"])).toBe(0);
        expect(yield* runCli(["unknown-cmd"])).toBe(2);
        expect(yield* runCli(["sync", "--check", "--apply"])).toBe(2);
        expect(yield* runCli(["sync", "--bogus-flag"])).toBe(2);
        expect(yield* runCli(["drift", "--bogus-flag"])).toBe(2);
        expect(yield* runCli(["leaks"])).toBe(3);
        expect(
          yield* runCli([
            "leaks",
            "--private",
            "/tmp",
            "--message",
            "/tmp/a",
            "--pre-push",
            "origin",
          ]),
        ).toBe(2);
      }),
    ));

  test("refuses apply and candidate when their private description is missing", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-cli-"));
    try {
      const missing = path.join(dir, "private");
      for (const mode of ["--apply", "--candidate"]) {
        expect(
          await Effect.runPromise(runCli(["sync", mode, "--private", missing])),
        ).toBe(3);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the commands that take setup folders refuse a checkout and name its setup folder", async () => {
    const dir = tempRoot("dotfiles-checkout-root-");
    try {
      const home = path.join(dir, "home");
      const checkouts = {
        public: path.join(dir, "a"),
        private: path.join(dir, "b"),
      };
      for (const checkout of Object.values(checkouts)) {
        // A checkout has folders of these names too, which hold no entries.
        for (const folder of ["setup", "packages/cli", "skills/one"]) {
          fs.mkdirSync(path.join(checkout, folder), { recursive: true });
        }
      }
      fs.mkdirSync(home);
      fs.writeFileSync(
        path.join(checkouts.public, "setup", "setup.toml"),
        "schema = 1\npublic = true\n",
      );
      const runs = [
        ["sync", "--check"],
        ["drift"],
        ["lock", "--check"],
        ["build", "--output", path.join(dir, "out")],
        ["feeds", "audit"],
      ].flatMap((command) =>
        (["public", "private"] as const).map(async (wrong) => {
          const folder = (side: "public" | "private") =>
            side === wrong
              ? checkouts[side]
              : path.join(checkouts[side], "setup");
          const child = Bun.spawn(
            [
              process.execPath,
              path.resolve(import.meta.dir, "../src/index.ts"),
              ...command,
              "--public",
              folder("public"),
              "--private",
              folder("private"),
            ],
            {
              env: { ...ENV, HOME: home, USERPROFILE: home },
              stdout: "pipe",
              stderr: "pipe",
            },
          );
          const [code, stdout, stderr] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
          ]);
          const root = checkouts[wrong];
          return {
            command: [...command, wrong].join(" "),
            refused: code !== 0 && stdout === "",
            said: stderr.includes(
              `${root}:: the ${wrong} root holds no entries, but it has a setup folder · name ${path.join(root, "setup")} instead\n`,
            ),
          };
        }),
      );
      for (const { command, ...outcome } of await Promise.all(runs)) {
        expect({ command, ...outcome }).toEqual({
          command,
          refused: true,
          said: true,
        });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a root with one entry of any kind, or with a file named setup, is no checkout", async () => {
    const dir = tempRoot("dotfiles-root-kinds-");
    try {
      const url = "https://github.com/example/theirs.git";
      const entries = {
        repos: `public = true\nurl = "${url}"\ncommit = "${"1".repeat(40)}"\n`,
        skills:
          'public = true\n[source]\nlocal = "skills/one"\n[place]\nagents = true\n',
        packages: 'public = true\n[source]\nlocal = "packages/one"\n',
      };
      for (const kind of ["repos", "skills", "packages", null] as const) {
        const root = path.join(dir, String(kind), "setup");
        fs.mkdirSync(root, { recursive: true });
        fs.writeFileSync(
          path.join(root, "setup.toml"),
          `schema = 1\npublic = true\npublic_repositories = ["${url}"]\n`,
        );
        if (kind === null) {
          fs.writeFileSync(path.join(root, "setup"), "");
        } else {
          fs.mkdirSync(path.join(root, "setup"));
          fs.mkdirSync(path.join(root, kind));
          fs.writeFileSync(path.join(root, kind, "one.toml"), entries[kind]);
        }
        expect(checkoutGivenAsRoot(root, "public")).toBeNull();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("with --ending, sync records its stop reason and status and exits 0", () => {
    const home = tempRoot("dotfiles-ending-");
    try {
      const ending = path.join(home, "ending.json");
      const missing = path.join(home, "private");
      const child = Bun.spawnSync(
        [
          process.execPath,
          path.resolve(import.meta.dir, "../src/index.ts"),
          "sync",
          "--apply",
          "--private",
          missing,
          "--ending",
          ending,
        ],
        {
          env: { ...ENV, HOME: home, USERPROFILE: home },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(child.exitCode).toBe(0);
      const record: unknown = JSON.parse(fs.readFileSync(ending, "utf8"));
      expect(dig(record, "status")).toBe(3);
      expect(dig(record, "stop")).toContain(missing);
      expect(child.stderr.toString().trim()).toBe(
        `Sync stopped: ${String(dig(record, "stop"))}`,
      );
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("runs claims take, conflict (exit 3), status, and release through the CLI", () =>
    Effect.runPromise(
      Effect.acquireUseRelease(
        Effect.sync(() =>
          fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-cli-")),
        ),
        (dir) =>
          Effect.gen(function* () {
            expect(
              yield* runCli([
                "claims",
                "take",
                "--dir",
                dir,
                "--name",
                "demo-claim",
                "--who",
                "cli-owner-1",
                "--hours",
                "1",
              ]),
            ).toBe(0);
            // Competing owner must exit 3 (matching Python claims.py)
            expect(
              yield* runCli([
                "claims",
                "take",
                "--dir",
                dir,
                "--name",
                "demo-claim",
                "--who",
                "cli-owner-2",
                "--hours",
                "1",
              ]),
            ).toBe(3);
            expect(yield* runCli(["claims", "status", "--dir", dir])).toBe(0);
            expect(
              yield* runCli([
                "claims",
                "release",
                "--dir",
                dir,
                "--name",
                "demo-claim",
                "--who",
                "cli-owner-1",
              ]),
            ).toBe(0);
          }),
        (dir) =>
          Effect.sync(() => {
            fs.rmSync(dir, { recursive: true, force: true });
          }),
      ),
    ));

  test("claims take and release without --who change nothing, name the holder and say what to type", () =>
    withTempDir("dotfiles-cli-claims-", (dir) => {
      const claims = (sub: string, ...args: ReadonlyArray<string>) => {
        const child = Bun.spawnSync(
          [
            process.execPath,
            path.resolve(import.meta.dir, "../src/index.ts"),
            "claims",
            sub,
            "--dir",
            dir,
            ...args,
          ],
          { env: ENV, stdout: "pipe", stderr: "pipe" },
        );
        return {
          code: child.exitCode,
          out: child.stdout.toString(),
          err: child.stderr.toString(),
        };
      };
      const file = path.join(dir, "demo-claim.json");

      for (const who of [[], ["--who="], ["--who", " "]]) {
        const take = claims("take", "demo-claim", ...who);
        expect(take.code).toBe(2);
        expect(take.err).toContain(
          "Type the same command again with this at its end: --who 'YOUR THREAD TITLE OR ID; AS A HELPER, YOUR PART TOO'\n",
        );
        expect(take.err).not.toContain("is held by");
        expect(fs.existsSync(file)).toBe(false);
      }

      expect(claims("take", "demo-claim", "--who", "Max's thread").code).toBe(
        0,
      );
      const held = fs.readFileSync(file, "utf8");
      const holderLine =
        /^Claim demo-claim is held by Max's thread until \S+\. Only if that is you, type this at the end instead: --who 'Max'\\''s thread'$/mu;
      for (const sub of ["take", "release"]) {
        for (const who of [[], ["--who="], ["--who", " "]]) {
          const refused = claims(sub, "demo-claim", ...who);
          expect(refused.code).toBe(2);
          expect(refused.out).toBe("");
          expect(refused.err).toMatch(holderLine);
          expect(fs.readFileSync(file, "utf8")).toBe(held);
        }
      }

      const wrong = claims("release", "demo-claim", "--who", "other thread");
      expect(wrong.code).toBe(3);
      expect(wrong.err).toContain("Claim demo-claim is held by Max's thread");
      expect(fs.readFileSync(file, "utf8")).toBe(held);

      // Follow the message: the refused command, with the holder's name at its end.
      for (const who of [[], ["--who="], ["--who", " "]]) {
        const followed = [...who, "--who", "Max's thread"];
        expect(claims("take", "demo-claim", ...followed).code).toBe(0);
        expect(fs.existsSync(file)).toBe(true);
        const released = claims("release", "demo-claim", ...followed);
        expect(released.out).toBe('{"released":true}\n');
        expect(fs.existsSync(file)).toBe(false);
      }
    }));
});
