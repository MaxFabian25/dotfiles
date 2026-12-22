import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { WITHHELD_LINE } from "@dotfiles/platform/codex";
import { Effect, Fiber, Result } from "effect";
import { TestClock } from "effect/testing";
import type { AccountSkillEntry, CliIo } from "../src/index.ts";
import {
  checkAccountSkillName,
  listAccountSkills,
  runReadAccountSkillCli,
  selectAccountSkillSource,
  windowsAccountSkillHandoff,
} from "../src/index.ts";

function makeStandInCodex(dir: string, scriptBody: string): string {
  const scriptPath = path.join(dir, "codex-app-server.ts");
  fs.writeFileSync(scriptPath, scriptBody, "utf-8");
  if (process.platform === "win32") {
    const cmdPath = path.join(dir, "codex.cmd");
    fs.writeFileSync(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      "utf-8",
    );
    return cmdPath;
  }
  const shPath = path.join(dir, "codex");
  fs.writeFileSync(
    shPath,
    `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
    "utf-8",
  );
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

describe("selectAccountSkillSource and windowsAccountSkillHandoff", () => {
  test("reads the publisher even when its discovery entry is disabled", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const sourcePath = path.resolve("/publisher/skills/task/SKILL.md");
        const source: AccountSkillEntry = {
          name: "example:task",
          pluginId: "example@openai-curated-remote",
          path: sourcePath,
          enabled: false,
        };
        const wrapper: AccountSkillEntry = {
          ...source,
          pluginId: null,
          path: "/managed/SKILL.md",
          enabled: true,
        };
        const selected = yield* selectAccountSkillSource(
          [wrapper, source],
          "example:task",
        );
        expect(selected).toBe(sourcePath);
      }),
    ));

  test("refuses missing, ambiguous, or foreign sources", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const source: AccountSkillEntry = {
          name: "example:task",
          pluginId: "example@openai-curated-remote",
          path: path.resolve("/publisher/skills/task/SKILL.md"),
        };
        for (const skills of [
          [],
          [source, source],
          [{ ...source, pluginId: "example@personal" }],
        ]) {
          const result = yield* Effect.result(
            selectAccountSkillSource(skills, "example:task"),
          );
          expect(Result.isFailure(result)).toBe(true);
        }
      }),
    ));

  test("rejects unqualified names and non-SKILL.md paths", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const badName = yield* Effect.result(
          selectAccountSkillSource([], "task"),
        );
        expect(Result.isFailure(badName)).toBe(true);
        if (Result.isFailure(badName)) {
          expect(badName.failure.kind).toBe("invalid_name");
        }

        const badPath = yield* Effect.result(
          selectAccountSkillSource(
            [
              {
                name: "example:task",
                pluginId: "example@openai-curated-remote",
                path: path.resolve("/publisher/settings.json"),
              },
            ],
            "example:task",
          ),
        );
        expect(Result.isFailure(badPath)).toBe(true);
      }),
    ));

  test("WSL translates Windows profiles and preserves spaces", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const home = "/mnt/c/Users/test person";
        const script = "packages/devtools/src/read-account-skill.ts";
        for (const [profile, bun] of [
          [
            "C:/Users/test person/profile/home",
            `${home}/.local/lib/agent/runtime/bun.exe`,
          ],
          [`${home}/profile/home`, `${home}/.bun/bin/bun.exe`],
        ] as const) {
          const cmd = yield* windowsAccountSkillHandoff(profile, undefined, {
            isWindows: false,
            isFile: (target) =>
              target === bun || target === `${home}/dotfiles/${script}`,
          });
          expect(cmd).toEqual([
            bun,
            "--no-env-file",
            `C:/Users/test person/dotfiles/${script}`,
            "--profile",
            "C:/Users/test person/profile/home",
          ]);
        }
      }),
    ));

  test("WSL refuses a missing Windows runtime", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const result = yield* Effect.result(
          windowsAccountSkillHandoff("C:/Users/test/.codex", undefined, {
            isWindows: false,
            isFile: (target) => target.endsWith(".ts"),
            env: { PATH: "" },
          }),
        );
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure.kind).toBe("runtime");
        }
      }),
    ));

  test("WSL reports a read error from the Windows checkout", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const result = yield* Effect.result(
          windowsAccountSkillHandoff("C:/Users/test/.codex", undefined, {
            isWindows: false,
            isFile: () => {
              throw new Error("Access denied by the filesystem");
            },
          }),
        );
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure.message).toBe(
            "Access denied by the filesystem",
          );
        }
      }),
    ));

  test("native profiles need no handoff", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        expect(
          yield* windowsAccountSkillHandoff("/home/test/.codex", undefined, {
            isWindows: false,
          }),
        ).toBeNull();
        expect(
          yield* windowsAccountSkillHandoff("C:/Users/test/.codex", undefined, {
            isWindows: true,
          }),
        ).toBeNull();
      }),
    ));

  test("a malformed name is refused before starting the client", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        for (const name of ["Power-BI", "power_bi:power-bi", "power-bi"]) {
          let stdout = "";
          let stderr = "";
          let called = false;
          const io: CliIo = {
            stdout: (s) => {
              stdout += s;
            },
            stderr: (s) => {
              stderr += s;
            },
          };
          const code = yield* runReadAccountSkillCli([name], io, {
            isWindows: true,
            listSkills: () => {
              called = true;
              return Effect.succeed([]);
            },
          });
          expect(code).toBe(1);
          expect(called).toBe(false);
          expect(stdout).toBe("");
          expect(stderr).toContain("Expected a qualified account skill name");
        }
      }),
    ));

  test("publisher unicode is preserved as UTF-8", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const tempDir = fs.mkdtempSync(
          path.join(os.tmpdir(), "account-skill-utf8-"),
        );
        try {
          const skillPath = path.join(tempDir, "SKILL.md");
          fs.writeFileSync(skillPath, "Publisher café 🚀\n", "utf-8");
          let stdout = "";
          let stderr = "";
          const io: CliIo = {
            stdout: (s) => {
              stdout += s;
            },
            stderr: (s) => {
              stderr += s;
            },
          };
          const code = yield* runReadAccountSkillCli(["example:task"], io, {
            isWindows: true,
            listSkills: (wanted) => {
              expect(wanted).toEqual(["example:task"]);
              return Effect.succeed([
                {
                  name: "example:task",
                  pluginId: "example@openai-curated-remote",
                  path: skillPath,
                },
              ]);
            },
          });
          expect(code).toBe(0);
          expect(stderr).toBe("");
          expect(stdout).toContain("Publisher café 🚀");
        } finally {
          fs.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
    ));

  test("checkAccountSkillName accepts valid plugin:skill names", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        expect(yield* checkAccountSkillName("power-bi:power-bi")).toBe(
          "power-bi:power-bi",
        );
      }),
    ));
});

describe("listAccountSkills", () => {
  test("runs app-server on profile without CODEX_SQLITE_HOME and lists skills", async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "account-skill-client-"),
    );
    try {
      const seenPath = path.join(tempDir, "seen.json");
      const profileDir = path.join(tempDir, "profile");
      const codexCli = makeStandInCodex(
        tempDir,
        `
import * as fs from "node:fs";
import * as readline from "node:readline";
if (process.argv[2] !== "app-server" || process.argv[3] !== "--stdio") {
  process.exit(2);
}
fs.writeFileSync(${JSON.stringify(seenPath)}, JSON.stringify({
  CODEX_HOME: process.env["CODEX_HOME"] ?? null,
  CODEX_SQLITE_HOME: process.env["CODEX_SQLITE_HOME"] ?? null,
}));
const rl = readline.createInterface({ input: process.stdin });
for await (const line of rl) {
  const msg = JSON.parse(line) as { id?: number; method?: string };
  if (msg.id === undefined) continue;
  process.stdout.write(JSON.stringify({ method: "notice" }) + "\\n");
  const result = msg.method === "skills/list"
    ? { data: [{ cwd: "/", errors: [], skills: [{ name: "example:task", path: "/p/SKILL.md", enabled: true }] }] }
    : {};
  process.stdout.write(JSON.stringify({ id: msg.id, result }) + "\\n");
}
`,
      );
      const skills = await listAccountSkills(
        {
          profile: profileDir,
          codexCli,
          env: { ...process.env, CODEX_SQLITE_HOME: path.join(tempDir, "sq") },
        },
        [],
      ).pipe(Effect.runPromise);
      expect(skills).toEqual([
        { name: "example:task", path: "/p/SKILL.md", enabled: true },
      ]);
      expect(JSON.parse(fs.readFileSync(seenPath, "utf-8"))).toEqual({
        CODEX_HOME: profileDir,
        CODEX_SQLITE_HOME: null,
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("polls skills/list until wanted publisher skill appears or wait expires", async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "account-skill-poll-"),
    );
    try {
      const lateScript = `
import * as readline from "node:readline";
let listed = 0;
const rl = readline.createInterface({ input: process.stdin });
for await (const line of rl) {
  const msg = JSON.parse(line) as { id?: number; method?: string };
  if (msg.id === undefined) continue;
  let result: unknown = {};
  if (msg.method === "skills/list") {
    listed += 1;
    const skills: Array<Record<string, unknown>> = [
      { name: "example:task", pluginId: null, path: "/managed/SKILL.md", enabled: true },
    ];
    const appearsAt = Number(process.env["APPEARS_AT"] ?? "0");
    if (appearsAt > 0 && listed >= appearsAt) {
      skills.push({
        name: "example:task",
        pluginId: "example@openai-curated-remote",
        path: "/p/SKILL.md",
        enabled: false,
      });
    }
    result = { data: [{ cwd: "/", errors: [], skills }] };
  }
  process.stdout.write(JSON.stringify({ id: msg.id, result }) + "\\n");
}
`;
      const codexCli = makeStandInCodex(tempDir, lateScript);

      const cases: ReadonlyArray<
        readonly [number, ReadonlyArray<string>, number, boolean]
      > = [
        [3, ["example:task"], 2, true],
        [0, ["example:task"], 40, false],
        [3, ["example:task", "other:job"], 40, true],
        [0, [], 0, false],
      ];

      for (const [
        appearsAt,
        wanted,
        expectedSleeps,
        expectPublisher,
      ] of cases) {
        let sleeps = 0;
        const skills = await Effect.gen(function* () {
          const polling = yield* listAccountSkills(
            {
              codexCli,
              env: { ...process.env, APPEARS_AT: String(appearsAt) },
            },
            wanted,
          ).pipe(Effect.forkChild);
          // Each time the client sleeps between two polls, half a second passes on the test clock.
          while (polling.pollUnsafe() === undefined) {
            yield* TestClock.testClockWith((clock) => {
              const { sleeps: pending, timestamp } = clock.stateUnsafe();
              if (pending.some(([at]) => at - timestamp <= 500)) {
                sleeps += 1;
                return clock.adjust(500);
              }
              return clock.withLive(Effect.sleep("1 millis"));
            });
          }
          return yield* Fiber.join(polling);
        }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
        expect(sleeps).toBe(expectedSleeps);
        expect(skills.some((skill) => Boolean(skill.pluginId))).toBe(
          expectPublisher,
        );
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("reports sanitized stderr lines when server exits before replying", async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "account-skill-stderr-"),
    );
    try {
      const codexCli = makeStandInCodex(
        tempDir,
        `
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
for await (const _line of rl) {
  break;
}
process.stderr.write("first line\\nrefresh_token=made-up\\nError: no such profile\\n");
process.exit(4);
`,
      );
      const { message } = await listAccountSkills({ codexCli }, []).pipe(
        Effect.flip,
        Effect.runPromise,
      );
      expect(message.split("\n")).toEqual([
        "Codex ended before it answered initialize (exit code 4)",
        "app-server stderr: first line",
        `app-server stderr: ${WITHHELD_LINE}`,
        "app-server stderr: Error: no such profile",
      ]);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
