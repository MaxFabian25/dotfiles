import * as path from "node:path";
import { Schema } from "effect";
import { isPlainRecord, toPosixPath } from "./host-state.ts";
import type { Platform } from "./host-state.ts";
import { runCodexAppServerRpc } from "./pstack-runtime.ts";

export class HookReconcileError extends Schema.TaggedError<
  HookReconcileError,
  { readonly brand: unique symbol }
>()("HookReconcileError", {
  message: Schema.String,
}) {}

export const HookHarnessSchema = Schema.Literals([
  "claude",
  "codex",
  "antigravity",
  "opencode",
]);
export type HookHarness = typeof HookHarnessSchema.Type;

export const HookGroupKindSchema = Schema.Literals(["security", "advisory"]);
export type HookGroupKind = typeof HookGroupKindSchema.Type;

export const HookEventSchema = Schema.Literals([
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "SessionStart",
  "Stop",
  "UserPromptSubmit",
  "PreInvocation",
]);
export type HookEvent = typeof HookEventSchema.Type;

const HarnessStringMapSchema = Schema.Struct({
  claude: Schema.optional(Schema.String),
  codex: Schema.optional(Schema.String),
  antigravity: Schema.optional(Schema.String),
  opencode: Schema.optional(Schema.String),
});

const HarnessNonEmptyMapSchema = Schema.Struct({
  claude: Schema.optional(Schema.NonEmptyString),
  codex: Schema.optional(Schema.NonEmptyString),
  antigravity: Schema.optional(Schema.NonEmptyString),
  opencode: Schema.optional(Schema.NonEmptyString),
});

export const HookSpecSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  event: HookEventSchema,
  group: HookGroupKindSchema,
  matcher: Schema.optional(Schema.String),
  matchers: Schema.optional(HarnessStringMapSchema),
  command: Schema.NonEmptyString,
  commands: Schema.optional(HarnessNonEmptyMapSchema),
  timeoutSeconds: Schema.optional(Schema.Finite),
  statusMessage: Schema.optional(Schema.String),
  harnesses: Schema.Array(HookHarnessSchema),
  platforms: Schema.optional(
    Schema.Array(Schema.Literals(["linux", "macos", "windows"])),
  ),
  ownedTokens: Schema.optional(Schema.Array(Schema.NonEmptyString)),
});
export type HookSpec = typeof HookSpecSchema.Type;

export const HookTableSchema = Schema.Struct({
  schema: Schema.Literal(1),
  hooks: Schema.Array(HookSpecSchema),
  retiredTokens: Schema.optional(Schema.Array(Schema.NonEmptyString)),
});
export type HookTable = typeof HookTableSchema.Type;

export const decodeHookTable = Schema.decodeUnknownEffect(HookTableSchema, {
  onExcessProperty: "error",
});

export interface HookRenderContext {
  readonly home: string;
  readonly platform: Platform;
  readonly runtimePath?: string | undefined;
  readonly bundlePath?: string | undefined;
  readonly adapterPath?: string | undefined;
}

export interface RenderedCommandHook {
  readonly type: "command";
  readonly command: string;
  readonly timeout: number;
  readonly statusMessage?: string | undefined;
  readonly onFailure?: "block" | undefined;
}

export interface RenderedHookGroup {
  readonly matcher?: string | undefined;
  readonly hooks: ReadonlyArray<RenderedCommandHook>;
}

export type RenderedHooksDocument = {
  readonly hooks: Readonly<Record<string, ReadonlyArray<RenderedHookGroup>>>;
};

export type RenderedAntigravityHooks = Readonly<
  Record<string, Readonly<Record<string, ReadonlyArray<RenderedHookGroup>>>>
>;

export interface RenderedOpencodeHookEntry {
  readonly id: string;
  readonly event: HookEvent;
  readonly group: HookGroupKind;
  readonly matcher: string;
  readonly command: string;
}

const SHELL_SENSITIVE_RE = /["'%!$`\r\n\0]/u;
const WINDOWS_DRIVE_RE = /^([A-Za-z]):\/(.*)$/u;

export function computeWslHome(home: string): string {
  const posix = toPosixPath(home);
  const match = WINDOWS_DRIVE_RE.exec(posix);
  if (match === null || match[1] === undefined) {
    return posix;
  }
  const rest = match[2] ?? "";
  return `/mnt/${match[1].toLowerCase()}/${rest}`;
}

export function expandHookTemplate(
  template: string,
  ctx: HookRenderContext,
): string {
  const homePosix = toPosixPath(ctx.home);
  if (SHELL_SENSITIVE_RE.test(homePosix)) {
    throw new HookReconcileError({
      message: "Hook home contains shell-sensitive characters",
    });
  }
  const wslHome = computeWslHome(homePosix);
  let out = template
    .replaceAll("{home}", homePosix)
    .replaceAll("{wsl_home}", wslHome);
  if (ctx.runtimePath !== undefined) {
    out = out.replaceAll("{runtime}", toPosixPath(ctx.runtimePath));
  }
  if (ctx.bundlePath !== undefined) {
    out = out.replaceAll("{bundle}", toPosixPath(ctx.bundlePath));
  }
  if (ctx.adapterPath !== undefined) {
    out = out.replaceAll("{adapter}", toPosixPath(ctx.adapterPath));
  }
  return out;
}

function selectHooksFor(
  table: HookTable,
  harness: HookHarness,
  platform: Platform,
): ReadonlyArray<HookSpec> {
  return table.hooks.filter(
    (hook) =>
      hook.harnesses.includes(harness) &&
      (hook.platforms === undefined || hook.platforms.includes(platform)),
  );
}

function resolveHookCommand(
  hook: HookSpec,
  harness: HookHarness,
  ctx: HookRenderContext,
): string {
  const raw = hook.commands?.[harness] ?? hook.command;
  return expandHookTemplate(raw, ctx);
}

function resolveHookMatcher(
  hook: HookSpec,
  harness: HookHarness,
): string | undefined {
  return hook.matchers?.[harness] ?? hook.matcher;
}

export function renderClaudeHooks(
  table: HookTable,
  ctx: HookRenderContext,
): RenderedHooksDocument {
  const events: Record<string, Array<RenderedHookGroup>> = {};
  for (const hook of selectHooksFor(table, "claude", ctx.platform)) {
    const command = resolveHookCommand(hook, "claude", ctx);
    const matcher = resolveHookMatcher(hook, "claude");
    const entry: RenderedCommandHook = {
      type: "command",
      command,
      timeout: hook.timeoutSeconds ?? 10,
      ...(hook.statusMessage !== undefined
        ? { statusMessage: hook.statusMessage }
        : {}),
      ...(hook.group === "security" ? { onFailure: "block" as const } : {}),
    };
    const group: RenderedHookGroup =
      matcher !== undefined ? { matcher, hooks: [entry] } : { hooks: [entry] };
    const list = events[hook.event] ?? [];
    list.push(group);
    events[hook.event] = list;
  }
  return { hooks: events };
}

export function renderCodexHooks(
  table: HookTable,
  ctx: HookRenderContext,
): RenderedHooksDocument {
  const events: Record<string, Array<RenderedHookGroup>> = {};
  for (const hook of selectHooksFor(table, "codex", ctx.platform)) {
    const command = resolveHookCommand(hook, "codex", ctx);
    const matcher = resolveHookMatcher(hook, "codex");
    const entry: RenderedCommandHook = {
      type: "command",
      command,
      timeout: hook.timeoutSeconds ?? 10,
    };
    const group: RenderedHookGroup =
      matcher !== undefined ? { matcher, hooks: [entry] } : { hooks: [entry] };
    const list = events[hook.event] ?? [];
    list.push(group);
    events[hook.event] = list;
  }
  return { hooks: events };
}

export function renderAntigravityHooks(
  table: HookTable,
  ctx: HookRenderContext,
): RenderedAntigravityHooks {
  const out: Record<string, Record<string, Array<RenderedHookGroup>>> = {};
  for (const hook of selectHooksFor(table, "antigravity", ctx.platform)) {
    const command = resolveHookCommand(hook, "antigravity", ctx);
    const matcher = resolveHookMatcher(hook, "antigravity");
    const entry: RenderedCommandHook = {
      type: "command",
      command,
      timeout: hook.timeoutSeconds ?? 10,
    };
    const group: RenderedHookGroup =
      matcher !== undefined ? { matcher, hooks: [entry] } : { hooks: [entry] };
    const byEvent = out[hook.id] ?? {};
    const list = byEvent[hook.event] ?? [];
    list.push(group);
    byEvent[hook.event] = list;
    out[hook.id] = byEvent;
  }
  return out;
}

export function renderOpencodeHookManifest(
  table: HookTable,
  ctx: HookRenderContext,
): ReadonlyArray<RenderedOpencodeHookEntry> {
  return selectHooksFor(table, "opencode", ctx.platform).map((hook) => ({
    id: hook.id,
    event: hook.event,
    group: hook.group,
    matcher: resolveHookMatcher(hook, "opencode") ?? "*",
    command: resolveHookCommand(hook, "opencode", ctx),
  }));
}

export function isValidHooksDocument(document: unknown): boolean {
  if (!isPlainRecord(document)) {
    return false;
  }
  const hooks = document["hooks"];
  if (hooks === undefined) {
    return true;
  }
  if (!isPlainRecord(hooks)) {
    return false;
  }
  for (const groups of Object.values(hooks)) {
    if (!Array.isArray(groups)) {
      return false;
    }
    for (const group of groups) {
      if (!isPlainRecord(group) || !Array.isArray(group["hooks"])) {
        return false;
      }
      for (const hook of group["hooks"]) {
        if (
          !isPlainRecord(hook) ||
          (hook["command"] !== undefined && typeof hook["command"] !== "string")
        ) {
          return false;
        }
      }
    }
  }
  return true;
}

function commandMatchesAnyToken(
  command: string,
  tokens: ReadonlySet<string>,
): boolean {
  for (const token of tokens) {
    if (token.length > 0 && command.includes(token)) {
      return true;
    }
  }
  return false;
}

/**
 * Merge rendered managed hook groups into an existing Claude/Codex settings
 * JSON object without clobbering unmanaged user hook groups.
 * Strips retired hooks and replaces older versions of owned hooks in place.
 */
export function mergeHookSettings(options: {
  readonly current: Record<string, unknown>;
  readonly wanted: RenderedHooksDocument;
  readonly ownedTokens: ReadonlySet<string>;
  readonly retiredTokens?: ReadonlySet<string> | undefined;
}): Record<string, unknown> {
  const {
    current,
    wanted,
    ownedTokens,
    retiredTokens = new Set<string>(),
  } = options;
  if (!isValidHooksDocument(current)) {
    throw new HookReconcileError({
      message: "Existing hook settings document has invalid hooks shape",
    });
  }
  const clonedRaw: unknown = JSON.parse(JSON.stringify(current));
  const result: Record<string, unknown> = isPlainRecord(clonedRaw)
    ? clonedRaw
    : {};
  const existingHooks = isPlainRecord(result["hooks"]) ? result["hooks"] : {};
  const nextEvents: Record<string, Array<Record<string, unknown>>> = {};

  // Step 1: Copy all existing events while stripping retired hooks.
  for (const [event, rawGroups] of Object.entries(existingHooks)) {
    if (!Array.isArray(rawGroups)) {
      continue;
    }
    const keptGroups: Array<Record<string, unknown>> = [];
    for (const rawGroup of rawGroups) {
      if (!isPlainRecord(rawGroup) || !Array.isArray(rawGroup["hooks"])) {
        continue;
      }
      const filteredHooks = rawGroup["hooks"].filter((hook) => {
        if (!isPlainRecord(hook)) {
          return true;
        }
        const cmd = typeof hook["command"] === "string" ? hook["command"] : "";
        return !commandMatchesAnyToken(cmd, retiredTokens);
      });
      if (filteredHooks.length > 0) {
        keptGroups.push({ ...rawGroup, hooks: filteredHooks });
      }
    }
    if (keptGroups.length > 0) {
      nextEvents[event] = keptGroups;
    }
  }

  // Step 2: Reconcile each wanted event's managed groups.
  for (const [event, wantedGroups] of Object.entries(wanted.hooks)) {
    const wantedJson = wantedGroups.map((g) => JSON.stringify(g));
    const currentGroups = nextEvents[event] ?? [];
    const kept: Array<Record<string, unknown>> = [];
    const keptJson = new Set<string>();

    for (const group of currentGroups) {
      const groupJson = JSON.stringify(group);
      if (wantedJson.includes(groupJson)) {
        if (!keptJson.has(groupJson)) {
          kept.push(group);
          keptJson.add(groupJson);
        }
        continue;
      }
      const rawHooks = Array.isArray(group["hooks"]) ? group["hooks"] : [];
      const preserved = rawHooks.filter((hook) => {
        if (!isPlainRecord(hook)) {
          return true;
        }
        const cmd = typeof hook["command"] === "string" ? hook["command"] : "";
        return !commandMatchesAnyToken(cmd, ownedTokens);
      });
      if (preserved.length === rawHooks.length) {
        kept.push(group);
        keptJson.add(groupJson);
      } else if (preserved.length > 0) {
        const nextGroup = { ...group, hooks: preserved };
        kept.push(nextGroup);
        keptJson.add(JSON.stringify(nextGroup));
      }
    }

    for (let i = 0; i < wantedGroups.length; i += 1) {
      const wJson = wantedJson[i];
      const wGroup = wantedGroups[i];
      if (wJson !== undefined && wGroup !== undefined && !keptJson.has(wJson)) {
        const parsedRaw: unknown = JSON.parse(wJson);
        if (isPlainRecord(parsedRaw)) {
          kept.push(parsedRaw);
          keptJson.add(wJson);
        }
      }
    }
    nextEvents[event] = kept;
  }

  result["hooks"] = nextEvents;
  return result;
}

export function collectOwnedTokens(
  table: HookTable,
  harness: HookHarness,
  ctx: HookRenderContext,
): Set<string> {
  const tokens = new Set<string>();
  for (const hook of selectHooksFor(table, harness, ctx.platform)) {
    tokens.add(resolveHookCommand(hook, harness, ctx));
    tokens.add(hook.id);
    for (const tok of hook.ownedTokens ?? []) {
      tokens.add(tok);
    }
  }
  return tokens;
}

export interface CodexHookTrustEntry {
  readonly key: string;
  readonly command: string;
  readonly enabled: boolean;
  readonly trustStatus: string;
  readonly currentHash: string | null;
}

export interface CodexHookTrustReport {
  readonly hooks: ReadonlyArray<CodexHookTrustEntry>;
  readonly approvedKeys: ReadonlyArray<string>;
  readonly allTrustedAndEnabled: boolean;
}

function parseCodexHooksListResponse(
  response: unknown,
  hooksPath: string,
  managedCommands: ReadonlySet<string>,
): ReadonlyArray<CodexHookTrustEntry> {
  if (!isPlainRecord(response) || !Array.isArray(response["data"])) {
    throw new HookReconcileError({
      message: `Unexpected hooks/list response: ${JSON.stringify(response)}`,
    });
  }
  const data: ReadonlyArray<unknown> = response["data"];
  const first: unknown = data[0];
  if (data.length !== 1 || !isPlainRecord(first)) {
    throw new HookReconcileError({
      message: `hooks/list reported unexpected entry count (${String(data.length)})`,
    });
  }
  const errors = Array.isArray(first["errors"]) ? first["errors"] : [];
  const warnings = Array.isArray(first["warnings"]) ? first["warnings"] : [];
  if (errors.length > 0 || warnings.length > 0) {
    throw new HookReconcileError({
      message: `hooks/list reported diagnostics: ${JSON.stringify({ errors, warnings })}`,
    });
  }
  const rawHooks = Array.isArray(first["hooks"]) ? first["hooks"] : [];
  const resolvedHooksPath = path.resolve(hooksPath);
  const found: Array<CodexHookTrustEntry> = [];
  for (const item of rawHooks) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const source = item["source"];
    const sourcePath = item["sourcePath"];
    const command = item["command"];
    if (
      source !== "user" ||
      typeof sourcePath !== "string" ||
      path.resolve(sourcePath) !== resolvedHooksPath ||
      typeof command !== "string" ||
      !managedCommands.has(command)
    ) {
      continue;
    }
    found.push({
      key: typeof item["key"] === "string" ? item["key"] : "",
      command,
      enabled: item["enabled"] === true,
      trustStatus:
        typeof item["trustStatus"] === "string" ? item["trustStatus"] : "",
      currentHash:
        typeof item["currentHash"] === "string" ? item["currentHash"] : null,
    });
  }
  return found;
}

/**
 * Automate Codex `app-server` `hooks/list` -> `hooks.state` approval for only
 * the managed hooks in `hooks.json` (replacing `install-codex-hooks.py`'s RPC
 * trust dance).
 */
export function reconcileCodexHookTrust(options: {
  readonly codexHome: string;
  readonly cwd: string;
  readonly managedCommands: ReadonlyArray<string>;
  readonly apply: boolean;
  readonly codexCli?: string | undefined;
}): CodexHookTrustReport {
  const { codexHome, cwd, managedCommands, apply, codexCli } = options;
  const hooksPath = path.join(codexHome, "hooks.json");
  const configPath = path.join(codexHome, "config.toml");
  const commandSet = new Set(managedCommands);

  const [listResp] = runCodexAppServerRpc({
    codexHome,
    codexCli,
    experimentalApi: true,
    clientName: "dotfiles-hook-reconciler",
    requests: [{ method: "hooks/list", params: { cwds: [cwd] } }],
  });
  const found = parseCodexHooksListResponse(listResp, hooksPath, commandSet);

  const foundCmds = found.map((h) => h.command).sort();
  const expectedCmds = [...managedCommands].sort();
  if (JSON.stringify(foundCmds) !== JSON.stringify(expectedCmds)) {
    throw new HookReconcileError({
      message: `${codexHome}: hooks/list does not show each managed hook exactly once`,
    });
  }

  const pending = found.filter((h) => h.trustStatus !== "trusted");
  if (pending.length === 0 || !apply) {
    return {
      hooks: found,
      approvedKeys: [],
      allTrustedAndEnabled:
        pending.length === 0 && found.every((h) => h.enabled),
    };
  }

  const valueMap: Record<string, { readonly trusted_hash: string }> = {};
  for (const hook of pending) {
    if (
      hook.currentHash === null ||
      hook.currentHash.length === 0 ||
      (hook.trustStatus !== "untrusted" && hook.trustStatus !== "modified")
    ) {
      throw new HookReconcileError({
        message: `${codexHome}: unexpected hook state (${hook.key}: ${hook.trustStatus}); approving nothing`,
      });
    }
    valueMap[hook.key] = { trusted_hash: hook.currentHash };
  }

  runCodexAppServerRpc({
    codexHome,
    codexCli,
    experimentalApi: true,
    clientName: "dotfiles-hook-reconciler",
    requests: [
      {
        method: "config/value/write",
        params: {
          keyPath: "hooks.state",
          mergeStrategy: "upsert",
          filePath: configPath,
          value: valueMap,
        },
      },
    ],
  });

  const [afterResp] = runCodexAppServerRpc({
    codexHome,
    codexCli,
    experimentalApi: true,
    clientName: "dotfiles-hook-reconciler",
    requests: [{ method: "hooks/list", params: { cwds: [cwd] } }],
  });
  const after = parseCodexHooksListResponse(afterResp, hooksPath, commandSet);
  const allTrustedAndEnabled =
    after.length === managedCommands.length &&
    after.every((h) => h.trustStatus === "trusted" && h.enabled);

  return {
    hooks: after,
    approvedKeys: pending.map((h) => h.key),
    allTrustedAndEnabled,
  };
}
