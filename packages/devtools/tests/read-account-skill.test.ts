import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Fiber, Result } from "effect";
import { TestClock } from "effect/testing";
import type { AccountSkillEntry, CliIo } from "../src/index.ts";
import {
  ACCOUNT_SKILL_EXITED,
  ACCOUNT_SKILL_WITHHELD,
  checkAccountSkillName,
  openAccountSkillClient,
  runReadAccountSkillCli,
  sanitizeStderrLines,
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

const STDERR_BYTES = Buffer.concat([
  Buffer.from("first line\n"),
  Buffer.from(
    "\x1b[2m2026-11-13T16:24:24Z\x1b[0m \x1b[31mERROR\x1b[0m \x1b[2mcodex_app_server\x1b[0m\x1b[2m:\x1b[0m bad ",
  ),
  Buffer.from([0xff, 0x0a]),
  Buffer.from("\x1b[3mrefresh_token\x1b[0m\x1b[2m=\x1b[0mmade-up\n\n"),
  Buffer.from(`${"x".repeat(401)}\n`),
  Buffer.from(
    "Error: Missing optional dependency @openai/codex-linux-x64. Reinstall Codex: npm install -g @openai/codex@latest\n" +
      "    at findCodexExecutable (file:///codex/bin/codex.js:108:9)\n" +
      "    at file:///codex/bin/codex.js:113:20\n" +
      "    at ModuleJob.run (node:internal/modules/esm/module_job:569:25)\n" +
      "    at async node:internal/modules/esm/loader:650:26\n" +
      "    at async asyncRunEntryPointWithESMLoader (node:internal/modules/run_main:105:5)\n\n" +
      "Node.js v26.13.0\r\n",
  ),
]);

const EXPECTED_SHOWN = [
  `2026-11-13T16:24:24Z ERROR codex_app_server: bad ${String.fromCharCode(0xfffd)}`,
  ACCOUNT_SKILL_WITHHELD,
  `${"x".repeat(400)}...`,
  "Error: Missing optional dependency @openai/codex-linux-x64. Reinstall Codex: npm install -g @openai/codex@latest",
  "at findCodexExecutable (file:///codex/bin/codex.js:108:9)",
  "at file:///codex/bin/codex.js:113:20",
  "at ModuleJob.run (node:internal/modules/esm/module_job:569:25)",
  "at async node:internal/modules/esm/loader:650:26",
  "at async asyncRunEntryPointWithESMLoader (node:internal/modules/run_main:105:5)",
  "Node.js v26.13.0",
];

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

describe("sanitizeStderrLines", () => {
  const shown = (text: string): ReadonlyArray<string> =>
    sanitizeStderrLines(new TextEncoder().encode(text));

  test("withholds every known credential form", () => {
    const cases = [
      "config: password=made-up",
      "refresh_token made-up",
      "TOKEN made-up",
      "passwd: made-up",
      "client_secret made-up",
      "API_KEY made-up",
      "access-key: made-up",
      "CREDENTIAL made-up",
      "authorization: made-up",
      "private_key = made-up",
      "cookie: session=made-up",
      '{"level":"ERROR","fields":{"refresh_token":"made-up"}}',
      "secret_key: made-up",
      "token\x1b]8;;x\x1b\\=made-up",
      "https://user:made-up@example.com/",
      "header Bearer made-up",
      "Basic dXNlcjpwYXNz",
      `ghp_${"A".repeat(36)}`,
      "AKIAABCDEFGHIJKLMNOP", // gitleaks:allow
      "xoxb-123-made-up",
      "-----BEGIN PRIVATE KEY-----", // gitleaks:allow
      "-----BEGIN PGP PRIVATE KEY BLOCK-----", // gitleaks:allow
      `sk-proj-${"a".repeat(20)}`,
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.made-up",
      "\x1b[3mrefresh_token\x1b[0m\x1b[2m=\x1b[0mmade-up",
      "token\x00=made-up",
      `${"x".repeat(400)} token=made-up`,
    ];
    for (const line of cases) {
      expect(shown(`${line}\n`)).toEqual([ACCOUNT_SKILL_WITHHELD]);
    }
  });

  test("withholds every line of a PEM private key block even past the window", () => {
    const body = [
      "-----BEGIN PRIVATE KEY-----", // gitleaks:allow
      ...Array.from({ length: 12 }, () => "TUFERS1VUA".repeat(6)),
      "-----END PRIVATE KEY-----",
      "after the key",
    ];
    expect(shown(`${body.join("\n")}\n`)).toEqual([
      ...Array.from({ length: 9 }, () => ACCOUNT_SKILL_WITHHELD),
      "after the key",
    ]);

    const joined = [
      "-----BEGIN CERTIFICATE-----",
      "TUFERS1VUA",
      "-----END CERTIFICATE----------BEGIN PRIVATE KEY-----", // gitleaks:allow
      "TUFERS1VUA",
      "-----END PRIVATE KEY-----",
      "after the keys",
    ];
    expect(shown(`${joined.join("\n")}\n`)).toEqual([
      ...Array.from({ length: 5 }, () => ACCOUNT_SKILL_WITHHELD),
      "after the keys",
    ]);
  });

  test("cleans ANSI sequences, control chars, and long lines", () => {
    expect(shown("a\x07b\x1bc\x9bd\x1b(Be\n")).toEqual(["a b c de"]);
    expect(shown(`${"y".repeat(400)}\n`)).toEqual(["y".repeat(400)]);
    expect(sanitizeStderrLines(STDERR_BYTES)).toEqual(EXPECTED_SHOWN);
  });

  test("preserves benign Codex stderr lines verbatim", () => {
    const lines = [
      'WARNING: proceeding, even though we could not create PATH aliases: CODEX_HOME points to "/x/no-such-codex-home", but that path does not exist',
      'Error: CODEX_HOME points to "/x/no-such-codex-home", but that path does not exist',
      "ERROR codex_app_server: Invalid configuration; using defaults. /x/config.toml:3:62: unexpected key",
      "Your access token could not be refreshed. Please log out and sign in again.",
    ];
    expect(shown(`${lines.join("\n")}\n`)).toEqual(lines);
  });
});

describe("openAccountSkillClient", () => {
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
    ? { data: [{ errors: [], skills: [{ name: "example:task" }] }] }
    : {};
  process.stdout.write(JSON.stringify({ id: msg.id, result }) + "\\n");
}
`,
      );
      const skills = await openAccountSkillClient({
        profile: profileDir,
        codexCli,
        env: { ...process.env, CODEX_SQLITE_HOME: path.join(tempDir, "sq") },
      }).pipe(
        Effect.flatMap((client) => client.skills()),
        Effect.scoped,
        Effect.runPromise,
      );
      expect(skills).toEqual([
        {
          name: "example:task",
          pluginId: undefined,
          path: undefined,
          enabled: undefined,
        },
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
      { name: "example:task", pluginId: null, path: "/managed/SKILL.md" },
    ];
    const appearsAt = Number(process.env["APPEARS_AT"] ?? "0");
    if (appearsAt > 0 && listed >= appearsAt) {
      skills.push({
        name: "example:task",
        pluginId: "example@openai-curated-remote",
        path: "/p/SKILL.md",
      });
    }
    result = { data: [{ errors: [], skills }] };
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
          const client = yield* openAccountSkillClient({
            codexCli,
            env: { ...process.env, APPEARS_AT: String(appearsAt) },
          });
          const polling = yield* Effect.forkChild(client.skills(wanted));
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
        }).pipe(
          Effect.scoped,
          Effect.provide(TestClock.layer()),
          Effect.runPromise,
        );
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
process.stderr.write(Buffer.from(${JSON.stringify(STDERR_BYTES.toString("base64"))}, "base64"));
process.exit(0);
`,
      );
      const { message } = await openAccountSkillClient({ codexCli }).pipe(
        Effect.scoped,
        Effect.flip,
        Effect.runPromise,
      );
      expect(message.split("\n")).toEqual([
        ACCOUNT_SKILL_EXITED,
        ...EXPECTED_SHOWN.map((line) => `app-server stderr: ${line}`),
      ]);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
