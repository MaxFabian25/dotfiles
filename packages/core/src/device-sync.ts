// The plan a sync reviews before it applies anything: drift's comparison, with every artifact the engine
// owns judged against the receipt of what this device accepted instead of against the lock alone.
import * as fs from "node:fs";
import * as path from "node:path";
import { CommandRunner, ProcessLock } from "@dotfiles/platform";
import { Clock, Effect, Exit, Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import { AcceptedApply } from "./accepted-apply.ts";
import type {
  HeldMoveError,
  SyncWarning,
  UnreadSources,
} from "./accepted-apply.ts";
import { AcceptedInstallations } from "./accepted-installations.ts";
import type {
  AcceptedInstallationsOptions,
  EditedFolder,
  RuntimeValidator,
} from "./accepted-installations.ts";
import { projectClaude } from "./claude-host.ts";
import { inspectCodexRuntime } from "./codex-runtime.ts";
import {
  OldPlugins,
  observeCodex,
  projectCodex,
  readApprovedHooks,
  renewHookTrust,
} from "./codex-host.ts";
import type { CodexProcesses } from "./codex-host.ts";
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
import { defaultHostProfile } from "./host-profile.ts";
import {
  codexPluginLeftAlone,
  factKeyId,
  isLeftAlone,
  requestOf,
} from "./host-state.ts";
import type {
  FactKey,
  FactSet,
  Host,
  Observation,
  Surface,
} from "./host-state.ts";
import { UnreadError } from "./host-observation.ts";
import type { TreeHashOptions } from "./host-observation.ts";
import { PYTHON_CACHE } from "./installed-image.ts";
import type { ImageCacheOptions } from "./installed-image.ts";
import { lockHeldText } from "./portable.ts";
import type { HeldRetries } from "./portable.ts";
import { comparisonKey } from "./canonical-intent.ts";
import { inspectProfilePlugins, profiles } from "./profile-plugins.ts";
import type { Mirror } from "./profile-plugins.ts";
import { PackageBuilder } from "./recipe-builder.ts";
import { validateRuntime } from "./runtime-validation.ts";
import { STEPS, stopOf, stopText } from "./stop-steps.ts";
import { backupDirectory, failureText } from "./sync-files.ts";
import { HostApply } from "./sync-hosts.ts";
import type { RuntimeInstaller } from "./sync-hosts.ts";

export interface PlanTimings {
  readonly totalMs: number;
  readonly hostReadsMs: Readonly<Partial<Record<Host, number>>>;
  readonly diffMs: number;
  readonly inspectMs: number;
  readonly codexRuntimeMs?: number | undefined;
  readonly profilePluginsMs: number;
  readonly profileHooksMs?: number | undefined;
}

export interface Plan {
  readonly result: DiffResult;
  readonly observations: Readonly<Partial<Record<Host, Observation>>>;
  // Drift sync fixes, in the order it applies them.
  readonly changes: ReadonlyArray<Difference>;
  // Attention rows: nothing applies while any is left.
  readonly blocked: ReadonlyArray<Difference>;
  // What the host's online catalog did not answer for. Sync writes nothing about these and does the rest.
  readonly unread: ReadonlyArray<Difference>;
  // Extra items that no entry names, which sync leaves alone.
  readonly unmanaged: ReadonlyArray<Difference>;
  readonly configurations: boolean;
  // Unmanaged, and named in this platform's device list.
  readonly expected: ReadonlyArray<Difference>;
  // The globs of the host profile and of this platform's device list.
  readonly accountHomes: ReadonlyArray<string>;
  readonly profileMirrors: ReadonlyArray<Mirror>;
  readonly timings: PlanTimings;
}

const elapsedMs = (started: number, now: number): number =>
  Math.max(0, Math.round(now - started));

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
  const unread =
    plan.unread.length > 0
      ? `; not checked: ${String(plan.unread.length)}`
      : "";
  return `Managed changes: ${String(plan.changes.length)}; blocking issues: ${String(plan.blocked.length)}; unmanaged differences left untouched: ${String(plan.unmanaged.length)}${expected}${unread}.`;
}

/** The retired plugins and marketplaces that a device still has, each with the skill switches that go with it. One that
 * only an entry in the app's files still names counts too: a sync can have stopped after its uninstall. */
function retiredDifferences(
  retired: ReadonlyArray<FactKey>,
  observations: Readonly<Partial<Record<Host, Observation>>>,
): ReadonlyArray<Difference> {
  const ids = new Set(retired.map(factKeyId));
  return Object.values(observations).flatMap((observation) =>
    [
      ...observation.facts.values(),
      ...retired
        .filter((key) => {
          const id = factKeyId(key);
          return (
            observation.named?.has(id) === true && !observation.facts.has(id)
          );
        })
        .map((key) => ({ key, value: null, follows: null })),
    ]
      .filter(
        ({ key, follows }) =>
          !isLeftAlone(observation, key) &&
          (ids.has(factKeyId(key)) ||
            (key.surface === "skill" &&
              follows !== null &&
              ids.has(factKeyId(follows)))),
      )
      .map(({ key, value }): Difference => ({
        kind: "extra",
        key,
        expected: null,
        observed: value,
        entry: null,
        follows: null,
        host: null,
        detail: "retired",
        cause: null,
      })),
  );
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
  /** As in diffSetup. */
  readonly allowUncommitted?: boolean | undefined;
}

export const planSync = Effect.fn("planSync")(function* (
  setup: Setup,
  device: DeviceInfo,
  options?: PlanOptions,
) {
  const planStarted = yield* Clock.currentTimeMillis;
  const configured = options?.configurations ?? true;
  const activeProfile =
    options?.profile ?? defaultHostProfile(device.platform, device.wsl);
  const projected = setupForPlatform(setup, device.platform, {
    profile: activeProfile,
    machine: options?.runtimeMachine,
  });
  const projects = new Map<Host, FactSet>();
  const observations: Partial<Record<Host, Observation>> = {};
  const hostReadsMs: Partial<Record<Host, number>> = {};
  for (const state of device.hosts) {
    const facts =
      state.host === "codex"
        ? projectCodex(projected)
        : projectClaude(projected);
    projects.set(state.host, facts);
    const given = options?.observations?.[state.host];
    const hostStarted = yield* Clock.currentTimeMillis;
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
    hostReadsMs[state.host] = elapsedMs(
      hostStarted,
      yield* Clock.currentTimeMillis,
    );
  }
  const diffStarted = yield* Clock.currentTimeMillis;
  const diff = yield* diffSetup(setup, device, {
    observations,
    treeOptions: options?.treeOptions,
    profile: activeProfile,
    machine: options?.runtimeMachine,
    allowUncommitted: options?.allowUncommitted,
  });
  const diffMs = elapsedMs(diffStarted, yield* Clock.currentTimeMillis);
  const fullAudit = options?.treeOptions?.snapshotOptions?.full === true;
  const imageCache: ImageCacheOptions | undefined =
    options?.treeOptions?.cache !== undefined
      ? {
          cache: options.treeOptions.cache,
          full: fullAudit,
          nowNs: yield* Clock.currentTimeNanos,
        }
      : options?.imageCache;
  const owner = new AcceptedInstallations(projected, device, {
    ...options,
    imageCache,
  });
  const validate: RuntimeValidator =
    options?.validate ??
    ((configurations, roots) =>
      validateRuntime(configurations, roots, { proposed: false }));
  const inspectStarted = yield* Clock.currentTimeMillis;
  const inspected = yield* owner.inspect(observations, validate);
  const inspectMs = elapsedMs(inspectStarted, yield* Clock.currentTimeMillis);
  let owned: Array<Difference> = [...inspected.differences];
  const codexObservation = observations.codex;
  let codexRuntimeMs: number | undefined;
  if (codexObservation !== undefined) {
    const runtimeStarted = yield* Clock.currentTimeMillis;
    owned.push(
      ...(yield* inspectCodexRuntime(
        projected.runtime?.[0] ?? null,
        device.roots,
        codexObservation.offered,
        options?.runtimeMachine,
        codexObservation.unknown,
        activeProfile,
        fullAudit,
      )),
    );
    codexRuntimeMs = elapsedMs(runtimeStarted, yield* Clock.currentTimeMillis);
  }
  const codexCli = device.hosts.find((state) => state.host === "codex")?.cli;
  const approved =
    options?.approvedHooks !== undefined
      ? options.approvedHooks
      : codexCli !== undefined
        ? (home: string) => readApprovedHooks(codexCli, device.roots.home, home)
        : null;
  let profileHooksTotalMs = 0;
  let profileHooksInvoked = false;
  const timedApproved =
    approved === null
      ? null
      : (home: string) =>
          Effect.gen(function* () {
            profileHooksInvoked = true;
            const hookStarted = yield* Clock.currentTimeMillis;
            return yield* approved(home).pipe(
              Effect.ensuring(
                Effect.map(Clock.currentTimeMillis, (now) => {
                  profileHooksTotalMs += elapsedMs(hookStarted, now);
                }),
              ),
            );
          });
  const accountHomes = [
    ...new Set([
      ...(options?.profile?.accountHomes ?? []),
      ...(setup.accountHomes[device.deviceList] ?? []),
    ]),
  ];
  const profilePluginsStarted = yield* Clock.currentTimeMillis;
  const profile = yield* inspectProfilePlugins(
    projected,
    device.roots,
    accountHomes,
    (identity) => owner.accepted(identity),
    timedApproved,
    codexPluginLeftAlone(codexObservation),
    imageCache,
  );
  if (options?.treeOptions?.cache !== undefined) {
    yield* options.treeOptions.cache.flush;
  }
  const profilePluginsMs = elapsedMs(
    profilePluginsStarted,
    yield* Clock.currentTimeMillis,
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
  const retired = retiredDifferences(setup.retired ?? [], observations);
  const retiredIds = new Set(
    retired.flatMap(({ key }) => (key === null ? [] : [factKeyId(key)])),
  );
  // A sync uninstalls retired items without knowing their versions, so a read of them alone that failed stops nothing. A
  // read that failed online stops nothing either way and stays in the report. It can name no plugin at all.
  const onlyRetired = ({ host, cause }: Difference) =>
    host !== null &&
    cause !== null &&
    !cause.online &&
    cause.subjects !== null &&
    [...cause.subjects].every((subject) =>
      retiredIds.has(
        factKeyId({
          host,
          surface: cause.surfaces.has("marketplace") ? "marketplace" : "plugin",
          subject,
        }),
      ),
    );
  const all = [
    ...[...retained, ...owned].filter((d) =>
      d.key === null ? !onlyRetired(d) : !retiredIds.has(factKeyId(d.key)),
    ),
    ...retired,
  ];
  const unmanagedAll = all.filter(
    (d) => d.kind === "extra" && d.entry === null && !retired.includes(d),
  );
  const expectedUnmanagedMap = new Map<string, FactKey>();
  for (const key of [
    ...(options?.profile?.expectedUnmanaged ?? []),
    ...(setup.expectedUnmanaged[device.deviceList] ?? []),
  ]) {
    expectedUnmanagedMap.set(factKeyId(key), key);
  }
  const { known, notes } = expectedUnmanaged(
    [...expectedUnmanagedMap.values()],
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
  const timings: PlanTimings = {
    totalMs: elapsedMs(planStarted, yield* Clock.currentTimeMillis),
    hostReadsMs,
    diffMs,
    inspectMs,
    ...(codexRuntimeMs !== undefined ? { codexRuntimeMs } : {}),
    profilePluginsMs,
    ...(profileHooksInvoked ? { profileHooksMs: profileHooksTotalMs } : {}),
  };
  return {
    result,
    observations,
    changes: driftDifferences(result).filter((d) => !unmanagedSet.has(d)),
    blocked: result.differences.filter((d) => verdictOf(d) === "attention"),
    unread: result.differences.filter((d) => verdictOf(d) === "unread"),
    unmanaged,
    configurations: configured,
    expected: [...known],
    accountHomes,
    profileMirrors: profile.mirrors,
    timings,
  } satisfies Plan;
});

/** A sync that stops before it writes, with the text sync.py prints after `Sync stopped:`. */
export class SyncApplyError extends Schema.TaggedError<
  SyncApplyError,
  { readonly brand: unique symbol }
>()("SyncApplyError", { message: Schema.String }) {}

/** The rows that stop an apply before it writes anything. With renewHooks, a hook that waits for Codex's trust isn't one,
 * because the apply can renew that trust once the plugin is in place. */
const stopping = (plan: Plan, renewHooks: boolean) =>
  renewHooks
    ? plan.blocked.filter(({ kind }) => kind !== "approval")
    : plan.blocked;

/** The Codex plugins that lack nothing but Codex's trust in their hooks. All their files are the release's, because the
 * plan has no other row about them. */
function onlyUntrusted(plan: Plan): ReadonlySet<string> {
  const rows = plan.result.differences.filter(({ host }) => host !== "claude");
  const others = rows.filter(({ kind }) => kind !== "approval");
  return new Set(
    rows.flatMap(({ kind, key }) => {
      if (kind !== "approval" || key === null) return [];
      const { subject } = key;
      const doubtful = others.some((row) =>
        row.kind === "incomplete"
          ? verdictOf(row) === "attention" &&
            (row.cause?.subjects?.has(subject) ?? true)
          : row.key?.subject === subject,
      );
      return doubtful ? [] : [subject];
    }),
  );
}

/** Those of these Codex plugins about which the plan saw everything. It leaves Python's caches out, but Codex's trust
 * covers them. */
const wholeRelease = (
  owner: AcceptedInstallations,
  { observations }: Plan,
  plugins: ReadonlySet<string>,
): Effect.Effect<ReadonlySet<string>, UnreadError> =>
  Effect.try({
    try: () =>
      new Set(
        owner
          .artifacts(observations)
          .flatMap(({ kind, key, current }) =>
            kind === "plugin" &&
            key?.host === "codex" &&
            plugins.has(key.subject) &&
            !fs
              .readdirSync(current, { recursive: true, encoding: "utf8" })
              .some((name) => path.basename(name) === PYTHON_CACHE)
              ? [key.subject]
              : [],
          ),
      ),
    catch: (error) => new UnreadError({ message: failureText(error) }),
  });

const blockedSync = () =>
  new SyncApplyError({
    message: stopText({
      problem:
        "Sync is blocked by incomplete reads, stale locks, conflicts, local edits, hook approvals, refused plugins or hosts that are not installed; no host files changed",
      step: STEPS.clearRows(),
    }),
  });

const backupCandidates = Effect.fnUntraced(function* (
  checked: Plan,
  writes: AcceptedApply,
  builder: PackageBuilder,
  blockers: ReadonlyArray<Difference>,
) {
  if (
    blockers.length === 0 &&
    !checked.changes.some(
      (d) => d.key?.surface === "tree" && d.kind === "changed",
    )
  ) {
    return [];
  }

  // An upgrade can need a backup without being a blocker. Every actual blocker
  // must still correspond to an independently verified, movable edit.
  const candidates = writes.owner
    .editedFolders(checked.observations)
    .filter(
      ({ artifact: { key } }) =>
        key === null || !isLeftAlone(checked.observations[key.host], key),
    );
  const blocked = new Set(blockers.map(({ key }) => key && factKeyId(key)));
  for (const { artifact, upgrade } of candidates) {
    if (
      !upgrade &&
      (artifact.key === null || !blocked.delete(factKeyId(artifact.key)))
    ) {
      return yield* blockedSync();
    }
  }
  if (blocked.size > 0) return yield* blockedSync();
  return yield* Effect.try({
    try: () => {
      const edits = candidates.filter((edit) =>
        writes.needsBackup(edit, builder),
      );
      if (edits.length > 0) writes.checkBeforeMoves(checked, edits, builder);
      return edits;
    },
    catch: (error) =>
      new SyncApplyError({ message: stopOf(error, failureText(error)) }),
  });
});

function moveEditedCopies(
  writes: AcceptedApply,
  edits: ReadonlyArray<EditedFolder>,
  folder: string,
): void {
  const moves = edits.map((edit, index) => ({
    edit,
    to: path.join(
      folder,
      `${String(index + 1).padStart(4, "0")}-${path.basename(edit.artifact.current)}`,
    ),
  }));
  fs.mkdirSync(path.dirname(folder), { recursive: true, mode: 0o700 });
  fs.mkdirSync(folder, { mode: 0o700 });
  const origins = Object.fromEntries(
    moves.map(({ edit, to }) => [path.basename(to), edit.artifact.current]),
  );
  fs.writeFileSync(
    path.join(folder, "moved.json"),
    `${jsonText(origins, 2)}\n`,
    { mode: 0o600 },
  );
  for (const move of moves) {
    writes.moveEdit(move.edit, move.to);
  }
}

export interface ApplyTimings {
  readonly totalMs: number;
  readonly sweepMs: number;
  readonly recheckMs: number;
  readonly backupMs?: number | undefined;
  readonly prepareMs: number;
  readonly applyMs: number;
  readonly verifyMs: number;
}

export interface ApplyResult {
  // The plan made again after the apply.
  readonly plan: Plan;
  // Whether this apply actually ran changes (false when already in step).
  readonly applied: boolean;
  // The run's backup folder, when it kept anything there.
  readonly backup: string | null;
  // The moves Windows refused, which the next sync tries again.
  readonly held: ReadonlyArray<HeldMoveError>;
  /** What waits for a source that Git couldn't fetch. Its changes stay in the plan. */
  readonly unread: UnreadSources;
  readonly timings: ApplyTimings;
}

export interface ApplySyncOptions extends PlanOptions {
  // Opt in to backing up edits by providing a destination for the move notices.
  // Callers that cannot report backups keep the read-only plan's blockers.
  readonly backupEdits?: (from: string, to: string) => void;
  /** Renew Codex's trust in the hooks of each plugin that the apply installed exactly as the release holds it. Only for a
   * release whose review covers its hooks, because Codex asks nobody then. */
  readonly renewHooks?: boolean | undefined;
  readonly builder?: PackageBuilder | undefined;
  readonly installTools?: Effect.Effect<void, Error> | undefined;
  readonly installRuntime?: RuntimeInstaller | undefined;
  readonly codexProcesses?: CodexProcesses | undefined;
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

// An online error can differ from one read to the next, and an apply acts on none of those rows.
const reviewed = (plan: Plan) =>
  plan.result.differences.filter((d) => verdictOf(d) !== "unread");

/** What two plans disagree on, each row as "host surface subject", or as its own text when it has no key. */
function changedRows(before: Plan, now: Plan): ReadonlyArray<string> {
  const keys = [before, now].map(
    (plan) => new Set(reviewed(plan).map(differenceKey)),
  );
  return [
    ...new Set(
      [...reviewed(before), ...reviewed(now)]
        .filter((row) => !keys.every((set) => set.has(differenceKey(row))))
        .map(({ key, detail, kind }) =>
          key === null
            ? detail || kind
            : `${key.host} ${key.surface} ${key.subject}`,
        ),
    ),
  ];
}

/** device_sync.apply: under the sync lock, the old Codex plugin folders swept, whatever the plan says, then the plan
 * made again and compared with the reviewed one, then each host step, then the plan once more, and the folders that
 * these steps left old. */
export const applySync = Effect.fn("applySync")(function* (
  setup: Setup,
  device: DeviceInfo,
  current: Plan,
  options?: ApplySyncOptions,
) {
  const applyTotalStarted = yield* Clock.currentTimeMillis;
  let sweepMs = 0;
  const lockPath = path.join(device.roots.codexHome, "dotfiles", "sync.lock");
  const lock = yield* ProcessLock;
  const holder = {
    record: { command: options?.command ?? "dotfiles sync --apply" },
  };
  const warn =
    options?.warn ??
    ((line: string) => {
      process.stderr.write(`${line}\n`);
    });
  const oldPlugins = new OldPlugins(device.roots, {
    warn,
    homes: profiles(device.roots.home, current.accountHomes),
    processes: options?.codexProcesses,
  });
  const notSwept = Effect.catch((error: Error) =>
    Effect.sync(() => {
      warn(`Old plugin folders not checked: ${failureText(error)}`);
    }),
  );
  const sweep = (writes: AcceptedApply, seen: Plan) =>
    Effect.try({
      try: () => {
        oldPlugins.sweep(writes.loadedPlugins(seen));
      },
      catch: (error) => new SyncApplyError({ message: failureText(error) }),
    }).pipe(notSwept);
  const projected = setupForPlatform(setup, device.platform, {
    profile:
      options?.profile ?? defaultHostProfile(device.platform, device.wsl),
    machine: options?.runtimeMachine,
  });
  if (current.observations.codex !== undefined) {
    const owner = new AcceptedInstallations(projected, device, {
      configurations: false,
    });
    const preSweepStarted = yield* Clock.currentTimeMillis;
    yield* lock
      .withLock(lockPath, sweep(new AcceptedApply(owner), current), holder)
      // The next sync looks at the folders. One with changes stops at the same lock below, and says so.
      .pipe(
        Effect.catchTag("LockHeldError", () => Effect.void),
        notSwept,
      );
    sweepMs += elapsedMs(preSweepStarted, yield* Clock.currentTimeMillis);
  }
  const renewHooks = options?.renewHooks === true;
  const blockers = stopping(current, renewHooks);
  if (
    blockers.length > 0 &&
    (options?.backupEdits === undefined ||
      blockers.some((row) => row.kind !== "local-edit"))
  ) {
    return yield* blockedSync();
  }
  if (current.changes.length === 0 && current.blocked.length === 0) {
    return {
      plan: current,
      applied: false,
      backup: null,
      held: [],
      unread: new Map(),
      timings: {
        totalMs: elapsedMs(applyTotalStarted, yield* Clock.currentTimeMillis),
        sweepMs,
        recheckMs: 0,
        prepareMs: 0,
        applyMs: 0,
        verifyMs: 0,
      },
    } satisfies ApplyResult;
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
  const apply = Effect.fnUntraced(function* (writes: AcceptedApply) {
    const recheckStarted = yield* Clock.currentTimeMillis;
    const checked = yield* planSync(setup, device, planOptions());
    const recheckMs = elapsedMs(recheckStarted, yield* Clock.currentTimeMillis);
    const before = reviewed(current).map(differenceKey);
    const now = reviewed(checked).map(differenceKey);
    if (
      before.length !== now.length ||
      before.some((key, at) => key !== now[at])
    ) {
      return yield* new SyncApplyError({
        message: stopText({
          problem: `The device changed after planning: ${changedRows(current, checked).join("; ")}`,
          step: STEPS.pullAgain(),
        }),
      });
    }
    const epochNanos = yield* Clock.currentTimeNanos;
    const builder =
      options?.builder ??
      new PackageBuilder(setup, device.roots, device.roots.engine);
    let ready = checked;
    let backupMs: number | undefined;
    const backupStarted = yield* Clock.currentTimeMillis;
    const edits = options?.backupEdits
      ? yield* backupCandidates(
          checked,
          writes,
          builder,
          stopping(checked, renewHooks),
        )
      : [];
    if (edits.length > 0) {
      const folder = path.join(
        backupDirectory(device.roots, epochNanos),
        "edited",
      );
      yield* Effect.try({
        try: () => moveEditedCopies(writes, edits, folder),
        catch: (error) =>
          new SyncApplyError({
            message: `Could not move an edited copy to ${folder}: ${failureText(error)}`,
          }),
      });
      ready = yield* planSync(setup, device, planOptions());
      backupMs = elapsedMs(backupStarted, yield* Clock.currentTimeMillis);
      const left = stopping(ready, renewHooks);
      if (left.length > 0) {
        return yield* new SyncApplyError({
          message: `Sync is blocked after backing up edits: ${left.map((d) => d.detail).join("; ")}`,
        });
      }
    }
    const operation = new HostApply(projected, device, ready, builder, {
      writes,
      epochNanos,
      installTools: options?.installTools,
      installRuntime: options?.installRuntime,
      oldPlugins,
      warn: options?.warn,
      held: options?.held,
    });
    const validate: RuntimeValidator =
      options?.validateProposed ??
      ((items, roots) => validateRuntime(items, roots, { proposed: true }));
    const prepareStarted = yield* Clock.currentTimeMillis;
    yield* operation.prepare(validate);
    const prepareMs = elapsedMs(prepareStarted, yield* Clock.currentTimeMillis);
    const runStarted = yield* Clock.currentTimeMillis;
    yield* operation.run();
    const applyMs = elapsedMs(runStarted, yield* Clock.currentTimeMillis);
    const verifyStarted = yield* Clock.currentTimeMillis;
    let after = yield* planSync(setup, device, planOptions());
    const codexCli = device.hosts.find(({ host }) => host === "codex")?.cli;
    const untrusted = renewHooks ? onlyUntrusted(after) : new Set<string>();
    if (codexCli !== undefined && untrusted.size > 0) {
      // Every byte is read here, because the digest cache goes by a file's size and times.
      const released = Effect.gen(function* () {
        after = yield* planSync(setup, device, {
          ...planOptions(),
          treeOptions: undefined,
          imageCache: undefined,
        });
        return yield* wholeRelease(writes.owner, after, onlyUntrusted(after));
      }).pipe(
        Effect.mapError(
          (error) => new UnreadError({ message: failureText(error) }),
        ),
        Effect.provideService(CommandRunner, yield* CommandRunner),
      );
      const renewed = yield* renewHookTrust(
        codexCli,
        device.roots.home,
        device.roots.codexHome,
        untrusted,
        released,
      ).pipe(
        // The rows stay in the plan and name the way out.
        Effect.catch(({ message }) => {
          warn(`Codex's trust in plugin hooks not renewed: ${message}`);
          return Effect.succeed([]);
        }),
      );
      if (renewed.length > 0) {
        warn(
          `Codex trusts the hooks of ${renewed.join(", ")} again, as this release holds them`,
        );
        after = yield* planSync(setup, device, planOptions());
      }
    }
    const verifyMs = elapsedMs(verifyStarted, yield* Clock.currentTimeMillis);
    const postSweepStarted = yield* Clock.currentTimeMillis;
    yield* sweep(writes, after);
    sweepMs += elapsedMs(postSweepStarted, yield* Clock.currentTimeMillis);
    const backup = operation.files.backup;
    return {
      plan: after,
      applied: true,
      backup: fs.existsSync(backup) ? backup : null,
      held: [...operation.held],
      unread: operation.unread,
      timings: {
        totalMs: elapsedMs(applyTotalStarted, yield* Clock.currentTimeMillis),
        sweepMs,
        recheckMs,
        ...(backupMs !== undefined ? { backupMs } : {}),
        prepareMs,
        applyMs,
        verifyMs,
      },
    } satisfies ApplyResult;
  });
  const body = Effect.acquireUseRelease(
    Effect.sync(
      () =>
        new AcceptedApply(
          new AcceptedInstallations(projected, device, {
            configurations,
            profile: options?.profile,
          }),
          options,
        ),
    ),
    apply,
    (writes, exit) =>
      Effect.sync(() => {
        try {
          if (options?.backupEdits) {
            writes.finishEdits(
              Exit.isFailure(exit) ||
                exit.value.held.length > 0 ||
                exit.value.plan.blocked.length > 0,
              options.backupEdits,
              (folder) => {
                oldPlugins.returning(folder);
              },
            );
          }
        } finally {
          writes.close();
        }
      }),
  );
  return yield* lock
    .withLock(lockPath, body, holder)
    .pipe(
      Effect.catchTag("LockHeldError", () =>
        Effect.fail(new SyncApplyError({ message: lockHeldText(lockPath) })),
      ),
    );
});
