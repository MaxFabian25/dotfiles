import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Result } from "effect";
import { ConfigurationItem } from "../src/configuration.ts";
import { DeviceRoots } from "../src/host-state.ts";
import { resolveCodexCliSource } from "../src/pstack-runtime.ts";
import { validateRuntime } from "../src/runtime-validation.ts";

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

describe("validateRuntime", () => {
  test("reports a missing model on a limited catalog with launcher category, config label, and distinct paginated count while excluding paths and raw details", async () => {
    const { home, roots } = makeTempRoots({ customCodexHome: true });
    const configurations = makeModelsConfig(
      [
        "# WSL standalone Codex launcher: ~/.local/bin/codex-standalone",
        "## codex",
        "worker: gpt-5.4@high",
        "## claude-code",
        "reviewer: opus@high",
      ].join("\n"),
    );
    const seenCursors: Array<unknown> = [];
    const result = await Effect.runPromise(
      Effect.result(
        validateRuntime(configurations, roots, {
          proposed: true,
          rpc: async (options) => {
            const cursor = options.requests[0]?.params["cursor"] ?? null;
            seenCursors.push(cursor);
            if (cursor === null) {
              return [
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
              ];
            }
            return [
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
            ];
          },
        }),
      ),
    );

    expect(seenCursors).toEqual([null, "page-2"]);
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure._tag).toBe("RuntimeValidationError");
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

  test("asks the launcher that the models file names, under either heading, for its models", async () => {
    for (const heading of [
      "# Standalone Codex launcher:",
      "# WSL standalone Codex launcher:",
    ]) {
      const { home, roots } = makeTempRoots();
      const launcher = path.join(home, ".local", "bin", "codex-pool");
      const asked: Array<string | undefined> = [];
      const result = await Effect.runPromise(
        Effect.result(
          validateRuntime(
            makeModelsConfig(
              [
                `${heading} ~/.local/bin/codex-pool`,
                "## codex",
                "worker: gpt-5.4@high",
                "## claude-code",
                "reviewer: opus@high",
              ].join("\n"),
            ),
            roots,
            {
              proposed: false,
              rpc: async (options) => {
                asked.push(options.codexCli);
                return [
                  {
                    data:
                      options.codexCli === launcher
                        ? [
                            {
                              model: "gpt-5.4",
                              supportedReasoningEfforts: [
                                { reasoningEffort: "high" },
                              ],
                            },
                          ]
                        : [],
                    nextCursor: null,
                  },
                ];
              },
            },
          ),
        ),
      );
      expect(asked).toEqual([launcher]);
      expect(Result.isSuccess(result)).toBe(true);
    }
  });

  test("refuses a launcher line that is repeated or points outside ~/.local/bin", async () => {
    for (const lines of [
      [
        "# Standalone Codex launcher: ~/.local/bin/one",
        "# WSL standalone Codex launcher: ~/.local/bin/two",
      ],
      ["# Standalone Codex launcher: /usr/bin/codex"],
    ]) {
      const { roots } = makeTempRoots();
      const result = await Effect.runPromise(
        Effect.result(
          validateRuntime(makeModelsConfig(lines.join("\n")), roots, {
            proposed: false,
            rpc: async () => [{ data: [], nextCursor: null }],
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

  test("distinguishes an unsupported effort from a missing model and stays blocking", async () => {
    const { home, roots } = makeTempRoots();
    const configurations = makeModelsConfig(
      [
        "## codex",
        "worker: gpt-5.4@xhigh",
        "## claude-code",
        "reviewer: opus@high",
      ].join("\n"),
    );
    const result = await Effect.runPromise(
      Effect.result(
        validateRuntime(configurations, roots, {
          proposed: false,
          resolveCodexLauncher: () => ({
            cli: path.join(home, "ChatGPT.app", "codex"),
            category: "desktop app",
          }),
          rpc: async () => [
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
        }),
      ),
    );

    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure._tag).toBe("RuntimeValidationError");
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
    const { roots } = makeTempRoots();
    const configurations = makeModelsConfig(
      [
        "## codex",
        "worker: gpt-5.4@xhigh",
        "## claude-code",
        "reviewer: opus@high",
      ].join("\n"),
    );
    const seenCursors: Array<unknown> = [];
    const result = await Effect.runPromise(
      Effect.result(
        validateRuntime(configurations, roots, {
          proposed: true,
          rpc: async (options) => {
            const cursor = options.requests[0]?.params["cursor"] ?? null;
            seenCursors.push(cursor);
            if (cursor === null) {
              return [
                {
                  data: [
                    {
                      model: "gpt-5.2-mini",
                      supportedReasoningEfforts: [{ reasoningEffort: "low" }],
                    },
                  ],
                  nextCursor: "page-2",
                },
              ];
            }
            return [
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
            ];
          },
        }),
      ),
    );

    expect(seenCursors).toEqual([null, "page-2"]);
    expect(Result.isSuccess(result)).toBe(true);
  });

  test("accepts supported Antigravity models and efforts across every pstack section", async () => {
    const { roots } = makeTempRoots();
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
          rpc: async () => [{ data: [], nextCursor: null }],
        }),
      ),
    );

    expect(Result.isSuccess(result)).toBe(true);
  });

  test("rejects an unavailable Antigravity model or effort with a blocking validation error", async () => {
    for (const invalid of ["gemini-helim@high", "gemini-helium@max"] as const) {
      const { roots } = makeTempRoots();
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
            rpc: async () => [{ data: [], nextCursor: null }],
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
