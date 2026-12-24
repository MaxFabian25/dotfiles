import * as path from "node:path";
import { decodeJson } from "@dotfiles/platform";
import { configUpsert, hooksList } from "@dotfiles/platform/codex";
import type { Codex } from "@dotfiles/platform/codex";
import { Effect, Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import {
  errorMessage,
  isPlainRecord,
  nativeCliEnvironment,
  toPosixPath,
} from "./host-state.ts";
import type { Platform } from "./host-state.ts";
import { withCodex } from "./codex-session.ts";
import { resolveCodexCli } from "./pstack-runtime.ts";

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
  antigravityGroup: Schema.optional(Schema.NonEmptyString),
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
  retiredAntigravityGroups: Schema.optional(
    Schema.Array(Schema.NonEmptyString),
  ),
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
  readonly launcherCmd?: string | undefined;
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

export type RenderedAntigravityHooksDocument = Readonly<
  Record<
    string,
    Readonly<
      Record<
        string,
        ReadonlyArray<RenderedHookGroup> | ReadonlyArray<RenderedCommandHook>
      >
    >
  >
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

const HOOK_TEMPLATE_TOKEN_RE =
  /\{(?:home|wsl_home|runtime|bundle|adapter|launcher)\}/gu;

export function expandHookTemplate(
  template: string,
  ctx: HookRenderContext,
): string {
  const needsHome =
    template.includes("{home}") || template.includes("{wsl_home}");
  let homePosix: string | undefined;
  let wslHome: string | undefined;
  if (needsHome) {
    homePosix = toPosixPath(ctx.home);
    if (SHELL_SENSITIVE_RE.test(homePosix)) {
      throw new HookReconcileError({
        message: "Hook home contains shell-sensitive characters",
      });
    }
    wslHome = computeWslHome(homePosix);
  }
  return template.replace(HOOK_TEMPLATE_TOKEN_RE, (token) => {
    switch (token) {
      case "{home}":
        return homePosix ?? token;
      case "{wsl_home}":
        return wslHome ?? token;
      case "{runtime}":
        return ctx.runtimePath !== undefined
          ? toPosixPath(ctx.runtimePath)
          : token;
      case "{bundle}":
        return ctx.bundlePath !== undefined
          ? toPosixPath(ctx.bundlePath)
          : token;
      case "{adapter}":
        return ctx.adapterPath !== undefined
          ? toPosixPath(ctx.adapterPath)
          : token;
      case "{launcher}":
        return ctx.launcherCmd !== undefined ? ctx.launcherCmd : token;
      default:
        return token;
    }
  });
}

export function validateHookTable(table: HookTable): void {
  const seen = new Set<string>();
  for (const hook of table.hooks) {
    if (hook.id.length < 4) {
      throw new HookReconcileError({
        message: `Hook id must be at least 4 characters: ${jsonText(hook.id)}`,
      });
    }
    if (seen.has(hook.id)) {
      throw new HookReconcileError({
        message: `Duplicate hook id in hook table: ${hook.id}`,
      });
    }
    seen.add(hook.id);
  }
}

function selectHooksFor(
  table: HookTable,
  harness: HookHarness,
  platform: Platform,
): ReadonlyArray<HookSpec> {
  validateHookTable(table);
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

const ANTIGRAVITY_FLAT_EVENTS = new Set<HookEvent>([
  "SessionStart",
  "Stop",
  "PreInvocation",
]);

export function renderAntigravityHooksDocument(
  table: HookTable,
  ctx: HookRenderContext & { readonly launcherCmd: string },
): RenderedAntigravityHooksDocument {
  const flatEvents = new Map<string, Map<string, Array<RenderedCommandHook>>>();
  const groupedEvents = new Map<
    string,
    Map<string, Array<RenderedHookGroup>>
  >();
  const groupOrder: Array<string> = [];
  const seenGroups = new Set<string>();
  const recordGroup = (name: string) => {
    if (!seenGroups.has(name)) {
      seenGroups.add(name);
      groupOrder.push(name);
    }
  };
  for (const hook of selectHooksFor(table, "antigravity", ctx.platform)) {
    const command = resolveHookCommand(hook, "antigravity", ctx);
    const entry: RenderedCommandHook = {
      type: "command",
      command,
      timeout: hook.timeoutSeconds ?? 10,
    };
    const groupName = hook.antigravityGroup ?? hook.id;
    recordGroup(groupName);
    if (ANTIGRAVITY_FLAT_EVENTS.has(hook.event)) {
      let byEvent = flatEvents.get(groupName);
      if (byEvent === undefined) {
        byEvent = new Map();
        flatEvents.set(groupName, byEvent);
      }
      const list = byEvent.get(hook.event) ?? [];
      list.push(entry);
      byEvent.set(hook.event, list);
    } else {
      const matcher = resolveHookMatcher(hook, "antigravity");
      const group: RenderedHookGroup =
        matcher !== undefined
          ? { matcher, hooks: [entry] }
          : { hooks: [entry] };
      let byEvent = groupedEvents.get(groupName);
      if (byEvent === undefined) {
        byEvent = new Map();
        groupedEvents.set(groupName, byEvent);
      }
      const list = byEvent.get(hook.event) ?? [];
      list.push(group);
      byEvent.set(hook.event, list);
    }
  }
  const out: Record<
    string,
    Record<
      string,
      ReadonlyArray<RenderedHookGroup> | ReadonlyArray<RenderedCommandHook>
    >
  > = {};
  for (const groupName of groupOrder) {
    const byEvent: Record<
      string,
      ReadonlyArray<RenderedHookGroup> | ReadonlyArray<RenderedCommandHook>
    > = {};
    for (const [event, list] of groupedEvents.get(groupName) ?? []) {
      byEvent[event] = list;
    }
    for (const [event, list] of flatEvents.get(groupName) ?? []) {
      byEvent[event] = list;
    }
    out[groupName] = byEvent;
  }
  for (const retired of table.retiredAntigravityGroups ?? []) {
    if (!(retired in out)) {
      out[retired] = {};
    }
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

function splitCommandArgv(command: string): Array<string> {
  const tokens: Array<string> = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? "";
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === "\\" && i + 1 < command.length) {
        const next = command[i + 1] ?? "";
        if (next === '"' || next === "\\") {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (inToken) {
    tokens.push(current);
  }
  return tokens;
}

function argMatchesToken(arg: string, token: string): boolean {
  const normArg = arg.replaceAll("\\", "/");
  const normTok = token.replaceAll("\\", "/").replace(/^\/+|\/+$/gu, "");
  if (normTok.length === 0) {
    return false;
  }
  if (normArg === normTok) {
    return true;
  }
  if (
    normArg.endsWith(`/${normTok}`) ||
    normArg.startsWith(`${normTok}/`) ||
    normArg.includes(`/${normTok}/`)
  ) {
    return true;
  }
  return false;
}

function commandMatchesAnyToken(
  command: string,
  tokens: ReadonlySet<string>,
): boolean {
  const trimmedCmd = command.trim();
  if (trimmedCmd.length === 0) {
    return false;
  }
  const argv = splitCommandArgv(trimmedCmd);
  for (const rawToken of tokens) {
    const token = rawToken.trim();
    if (token.length === 0) {
      continue;
    }
    if (trimmedCmd === token) {
      return true;
    }
    const tokenParts = splitCommandArgv(token);
    if (tokenParts.length > 1) {
      for (let i = 0; i <= argv.length - tokenParts.length; i += 1) {
        let allMatch = true;
        for (let j = 0; j < tokenParts.length; j += 1) {
          const a = (argv[i + j] ?? "").replaceAll("\\", "/");
          const b = (tokenParts[j] ?? "").replaceAll("\\", "/");
          if (a !== b) {
            allMatch = false;
            break;
          }
        }
        if (allMatch) {
          return true;
        }
      }
      continue;
    }
    const single = tokenParts[0];
    if (
      single !== undefined &&
      argv.some((arg) => argMatchesToken(arg, single))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Merge rendered managed hook groups into an existing Claude/Codex settings
 * JSON object without clobbering unmanaged user hook groups.
 * Strips retired hooks and outdated owned hooks across ALL events, and inserts
 * wanted managed groups in place.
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
  const clonedRaw: unknown = decodeJson(JSON.stringify(current));
  const result: Record<string, unknown> = isPlainRecord(clonedRaw)
    ? clonedRaw
    : {};
  const existingHooks = isPlainRecord(result["hooks"]) ? result["hooks"] : {};
  const nextEvents: Record<string, Array<Record<string, unknown>>> = {};

  const wantedJsonByEvent = new Map<string, ReadonlyArray<string>>();
  for (const [event, wantedGroups] of Object.entries(wanted.hooks)) {
    wantedJsonByEvent.set(
      event,
      wantedGroups.map((g) => jsonText(g)),
    );
  }

  // Step 1: Visit EVERY existing event, keeping exact-match wanted groups and
  // unmanaged user hooks while stripping retired or outdated owned hooks from
  // all events (including events no longer in wanted.hooks).
  const keptJsonByEvent = new Map<string, Set<string>>();
  for (const [event, rawGroups] of Object.entries(existingHooks)) {
    if (!Array.isArray(rawGroups)) {
      continue;
    }
    const wantedJson = wantedJsonByEvent.get(event) ?? [];
    const keptGroups: Array<Record<string, unknown>> = [];
    const keptJson = new Set<string>();
    for (const rawGroup of rawGroups) {
      if (!isPlainRecord(rawGroup) || !Array.isArray(rawGroup["hooks"])) {
        continue;
      }
      const groupJson = JSON.stringify(rawGroup);
      if (wantedJson.includes(groupJson)) {
        if (!keptJson.has(groupJson)) {
          keptGroups.push(rawGroup);
          keptJson.add(groupJson);
        }
        continue;
      }
      const filteredHooks = rawGroup["hooks"].filter((hook) => {
        if (!isPlainRecord(hook)) {
          return true;
        }
        const cmd = typeof hook["command"] === "string" ? hook["command"] : "";
        return (
          !commandMatchesAnyToken(cmd, retiredTokens) &&
          !commandMatchesAnyToken(cmd, ownedTokens)
        );
      });
      if (filteredHooks.length === rawGroup["hooks"].length) {
        keptGroups.push(rawGroup);
        keptJson.add(groupJson);
      } else if (filteredHooks.length > 0) {
        const nextGroup = { ...rawGroup, hooks: filteredHooks };
        keptGroups.push(nextGroup);
        keptJson.add(JSON.stringify(nextGroup));
      }
    }
    if (keptGroups.length > 0) {
      nextEvents[event] = keptGroups;
    }
    keptJsonByEvent.set(event, keptJson);
  }

  // Step 2: Insert any missing wanted groups for each wanted event.
  for (const [event, wantedGroups] of Object.entries(wanted.hooks)) {
    const wantedJson = wantedJsonByEvent.get(event) ?? [];
    const kept = nextEvents[event] ?? [];
    const keptJson = keptJsonByEvent.get(event) ?? new Set<string>();
    for (let i = 0; i < wantedGroups.length; i += 1) {
      const wJson = wantedJson[i];
      const wGroup = wantedGroups[i];
      if (wJson !== undefined && wGroup !== undefined && !keptJson.has(wJson)) {
        const parsedRaw: unknown = decodeJson(wJson);
        if (isPlainRecord(parsedRaw)) {
          kept.push(parsedRaw);
          keptJson.add(wJson);
        }
      }
    }
    if (kept.length > 0) {
      nextEvents[event] = kept;
    }
  }

  result["hooks"] = nextEvents;
  return result;
}

export function collectOwnedTokens(
  table: HookTable,
  harness: HookHarness,
  ctx: HookRenderContext,
): Set<string> {
  validateHookTable(table);
  const tokens = new Set<string>();
  if (ctx.bundlePath !== undefined && ctx.bundlePath.length > 0) {
    tokens.add(`"${toPosixPath(ctx.bundlePath)}" hook`);
  }
  for (const hook of selectHooksFor(table, harness, ctx.platform)) {
    tokens.add(resolveHookCommand(hook, harness, ctx));
    tokens.add(`hook ${hook.id}`);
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

/** Starts the message of a HookReconcileError that no fault in the hooks caused: Codex listed none, because it can't load
 * the policy of its account's workspace. A pull goes on after it. */
export const POLICY_NOT_LOADED = "Codex can't load its workspace's policy: ";

/** The managed hooks among those Codex reports for the folder cwd. */
const listManagedHooks = Effect.fnUntraced(function* (
  codex: Codex,
  cwd: string,
  hooksPath: string,
  managedCommands: ReadonlySet<string>,
) {
  const { data } = yield* codex.ask(hooksList([cwd]));
  const [entry] = data;
  if (entry === undefined || data.length !== 1) {
    return yield* new HookReconcileError({
      message: `hooks/list reported unexpected entry count (${String(data.length)})`,
    });
  }
  const { errors, warnings } = entry;
  if (errors.length > 0 || warnings.length > 0) {
    const onlyPolicy =
      warnings.length === 0 &&
      errors.every(({ workspacePolicy }) => workspacePolicy);
    return yield* new HookReconcileError({
      message: `${onlyPolicy ? POLICY_NOT_LOADED : "hooks/list reported diagnostics: "}${[...errors.map(({ text }) => text), ...warnings].join("; ")}`,
    });
  }
  return entry.hooks.flatMap((hook): ReadonlyArray<CodexHookTrustEntry> =>
    hook.source === "user" &&
    hook.sourcePath !== undefined &&
    path.resolve(hook.sourcePath) === path.resolve(hooksPath) &&
    typeof hook.command === "string" &&
    managedCommands.has(hook.command)
      ? [
          {
            key: hook.key,
            command: hook.command,
            enabled: hook.enabled,
            trustStatus: hook.trustStatus,
            currentHash: hook.currentHash ?? null,
          },
        ]
      : [],
  );
});

/** Have Codex list the hooks in `hooks.json` and, with apply, approve the managed ones through `hooks.state`. */
export const reconcileCodexHookTrust = (options: {
  readonly codexHome: string;
  readonly cwd: string;
  readonly managedCommands: ReadonlyArray<string>;
  readonly apply: boolean;
  readonly codexCli?: string | undefined;
}): Effect.Effect<CodexHookTrustReport, HookReconcileError> => {
  const { codexHome, cwd, managedCommands, apply, codexCli } = options;
  const hooksPath = path.join(codexHome, "hooks.json");
  const commandSet = new Set(managedCommands);

  const reconcile = Effect.fnUntraced(function* (codex: Codex) {
    const found = yield* listManagedHooks(codex, cwd, hooksPath, commandSet);

    const foundCmds = found.map((h) => h.command).sort();
    const expectedCmds = [...managedCommands].sort();
    if (jsonText(foundCmds) !== jsonText(expectedCmds)) {
      return yield* new HookReconcileError({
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
        return yield* new HookReconcileError({
          message: `${codexHome}: unexpected hook state (${hook.key}: ${hook.trustStatus}); approving nothing`,
        });
      }
      valueMap[hook.key] = { trusted_hash: hook.currentHash };
    }

    yield* codex.ask(
      configUpsert({
        filePath: path.join(codexHome, "config.toml"),
        keyPath: "hooks.state",
        value: valueMap,
      }),
    );
    const after = yield* listManagedHooks(codex, cwd, hooksPath, commandSet);
    return {
      hooks: after,
      approvedKeys: pending.map((h) => h.key),
      allTrustedAndEnabled:
        after.length === managedCommands.length &&
        after.every((h) => h.trustStatus === "trusted" && h.enabled),
    };
  });

  return Effect.try({
    try: () => resolveCodexCli(codexCli, nativeCliEnvironment()),
    catch: (error) => new HookReconcileError({ message: errorMessage(error) }),
  }).pipe(
    Effect.flatMap((cli) =>
      withCodex(
        {
          cli: [cli],
          codexHome,
          clientName: "dotfiles-hook-reconciler",
          experimentalApi: true,
          limit: "30 seconds",
        },
        reconcile,
      ),
    ),
    Effect.catchTag(["CodexGone", "CodexRefused"], ({ message }) =>
      Effect.fail(new HookReconcileError({ message })),
    ),
  );
};
