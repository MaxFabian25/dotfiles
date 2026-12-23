import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { makeTempDir, removeTempDir } from "@dotfiles/platform/testing";
import { Effect } from "effect";
import {
  HookReconcileError,
  collectOwnedTokens,
  computeWslHome,
  decodeHookTable,
  mergeHookSettings,
  reconcileCodexHookTrust,
  renderAntigravityHooks,
  renderAntigravityHooksDocument,
  renderClaudeHooks,
  renderCodexHooks,
  renderOpencodeHookManifest,
} from "../src/index.ts";
import { writeStandInCodex } from "./stand-in-codex.ts";

describe("Declarative HookReconciler", () => {
  test("renders one HookTable into Claude (fail-closed security vs advisory), Codex, Antigravity, and OpenCode", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const table = yield* decodeHookTable({
          schema: 1,
          hooks: [
            {
              id: "credential-guard",
              event: "PreToolUse",
              group: "security",
              matchers: {
                codex: "^(Bash|apply_patch|mcp__.*)$",
                antigravity: "*",
                opencode: "*",
              },
              command: '"{runtime}" "{bundle}" hook credential-guard',
              timeoutSeconds: 10,
              harnesses: ["claude", "codex", "antigravity", "opencode"],
              ownedTokens: ["credential-guard"],
            },
            {
              id: "bash-advisory",
              event: "PreToolUse",
              group: "advisory",
              matcher: "Bash",
              command: '"{runtime}" "{bundle}" hook bash-advisory',
              timeoutSeconds: 10,
              harnesses: ["claude"],
              platforms: ["linux", "macos"],
              ownedTokens: ["bash-advisory"],
            },
          ],
          retiredTokens: ["rg-write-guard.py"],
        });

        const ctx = {
          home: "/home/tester",
          platform: "linux" as const,
          runtimePath: "/home/tester/.local/lib/agent/runtime/bun",
          bundlePath: "/home/tester/.local/lib/agent/current/agent.js",
        };

        const claude = renderClaudeHooks(table, ctx);
        const preTool = claude.hooks["PreToolUse"] ?? [];
        expect(preTool.length).toBe(2);
        expect(preTool[0]?.hooks[0]?.onFailure).toBe("block");
        expect(preTool[1]?.hooks[0]?.onFailure).toBeUndefined();

        const codex = renderCodexHooks(table, ctx);
        expect(codex.hooks["PreToolUse"]?.[0]?.matcher).toBe(
          "^(Bash|apply_patch|mcp__.*)$",
        );

        const agy = renderAntigravityHooks(table, ctx);
        expect(agy["credential-guard"]?.["PreToolUse"]?.[0]?.matcher).toBe("*");

        const oc = renderOpencodeHookManifest(table, ctx);
        expect(oc.length).toBe(1);
        expect(oc[0]?.group).toBe("security");

        // Windows platform omits linux/macos-only advisory hook and expands {wsl_home}
        expect(computeWslHome("C:/Users/tester")).toBe("/mnt/c/Users/tester");
        const winClaude = renderClaudeHooks(table, {
          ...ctx,
          home: "C:/Users/tester",
          platform: "windows",
        });
        expect((winClaude.hooks["PreToolUse"] ?? []).length).toBe(1);

        // Merging preserves unmanaged user hooks, strips retired hooks, and updates owned hooks in place
        const existing = {
          otherKey: true,
          hooks: {
            PreToolUse: [
              {
                matcher: "Read",
                hooks: [{ type: "command", command: "user-custom-hook" }],
              },
              {
                matcher: "Bash",
                hooks: [
                  {
                    type: "command",
                    command: "python3 ~/.claude/bin/rg-write-guard.py",
                  },
                ],
              },
              {
                hooks: [
                  {
                    type: "command",
                    command: "old credential-guard command",
                  },
                ],
              },
            ],
          },
        };
        const merged = mergeHookSettings({
          current: existing,
          wanted: claude,
          ownedTokens: collectOwnedTokens(table, "claude", ctx),
          retiredTokens: new Set(table.retiredTokens ?? []),
        });
        expect(merged["otherKey"]).toBe(true);
        const mergedJson = JSON.stringify(merged);
        expect(mergedJson).toContain("user-custom-hook");
        expect(mergedJson).not.toContain("rg-write-guard.py");
        expect(mergedJson).not.toContain("old credential-guard command");
        expect(mergedJson).toContain('"onFailure":"block"');
      }),
    ));

  test("mergeHookSettings preserves unrelated user hooks and strips moved/removed managed hooks across all events (B4)", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const table = yield* decodeHookTable({
          schema: 1,
          hooks: [
            {
              id: "lint",
              event: "PreToolUse",
              group: "advisory",
              command: '"{runtime}" "{bundle}" hook lint',
              harnesses: ["claude"],
            },
            {
              id: "guard",
              event: "PreToolUse",
              group: "security",
              command: '"{runtime}" "{bundle}" hook guard',
              harnesses: ["claude"],
            },
          ],
          retiredTokens: ["dropped-hook.py"],
        });
        const ctx = {
          home: "/home/tester",
          platform: "linux" as const,
          runtimePath: "/home/tester/.local/lib/agent/runtime/bun",
          bundlePath: "/home/tester/.local/lib/agent/current/agent.js",
        };
        const wanted = renderClaudeHooks(table, ctx);
        const existing = {
          hooks: {
            PreToolUse: [
              {
                hooks: [{ type: "command", command: "npm run lint -- --fix" }],
              },
              {
                hooks: [{ type: "command", command: "~/bin/safeguard.sh" }],
              },
              {
                hooks: [{ type: "command", command: "~/bin/audit-log.sh" }],
              },
            ],
            // Managed hook `lint` moved from PostToolUse to PreToolUse,
            // `removed-bundle-hook` was dropped from the table without retiredTokens (N2),
            // and `dropped-hook.py` was retired explicitly.
            PostToolUse: [
              {
                hooks: [
                  {
                    type: "command",
                    command:
                      '"/home/tester/.local/lib/agent/runtime/bun" "/home/tester/.local/lib/agent/current/agent.js" hook lint',
                  },
                ],
              },
              {
                hooks: [
                  {
                    type: "command",
                    command:
                      '"/home/tester/.local/lib/agent/runtime/bun" "/home/tester/.local/lib/agent/current/agent.js" hook removed-bundle-hook',
                  },
                ],
              },
              {
                hooks: [
                  {
                    type: "command",
                    command: "python3 ~/.claude/bin/dropped-hook.py",
                  },
                ],
              },
            ],
          },
        };
        const merged = mergeHookSettings({
          current: existing,
          wanted,
          ownedTokens: collectOwnedTokens(table, "claude", ctx),
          retiredTokens: new Set(table.retiredTokens ?? []),
        });
        const hooksRaw = merged["hooks"];
        expect(typeof hooksRaw === "object" && hooksRaw !== null).toBe(true);
        const preToolJson = JSON.stringify(
          typeof hooksRaw === "object" && hooksRaw !== null
            ? Reflect.get(hooksRaw, "PreToolUse")
            : undefined,
        );
        expect(preToolJson).toContain("npm run lint -- --fix");
        expect(preToolJson).toContain("~/bin/safeguard.sh");
        expect(preToolJson).toContain("~/bin/audit-log.sh");
        // PostToolUse had only moved/retired managed hooks, so it must be gone
        expect(
          typeof hooksRaw === "object" && hooksRaw !== null
            ? Reflect.get(hooksRaw, "PostToolUse")
            : undefined,
        ).toBeUndefined();

        // Short (<4 char) and duplicate hook ids fail closed
        const shortTable = yield* decodeHookTable({
          schema: 1,
          hooks: [
            {
              id: "ab",
              event: "PreToolUse",
              group: "advisory",
              command: "echo hi",
              harnesses: ["claude"],
            },
          ],
        });
        expect(() => renderClaudeHooks(shortTable, ctx)).toThrow(
          HookReconcileError,
        );
        const dupTable = yield* decodeHookTable({
          schema: 1,
          hooks: [
            {
              id: "same-id",
              event: "PreToolUse",
              group: "advisory",
              command: "echo a",
              harnesses: ["claude"],
            },
            {
              id: "same-id",
              event: "PostToolUse",
              group: "advisory",
              command: "echo b",
              harnesses: ["claude"],
            },
          ],
        });
        expect(() => renderClaudeHooks(dupTable, ctx)).toThrow(
          HookReconcileError,
        );
      }),
    ));

  test("reconcileCodexHookTrust streams JSON-RPC against an EOF-exiting Codex app-server (B1)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-codex-trust-"));
    try {
      const codexHome = path.join(tmp, ".codex");
      fs.mkdirSync(codexHome, { recursive: true });
      const hooksPath = path.join(codexHome, "hooks.json");
      const stateFile = path.join(tmp, "trusted-state.json");
      const fakeCli = path.join(
        tmp,
        process.platform === "win32" ? "fake-codex.cmd" : "fake-codex",
      );
      const fakeScript = path.join(tmp, "fake-codex.ts");
      const managedCmd = "/home/tester/.local/lib/agent/runtime/bun hook cred";

      // Emulates real codex-cli 0.174 app-server: reads line-by-line and exits
      // immediately as soon as stdin closes (after answering at most one line
      // if stdin was already closed, which broke Bun.spawnSync).
      fs.writeFileSync(
        fakeScript,
        `
import * as fs from "node:fs";
import * as readline from "node:readline";
const stateFile = ${JSON.stringify(stateFile)};
const hooksPath = ${JSON.stringify(hooksPath)};
const managedCmd = ${JSON.stringify(managedCmd)};
let stdinClosed = false;
process.stdin.on("end", () => {
  stdinClosed = true;
});
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");
    if (stdinClosed) process.exit(0);
  } else if (msg.method === "hooks/list") {
    if (stdinClosed) process.exit(0);
    const trusted = fs.existsSync(stateFile);
    process.stdout.write(JSON.stringify({
      id: msg.id,
      result: {
        data: [{
          cwd: msg.params.cwds[0],
          errors: [],
          warnings: [],
          hooks: [{
            key: "user:PreToolUse:0",
            source: "user",
            sourcePath: hooksPath,
            command: managedCmd,
            enabled: true,
            trustStatus: trusted ? "trusted" : "untrusted",
            currentHash: "hash-abc123",
          }],
        }],
      },
    }) + "\\n");
  } else if (msg.method === "config/value/write") {
    if (stdinClosed) process.exit(0);
    fs.writeFileSync(stateFile, JSON.stringify(msg.params), "utf8");
    process.stdout.write(JSON.stringify({ id: msg.id, result: { written: true } }) + "\\n");
  }
});
`,
        "utf8",
      );

      if (process.platform === "win32") {
        fs.writeFileSync(
          fakeCli,
          `@echo off\r\n"${process.execPath}" "${fakeScript}"\r\n`,
          "utf8",
        );
      } else {
        fs.writeFileSync(
          fakeCli,
          `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}"\n`,
          "utf8",
        );
        fs.chmodSync(fakeCli, 0o755);
      }

      const trust = (
        options: Pick<
          Parameters<typeof reconcileCodexHookTrust>[0],
          "managedCommands" | "apply"
        >,
      ) =>
        Effect.runPromise(
          reconcileCodexHookTrust({
            codexHome,
            cwd: tmp,
            codexCli: fakeCli,
            ...options,
          }),
        );

      // Check-only mode reports untrusted without writing
      const checkOnly = await trust({
        managedCommands: [managedCmd],
        apply: false,
      });
      expect(checkOnly.allTrustedAndEnabled).toBe(false);
      expect(fs.existsSync(stateFile)).toBe(false);

      // Apply mode writes hooks.state and verifies trusted on second list
      const applied = await trust({
        managedCommands: [managedCmd],
        apply: true,
      });
      expect(applied.allTrustedAndEnabled).toBe(true);
      expect(applied.approvedKeys).toEqual(["user:PreToolUse:0"]);
      const written: unknown = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      expect(written).toMatchObject({
        keyPath: "hooks.state",
        mergeStrategy: "upsert",
        value: { "user:PreToolUse:0": { trusted_hash: "hash-abc123" } },
      });

      // Missing command mismatch fails closed
      let threw = false;
      try {
        await trust({ managedCommands: ["different-cmd"], apply: false });
      } catch (err) {
        threw = err instanceof HookReconcileError;
      }
      expect(threw).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("reconcileCodexHookTrust approves nothing when Codex reports an error, and says in Codex's words what it is", async () => {
    const tmp = makeTempDir("dotfiles-codex-trust-");
    try {
      const policy = "Your access token could not be refreshed";
      const other = "failed to parse hooks config";
      const failure = async (
        errors: ReadonlyArray<string>,
        warnings: ReadonlyArray<string> = [],
      ) => {
        const { cli, asked } = writeStandInCodex(tmp, {
          "hooks/list": [
            {
              data: [
                {
                  cwd: tmp,
                  hooks: [],
                  warnings,
                  errors: errors.map((message) => ({
                    path: "hooks.json",
                    message,
                  })),
                },
              ],
            },
          ],
        });
        const error = await Effect.runPromise(
          Effect.flip(
            reconcileCodexHookTrust({
              codexHome: tmp,
              cwd: tmp,
              managedCommands: ["guard"],
              apply: true,
              codexCli: cli,
            }),
          ),
        );
        expect(asked().map(({ method }) => method)).toEqual(["hooks/list"]);
        return error.message;
      };
      expect(await failure([policy])).toBe(
        `Codex can't load its workspace's policy: hooks.json: ${policy}`,
      );
      const diagnostics = "hooks/list reported diagnostics: ";
      expect(await failure([other])).toBe(`${diagnostics}hooks.json: ${other}`);
      expect(await failure([policy, other])).toStartWith(diagnostics);
      expect(await failure([policy], [other])).toStartWith(diagnostics);
    } finally {
      removeTempDir(tmp);
    }
  });

  test("renderAntigravityHooksDocument groups by antigravityGroup, flattens lifecycle events, expands {launcher}, and emits retired groups", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const table = yield* decodeHookTable({
          schema: 1,
          hooks: [
            {
              id: "pre-tool-batch",
              event: "PreToolUse",
              group: "security",
              antigravityGroup: "primary-guards",
              matchers: { antigravity: "*" },
              command: "{launcher} pre-tool-use",
              timeoutSeconds: 15,
              harnesses: ["antigravity"],
            },
            {
              id: "post-tool-audit",
              event: "PostToolUse",
              group: "advisory",
              antigravityGroup: "primary-guards",
              matcher: "Bash",
              command: "{launcher} post-tool-use",
              timeoutSeconds: 10,
              harnesses: ["antigravity"],
            },
            {
              id: "session-boot",
              event: "SessionStart",
              group: "advisory",
              antigravityGroup: "primary-guards",
              command: "{launcher} session-start",
              timeoutSeconds: 8,
              harnesses: ["antigravity"],
            },
            {
              id: "turn-stop",
              event: "Stop",
              group: "advisory",
              command: "{launcher} stop",
              harnesses: ["antigravity"],
              platforms: ["linux", "macos"],
            },
            {
              id: "pre-invoke-check",
              event: "PreInvocation",
              group: "advisory",
              antigravityGroup: "primary-guards",
              command: "{launcher} pre-invocation",
              harnesses: ["antigravity"],
            },
          ],
          retiredAntigravityGroups: ["retired-legacy-group", "primary-guards"],
        });

        const doc = renderAntigravityHooksDocument(table, {
          home: "/home/tester",
          platform: "linux",
          launcherCmd: 'sh "/home/tester/.gemini/config/hook-adapter.sh"',
        });

        expect(doc).toEqual({
          "primary-guards": {
            PreToolUse: [
              {
                matcher: "*",
                hooks: [
                  {
                    type: "command",
                    command:
                      'sh "/home/tester/.gemini/config/hook-adapter.sh" pre-tool-use',
                    timeout: 15,
                  },
                ],
              },
            ],
            PostToolUse: [
              {
                matcher: "Bash",
                hooks: [
                  {
                    type: "command",
                    command:
                      'sh "/home/tester/.gemini/config/hook-adapter.sh" post-tool-use',
                    timeout: 10,
                  },
                ],
              },
            ],
            SessionStart: [
              {
                type: "command",
                command:
                  'sh "/home/tester/.gemini/config/hook-adapter.sh" session-start',
                timeout: 8,
              },
            ],
            PreInvocation: [
              {
                type: "command",
                command:
                  'sh "/home/tester/.gemini/config/hook-adapter.sh" pre-invocation',
                timeout: 10,
              },
            ],
          },
          "turn-stop": {
            Stop: [
              {
                type: "command",
                command:
                  'sh "/home/tester/.gemini/config/hook-adapter.sh" stop',
                timeout: 10,
              },
            ],
          },
          "retired-legacy-group": {},
        });

        // Windows platform omits linux/macos-only Stop hook while keeping retired groups
        const winDoc = renderAntigravityHooksDocument(table, {
          home: "C:/Users/O'Brien",
          platform: "windows",
          launcherCmd:
            'cmd /d /c call "C:\\Users\\O\'Brien\\.gemini\\config\\hook-adapter.cmd"',
        });
        expect(winDoc["turn-stop"]).toBeUndefined();
        expect(winDoc["retired-legacy-group"]).toEqual({});
        expect(winDoc["primary-guards"]?.["SessionStart"]).toEqual([
          {
            type: "command",
            command:
              'cmd /d /c call "C:\\Users\\O\'Brien\\.gemini\\config\\hook-adapter.cmd" session-start',
            timeout: 8,
          },
        ]);

        // Per-harness commands.antigravity overrides shared top-level command
        const sharedTable = yield* decodeHookTable({
          schema: 1,
          hooks: [
            {
              id: "shared-bridge",
              event: "PostToolUse",
              group: "advisory",
              antigravityGroup: "bridge-group",
              matchers: { codex: "^apply_patch$", antigravity: "edit_file" },
              command: '"{runtime}" "{bundle}" hook shared-bridge',
              commands: { antigravity: "{launcher} bridge-queue" },
              timeoutSeconds: 20,
              harnesses: ["codex", "antigravity"],
            },
          ],
        });
        const sharedDoc = renderAntigravityHooksDocument(sharedTable, {
          home: "/home/user%1",
          platform: "linux",
          launcherCmd: 'sh "/home/user%1/.gemini/config/hook-adapter.sh"',
        });
        expect(sharedDoc).toEqual({
          "bridge-group": {
            PostToolUse: [
              {
                matcher: "edit_file",
                hooks: [
                  {
                    type: "command",
                    command:
                      'sh "/home/user%1/.gemini/config/hook-adapter.sh" bridge-queue',
                    timeout: 20,
                  },
                ],
              },
            ],
          },
        });
      }),
    ));
});
