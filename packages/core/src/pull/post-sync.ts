import * as fs from "node:fs";
import * as path from "node:path";
import {
  DEFAULT_FULL_AUDIT_INTERVAL_MS,
  decodeJson,
  runTree,
  writeAtomicFileSync,
} from "@dotfiles/platform";
import { isWorkspacePolicyError, safeText } from "@dotfiles/platform/codex";
import { Clock, DateTime, Effect, Option, Result, Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import { syncAgentBun } from "../agent-bun.ts";
import { mcpLines, reconcileMcpServers } from "../cua-mcp.ts";
import {
  HOME_SOURCE,
  HomeFilesError,
  deliverHomeFiles,
  deliveryLines,
  digestBytes,
  homeSourceFiles,
} from "../home-files.ts";
import type { Delivery, TakenBackFile } from "../home-files.ts";
import { POLICY_NOT_LOADED } from "../hook-reconciler.ts";
import { profileHasCapability } from "../host-profile.ts";
import type { HostProfile } from "../host-profile.ts";
import {
  bytesDigest,
  compareCodeUnits,
  errorCode,
  isPlainRecord,
  nativeCliEnvironment,
  stringifyCanonicalJson,
} from "../host-state.ts";
import {
  osErrorText,
  stateFolder,
  utf8,
  wallClockNanos,
  whileHeld,
} from "../portable.ts";
import { outdatedSchedule } from "../schedule-files.ts";
import { findShadowed } from "../shadowed-tools.ts";
import { Files, contents, isFile } from "../sync-files.ts";
import { which } from "../which.ts";
import { deliverWindowsHooks } from "../windows-hooks.ts";
import { PullError, decodeTrimmedText, isoUtcMicros } from "./ending.ts";
import type { PullOptions, ReleaseCommits } from "./ending.ts";
import { git, gitBytes, isAncestor } from "./git-adapter.ts";
import type { GitOptions } from "./git-adapter.ts";
import { LOCK_WAIT_SECONDS } from "./lock-signals.ts";

const AGENT_DELIVERY_SCRIPT = path.join("scripts", "deliver-agent.ts");
const AGENT_DELIVERY_TIMEOUT_SECONDS = 120;
const HOOKS_RECONCILE_SCRIPT = path.join("scripts", "reconcile-hooks.ts");
const HOOKS_RECONCILE_TIMEOUT_SECONDS = 120;
const CLIENT_RECORD_REFRESH_SCRIPT = path.join(
  "scripts",
  "refresh-client-record.ts",
);
const CLIENT_RECORD_REFRESH_TIMEOUT_SECONDS = 30;
const INSTALLED_CHECK_SCRIPT = path.join("scripts", "check-installed.ts");
/** On SIGTERM the script closes its browser, which can take about 16 seconds, and deletes its folder. */
const INSTALLED_CHECK_GRACE_SECONDS = 20;
/** The script ends by itself within 240 seconds. This limit leaves room for its grace and runTree's 5 seconds after it,
 * so that the check never holds the pull's lock for as long as another pull waits. */
const INSTALLED_CHECK_TIMEOUT_SECONDS =
  LOCK_WAIT_SECONDS - INSTALLED_CHECK_GRACE_SECONDS - 20;

const AgentDeliveryOutput = Schema.Struct({
  digest: Schema.String,
  /** Whether the script built nothing, because the last delivery still holds. */
  unchanged: Schema.optional(Schema.Boolean),
});
// oxlint-disable-next-line anti-slop/require-excess-property-error -- scripts/deliver-agent.ts prints additional bundle metadata beyond these fields.
const decodeAgentDeliveryOutput = Schema.decodeUnknownResult(
  Schema.fromJsonString(AgentDeliveryOutput),
  { onExcessProperty: "ignore" },
);
/** Read apart from the digest, so that a release which prints its hooks in another shape still has its digest named. */
const SlowerHooks = Schema.Struct({
  hooks: Schema.Struct({
    /** Why the hooks that just went live may start slower than the same hooks in the bundle. */
    slower: Schema.String,
  }),
});
// oxlint-disable-next-line anti-slop/require-excess-property-error -- the output holds the digest and more about the hooks.
const decodeSlowerHooks = Schema.decodeUnknownOption(
  Schema.fromJsonString(SlowerHooks),
  { onExcessProperty: "ignore" },
);

export const deliverAgent = Effect.fn("deliverAgent")(function* (
  options: PullOptions,
) {
  const privateRoot = options.privateRoot;
  if (!options.apply || privateRoot === null) {
    return null;
  }
  const script = path.join(privateRoot, AGENT_DELIVERY_SCRIPT);
  if (!isFile(script)) {
    return null;
  }
  const env: Record<string, string | undefined> = { ...options.env };
  if (process.platform === "win32" || options.platform === "win32") {
    for (const key of Object.keys(env)) {
      const upper = key.toUpperCase();
      if (upper === "HOME" || upper === "USERPROFILE") {
        delete env[key];
      }
    }
    env["USERPROFILE"] = options.home;
  }
  env["HOME"] = options.home;
  const result = yield* runTree({
    cmd: [
      process.execPath,
      "--no-env-file",
      script,
      ...(options.fullAudit === true ? ["--full-audit"] : []),
    ],
    cwd: privateRoot,
    env,
    timeoutSeconds: AGENT_DELIVERY_TIMEOUT_SECONDS,
    stdout: "pipe",
    stderr: "pipe",
    stopWithCaller: true,
  }).pipe(
    Effect.catchTags({
      TreeTimeoutError: () =>
        Effect.succeed(
          `timed out after ${String(AGENT_DELIVERY_TIMEOUT_SECONDS)} seconds`,
        ),
      TreeSpawnError: (error) =>
        Effect.succeed(`did not start: ${error.message}`),
    }),
  );
  if (typeof result === "string") {
    yield* options.say.err(`Agent bundle not delivered: ${result}`);
    return {
      outcome: "failed",
      detail: result,
      left: true,
      attention: [result],
    } as const;
  }
  if (result.exitCode !== 0) {
    const detail =
      decodeTrimmedText(result.stderr) ||
      decodeTrimmedText(result.stdout) ||
      `exited ${String(result.exitCode)}`;
    yield* options.say.err(`Agent bundle not delivered: ${detail}`);
    return {
      outcome: "failed",
      detail,
      left: true,
      attention: [detail],
    } as const;
  }
  const printed = decodeTrimmedText(result.stdout);
  const decoded = decodeAgentDeliveryOutput(printed);
  const detail = Result.isSuccess(decoded) ? decoded.success.digest : undefined;
  const unchanged = Result.isSuccess(decoded) && decoded.success.unchanged;
  yield* options.say.out(
    detail === undefined
      ? "Agent bundle delivered"
      : `Agent bundle ${unchanged === true ? "unchanged" : "delivered"}: ${detail}`,
  );
  const slower = decodeSlowerHooks(printed);
  if (Option.isSome(slower)) {
    yield* options.say.err(
      `The new hooks are live, but may start slower: ${slower.value.hooks.slower}`,
    );
  }
  return {
    outcome: "done",
    detail,
    left: false,
    attention: [],
  } as const;
});

const MAX_SYMLINK_DEPTH = 40;

/** Resolve a relative symlink target from `fromPath` inside the repository tree, or null if it escapes or names a directory. */
function resolveRepoLink(fromPath: string, target: string): string | null {
  if (
    target === "" ||
    target.startsWith("/") ||
    target.endsWith("/") ||
    target.includes("\0")
  ) {
    return null;
  }
  const dir = path.posix.dirname(fromPath);
  const joined = dir === "." ? target : `${dir}/${target}`;
  const normalized = path.posix.normalize(joined);
  if (
    normalized === "" ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    return null;
  }
  return normalized;
}

function parseTreeEntries(raw: string) {
  const found = new Map<
    string,
    { readonly mode: string; readonly type: string; readonly oid: string }
  >();
  for (const record of raw.split("\0")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    if (tab === -1) continue;
    const match = /^(\d{6}) (\w+) ([0-9a-f]{40,})$/u.exec(record.slice(0, tab));
    if (
      match?.[1] === undefined ||
      match[2] === undefined ||
      match[3] === undefined
    ) {
      continue;
    }
    found.set(record.slice(tab + 1), {
      mode: match[1],
      type: match[2],
      oid: match[3],
    });
  }
  return found;
}

function decodeLinkTarget(bytes: Uint8Array): string | null {
  try {
    return utf8(bytes);
  } catch {
    return null;
  }
}

/** SHA-256 hex digest of the file delivered for `initialPath` at `commit` (following in-repo symlinks), or null. */
const takenBackBlobDigest = Effect.fnUntraced(function* (
  tree: string,
  commit: string,
  initialPath: string,
  initialMode: string,
  initialOid: string,
  gitOptions: GitOptions,
) {
  let filePath = initialPath;
  let mode = initialMode;
  let oid = initialOid;
  let hops = 0;
  const readLinkTarget = Effect.fnUntraced(function* (linkOid: string) {
    const bytes = yield* gitBytes(
      tree,
      ["cat-file", "blob", linkOid],
      gitOptions,
    );
    return decodeLinkTarget(bytes);
  });
  while (hops <= MAX_SYMLINK_DEPTH) {
    if (mode === "100644" || mode === "100755") {
      return digestBytes(
        yield* gitBytes(tree, ["cat-file", "blob", oid], gitOptions),
      );
    }
    if (mode !== "120000" || hops >= MAX_SYMLINK_DEPTH) return null;
    hops += 1;
    const target = yield* readLinkTarget(oid);
    if (target === null) return null;
    let candidate = resolveRepoLink(filePath, target);
    if (candidate === null) return null;
    let resolved = false;
    while (!resolved) {
      const entries = parseTreeEntries(
        yield* git(
          tree,
          [
            "ls-tree",
            "--full-tree",
            "-z",
            commit,
            "--",
            `:(literal)${candidate}`,
          ],
          gitOptions,
        ),
      );
      const exact = entries.get(candidate);
      if (exact !== undefined) {
        if (exact.type !== "blob") return null;
        filePath = candidate;
        mode = exact.mode;
        oid = exact.oid;
        resolved = true;
        break;
      }
      const segments = candidate.split("/");
      if (segments.length <= 1 || hops >= MAX_SYMLINK_DEPTH) return null;
      const prefixes = segments
        .slice(0, -1)
        .map((_, idx) => segments.slice(0, idx + 1).join("/"));
      const parentEntries = parseTreeEntries(
        yield* git(
          tree,
          [
            "ls-tree",
            "--full-tree",
            "-z",
            commit,
            "--",
            ...prefixes.map((prefix) => `:(literal)${prefix}`),
          ],
          gitOptions,
        ),
      );
      const linkPrefix = prefixes.find((prefix) => {
        const entry = parentEntries.get(prefix);
        return entry?.type === "blob" && entry.mode === "120000";
      });
      if (linkPrefix === undefined) return null;
      const linkEntry = parentEntries.get(linkPrefix);
      if (linkEntry === undefined) return null;
      hops += 1;
      const dirTarget = yield* readLinkTarget(linkEntry.oid);
      if (dirTarget === null || dirTarget === "" || dirTarget.startsWith("/")) {
        return null;
      }
      const suffix = candidate.slice(linkPrefix.length + 1);
      candidate = resolveRepoLink(linkPrefix, `${dirTarget}/${suffix}`);
      if (candidate === null) return null;
    }
  }
  return null;
});

/** The home files that the release `from` has and the older release `to` lacks, with each delivered file's SHA-256
 * digest (following in-repo symlinks), or null when `from` wasn't taken back. */
const takenBackFiles = Effect.fnUntraced(
  function* (tree: string, from: string, to: string, options: PullOptions) {
    const gitOptions = { env: options.env, git: options.git };
    if (!(yield* isAncestor(tree, to, from, gitOptions))) return null;
    const raw = yield* git(
      tree,
      [
        "diff",
        "--raw",
        "--no-renames",
        "--diff-filter=D",
        "--no-abbrev",
        "-z",
        from,
        to,
        "--",
        HOME_SOURCE,
      ],
      gitOptions,
    );
    const parts = raw.split("\0");
    const files: Array<TakenBackFile> = [];
    for (let index = 0; index + 1 < parts.length; index += 2) {
      const meta = parts[index] ?? "";
      const name = parts[index + 1] ?? "";
      if (!name.startsWith(`${HOME_SOURCE}/`)) continue;
      const match = /^:(\d{6}) \d{6} ([0-9a-f]{40,}) /u.exec(meta);
      const oldMode = match?.[1];
      const oldOid = match?.[2];
      const digest =
        oldOid !== undefined && oldMode !== undefined
          ? yield* takenBackBlobDigest(
              tree,
              from,
              name,
              oldMode,
              oldOid,
              gitOptions,
            )
          : null;
      files.push({ path: name.slice(HOME_SOURCE.length + 1), digest });
    }
    return files;
  },
  Effect.mapError(({ message }) => new HomeFilesError({ message })),
);

const UNIT_FOLDER = ".config/systemd/user/";
const SYSTEMCTL_TIMEOUT_SECONDS = 30;

/** The unit that a home file belongs to, itself or through its folder of drop-ins. A template has no state of its own. */
function unitOf(relative: string): string | null {
  if (!relative.startsWith(UNIT_FOLDER)) return null;
  const [name = ""] = relative.slice(UNIT_FOLDER.length).split("/");
  return (
    /^[^@]+(?:@[^@]+)?\.(?:service|timer|socket|path|target|slice|mount)(?=(?:\.d)?$)/u.exec(
      name,
    )?.[0] ?? null
  );
}

/** Have the user's systemd read its unit files again when this delivery changed one, or when an earlier pull's reload
 * failed, which systemd itself remembers. It starts, stops and enables nothing. Returns why it failed, or null. */
const reloadUnits = Effect.fnUntraced(function* (
  options: PullOptions,
  privateRoot: string,
  delivery: Delivery,
) {
  const systemctl =
    options.systemctl === undefined
      ? options.platform === "linux" && fs.existsSync("/run/systemd/system")
        ? ["systemctl"]
        : null
      : options.systemctl;
  if (!options.apply || options.platform !== "linux" || systemctl === null) {
    return null;
  }
  const ask = (...args: ReadonlyArray<string>) =>
    runTree({
      cmd: [...systemctl, "--user", ...args],
      env: options.env,
      timeoutSeconds: SYSTEMCTL_TIMEOUT_SECONDS,
      stdout: "pipe",
      stderr: "pipe",
    }).pipe(
      Effect.map(({ exitCode, stdout, stderr }) => ({
        ok: exitCode === 0,
        out: decodeTrimmedText(stdout),
        why: decodeTrimmedText(stderr) || `exited ${String(exitCode)}`,
      })),
      Effect.catchTags({
        TreeTimeoutError: () =>
          Effect.succeed({
            ok: false,
            out: "",
            why: `timed out after ${String(SYSTEMCTL_TIMEOUT_SECONDS)} seconds`,
          }),
        TreeSpawnError: ({ message }) =>
          Effect.succeed({ ok: false, out: "", why: message }),
      }),
    );
  const changed = [...delivery.written, ...(delivery.removed ?? [])].some(
    (relative) => relative.startsWith(UNIT_FOLDER),
  );
  if (!changed) {
    const units = yield* Effect.try({
      try: () =>
        Object.keys(homeSourceFiles(privateRoot)).flatMap(
          (relative) => unitOf(relative) ?? [],
        ),
      catch: (error) => new PullError({ message: osErrorText(error) }),
    }).pipe(Effect.orElseSucceed(() => []));
    if (units.length === 0) return null;
    // Without an answer there is no manager that could still hold an old unit.
    const { out } = yield* ask(
      "show",
      "--property=NeedDaemonReload",
      "--value",
      "--",
      ...new Set(units),
    );
    if (!out.split("\n").includes("yes")) return null;
  }
  const reload = yield* ask("daemon-reload");
  if (!reload.ok) return reload.why;
  yield* options.say.out("systemd read the changed user units");
  return null;
});

export const deliverHome = Effect.fn("deliverHome")(function* (
  options: PullOptions,
  state: string,
  release: ReleaseCommits | null,
) {
  const privateRoot = options.privateRoot;
  if (
    privateRoot === null ||
    (options.platform !== "linux" &&
      options.platform !== "darwin" &&
      options.platform !== "win32")
  ) {
    return null;
  }
  const commit = release?.private ?? null;
  const delivery: Delivery | string = yield* (
    options.platform === "win32"
      ? deliverWindowsHooks(privateRoot, options.home, state, {
          apply: options.apply,
        })
      : deliverHomeFiles(privateRoot, options.home, state, {
          apply: options.apply,
          release:
            commit === null
              ? undefined
              : {
                  commit,
                  takenBack: (from) =>
                    takenBackFiles(privateRoot, from, commit, options),
                },
        })
  ).pipe(Effect.catch((error) => Effect.succeed(error.message)));
  if (typeof delivery === "string") {
    yield* options.say.err(`Home files not delivered: ${delivery}`);
    return {
      outcome: "failed",
      detail: delivery,
      left: true,
      attention: [delivery],
    } as const;
  }
  const lines = deliveryLines(delivery, options.apply);
  for (const line of lines) {
    yield* (
      line.startsWith("Home file left") ? options.say.err : options.say.out
    )(line);
  }
  const reloadFailure = yield* reloadUnits(options, privateRoot, delivery);
  const notReloaded =
    reloadFailure === null
      ? []
      : [
          `systemd still uses the old user units: ${reloadFailure} · run \`systemctl --user daemon-reload\`, or let the next pull try again`,
        ];
  for (const line of notReloaded) yield* options.say.err(line);
  const removed = delivery.removed?.length ?? 0;
  const changes = delivery.written.length + removed;
  const unfinished = delivery.left.length + notReloaded.length > 0;
  const left = unfinished || (!options.apply && changes > 0);
  return {
    outcome: unfinished ? "left" : changes > 0 ? "changes" : "done",
    detail: `${String(delivery.written.length)} written, ${removed === 0 ? "" : `${String(removed)} removed, `}${String(delivery.left.length)} left`,
    left,
    attention: options.apply
      ? [
          ...deliveryLines({ ...delivery, written: [], removed: [] }, true),
          ...notReloaded,
        ]
      : lines,
  } as const;
});

export const syncAgentBunStep = Effect.fn("syncAgentBunStep")(function* (
  options: PullOptions,
) {
  if (options.privateRoot === null) {
    return null;
  }
  const outcome = yield* syncAgentBun(options.home, {
    apply: options.apply,
    env: nativeCliEnvironment(options.env),
    install: options.agentBunInstall,
    installCommand: options.agentBunInstallCommand,
    timeoutMs: options.agentBunTimeoutMs,
  }).pipe(Effect.catch((error) => Effect.succeed(error.message)));
  if (outcome === null) {
    return null;
  }
  if (typeof outcome === "string") {
    yield* options.say.err(`Agent Bun dependencies not synced: ${outcome}`);
    return {
      outcome: "failed",
      detail: outcome,
      left: true,
      attention: [outcome],
    } as const;
  }
  if (outcome.status === "pending") {
    const detail = outcome.reason ?? "sync pending";
    yield* options.say.out(`Agent Bun dependencies to sync: ${detail}`);
    return {
      outcome: "changes",
      detail,
      left: true,
      attention: [`Agent Bun dependencies to sync: ${detail}`],
    } as const;
  }
  if (outcome.status === "synced") {
    const detail = `synced ${outcome.digest.slice(0, 12)}`;
    yield* options.say.out(`Agent Bun dependencies synced: ${detail}`);
    return {
      outcome: "done",
      detail,
      left: false,
      attention: [],
    } as const;
  }
  return {
    outcome: "done",
    detail: "up to date",
    left: false,
    attention: [],
  } as const;
});

/** The summary in which scripts/reconcile-hooks.ts lists every reason for its failure. */
const HooksNotReconciled = Schema.Struct({
  failed: Schema.NonEmptyArray(
    Schema.Struct({ target: Schema.String, error: Schema.String }),
  ),
});
// oxlint-disable-next-line anti-slop/require-excess-property-error -- the summary also says what the script did in each home.
const decodeHooksNotReconciled = Schema.decodeUnknownOption(
  Schema.fromJsonString(HooksNotReconciled),
  { onExcessProperty: "ignore" },
);
const DIAGNOSTICS = "hooks/list reported diagnostics: ";
const HooksDiagnostics = Schema.Struct({
  errors: Schema.NonEmptyArray(Schema.Struct({ message: Schema.String })),
  warnings: Schema.Tuple([]),
});
// oxlint-disable-next-line anti-slop/require-excess-property-error -- Codex also names the folder that each error is about.
const decodeHooksDiagnostics = Schema.decodeUnknownOption(
  Schema.fromJsonString(HooksDiagnostics),
  { onExcessProperty: "ignore" },
);

/** Codex's words when it can't load its workspace's policy, and null for any other error. */
function policyError(error: string): string | null {
  if (error.startsWith(POLICY_NOT_LOADED)) {
    return error;
  }
  // The private checkout pins the engine that its script runs on, and one from before POLICY_NOT_LOADED gives Codex's
  // answer as it came.
  const answer = error.startsWith(DIAGNOSTICS)
    ? decodeHooksDiagnostics(error.slice(DIAGNOSTICS.length))
    : Option.none();
  if (Option.isNone(answer)) {
    return null;
  }
  const messages = answer.value.errors.map(({ message }) => message);
  return messages.every(isWorkspacePolicyError)
    ? `${POLICY_NOT_LOADED}${messages.map((text) => safeText(text)).join("; ")}`
    : null;
}

/** Which Codex homes can't load their workspace's policy and why, when that alone made the script fail. Null for any other
 * failure, which is a fault of the setup, and for a script that doesn't list its reasons. */
function policyNotLoaded(summary: string): string | null {
  const answer = decodeHooksNotReconciled(summary);
  if (Option.isNone(answer)) {
    return null;
  }
  const homes: Array<string> = [];
  for (const { target, error } of answer.value.failed) {
    const why = policyError(error);
    if (why === null) {
      return null;
    }
    homes.push(`${target}: ${why}`);
  }
  return homes.join("; ");
}

export const reconcileHooks = Effect.fn("reconcileHooks")(function* (
  options: PullOptions,
) {
  const privateRoot = options.privateRoot;
  if (!options.apply || privateRoot === null || options.platform === "win32") {
    return null;
  }
  const script = path.join(privateRoot, HOOKS_RECONCILE_SCRIPT);
  if (!isFile(script)) {
    return null;
  }
  const env: Record<string, string | undefined> = { ...options.env };
  if (process.platform === "win32") {
    for (const key of Object.keys(env)) {
      const upper = key.toUpperCase();
      if (upper === "HOME" || upper === "USERPROFILE") {
        delete env[key];
      }
    }
    env["USERPROFILE"] = options.home;
  }
  env["HOME"] = options.home;
  const timeoutSeconds =
    options.hooksReconcileTimeoutSeconds ?? HOOKS_RECONCILE_TIMEOUT_SECONDS;
  const result = yield* runTree({
    cmd: [process.execPath, "--no-env-file", script],
    cwd: privateRoot,
    env,
    timeoutSeconds,
    stdout: "pipe",
    stderr: "pipe",
    stopWithCaller: true,
  }).pipe(
    Effect.catchTags({
      TreeTimeoutError: () =>
        Effect.succeed(`timed out after ${String(timeoutSeconds)} seconds`),
      TreeSpawnError: (error) =>
        Effect.succeed(`did not start: ${error.message}`),
    }),
  );
  if (typeof result === "string") {
    yield* options.say.err(`Hooks not reconciled: ${result}`);
    return {
      outcome: "failed",
      detail: result,
      left: true,
      attention: [result],
    } as const;
  }
  if (result.exitCode !== 0) {
    const detail =
      decodeTrimmedText(result.stderr) ||
      decodeTrimmedText(result.stdout) ||
      `exited ${String(result.exitCode)}`;
    const unchecked = policyNotLoaded(decodeTrimmedText(result.stdout));
    if (unchecked !== null) {
      // The script did all other homes. It runs again in every pull.
      yield* options.say.err(
        `Hooks not checked: ${unchecked} · a later pull checks them again, and until then Codex runs no changed hook there. If its sign-in there has ended, renew it, or run \`codex logout\` where Codex stays signed out`,
      );
      return {
        outcome: "skipped",
        detail: unchecked,
        left: false,
        attention: [`hooks not checked: ${unchecked}`],
      } as const;
    }
    yield* options.say.err(`Hooks not reconciled: ${detail}`);
    return {
      outcome: "failed",
      detail,
      left: true,
      attention: [detail],
    } as const;
  }
  const stdout = decodeTrimmedText(result.stdout);
  const detail = stdout.length > 0 ? stdout : undefined;
  yield* options.say.out(
    detail === undefined ? "Hooks reconciled" : `Hooks reconciled: ${detail}`,
  );
  return {
    outcome: "done",
    detail,
    left: false,
    attention: [],
  } as const;
});

export const refreshClientRecord = Effect.fn("refreshClientRecord")(function* (
  options: PullOptions,
) {
  const privateRoot = options.privateRoot;
  if (!options.apply || privateRoot === null || options.platform === "win32") {
    return null;
  }
  const script = path.join(privateRoot, CLIENT_RECORD_REFRESH_SCRIPT);
  if (!isFile(script)) {
    return null;
  }
  const env: Record<string, string | undefined> = { ...options.env };
  if (process.platform === "win32") {
    for (const key of Object.keys(env)) {
      const upper = key.toUpperCase();
      if (upper === "HOME" || upper === "USERPROFILE") {
        delete env[key];
      }
    }
    env["USERPROFILE"] = options.home;
  }
  env["HOME"] = options.home;
  const timeoutSeconds =
    options.clientRecordRefreshTimeoutSeconds ??
    CLIENT_RECORD_REFRESH_TIMEOUT_SECONDS;
  const result = yield* runTree({
    cmd: [process.execPath, "--no-env-file", script],
    cwd: privateRoot,
    env,
    timeoutSeconds,
    stdout: "pipe",
    stderr: "pipe",
    stopWithCaller: true,
  }).pipe(
    Effect.catchTags({
      TreeTimeoutError: () =>
        Effect.succeed(`timed out after ${String(timeoutSeconds)} seconds`),
      TreeSpawnError: (error) =>
        Effect.succeed(`did not start: ${error.message}`),
    }),
  );
  if (typeof result === "string") {
    yield* options.say.err(`Client install record not refreshed: ${result}`);
    return {
      outcome: "failed",
      detail: result,
      left: true,
      attention: [result],
    } as const;
  }
  if (result.exitCode !== 0) {
    const detail =
      decodeTrimmedText(result.stderr) ||
      decodeTrimmedText(result.stdout) ||
      `exited ${String(result.exitCode)}`;
    yield* options.say.err(`Client install record not refreshed: ${detail}`);
    return {
      outcome: "failed",
      detail,
      left: true,
      attention: [detail],
    } as const;
  }
  const stdout = decodeTrimmedText(result.stdout);
  const detail = stdout.length > 0 ? stdout : undefined;
  if (detail !== undefined) {
    yield* options.say.out(`Client install record refreshed: ${detail}`);
  }
  return {
    outcome: "done",
    detail,
    left: false,
    attention: [],
  } as const;
});

const InstalledCheckOutput = Schema.Struct({
  summary: Schema.String,
  broken: Schema.Array(Schema.String),
  unclear: Schema.optional(Schema.Array(Schema.String)),
});
const decodeInstalledCheckOutput = Schema.decodeUnknownResult(
  Schema.fromJsonString(InstalledCheckOutput),
  { onExcessProperty: "error" },
);

const PassedToolCheck = Schema.Struct({
  public: Schema.String,
  private: Schema.String,
  at: Schema.String,
  broken: Schema.Array(Schema.String),
  unclear: Schema.Array(Schema.String),
});
const decodePassedToolCheck = Schema.decodeUnknownOption(
  Schema.fromJsonString(PassedToolCheck),
  { onExcessProperty: "error" },
);

/** A real check runs at least this often, like the full read of all files, because a stopped proxy or a lost macOS
 * permission changes no file. */
const TOOL_CHECK_MAX_AGE_MS = DEFAULT_FULL_AUDIT_INTERVAL_MS;
const TOOL_CHECK_STATE_SCHEMA = 1;
const ToolCheckState = Schema.Struct({
  schema: Schema.Literal(TOOL_CHECK_STATE_SCHEMA),
  public: Schema.String,
  private: Schema.String,
  toolsDigest: Schema.String,
  checkedAt: Schema.String,
});
const decodeToolCheckState = Schema.decodeUnknownOption(
  Schema.fromJsonString(ToolCheckState),
  { onExcessProperty: "error" },
);

export interface ToolCheckSkipContext {
  readonly changed: boolean;
  readonly agentBundleDigest: string | null;
  readonly hooksReconcileDetail: string | null;
}

const FINGERPRINT_PATH_TOOLS = [
  "git",
  "codex",
  "claude",
  "mise",
  "agent-browser",
  "cua-driver",
] as const;

const isMissingEntry = (error: unknown): boolean => {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
};

const isBrokenSymlinkTarget = (error: unknown): boolean => {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
};

function statTag(stat: fs.BigIntStats): string {
  return `${stat.size.toString()}:${stat.ino.toString()}:${stat.dev.toString()}:${stat.mode.toString()}:${stat.mtimeNs.toString()}:${stat.ctimeNs.toString()}`;
}

const tryFs = <A>(fn: () => A) =>
  Effect.try({
    try: fn,
    catch: (error) =>
      isMissingEntry(error)
        ? ("absent" as const)
        : new PullError({ message: osErrorText(error) }),
  });

const readEntryStamp = Effect.fnUntraced(function* (
  target: string,
): Effect.fn.Return<unknown, PullError> {
  const lstat = yield* tryFs(() => fs.lstatSync(target, { bigint: true })).pipe(
    Effect.catchIf(
      (error): error is "absent" => error === "absent",
      () => Effect.succeed(null),
    ),
  );
  if (lstat === null) return "absent";
  if (!lstat.isSymbolicLink()) return statTag(lstat);
  const link = yield* Effect.try({
    try: () => fs.readlinkSync(target),
    catch: (error) => new PullError({ message: osErrorText(error) }),
  });
  return yield* Effect.try({
    try: () => {
      const real = fs.realpathSync(target);
      const stat = fs.statSync(real, { bigint: true });
      return {
        lstat: statTag(lstat),
        link,
        resolved: real,
        target: statTag(stat),
      };
    },
    catch: (error) =>
      isBrokenSymlinkTarget(error)
        ? ("broken" as const)
        : new PullError({ message: osErrorText(error) }),
  }).pipe(
    Effect.catchIf(
      (error): error is "broken" => error === "broken",
      () => Effect.succeed({ lstat: statTag(lstat), link, target: "broken" }),
    ),
  );
});

const readSmallFileDigest = Effect.fnUntraced(function* (
  target: string,
): Effect.fn.Return<string, PullError> {
  return yield* tryFs(() => {
    const data = fs.readFileSync(target);
    return bytesDigest(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  }).pipe(
    Effect.catchIf(
      (error): error is "absent" => error === "absent",
      () => Effect.succeed("absent"),
    ),
  );
});

/** Recursively stamps every file, symlink, and directory under `folder` (including hidden entries) without following directory symlinks. */
const readTreeStamps = Effect.fnUntraced(function* (
  folder: string,
): Effect.fn.Return<string, PullError> {
  const outcome = yield* tryFs(() => {
    const rootStat = fs.lstatSync(folder, { bigint: true });
    if (!rootStat.isDirectory()) {
      return { ok: true as const, value: `non-dir:${statTag(rootStat)}` };
    }
    const hasher = new Bun.CryptoHasher("sha256");
    const stack: Array<readonly [string, string]> = [[folder, ""]];
    while (stack.length > 0) {
      const top = stack.pop();
      if (top === undefined) break;
      const [dir, relPrefix] = top;
      let entries: Array<fs.Dirent>;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (error) {
        if (relPrefix !== "" && isMissingEntry(error)) {
          continue;
        }
        return { ok: false as const, error };
      }
      entries.sort((a, b) => compareCodeUnits(a.name, b.name));
      const subdirs: Array<readonly [string, string]> = [];
      for (const entry of entries) {
        const child = path.join(dir, entry.name);
        const rel =
          relPrefix === "" ? entry.name : `${relPrefix}/${entry.name}`;
        let lstat: fs.BigIntStats;
        try {
          lstat = fs.lstatSync(child, { bigint: true });
        } catch (error) {
          if (isMissingEntry(error)) {
            continue;
          }
          return { ok: false as const, error };
        }
        if (lstat.isSymbolicLink()) {
          let link: string;
          try {
            link = fs.readlinkSync(child);
          } catch (error) {
            if (isMissingEntry(error)) {
              continue;
            }
            return { ok: false as const, error };
          }
          let targetDesc = "broken";
          try {
            const real = fs.realpathSync(child);
            const targetStat = fs.statSync(real, { bigint: true });
            targetDesc = `${real}\0${statTag(targetStat)}`;
          } catch (error) {
            if (!isBrokenSymlinkTarget(error)) {
              return { ok: false as const, error };
            }
          }
          hasher.update(
            `L\0${rel}\0${statTag(lstat)}\0${link}\0${targetDesc}\n`,
          );
          continue;
        }
        if (lstat.isDirectory()) {
          hasher.update(`D\0${rel}\n`);
          subdirs.push([child, rel]);
          continue;
        }
        hasher.update(`F\0${rel}\0${statTag(lstat)}\n`);
      }
      for (let i = subdirs.length - 1; i >= 0; i -= 1) {
        const sub = subdirs[i];
        if (sub !== undefined) stack.push(sub);
      }
    }
    return { ok: true as const, value: `sha256:${hasher.digest("hex")}` };
  }).pipe(
    Effect.catchIf(
      (error): error is "absent" => error === "absent",
      () => Effect.succeed({ ok: true as const, value: "absent" }),
    ),
  );
  if (!outcome.ok) {
    return yield* new PullError({ message: osErrorText(outcome.error) });
  }
  return outcome.value;
});

const readBrowserExecutableStamp = Effect.fnUntraced(function* (
  home: string,
): Effect.fn.Return<unknown, PullError> {
  const configPath = path.join(home, ".agent-browser", "config.json");
  const raw = yield* tryFs(() => fs.readFileSync(configPath, "utf8")).pipe(
    Effect.catchIf(
      (error): error is "absent" => error === "absent",
      () => Effect.succeed(null),
    ),
  );
  if (raw === null) return "absent";
  const parsed = yield* Effect.try({
    try: () => decodeJson(raw),
    catch: (error) => new PullError({ message: osErrorText(error) }),
  }).pipe(Effect.orElseSucceed(() => null));
  if (parsed === null) return "unreadable";
  const executablePath =
    isPlainRecord(parsed) && typeof parsed["executablePath"] === "string"
      ? parsed["executablePath"]
      : null;
  if (executablePath === null || executablePath.length === 0) {
    return "unset";
  }
  return {
    path: executablePath,
    stamp: yield* readEntryStamp(executablePath),
    // A macOS app keeps its version here, two folders above its program.
    appInfo: yield* readEntryStamp(
      path.join(path.dirname(executablePath), "..", "Info.plist"),
    ),
  };
});

/** Fingerprint of the installed tools and their wrappers/configs. Returns null on unexpected read error (fail closed).
 * It can't see everything that the check tests, such as a stopped proxy, so TOOL_CHECK_MAX_AGE_MS limits each skip. */
export const installedToolsFingerprint = Effect.fnUntraced(function* (
  options: PullOptions,
  state: string,
  context: ToolCheckSkipContext,
) {
  return yield* Effect.gen(function* () {
    const { home, systemRoot = "/" } = options;
    const pathTools: Record<string, unknown> = {};
    for (const tool of FINGERPRINT_PATH_TOOLS) {
      const found = which(tool, {
        env: options.env,
        includeCurrentDirectory: false,
      });
      pathTools[tool] =
        found === null
          ? "absent"
          : { path: found, stamp: yield* readEntryStamp(found) };
    }
    const snapshot = {
      bun: {
        path: process.execPath,
        stamp: yield* readEntryStamp(process.execPath),
      },
      pathTools,
      browser: yield* readBrowserExecutableStamp(home),
      miseConfig: yield* readSmallFileDigest(
        path.join(home, ".config", "mise", "config.toml"),
      ),
      miseLocalConfig: yield* readSmallFileDigest(
        path.join(home, ".config", "mise", "config.local.toml"),
      ),
      miseInstalled: yield* readSmallFileDigest(
        path.join(state, "mise-installed.sha256"),
      ),
      miseInstalls: yield* readTreeStamps(
        path.join(home, ".local", "share", "mise", "installs"),
      ),
      miseShims: yield* readTreeStamps(
        path.join(home, ".local", "share", "mise", "shims"),
      ),
      localBin: yield* readTreeStamps(path.join(home, ".local", "bin")),
      // These update themselves between releases. Only `bin` of the proxy, because
      // its sign-ins and logs beside it change all the time.
      ardia: yield* readTreeStamps(path.join(systemRoot, "usr/lib/ardia")),
      accountProxy: yield* readTreeStamps(
        path.join(home, ".local", "share", "cliproxyapi", "bin"),
      ),
      // Pacman adds or removes a folder here with every package that it changes,
      // which covers git, bash, curl and the libraries.
      systemPackages: yield* readEntryStamp(
        path.join(systemRoot, "var/lib/pacman/local"),
      ),
      bunLockPublic: yield* readSmallFileDigest(
        path.join(state, "bun-lock-public.sha256"),
      ),
      bunLockPrivate: yield* readSmallFileDigest(
        path.join(state, "bun-lock-private.sha256"),
      ),
      configs: {
        claudeSettings: yield* readEntryStamp(
          path.join(home, ".claude", "settings.json"),
        ),
        codexHooks: yield* readEntryStamp(
          path.join(home, ".codex", "hooks.json"),
        ),
        codexConfig: yield* readEntryStamp(
          path.join(home, ".codex", "config.toml"),
        ),
        agentBrowserConfig: yield* readEntryStamp(
          path.join(home, ".agent-browser", "config.json"),
        ),
        agentBunLock: yield* readEntryStamp(
          path.join(home, ".config", "agent-bun", "bun.lock"),
        ),
        bashEnv: yield* readEntryStamp(
          path.join(home, ".config", "agent-env", "bash-env"),
        ),
      },
      agentBundle: context.agentBundleDigest,
      hooksReconcile: context.hooksReconcileDetail,
    };
    return yield* Effect.try({
      try: () => bytesDigest(stringifyCanonicalJson(snapshot)),
      catch: (error) => new PullError({ message: osErrorText(error) }),
    });
  }).pipe(Effect.orElseSucceed(() => null));
});

export function installedCheckFor(
  options: PullOptions,
  release: ReleaseCommits,
) {
  const privateRoot = options.privateRoot;
  if (
    privateRoot === null ||
    release.private === null ||
    options.platform === "win32"
  ) {
    return null;
  }
  const script = path.join(privateRoot, INSTALLED_CHECK_SCRIPT);
  if (!isFile(script)) {
    return null;
  }
  const state = stateFolder(options.home);
  // A checker can write installed-check.json before failing. Only the pull
  // publishes a result after the process has exited.
  const file = path.join(state, "last-tool-check.json");
  const stateFile = path.join(state, "tool-check-state.json");
  const record = Effect.fnUntraced(function* (
    findings: typeof InstalledCheckOutput.Type | null,
  ) {
    const at = DateTime.formatIso(yield* DateTime.now);
    const result =
      findings === null
        ? { status: "incomplete" }
        : { broken: findings.broken, unclear: findings.unclear ?? [] };
    yield* Effect.try({
      try: () =>
        writeAtomicFileSync(
          file,
          `${jsonText({ ...release, at, ...result }, 2)}\n`,
          {
            mode: 0o600,
            runRename: (publish) => whileHeld(publish),
          },
        ),
      catch: (error) =>
        new PullError({ message: `${file}: ${osErrorText(error)}` }),
    });
    return at;
  });
  const saveState = Effect.fnUntraced(function* (
    toolsDigest: string | null,
    checkedAt: string,
  ) {
    if (toolsDigest === null || release.private === null) {
      return;
    }
    const payload: typeof ToolCheckState.Type = {
      schema: TOOL_CHECK_STATE_SCHEMA,
      public: release.public,
      private: release.private,
      toolsDigest,
      checkedAt,
    };
    yield* Effect.try({
      try: () =>
        writeAtomicFileSync(stateFile, `${jsonText(payload, 2)}\n`, {
          mode: 0o600,
          runRename: (publish) => whileHeld(publish),
        }),
      catch: (error) => new PullError({ message: osErrorText(error) }),
    }).pipe(Effect.ignore);
  });
  const clearState = () =>
    Effect.try({
      try: () => {
        fs.rmSync(stateFile, { force: true });
      },
      catch: (error) => new PullError({ message: osErrorText(error) }),
    }).pipe(Effect.ignore);
  const canSkip = Effect.fnUntraced(function* (context: ToolCheckSkipContext) {
    const toolsDigest = yield* installedToolsFingerprint(
      options,
      state,
      context,
    );
    if (
      options.fullAudit === true ||
      context.changed ||
      toolsDigest === null ||
      release.private === null
    ) {
      return { skip: false as const, toolsDigest };
    }
    const priorBytes = yield* contents(file).pipe(
      Effect.orElseSucceed(() => null),
    );
    const stateBytes = yield* contents(stateFile).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (priorBytes === null || stateBytes === null) {
      return { skip: false as const, toolsDigest };
    }
    const prior = decodePassedToolCheck(utf8(priorBytes));
    const saved = decodeToolCheckState(utf8(stateBytes));
    if (Option.isNone(prior) || Option.isNone(saved)) {
      return { skip: false as const, toolsDigest };
    }
    const checkedMs = Option.map(
      DateTime.make(saved.value.checkedAt),
      DateTime.toEpochMillis,
    );
    const ageMs =
      (yield* Clock.currentTimeMillis) -
      Option.getOrElse(checkedMs, () => Number.NaN);
    if (
      ageMs >= 0 &&
      ageMs < TOOL_CHECK_MAX_AGE_MS &&
      prior.value.public === release.public &&
      prior.value.private === release.private &&
      prior.value.broken.length === 0 &&
      prior.value.unclear.length === 0 &&
      saved.value.public === release.public &&
      saved.value.private === release.private &&
      saved.value.toolsDigest === toolsDigest
    ) {
      return {
        skip: true as const,
        checkedAt: saved.value.checkedAt,
        toolsDigest,
      };
    }
    return { skip: false as const, toolsDigest };
  });
  return {
    cwd: privateRoot,
    cmd: [
      process.execPath,
      "--no-env-file",
      script,
      "--release",
      release.public,
      release.private,
    ],
    record,
    saveState,
    clearState,
    canSkip,
  };
}

export const checkInstalledTools = Effect.fn("checkInstalledTools")(function* (
  options: PullOptions,
  check: NonNullable<ReturnType<typeof installedCheckFor>>,
  toolsDigest: string | null = null,
) {
  const timeoutSeconds =
    options.installedCheckTimeoutSeconds ?? INSTALLED_CHECK_TIMEOUT_SECONDS;
  const result = yield* runTree({
    cmd: check.cmd,
    cwd: check.cwd,
    env: { ...options.env, HOME: options.home },
    timeoutSeconds,
    stdout: "pipe",
    stderr: "pipe",
    stopWithCaller: true,
    graceSeconds: INSTALLED_CHECK_GRACE_SECONDS,
  }).pipe(
    Effect.catchTags({
      TreeTimeoutError: () =>
        Effect.succeed(`timed out after ${String(timeoutSeconds)} seconds`),
      TreeSpawnError: (error) =>
        Effect.succeed(`did not start: ${error.message}`),
    }),
  );
  let unchecked: string;
  if (typeof result === "string") {
    unchecked = result;
  } else {
    const found = decodeInstalledCheckOutput(decodeTrimmedText(result.stdout));
    if (result.exitCode === 0 && Result.isSuccess(found)) {
      const checkedAt = yield* check.record(found.success);
      const { summary, broken } = found.success;
      const unclear = found.success.unclear ?? [];
      if (broken.length === 0 && unclear.length === 0) {
        yield* check.saveState(toolsDigest, checkedAt);
      } else {
        yield* check.clearState();
      }
      yield* options.say.out(`Installed tools checked: ${summary}`);
      for (const line of broken) {
        yield* options.say.err(`Installed tool broken: ${line}`);
      }
      if (broken.length > 0) {
        yield* options.say.err(
          "Dotfiles pull: the release is installed, but the tools above fail a real command; the next pull checks them again",
        );
      }
      return {
        outcome: broken.length > 0 ? "failed" : "done",
        detail: [summary, ...broken].join("; "),
        left: broken.length > 0,
        attention: broken,
      } as const;
    }
    unchecked =
      decodeTrimmedText(result.stderr) ||
      `exited ${String(result.exitCode)} without findings`;
  }
  yield* check.clearState();
  yield* options.say.err(`Installed tools not checked: ${unchecked}`);
  return {
    outcome: "failed",
    detail: unchecked,
    left: true,
    attention: [`not checked: ${unchecked}`],
  } as const;
});

/** Warnings only: the update stays as good as it was. */
export const warnAboutShadowed = Effect.fn("warnAboutShadowed")(function* (
  options: PullOptions,
) {
  const { programs, settings, unchecked } = yield* findShadowed(options);
  const shadowed = [...programs, ...settings];
  const attention = [
    ...shadowed.map((line) => `Not what the release chose: ${line}`),
    ...unchecked.map((line) => `Chosen versions not checked: ${line}`),
  ];
  for (const line of attention) {
    yield* options.say.err(line);
  }
  if (programs.length > 0) {
    yield* options.say.err(
      "Dotfiles pull: the programs above were left as they are. Remove or update the copy that comes first, or put mise's folders ahead of it on PATH. Link a Docker plugin to its shim in ~/.local/share/mise/shims, which follows the chosen version. If a copy comes first on purpose, add its tool to disable_tools under [settings] in ~/.config/mise/config.local.toml",
    );
  }
  return {
    outcome:
      shadowed.length > 0 ? "left" : unchecked.length > 0 ? "skipped" : "done",
    detail: attention.length > 0 ? attention.join("; ") : undefined,
    attention,
  } as const;
});

/** A warning only, because an old schedule still pulls. Installing it is left to a person, since that starts a pull. */
export const warnAboutSchedule = Effect.fn("warnAboutSchedule")(function* (
  options: PullOptions,
) {
  const warning = yield* outdatedSchedule(options.platform, options.home).pipe(
    Effect.map((found) =>
      found === null
        ? null
        : `The installed schedule is not the one that this release writes: ${found.files.join(", ")} · run \`${found.install}\``,
    ),
    Effect.catch(({ message }) =>
      Effect.succeed(`The installed schedule could not be read: ${message}`),
    ),
  );
  if (warning !== null) yield* options.say.err(warning);
  return warning;
});

export const pointMcpServers = Effect.fn("pointMcpServers")(function* (
  options: PullOptions,
  state: string,
  activeProfile: HostProfile | undefined,
) {
  const privateRoot = options.privateRoot;
  if (
    privateRoot === null ||
    (options.platform !== "linux" && options.platform !== "darwin") ||
    !profileHasCapability(activeProfile, "cua", true)
  ) {
    return null;
  }
  const outcome = yield* reconcileMcpServers(privateRoot, options.home, state, {
    apply: options.apply,
    env: options.env,
    lockPauseMs: options.mcpLockPauseMs,
  }).pipe(Effect.catch((error) => Effect.succeed(error.message)));
  if (typeof outcome === "string") {
    yield* options.say.err(`MCP servers not pointed: ${outcome}`);
    return {
      outcome: "failed",
      detail: outcome,
      left: true,
      attention: [outcome],
    } as const;
  }
  if (outcome === null) {
    return null;
  }
  const lines = mcpLines(outcome, options.apply);
  const edits =
    outcome.removed.length + outcome.changed.length + outcome.hidden.length;
  for (const line of lines) {
    yield* (
      line.startsWith("MCP server left") ? options.say.err : options.say.out
    )(line);
  }
  return {
    outcome: outcome.left.length > 0 ? "left" : edits > 0 ? "changes" : "done",
    detail: `${String(edits)} changed, ${String(outcome.left.length)} left`,
    left: outcome.left.length > 0 || (!options.apply && edits > 0),
    attention: options.apply ? lines.slice(edits) : lines,
  } as const;
});

export const writeAppliedReceipt = Effect.fn("writeAppliedReceipt")(function* (
  state: string,
  commits: ReleaseCommits,
) {
  const receipt = path.join(state, "last-applied.json");
  const before = yield* contents(receipt);
  const previous = yield* Effect.try({
    try: (): unknown => (before === null ? {} : decodeJson(utf8(before))),
    catch: (error) =>
      new PullError({ message: `${receipt}: ${osErrorText(error)}` }),
  });
  if (!isPlainRecord(previous)) {
    return yield* new PullError({
      message: `${receipt}: holds no table of commits`,
    });
  }
  if (
    previous["public"] === commits.public &&
    previous["private"] === commits.private &&
    previous["toolsInstalled"] === true
  ) {
    return;
  }
  const at = isoUtcMicros(yield* wallClockNanos);
  yield* new Files(path.join(state, "receipt-backups")).write(
    receipt,
    new TextEncoder().encode(
      `${jsonText({ at, ...commits, toolsInstalled: true }, 2)}\n`,
    ),
    before,
  );
});
