import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import {
  HookReconcileError,
  collectOwnedTokens,
  computeWslHome,
  decodeHookTable,
  mergeHookSettings,
  reconcileCodexHookTrust,
  renderAntigravityHooks,
  renderClaudeHooks,
  renderCodexHooks,
  renderOpencodeHookManifest,
} from "../src/index.ts";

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

  test("reconcileCodexHookTrust automates Codex app-server hooks/list -> hooks.state approval", () => {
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

      fs.writeFileSync(
        fakeScript,
        `
import * as fs from "node:fs";
const stateFile = ${JSON.stringify(stateFile)};
const hooksPath = ${JSON.stringify(hooksPath)};
const managedCmd = ${JSON.stringify(managedCmd)};
const input = await Bun.stdin.text();
for (const line of input.split(/\\r?\\n/)) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: { ok: true } }));
  } else if (msg.method === "hooks/list") {
    const trusted = fs.existsSync(stateFile);
    console.log(JSON.stringify({
      id: msg.id,
      result: {
        data: [{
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
    }));
  } else if (msg.method === "config/value/write") {
    fs.writeFileSync(stateFile, JSON.stringify(msg.params), "utf8");
    console.log(JSON.stringify({ id: msg.id, result: { written: true } }));
  }
}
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

      // Check-only mode reports untrusted without writing
      const checkOnly = reconcileCodexHookTrust({
        codexHome,
        cwd: tmp,
        managedCommands: [managedCmd],
        apply: false,
        codexCli: fakeCli,
      });
      expect(checkOnly.allTrustedAndEnabled).toBe(false);
      expect(fs.existsSync(stateFile)).toBe(false);

      // Apply mode writes hooks.state and verifies trusted on second list
      const applied = reconcileCodexHookTrust({
        codexHome,
        cwd: tmp,
        managedCommands: [managedCmd],
        apply: true,
        codexCli: fakeCli,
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
      expect(() =>
        reconcileCodexHookTrust({
          codexHome,
          cwd: tmp,
          managedCommands: ["different-cmd"],
          apply: false,
          codexCli: fakeCli,
        }),
      ).toThrow(HookReconcileError);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
