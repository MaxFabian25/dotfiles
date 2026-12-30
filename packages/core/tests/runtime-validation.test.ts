import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Result } from "effect";
import { ConfigurationItem } from "../src/configuration.ts";
import { DeviceRoots } from "../src/host-state.ts";
import { resolveCodexCliSource } from "../src/pstack-runtime.ts";
import { validateRuntime } from "../src/runtime-validation.ts";
import { writeStandInCodex } from "./stand-in-codex.ts";

const tempDirs: Array<string> = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempRoots(options?: {
  readonly customCodexHome?: boolean | undefined;
}): {
  readonly home: string;
  readonly roots: DeviceRoots;
} {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-validation-"));
  tempDirs.push(home);
  const binDir = path.join(home, ".local", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const claudeBin = path.join(
    binDir,
    process.platform === "win32" ? "claude.exe" : "claude",
  );
  fs.writeFileSync(claudeBin, "#!/usr/bin/env sh\nexit 0\n");
  fs.chmodSync(claudeBin, 0o755);

  const codexHome =
    options?.customCodexHome === true
      ? path.join(home, "custom-codex-home")
      : path.join(home, ".codex");
  const roots = new DeviceRoots({
    home,
    codexHome,
    claudeHome: path.join(home, ".claude"),
    agentsHome: path.join(home, ".agents"),
    engine: home,
  });
  return { home, roots };
}

function makeModelsConfig(text: string): ReadonlyArray<ConfigurationItem> {
  return [
    ConfigurationItem.FileConfiguration({
      name: "pstack-models",
      destination: "{home}/.config/pstack/models.md",
      data: new TextEncoder().encode(text),
    }),
  ];
}

function emptyCatalog(home: string) {
  const { cli } = writeStandInCodex(path.join(home, "stand-in"), {
    "model/list": [{ data: [], nextCursor: null }],
  });
  return { cli, category: "PATH" as const };
}

describe("validateRuntime", () => {
  test("Codex must resolve the spawn override to the proposed value", async () => {
    const { home, roots } = makeTempRoots();
    const key = "expose_spawn_agent_model_overrides";
    const resolvedAs = (value: boolean) => ({
      config: { model: null, features: { multi_agent_v2: { [key]: value } } },
      origins: {},
    });
    const codex = writeStandInCodex(path.join(home, "stand-in"), {
      "config/read": [resolvedAs(true)],
    });
    const validate = () =>
      Effect.runPromise(
        Effect.result(
          validateRuntime(
            [
              ConfigurationItem.TomlConfiguration({
                name: "pstack-runtime",
                destination: path.join(roots.codexHome, "config.toml"),
                fields: [[["features", "multi_agent_v2", key], true]],
              }),
            ],
            roots,
            {
              proposed: true,
              resolveCodexLauncher: () => ({
                cli: codex.cli,
                category: "PATH",
              }),
            },
          ),
        ),
      );
    expect(Result.isSuccess(await validate())).toBe(true);
    expect(codex.asked()).toMatchObject([
      {
        params: { includeLayers: false },
        args: [
          "app-server",
          "--stdio",
          "-c",
          `features.multi_agent_v2.${key}=true`,
        ],
      },
    ]);

    writeStandInCodex(path.join(home, "stand-in"), {
      "config/read": [resolvedAs(false)],
    });
    const refused = await validate();
    expect(Result.isFailure(refused) && refused.failure.message).toBe(
      "Codex did not resolve the requested spawn override setting",
    );
  });

  test("reports a missing model on a limited catalog with launcher category, config label, and distinct paginated count while excluding paths and raw details", async () => {
    const { home, roots } = makeTempRoots({ customCodexHome: true });
    fs.writeFileSync(path.join(home, ".local", "bin", "codex-standalone"), "");
    const configurations = makeModelsConfig(
      [
        "# Standalone Codex launcher: ~/.local/bin/codex-standalone",
        "## codex",
        "worker: gpt-5.4@high",
        "## claude-code",
        "reviewer: opus@high",
      ].join("\n"),
    );
    const codex = writeStandInCodex(path.join(home, "stand-in"), {
      "model/list": [
        {
          accountEmail: "private-user@example.com",
          plan: "enterprise",
          data: [
            {
              model: "gpt-5.2-mini",
              supportedReasoningEfforts: [{ reasoningEffort: "low" }],
            },
          ],
          nextCursor: "page-2",
        },
        {
          rawToken: "secret-response-token",
          data: [
            {
              model: "gpt-5.2-mini",
              supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
            },
            {
              model: "gpt-5.3-codex",
              supportedReasoningEfforts: [{ reasoningEffort: "high" }],
            },
          ],
          nextCursor: null,
        },
      ],
    });
    const result = await Effect.runPromise(
      Effect.result(
        validateRuntime(configurations, roots, {
          proposed: true,
          resolveCodexLauncher: (cli) => ({
            ...resolveCodexCliSource(cli, {}),
            cli: codex.cli,
          }),
        }),
      ),
    );

    const asked = codex.asked();
    expect(asked.map(({ params }) => params)).toEqual([
      { limit: 100, cursor: null },
      { limit: 100, cursor: "page-2" },
    ]);
    expect(new Set(asked.map(({ pid }) => pid)).size).toBe(1);
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure._tag).toBe("ModelNotOffered");
      const message = result.failure.message;
      expect(message).toContain(
        "Missing Codex model for codex/worker: gpt-5.4@high",
      );
      expect(message).toContain("launcher: standalone launcher");
      expect(message).toContain(
        "config: proposed pstack-models (custom CODEX_HOME)",
      );
      expect(message).toContain("catalog: 2 distinct models");
      expect(message).not.toContain("Unsupported Codex effort");
      expect(message).not.toContain(home);
      expect(message).not.toContain(roots.codexHome);
      expect(message).not.toContain("codex-standalone");
      expect(message).not.toContain("private-user@example.com");
      expect(message).not.toContain("enterprise");
      expect(message).not.toContain("secret-response-token");
      expect(message).not.toContain("gpt-5.2-mini");
      expect(message).not.toContain("gpt-5.3-codex");
    }
  });

  test("asks the launcher that the models file names for its models", async () => {
    const { home, roots } = makeTempRoots();
    const launcher = path.join(home, ".local", "bin", "codex-pool");
    const codex = writeStandInCodex(path.join(home, "stand-in"), {
      "model/list": [
        {
          data: [
            {
              model: "gpt-5.4",
              supportedReasoningEfforts: [{ reasoningEffort: "high" }],
            },
          ],
          nextCursor: null,
        },
      ],
    });
    const asked: Array<string | undefined> = [];
    const validate = () =>
      Effect.runPromise(
        Effect.result(
          validateRuntime(
            makeModelsConfig(
              [
                "# Standalone Codex launcher: ~/.local/bin/codex-pool",
                "## codex",
                "worker: gpt-5.4@high",
                "## claude-code",
                "reviewer: opus@high",
              ].join("\n"),
            ),
            roots,
            {
              proposed: false,
              resolveCodexLauncher: (cli) => {
                asked.push(cli);
                return { cli: codex.cli, category: "standalone launcher" };
              },
            },
          ),
        ),
      );
    // A new machine has no launcher yet, so Codex itself is asked.
    expect(Result.isSuccess(await validate())).toBe(true);
    fs.writeFileSync(launcher, "");
    expect(Result.isSuccess(await validate())).toBe(true);
    expect(asked).toEqual([undefined, launcher]);
  });

  test("refuses a launcher line that is repeated or points outside ~/.local/bin", async () => {
    for (const lines of [
      [
        "# Standalone Codex launcher: ~/.local/bin/one",
        "# Standalone Codex launcher: ~/.local/bin/two",
      ],
      ["# Standalone Codex launcher: /usr/bin/codex"],
      ["# Standalone Codex launcher: not here: ~/.local/bin/one"],
      ["# Standalone Codex launcher:"],
    ]) {
      const { roots } = makeTempRoots();
      const result = await Effect.runPromise(
        Effect.result(
          validateRuntime(makeModelsConfig(lines.join("\n")), roots, {
            proposed: false,
            resolveCodexLauncher: () => {
              throw new Error("no launcher may be started");
            },
          }),
        ),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure.message).toBe(
          "Expected one standalone Codex launcher under ~/.local/bin",
        );
      }
    }
  });

  test("a Codex that doesn't start, or ends before it answers, is a fault of the setup", async () => {
    const { home, roots } = makeTempRoots();
    const windows = process.platform === "win32";
    const ends = path.join(home, windows ? "ends.cmd" : "ends");
    fs.writeFileSync(
      ends,
      windows ? "@exit /b 1\r\n" : "#!/usr/bin/env sh\nexit 1\n",
    );
    fs.chmodSync(ends, 0o755);
    for (const [cli, reason] of [
      [path.join(home, "no-codex-here"), "Codex did not start"],
      [ends, "Codex ended"],
    ] as const) {
      const { _tag, message } = await Effect.runPromise(
        Effect.flip(
          validateRuntime(
            makeModelsConfig(
              "## codex\nworker: gpt-5.4@high\n## claude-code\nreviewer: opus@high\n",
            ),
            roots,
            {
              proposed: true,
              resolveCodexLauncher: () => ({ cli, category: "PATH" }),
            },
          ),
        ),
      );
      expect(_tag).toBe("RuntimeValidationError");
      expect(message).toContain(reason);
    }
  });

  test("what the account lacks never hides a fault of the setup, and names each model once", async () => {
    const lines = [
      "## codex",
      "worker: gpt-5.4@high",
      "reviewer: gpt-5.4@high, gpt-5.5@high",
      "## claude-code",
      "reviewer: opus@high",
      "second: codex:gpt-5.4@high",
    ];
    const spawnOverride = "expose_spawn_agent_model_overrides";
    const run = async (
      text: ReadonlyArray<string>,
      answers: Readonly<Record<string, ReadonlyArray<unknown>>>,
    ) => {
      const { home, roots } = makeTempRoots();
      const codex = writeStandInCodex(path.join(home, "stand-in"), answers);
      return Effect.runPromise(
        validateRuntime(
          [
            ...makeModelsConfig(text.join("\n")),
            ConfigurationItem.TomlConfiguration({
              name: "pstack-runtime",
              destination: path.join(roots.codexHome, "config.toml"),
              fields: [[["features", "multi_agent_v2", spawnOverride], true]],
            }),
          ],
          roots,
          {
            proposed: true,
            resolveCodexLauncher: () => ({ cli: codex.cli, category: "PATH" }),
          },
        ).pipe(
          Effect.flip,
          Effect.map(({ _tag, message }) => [_tag, message]),
        ),
      );
    };
    const none = [{ data: [], nextCursor: null }];
    const resolved = (value: boolean) => [
      { config: { features: { multi_agent_v2: { [spawnOverride]: value } } } },
    ];
    expect(
      await run(lines, { "model/list": none, "config/read": resolved(true) }),
    ).toEqual([
      "ModelNotOffered",
      "Missing Codex model for codex/worker and 2 more: gpt-5.4@high; Missing Codex model for codex/reviewer: gpt-5.5@high (launcher: PATH, config: proposed pstack-models (default CODEX_HOME), catalog: 0 distinct models)",
    ]);
    const refused = await run(lines, { "config/read": resolved(true) });
    expect(refused[0]).toBe("ModelNotOffered");
    expect(refused[1]).toContain("Codex refused model/list");
    expect(refused[1]).toContain("(launcher: PATH, config: proposed");
    expect(
      await run(lines, { "model/list": none, "config/read": resolved(false) }),
    ).toEqual([
      "RuntimeValidationError",
      "Codex did not resolve the requested spawn override setting",
    ]);
    expect(
      await run([...lines, "judge: no-such-alias@high"], {
        "model/list": none,
        "config/read": resolved(true),
      }),
    ).toEqual([
      "RuntimeValidationError",
      "Unconfirmed Claude alias for claude-code/judge: no-such-alias",
    ]);

    const layers = "failed to read configuration layers: ";
    const expired =
      "Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.";
    const unloaded = `Codex refused config/read because it can't load its workspace's policy (code -32603): ${layers}${expired}`;
    const policy = [{ refusal: layers + expired }];
    const offered = ["gpt-5.4", "gpt-5.5"].map((model) => ({
      model,
      supportedReasoningEfforts: [{ reasoningEffort: "high" }],
    }));
    expect(
      await run(lines, {
        "model/list": [{ data: offered, nextCursor: null }],
        "config/read": policy,
      }),
    ).toEqual(["ModelNotOffered", unloaded]);
    const both = await run(lines, {
      "model/list": none,
      "config/read": policy,
    });
    expect(both[0]).toBe("ModelNotOffered");
    expect(both[1]).toStartWith("Missing Codex model for codex/worker");
    expect(both[1]).toEndWith(`; ${unloaded}`);
    const broken = await run(lines, {
      "model/list": none,
      "config/read": [
        { refusal: `${layers}/h/config.toml:1:9: invalid type: integer` },
      ],
    });
    expect(broken[0]).toBe("RuntimeValidationError");
    expect(broken[1]).toContain("Codex refused config/read (code -32603)");
  });

  test("distinguishes an unsupported effort from a missing model", async () => {
    const { home, roots } = makeTempRoots();
    const configurations = makeModelsConfig(
      [
        "## codex",
        "worker: gpt-5.4@xhigh",
        "## claude-code",
        "reviewer: opus@high",
      ].join("\n"),
    );
    const codex = writeStandInCodex(path.join(home, "ChatGPT.app"), {
      "model/list": [
        {
          accountId: "acct_12345",
          data: [
            {
              model: "gpt-5.4",
              supportedReasoningEfforts: [
                { reasoningEffort: "low" },
                { reasoningEffort: "medium" },
                { reasoningEffort: "high" },
              ],
            },
            {
              model: "gpt-5.3-codex",
              supportedReasoningEfforts: [{ reasoningEffort: "high" }],
            },
          ],
          nextCursor: null,
        },
      ],
    });
    const result = await Effect.runPromise(
      Effect.result(
        validateRuntime(configurations, roots, {
          proposed: false,
          resolveCodexLauncher: () => ({
            cli: codex.cli,
            category: "desktop app",
          }),
        }),
      ),
    );

    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure._tag).toBe("ModelNotOffered");
      const message = result.failure.message;
      expect(message).toContain(
        "Unsupported Codex effort for codex/worker: gpt-5.4@xhigh",
      );
      expect(message).toContain("launcher: desktop app");
      expect(message).toContain(
        "config: current pstack-models (default CODEX_HOME)",
      );
      expect(message).toContain("catalog: 2 distinct models");
      expect(message).not.toContain("Missing Codex model");
      expect(message).not.toContain(home);
      expect(message).not.toContain("ChatGPT.app");
      expect(message).not.toContain("acct_12345");
      expect(message).not.toContain("gpt-5.3-codex");
    }
  });

  test("accepts a model first listed on page two after pagination", async () => {
    const { home, roots } = makeTempRoots();
    const configurations = makeModelsConfig(
      [
        "## codex",
        "worker: gpt-5.4@xhigh",
        "## claude-code",
        "reviewer: opus@high",
      ].join("\n"),
    );
    const codex = writeStandInCodex(path.join(home, "stand-in"), {
      "model/list": [
        {
          data: [
            {
              model: "gpt-5.2-mini",
              supportedReasoningEfforts: [{ reasoningEffort: "low" }],
            },
          ],
          nextCursor: "page-2",
        },
        {
          data: [
            {
              model: "gpt-5.4",
              supportedReasoningEfforts: [
                { reasoningEffort: "high" },
                { reasoningEffort: "xhigh" },
              ],
            },
          ],
          nextCursor: null,
        },
      ],
    });
    const result = await Effect.runPromise(
      Effect.result(
        validateRuntime(configurations, roots, {
          proposed: true,
          resolveCodexLauncher: () => ({ cli: codex.cli, category: "PATH" }),
        }),
      ),
    );

    expect(codex.asked()).toHaveLength(2);
    expect(Result.isSuccess(result)).toBe(true);
  });

  test("accepts supported Antigravity models and efforts across every pstack section", async () => {
    const { home, roots } = makeTempRoots();
    const configurations = makeModelsConfig(
      [
        "## antigravity",
        "runtime seats: gemini-4-neon@high, gemini-4-neon@xhigh, gemini-helium@high, gemini-helium@xhigh, gemini-pro-orchestrator-neon@high",
        "## claude-code",
        "prefixed seats: antigravity:gemini-4-neon@high, antigravity:gemini-4-neon@xhigh",
        "## codex",
        "prefixed seats: antigravity:gemini-4-neon@high, antigravity:gemini-4-neon@xhigh",
        "## opencode",
        "prefixed seats: antigravity:gemini-4-neon@high, antigravity:gemini-4-neon@xhigh",
      ].join("\n"),
    );
    const result = await Effect.runPromise(
      Effect.result(
        validateRuntime(configurations, roots, {
          proposed: false,
          resolveCodexLauncher: () => emptyCatalog(home),
        }),
      ),
    );

    expect(Result.isSuccess(result)).toBe(true);
  });

  test("rejects an unavailable Antigravity model or effort with a blocking validation error", async () => {
    for (const invalid of ["gemini-helim@high", "gemini-helium@max"] as const) {
      const { home, roots } = makeTempRoots();
      const configurations = makeModelsConfig(
        [
          "## antigravity",
          `runtime seat: ${invalid}`,
          "## claude-code",
          "prefixed seat: antigravity:gemini-4-neon@high",
          "## codex",
          "prefixed seat: antigravity:gemini-4-neon@high",
        ].join("\n"),
      );
      const result = await Effect.runPromise(
        Effect.result(
          validateRuntime(configurations, roots, {
            proposed: false,
            resolveCodexLauncher: () => emptyCatalog(home),
          }),
        ),
      );

      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure._tag).toBe("RuntimeValidationError");
        expect(result.failure.message).toContain(
          "Unavailable Antigravity model or effort",
        );
        expect(result.failure.message).toContain(invalid);
      }
    }
  });

  test("resolveCodexCliSource categorizes explicit, override, and local bin launchers", () => {
    const { home } = makeTempRoots();
    const overrideBin = path.join(home, "custom-codex");
    fs.writeFileSync(overrideBin, "#!/usr/bin/env sh\nexit 0\n");
    fs.chmodSync(overrideBin, 0o755);

    expect(resolveCodexCliSource("/any/launcher", {}, "linux").category).toBe(
      "standalone launcher",
    );
    expect(
      resolveCodexCliSource(undefined, { CODEX_CLI: overrideBin }, "linux")
        .category,
    ).toBe("CODEX_CLI override");

    const localBin = path.join(home, ".local", "bin", "codex");
    fs.writeFileSync(localBin, "#!/usr/bin/env sh\nexit 0\n");
    fs.chmodSync(localBin, 0o755);
    expect(
      resolveCodexCliSource(undefined, { HOME: home, PATH: "" }, "linux")
        .category,
    ).toBe("local bin");
  });
});
