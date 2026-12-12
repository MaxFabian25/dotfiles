// The plan a sync reviews before it applies anything: drift's comparison, with every artifact the engine
// owns judged against the receipt of what this device accepted instead of against the lock alone.
import * as fs from "node:fs";
import * as path from "node:path";
import { ProcessLock } from "@dotfiles/platform";
import { Clock, Effect, Exit, Schema } from "effect";
import type { HeldMoveError, SyncWarning } from "./accepted-apply.ts";
import { AcceptedInstallations } from "./accepted-installations.ts";
import type {
  AcceptedInstallationsOptions,
  RuntimeValidator,
} from "./accepted-installations.ts";
import { projectClaude } from "./claude-host.ts";
import { inspectCodexRuntime } from "./codex-runtime.ts";
import { observeCodex, projectCodex, readApprovedHooks } from "./codex-host.ts";
import { observeClaude } from "./claude-host.ts";
import { setupForPlatform, staleEntries } from "./description.ts";
import type { Setup } from "./description.ts";
import {
  diffSetup,
  toPlainValue,
  driftDifferences,
  expectedUnmanaged,
  verdictOf,
} from "./drift.ts";
import type { DeviceInfo, Difference, DiffResult } from "./drift.ts";
import { factKeyId, requestOf } from "./host-state.ts";
import type { FactSet, Host, Observation, Surface } from "./host-state.ts";
import type { TreeHashOptions } from "./host-observation.ts";
import { lockHeldText, osErrorText } from "./portable.ts";
import type { HeldRetries } from "./portable.ts";
import { comparisonKey } from "./python-canonical.ts";
import { inspectProfilePlugins } from "./profile-plugins.ts";
import type { Mirror } from "./profile-plugins.ts";
import { PackageBuilder } from "./recipe-builder.ts";
import { validateRuntime } from "./runtime-validation.ts";
import { backupDirectory } from "./sync-files.ts";
import { HostApply } from "./sync-hosts.ts";
import type { RuntimeInstaller } from "./sync-hosts.ts";

export interface Plan {
  readonly result: DiffResult;
  readonly observations: Readonly<Partial<Record<Host, Observation>>>;
  // Drift sync fixes, in the order it applies them.
  readonly changes: ReadonlyArray<Difference>;
  // Attention rows: nothing applies while any is left.
  readonly blocked: ReadonlyArray<Difference>;
  // Extra items that no entry names, which sync leaves alone.
  readonly unmanaged: ReadonlyArray<Difference>;
  readonly configurations: boolean;
  // Unmanaged, and named in this platform's device list.
  readonly expected: ReadonlyArray<Difference>;
  readonly profileMirrors: ReadonlyArray<Mirror>;
}

// 0 in step, 1 managed changes remain, 2 blocked, 3 a source could not be read.
export function planExitCode(plan: Plan): 0 | 1 | 2 | 3 {
  if (plan.blocked.length > 0) {
    return plan.blocked.some((d) => d.kind === "incomplete") ? 3 : 2;
  }
  return plan.changes.length > 0 ? 1 : 0;
}

// The line a sync prints under its plan.
export function planSummary(plan: Plan): string {
  const expected =
    plan.expected.length > 0
      ? `, plus ${String(plan.expected.length)} this device is expected to have`
      : "";
  return `Managed changes: ${String(plan.changes.length)}; blocking issues: ${String(plan.blocked.length)}; unmanaged differences left untouched: ${String(plan.unmanaged.length)}${expected}.`;
}

// The surfaces whose drift rows the accepted installations replace.
const OWNED_SURFACES: ReadonlySet<Surface> = new Set<Surface>([
  "tree",
  "agent",
  "loose_skill",
  "rules",
]);

export interface PlanOptions extends AcceptedInstallationsOptions {
  readonly treeOptions?: TreeHashOptions | undefined;
  readonly observations?:
    Readonly<Partial<Record<Host, Observation>>> | undefined;
  readonly validate?: RuntimeValidator | undefined;
  // How to ask a Codex home which plugin hooks it trusts; null skips account-home hook checks.
  readonly approvedHooks?:
    ((home: string) => ReturnType<typeof readApprovedHooks>) | null | undefined;
  readonly runtimeMachine?: string | undefined;
}

export const planSync = Effect.fn("planSync")(function* (
  setup: Setup,
  device: DeviceInfo,
  options?: PlanOptions,
) {
  const configured = options?.configurations ?? true;
  const projected = setupForPlatform(setup, device.platform);
  const projects = new Map<Host, FactSet>();
  const observations: Partial<Record<Host, Observation>> = {};
  for (const state of device.hosts) {
    const facts =
      state.host === "codex"
        ? projectCodex(projected)
        : projectClaude(projected);
    projects.set(state.host, facts);
    const given = options?.observations?.[state.host];
    observations[state.host] =
      given ??
      (state.host === "codex"
        ? yield* observeCodex(
            device.roots,
            state.cli,
            requestOf(facts),
            options?.treeOptions,
          )
        : yield* observeClaude(
            device.roots,
            state.cli,
            requestOf(facts),
            options?.treeOptions,
          ));
  }
  const diff = yield* diffSetup(setup, device, {
    observations,
    treeOptions: options?.treeOptions,
  });
  const owner = new AcceptedInstallations(projected, device, options);
  const validate: RuntimeValidator =
    options?.validate ??
    ((configurations, roots) =>
      validateRuntime(configurations, roots, { proposed: false }));
  const inspected = yield* owner.inspect(observations, validate);
  let owned: Array<Difference> = [...inspected.differences];
  const codexObservation = observations.codex;
  if (codexObservation !== undefined) {
    owned.push(
      ...(yield* inspectCodexRuntime(
        projected.runtime,
        device.roots,
        codexObservation.offered,
        options?.runtimeMachine,
        codexObservation.unknown,
      )),
    );
  }
  const codexCli = device.hosts.find((state) => state.host === "codex")?.cli;
  const approved =
    options?.approvedHooks !== undefined
      ? options.approvedHooks
      : codexCli !== undefined
        ? (home: string) => readApprovedHooks(codexCli, device.roots.home, home)
        : null;
  const profile = yield* inspectProfilePlugins(
    projected,
    device.roots,
    setup.accountHomes[device.deviceList] ?? [],
    (identity) => owner.accepted(identity),
    approved,
  );
  owned.push(...profile.differences);
  const stale = staleEntries(setup);
  const managed = new Set<string>();
  for (const facts of projects.values()) {
    for (const fact of facts.values()) {
      if (
        (fact.entry === null || !stale.has(fact.entry)) &&
        OWNED_SURFACES.has(fact.key.surface)
      ) {
        managed.add(factKeyId(fact.key));
      }
    }
  }
  owned = owned.filter((d) => d.entry === null || !stale.has(d.entry.name));
  const retained = diff.differences.filter(
    (d) => d.key === null || !managed.has(factKeyId(d.key)),
  );
  const all = [...retained, ...owned];
  const unmanagedAll = all.filter(
    (d) => d.kind === "extra" && d.entry === null,
  );
  const { known, notes } = expectedUnmanaged(
    setup.expectedUnmanaged[device.deviceList] ?? [],
    unmanagedAll,
    device.deviceList,
    new Set(device.hosts.map((state) => state.host)),
  );
  const result: DiffResult = {
    ...diff,
    differences: all.filter((d) => !known.has(d)),
    notes: [...diff.notes, ...notes, ...profile.notes],
  };
  const unmanaged = unmanagedAll.filter((d) => !known.has(d));
  const unmanagedSet = new Set(unmanaged);
  return {
    result,
    observations,
    changes: driftDifferences(result).filter((d) => !unmanagedSet.has(d)),
    blocked: result.differences.filter(
      (d) => verdictOf(d.kind) === "attention",
    ),
    unmanaged,
    configurations: configured,
    expected: [...known],
    profileMirrors: profile.mirrors,
  } satisfies Plan;
});

/** A sync that stops before it writes, with the text sync.py prints after `Sync stopped:`. */
export class SyncApplyError extends Schema.TaggedError<
  SyncApplyError,
  { readonly brand: unique symbol }
>()("SyncApplyError", { message: Schema.String }) {}

const blockedSync = () =>
  new SyncApplyError({
    message:
      "Sync is blocked by incomplete reads, stale locks, conflicts, local edits, hook approvals or hosts that are not installed; no host files changed, and each attention row names its fix",
  });

type Move = readonly [from: string, to: string];

function moveEditedCopies(
  paths: ReadonlyArray<string>,
  folder: string,
  moved: Array<Move>,
): void {
  const moves = paths.map((from, index): Move => [
    from,
    path.join(
      folder,
      `${String(index + 1).padStart(4, "0")}-${path.basename(from)}`,
    ),
  ]);
  fs.mkdirSync(path.dirname(folder), { recursive: true, mode: 0o700 });
  fs.mkdirSync(folder, { mode: 0o700 });
  const origins = Object.fromEntries(
    moves.map(([from, to]) => [path.basename(to), from]),
  );
  fs.writeFileSync(
    path.join(folder, "moved.json"),
    `${JSON.stringify(origins, null, 2)}\n`,
    { mode: 0o600 },
  );
  for (const move of moves) {
    fs.renameSync(...move);
    moved.push(move);
  }
}

// An apply can stop after a partial move, validation, or a host write. Restore
// missing paths in reverse order without displacing a new copy or a dangling link.
function finishMoves(
  moved: ReadonlyArray<Move>,
  failed: boolean,
  options?: ApplySyncOptions,
): void {
  for (const [from, to] of moved.toReversed()) {
    if (failed) {
      try {
        if (fs.lstatSync(from, { throwIfNoEntry: false }) === undefined) {
          fs.renameSync(to, from);
          continue;
        }
      } catch (error) {
        (options?.warn ?? console.error)(
          `Could not restore ${from} from ${to}: ${osErrorText(error)}`,
        );
      }
    }
    options?.backupEdits?.(from, to);
  }
}

export interface ApplyResult {
  // The plan made again after the apply.
  readonly plan: Plan;
  // The run's backup folder, when it kept anything there.
  readonly backup: string | null;
  // The moves Windows refused, which the next sync tries again.
  readonly held: ReadonlyArray<HeldMoveError>;
}

export interface ApplySyncOptions extends PlanOptions {
  // Opt in to backing up edits by providing a destination for the move notices.
  // Callers that cannot report backups keep the read-only plan's blockers.
  readonly backupEdits?: (from: string, to: string) => void;
  readonly builder?: PackageBuilder | undefined;
  readonly installTools?: Effect.Effect<void, Error> | undefined;
  readonly installRuntime?: RuntimeInstaller | undefined;
  // The proposed runtime configuration's validation; validateRuntime with proposed by default.
  readonly validateProposed?: RuntimeValidator | undefined;
  readonly warn?: SyncWarning | undefined;
  readonly held?: HeldRetries | undefined;
  // What the lock's holder note names this run as.
  readonly command?: string | undefined;
  // What each plan made under the lock observes, read again for each; the hosts' own CLIs when not given.
  readonly observe?:
    (() => Readonly<Partial<Record<Host, Observation>>>) | undefined;
}

// A difference as Python's dataclass equality compares it: every field, values and causes included.
function differenceKey(difference: Difference): string {
  const cause = difference.cause;
  return comparisonKey({
    kind: difference.kind,
    key: difference.key === null ? null : factKeyId(difference.key),
    expected: toPlainValue(difference.expected),
    observed: toPlainValue(difference.observed),
    entry: difference.entry,
    follows: difference.follows === null ? null : factKeyId(difference.follows),
    host: difference.host,
    detail: difference.detail,
    cause:
      cause === null
        ? null
        : {
            source: cause.source,
            reason: cause.reason,
            surfaces: [...cause.surfaces].sort(),
            subjects:
              cause.subjects === null ? null : [...cause.subjects].sort(),
            missingTree:
              cause.missingTree === null ? null : factKeyId(cause.missingTree),
          },
  });
}

/** device_sync.apply: under the sync lock, the plan made again and compared with the reviewed one, then each host
 * step, then the plan once more. */
export const applySync = Effect.fn("applySync")(function* (
  setup: Setup,
  device: DeviceInfo,
  current: Plan,
  options?: ApplySyncOptions,
) {
  if (
    current.blocked.length > 0 &&
    (options?.backupEdits === undefined ||
      current.blocked.some((row) => row.kind !== "local-edit"))
  ) {
    return yield* blockedSync();
  }
  if (current.changes.length === 0 && current.blocked.length === 0) {
    return { plan: current, backup: null, held: [] } satisfies ApplyResult;
  }
  const configurations = options?.configurations ?? current.configurations;
  if (configurations !== current.configurations) {
    return yield* new SyncApplyError({
      message: "The apply configuration scope must match the reviewed plan",
    });
  }
  const planOptions = (): PlanOptions => ({
    ...options,
    configurations,
    observations: options?.observe?.(),
  });
  const lockPath = path.join(device.roots.codexHome, "dotfiles", "sync.lock");
  const lock = yield* ProcessLock;
  const moved: Array<Move> = [];
  const body = Effect.gen(function* () {
    const checked = yield* planSync(setup, device, planOptions());
    const before = current.result.differences.map(differenceKey);
    const now = checked.result.differences.map(differenceKey);
    if (
      before.length !== now.length ||
      before.some((key, at) => key !== now[at])
    ) {
      return yield* new SyncApplyError({
        message:
          "The device changed after planning; run sync again to review its current state",
      });
    }
    const epochNanos = yield* Clock.currentTimeNanos;
    const projected = setupForPlatform(setup, device.platform);
    let ready = checked;
    if (checked.blocked.length > 0) {
      const owner = new AcceptedInstallations(projected, device, {
        configurations,
      });
      const paths = owner.editedPaths(checked.observations);
      if (paths.length !== checked.blocked.length) {
        return yield* blockedSync();
      }
      const folder = path.join(
        backupDirectory(device.roots, epochNanos),
        "edited",
      );
      yield* Effect.try({
        try: () => moveEditedCopies(paths, folder, moved),
        catch: (error) =>
          new SyncApplyError({
            message: `Could not move an edited copy to ${folder}: ${osErrorText(error)}`,
          }),
      });
      ready = yield* planSync(setup, device, planOptions());
      if (ready.blocked.length > 0) {
        return yield* new SyncApplyError({
          message: `Sync is blocked after backing up edits: ${ready.blocked.map((d) => d.detail).join("; ")}`,
        });
      }
    }
    const builder =
      options?.builder ??
      new PackageBuilder(setup, device.roots, device.roots.engine);
    const operation = new HostApply(projected, device, ready, builder, {
      epochNanos,
      installTools: options?.installTools,
      installRuntime: options?.installRuntime,
      warn: options?.warn,
      held: options?.held,
    });
    const validate: RuntimeValidator =
      options?.validateProposed ??
      ((items, roots) => validateRuntime(items, roots, { proposed: true }));
    yield* Effect.gen(function* () {
      yield* operation.prepare(validate);
      yield* operation.run();
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          operation.close();
        }),
      ),
    );
    const after = yield* planSync(setup, device, planOptions());
    const backup = operation.files.backup;
    return {
      plan: after,
      backup: fs.existsSync(backup) ? backup : null,
      held: [...operation.held],
    } satisfies ApplyResult;
  }).pipe(
    Effect.onExit((exit) =>
      Effect.sync(() =>
        finishMoves(
          moved,
          Exit.isFailure(exit) ||
            exit.value.held.length > 0 ||
            exit.value.plan.blocked.length > 0,
          options,
        ),
      ),
    ),
  );
  return yield* lock
    .withLock(lockPath, body, {
      record: { command: options?.command ?? "dotfiles sync --apply" },
    })
    .pipe(
      Effect.catchTag("LockHeldError", () =>
        Effect.fail(new SyncApplyError({ message: lockHeldText(lockPath) })),
      ),
    );
});
