// The plan a sync reviews before it applies anything: drift's comparison, with every artifact the engine
// owns judged against the receipt of what this device accepted instead of against the lock alone.
import { Effect } from "effect";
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
  driftDifferences,
  expectedUnmanaged,
  verdictOf,
} from "./drift.ts";
import type { DeviceInfo, Difference, DiffResult } from "./drift.ts";
import { factKeyId, requestOf } from "./host-state.ts";
import type { FactSet, Host, Observation, Surface } from "./host-state.ts";
import type { TreeHashOptions } from "./host-observation.ts";
import { inspectProfilePlugins } from "./profile-plugins.ts";
import type { Mirror } from "./profile-plugins.ts";
import { validateRuntime } from "./runtime-validation.ts";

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
export function planExitCode(plan: Plan): number {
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
