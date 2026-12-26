import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Data, Effect } from "effect";
import { profileIncludesHarness } from "./host-profile.ts";
import type { HostProfile } from "./host-profile.ts";
import {
  ALL_NOTE_KINDS,
  CATALOGS,
  DeviceRoots,
  FactValue,
  HostStateError,
  Pin,
  SURFACE_ORDER,
  compareCodeUnits,
  compareFactKeys,
  countsInTree,
  deviceListOf,
  errorMessage,
  factKeyId,
  factValuesEqual,
  isWslHost,
  locateCli,
  nativePlatform,
  pinsEqual,
  requestOf,
  unknownCovers,
} from "./host-state.ts";
import type {
  DeviceList,
  EntryName,
  Fact,
  FactKey,
  FactSet,
  Host,
  Note,
  NoteKind,
  Observation,
  Platform,
  Surface,
  Unknown,
} from "./host-state.ts";
import {
  entryVisibility,
  ownSource,
  packagePlacement,
  rootOf,
  setupForPlatform,
  staleEntries,
} from "./description.ts";
import type { Setup, SkillRoot, Visibility } from "./description.ts";
import { which } from "./which.ts";
import { observeCodex, projectCodex } from "./codex-host.ts";
import { observeClaude, projectClaude } from "./claude-host.ts";
import type { TreeHashOptions } from "./host-observation.ts";
import { runGit } from "./recipe-builder.ts";
import { STEPS, stopText, withStep } from "./stop-steps.ts";

/** A sync fixes `drift`, stops at `attention`, and leaves `unread` as it is while it does the rest. */
export type Verdict = "drift" | "attention" | "unread";

export type DifferenceKind =
  | "missing"
  | "extra"
  | "changed"
  | "tree"
  | "approval"
  | "local-edit"
  | "stale-lock"
  | "uncommitted"
  | "host-absent"
  | "refused"
  | "incomplete";

export function verdictOf({
  kind,
  cause,
}: Pick<Difference, "kind" | "cause">): Verdict {
  switch (kind) {
    case "missing":
    case "extra":
    case "changed":
    case "tree":
      return "drift";
    case "approval":
    case "local-edit":
    case "stale-lock":
    case "uncommitted":
    case "host-absent":
    case "refused":
      return "attention";
    case "incomplete":
      return cause?.online === true ? "unread" : "attention";
  }
}

const APPROVE_HINT =
  ' · verify the installed hooks against the exact merged release before trusting them, as dotfiles-private\'s skills/release-dotfiles/references/pulls.md says under "Trusted Codex hooks"';
const PUBLIC_APPROVE_HINT =
  " · Codex runs these hooks only after you trust them: start codex, enter /hooks, read the command of each hook, trust the hooks, then run this command again";

export interface EntryRef {
  readonly name: EntryName;
  readonly visibility: Visibility;
}

export interface Difference {
  readonly kind: DifferenceKind;
  readonly key: FactKey | null;
  readonly expected: FactValue | null;
  readonly observed: FactValue | null;
  readonly entry: EntryRef | null;
  readonly follows: FactKey | null;
  readonly host: Host | null;
  readonly detail: string;
  readonly cause: Unknown | null;
}

export interface DiffResult {
  readonly platform: Platform;
  readonly deviceList: DeviceList;
  readonly roots: Readonly<Record<Visibility, string | null>>;
  readonly hosts: Readonly<Partial<Record<Host, string>>>;
  readonly entries: Readonly<Record<Visibility, number>>;
  readonly compared: Readonly<Partial<Record<Host, number>>>;
  readonly trees: number;
  readonly differences: ReadonlyArray<Difference>;
  readonly notes: ReadonlyArray<Note>;
}

export function diffExitCode(diff: DiffResult): number {
  let hasAttention = false;
  for (const d of diff.differences) {
    if (d.kind === "incomplete") {
      return 3;
    }
    if (verdictOf(d) === "attention") {
      hasAttention = true;
    }
  }
  if (hasAttention) {
    return 2;
  }
  return diff.differences.length > 0 ? 1 : 0;
}

export interface DeviceHost {
  readonly host: Host;
  readonly cli: ReadonlyArray<string>;
}

export interface DeviceInfo {
  readonly platform: Platform;
  readonly deviceList: DeviceList;
  readonly roots: DeviceRoots;
  readonly hosts: ReadonlyArray<DeviceHost>;
  readonly absent: ReadonlyArray<Host>;
  readonly wsl: boolean;
}

export function discoverWindowsCodexAppCli(): string | undefined {
  if (process.platform !== "win32") {
    return undefined;
  }
  const command =
    "$p = Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1; if ($p) { Join-Path $p.InstallLocation 'app/resources/codex.exe' }";
  try {
    const proc = Bun.spawnSync(
      ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 15_000 },
    );
    if (proc.exitCode !== 0) {
      return undefined;
    }
    const candidate = new TextDecoder("utf-8").decode(proc.stdout).trim();
    return candidate.length > 0 ? candidate : undefined;
  } catch {
    return undefined;
  }
}

export function detectCurrentDevice(options?: {
  readonly roots?: DeviceRoots | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly codexCandidates?: ReadonlyArray<string | undefined> | undefined;
  readonly claudeCandidates?: ReadonlyArray<string | undefined> | undefined;
}): DeviceInfo {
  const env = options?.env ?? process.env;
  const roots = options?.roots ?? DeviceRoots.current({ env });
  const platform = nativePlatform();
  const wsl = isWslHost();

  const hosts: Array<DeviceHost> = [];
  const absent: Array<Host> = [];

  const codexCandidates = options?.codexCandidates ?? [
    env["CODEX_CLI"] !== undefined && env["CODEX_CLI"] !== ""
      ? undefined
      : process.platform === "darwin"
        ? "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex"
        : process.platform === "win32"
          ? discoverWindowsCodexAppCli()
          : undefined,
  ];
  const codexBin = locateCli("CODEX_CLI", "codex", codexCandidates, env);
  if (codexBin !== undefined) {
    hosts.push({ host: "codex", cli: [codexBin] });
  } else {
    absent.push("codex");
  }

  const claudeLocal = path.join(
    roots.home,
    ".local",
    "bin",
    process.platform === "win32" ? "claude.exe" : "claude",
  );
  const claudeCandidates = options?.claudeCandidates ?? [
    which("claude") ?? undefined,
    claudeLocal,
  ];
  const claudeBin = locateCli("CLAUDE_CLI", "claude", claudeCandidates, env);
  if (claudeBin !== undefined) {
    hosts.push({ host: "claude", cli: [claudeBin] });
  } else {
    absent.push("claude");
  }

  return {
    platform,
    deviceList: deviceListOf(platform, wsl),
    roots,
    hosts,
    absent,
    wsl,
  };
}

/** The device without the apps that the profile leaves out, so nothing reads or changes them. */
export function deviceForProfile(
  device: DeviceInfo,
  profile: HostProfile,
): DeviceInfo {
  return {
    ...device,
    hosts: device.hosts.filter(({ host }) =>
      profileIncludesHarness(profile, host),
    ),
  };
}

const LOCKED_SURFACES = new Set<Surface>([
  "tree",
  "agent",
  "hook",
  "loose_skill",
]);

function unlockExpected(
  expected: FactSet,
  stale: ReadonlySet<EntryName>,
): {
  readonly kept: Map<string, Fact>;
  readonly covered: Set<string>;
} {
  const kept = new Map<string, Fact>();
  const covered = new Set<string>();
  for (const [id, fact] of expected.entries()) {
    if (fact.entry === null || !stale.has(fact.entry)) {
      kept.set(id, fact);
    } else if (LOCKED_SURFACES.has(fact.key.surface)) {
      covered.add(id);
    } else if (
      fact.key.surface === "plugin" &&
      FactValue.$is("PluginValue")(fact.value)
    ) {
      kept.set(id, {
        ...fact,
        value: FactValue.PluginValue({
          ...fact.value,
          pin: Pin.Unpinned(),
        }),
      });
    } else {
      kept.set(id, fact);
    }
  }
  return { kept, covered };
}

type ClassifyOutcome = Data.TaggedEnum<{
  readonly Same: {};
  readonly Diff: { readonly kind: DifferenceKind };
  readonly Note: { readonly kind: NoteKind };
}>;
const ClassifyOutcome = Data.taggedEnum<ClassifyOutcome>();

function classifyPair(
  key: FactKey,
  expected: FactValue | undefined,
  observed: FactValue | undefined,
  observation: Observation,
): ClassifyOutcome {
  if (observed !== undefined && FactValue.$is("WorkingCopy")(observed)) {
    return ClassifyOutcome.Note({ kind: "device-local" });
  }
  if (expected !== undefined && observed !== undefined) {
    if (
      key.surface === "plugin" &&
      FactValue.$is("PluginValue")(expected) &&
      FactValue.$is("PluginValue")(observed)
    ) {
      if (
        expected.enabled !== observed.enabled ||
        (observed.fileOn && !expected.enabled)
      ) {
        return ClassifyOutcome.Diff({ kind: "changed" });
      }
      if (
        Pin.$is("Unpinned")(expected.pin) ||
        pinsEqual(expected.pin, observed.pin)
      ) {
        return ClassifyOutcome.Same();
      }
      return !(expected.enabled || expected.keptCurrent)
        ? ClassifyOutcome.Note({ kind: "dormant" })
        : ClassifyOutcome.Diff({ kind: "changed" });
    }
    if (factValuesEqual(expected, observed)) {
      return ClassifyOutcome.Same();
    }
    if (key.surface === "tree") {
      return ClassifyOutcome.Diff({ kind: "tree" });
    }
    if (key.surface === "hook") {
      return ClassifyOutcome.Diff({ kind: "approval" });
    }
    return ClassifyOutcome.Diff({ kind: "changed" });
  }
  if (expected !== undefined) {
    if (
      key.surface === "plugin" &&
      FactValue.$is("PluginValue")(expected) &&
      !(expected.enabled || expected.keptCurrent)
    ) {
      return ClassifyOutcome.Note({ kind: "dormant" });
    }
    const atIdx = key.subject.indexOf("@");
    const marketplace = atIdx === -1 ? "" : key.subject.slice(atIdx + 1);
    if (
      key.surface === "plugin" &&
      FactValue.$is("PluginValue")(expected) &&
      CATALOGS[key.host].has(marketplace) &&
      Pin.$is("Unpinned")(expected.pin) &&
      !observation.offered.has(key.subject)
    ) {
      return ClassifyOutcome.Note({ kind: "unavailable" });
    }
    return ClassifyOutcome.Diff({
      kind: key.surface === "hook" ? "approval" : "missing",
    });
  }
  if (
    key.surface === "plugin" &&
    observed !== undefined &&
    FactValue.$is("PluginValue")(observed) &&
    !observed.enabled
  ) {
    return ClassifyOutcome.Note({ kind: "residue" });
  }
  return ClassifyOutcome.Diff({ kind: "extra" });
}

function setupTargetsHost(setup: Setup, host: Host): boolean {
  const roots: ReadonlyArray<SkillRoot> =
    host === "codex" ? ["codex", "agents"] : ["claude"];
  return (
    Object.values(setup.packages).some(
      (pkg) => packagePlacement(pkg, host) !== null,
    ) ||
    Object.values(setup.loose).some((skill) =>
      roots.some((r) => skill.place[r] !== undefined),
    ) ||
    Object.keys(setup.hostSkills[host] ?? {}).length > 0 ||
    setup.rules !== null
  );
}

/** What stops a sync of an own entry whose folder holds files, or changes to files, that no commit has. A sync would
 * install them, and no release has them. A root that is not a Git checkout has no commit to compare with. */
export const editedOwned = Effect.fn("editedOwned")(function* (setup: Setup) {
  const edited = new Map<EntryName, string>();
  const entries = [
    ...Object.values(setup.packages),
    ...Object.values(setup.loose),
  ];
  for (const visibility of ["public", "private"] as const) {
    const setupRoot = rootOf(setup.roots, visibility);
    const repository = setupRoot === null ? null : path.dirname(setupRoot);
    const owned = entries.flatMap((entry) => {
      const source = ownSource(entry);
      return source !== null && entry.visibility === visibility
        ? [{ name: entry.name, folder: source.path }]
        : [];
    });
    if (
      repository === null ||
      owned.length === 0 ||
      !fs.existsSync(path.join(repository, ".git"))
    ) {
      continue;
    }
    const status = yield* Effect.try({
      try: () =>
        new TextDecoder().decode(
          runGit(repository, [
            "--no-optional-locks",
            "status",
            "--porcelain=v1",
            "-z",
            "--no-renames",
            "--untracked-files=all",
            "--ignored=matching",
            "--",
            ...owned.map(({ folder }) => folder),
          ]),
        ),
      catch: (error) => new HostStateError({ message: errorMessage(error) }),
    });
    const changes = status
      .split("\0")
      .filter(Boolean)
      .map((line) => ({
        tracked: !line.startsWith("??") && !line.startsWith("!!"),
        file: line.slice(3),
      }))
      .filter(({ file }) => countsInTree(file));
    for (const { name, folder } of owned) {
      const own = changes.filter(({ file }) => file.startsWith(`${folder}/`));
      if (own.length === 0) continue;
      const files = own.slice(0, 5).map(({ file }) => file);
      const more =
        own.length > files.length
          ? ` and ${String(own.length - files.length)} more`
          : "";
      const tracked = own.filter((change) => change.tracked).length;
      edited.set(
        name,
        stopText({
          problem: `${repository}: changes that no commit has in ${files.join(", ")}${more}`,
          step: STEPS.clearCheckout(
            tracked === 0
              ? "untracked"
              : tracked === own.length
                ? "tracked"
                : "both",
          ),
        }),
      );
    }
  }
  return edited;
});

function spellPin(pin: Pin): string {
  return Pin.$match(pin, {
    Pinned: (p) => p.commit.slice(0, 7),
    Released: (r) => r.version,
    Unpinned: () => "unpinned",
  });
}

function spellValue(value: FactValue | null): string {
  if (value === null) {
    return "absent";
  }
  return FactValue.$match(value, {
    PluginValue: (v) => {
      const state = v.enabled
        ? "enabled"
        : v.fileOn
          ? "disabled, config.toml says on"
          : v.keptCurrent
            ? "disabled, kept current"
            : "disabled";
      return Pin.$is("Unpinned")(v.pin) ? state : `${state} ${spellPin(v.pin)}`;
    },
    GitMarketplace: (v) =>
      v.commit !== null ? `${v.url} at ${v.commit.slice(0, 7)}` : v.url,
    CheckoutMarketplace: (v) =>
      `checkout of ${v.url} at ${v.commit.slice(0, 7)}`,
    EngineMarketplace: () => "engine output",
    TreeValue: (v) => v.digest.slice(0, 19),
    FileValue: (v) => v.digest.slice(0, 19),
    Approved: (v) => `${String(v.hooks)} hooks approved`,
    SkillMode: (v) => v.mode,
    WorkingCopy: (v) => `${v.url} at ${v.within}`,
    RuntimeCatalog: (v) =>
      `runtime ${v.version ?? "of unknown version"}${v.registered ? "" : ", not registered"}${v.problem ? `, ${v.problem}` : ""}`,
  });
}

function noteDetail(
  kind: NoteKind,
  expected: Fact | undefined,
  observed: Fact | undefined,
): string {
  if (kind === "dormant") {
    if (observed === undefined) {
      return "disabled in the description and not installed on this device";
    }
    const obsPin = FactValue.$is("PluginValue")(observed.value)
      ? spellPin(observed.value.pin)
      : spellValue(observed.value);
    const expPin =
      expected !== undefined && FactValue.$is("PluginValue")(expected.value)
        ? spellPin(expected.value.pin)
        : spellValue(expected?.value ?? null);
    return `disabled at ${obsPin}; the description pins ${expPin}`;
  }
  if (kind === "unavailable") {
    return "its catalog is not offered on this device";
  }
  if (
    kind === "device-local" &&
    observed !== undefined &&
    FactValue.$is("WorkingCopy")(observed.value)
  ) {
    return `uncommitted work in ${observed.value.url} at ${observed.value.within}; sync leaves it alone`;
  }
  return "installed and disabled, and the description does not name it";
}

function compareDifferences(a: Difference, b: Difference): number {
  const entryA = a.entry?.name ?? "~";
  const entryB = b.entry?.name ?? "~";
  const entryCmp = compareCodeUnits(entryA, entryB);
  if (entryCmp !== 0) {
    return entryCmp;
  }
  const hasKeyA = a.key !== null ? 1 : 0;
  const hasKeyB = b.key !== null ? 1 : 0;
  if (hasKeyA !== hasKeyB) {
    return hasKeyA - hasKeyB;
  }
  if (a.key !== null && b.key !== null) {
    return compareFactKeys(a.key, b.key);
  }
  return compareCodeUnits(a.host ?? "", b.host ?? "");
}

function applyExpectedUnmanagedFilter(
  listed: ReadonlyArray<FactKey>,
  differences: ReadonlyArray<Difference>,
  deviceList: DeviceList,
  observedHosts: ReadonlySet<Host>,
): {
  readonly filtered: ReadonlyArray<Difference>;
  readonly notes: ReadonlyArray<Note>;
} {
  const { known, notes } = expectedUnmanaged(
    listed,
    differences.filter((d) => d.kind === "extra" && d.entry === null),
    deviceList,
    observedHosts,
  );
  return {
    filtered: differences.filter((d) => !known.has(d)),
    notes,
  };
}

// The unmanaged differences the device list names, with the notes that replace them: a count per host,
// and one per listed item that is no longer an unmanaged difference, so the list cannot hide a stale
// entry.
export function expectedUnmanaged(
  listed: ReadonlyArray<FactKey>,
  unmanaged: ReadonlyArray<Difference>,
  deviceList: DeviceList,
  observedHosts: ReadonlySet<Host>,
): {
  readonly known: ReadonlySet<Difference>;
  readonly notes: ReadonlyArray<Note>;
} {
  const listedIds = new Set(listed.map(factKeyId));
  const knownSet = new Set<Difference>();
  const matchedKeyIds = new Set<string>();
  const countByHost = new Map<Host, number>();

  for (const d of unmanaged) {
    const keyMatch = d.key !== null && listedIds.has(factKeyId(d.key));
    const followsMatch =
      d.follows !== null && listedIds.has(factKeyId(d.follows));
    if (keyMatch || followsMatch) {
      knownSet.add(d);
      if (d.key !== null) {
        matchedKeyIds.add(factKeyId(d.key));
        countByHost.set(d.key.host, (countByHost.get(d.key.host) ?? 0) + 1);
      }
    }
  }

  const source = `devices/${deviceList}.toml`;
  const notes: Array<Note> = [];
  for (const host of [...countByHost.keys()].sort(compareCodeUnits)) {
    const count = countByHost.get(host) ?? 0;
    notes.push({
      kind: "device-local",
      host,
      subject: "expected unmanaged items",
      detail: `${String(count)} named in ${source}; sync leaves them alone`,
    });
  }
  const unmatched = [...listed]
    .filter(
      (k) => observedHosts.has(k.host) && !matchedKeyIds.has(factKeyId(k)),
    )
    .sort(compareFactKeys);
  for (const key of unmatched) {
    notes.push({
      kind: "residue",
      host: key.host,
      subject: key.subject,
      detail: `listed in ${source} but no longer an unmanaged difference here`,
    });
  }

  return { known: knownSet, notes };
}

export interface StaleLock {
  readonly name: EntryName;
  readonly reason: string;
  /** What writes a new lock, or null for an own entry, which has no stored lock and needs its files repaired. */
  readonly refreshCommand: string | null;
}

/** Every entry without a lock that matches it. */
export function findStaleLocks(setup: Setup): ReadonlyArray<StaleLock> {
  return [...staleEntries(setup)].sort(compareCodeUnits).map((name) => {
    const problem = setup.ownProblems?.[name];
    return problem === undefined
      ? {
          name,
          reason: "its lock is missing or no longer matches the entry",
          refreshCommand: `bun packages/cli/src/index.ts lock --entry ${name} --write`,
        }
      : { name, reason: problem, refreshCommand: null };
  });
}

export const diffSetup = Effect.fn("diffSetup")(function* (
  setup: Setup,
  device: DeviceInfo,
  options?: {
    readonly observations?:
      Readonly<Partial<Record<Host, Observation>>> | undefined;
    readonly treeOptions?: TreeHashOptions | undefined;
    readonly applyExpectedUnmanaged?: boolean | undefined;
    readonly profile?: HostProfile | undefined;
    readonly machine?: string | undefined;
    /** Leave out `uncommitted` rows, for a worktree whose changes are still on their way into a commit. */
    readonly allowUncommitted?: boolean | undefined;
  },
) {
  const projected = setupForPlatform(setup, device.platform, {
    profile: options?.profile,
    machine: options?.machine,
  });
  const differences: Array<Difference> = [];
  const notes: Array<Note> = [];

  const attention = (
    kind: "stale-lock" | "uncommitted",
    name: EntryName,
    detail: string,
  ): Difference => ({
    kind,
    key: null,
    expected: null,
    observed: null,
    entry: { name, visibility: entryVisibility(setup, name) },
    follows: null,
    host: null,
    detail,
    cause: null,
  });
  const staleLocks = findStaleLocks(setup);
  const stale = new Set(staleLocks.map(({ name }) => name));
  for (const { name, reason, refreshCommand } of staleLocks) {
    const step =
      refreshCommand === null
        ? STEPS.newerRelease()
        : STEPS.relock(refreshCommand);
    differences.push(attention("stale-lock", name, withStep(reason, step)));
  }
  if (options?.allowUncommitted !== true) {
    for (const [name, detail] of yield* editedOwned(setup)) {
      differences.push(attention("uncommitted", name, detail));
    }
  }

  for (const host of device.absent) {
    if (
      setupTargetsHost(setup, host) &&
      profileIncludesHarness(options?.profile, host)
    ) {
      differences.push({
        kind: "host-absent",
        key: null,
        expected: null,
        observed: null,
        entry: null,
        follows: null,
        host,
        detail: "",
        cause: null,
      });
    }
  }

  const versions: Partial<Record<Host, string>> = {};
  const compared: Partial<Record<Host, number>> = {};
  const observedHosts = new Set<Host>();
  let trees = 0;

  for (const deviceHost of device.hosts) {
    const rawExpected =
      deviceHost.host === "codex"
        ? projectCodex(projected)
        : projectClaude(projected);
    const { kept: expected, covered } = unlockExpected(rawExpected, stale);

    const preObserved = options?.observations?.[deviceHost.host];
    const observation: Observation =
      preObserved !== undefined
        ? preObserved
        : deviceHost.host === "codex"
          ? yield* observeCodex(
              device.roots,
              deviceHost.cli,
              requestOf(expected),
              options?.treeOptions,
            )
          : yield* observeClaude(
              device.roots,
              deviceHost.cli,
              requestOf(expected),
              options?.treeOptions,
            );

    observedHosts.add(deviceHost.host);
    versions[deviceHost.host] = observation.version;
    notes.push(...observation.notes);

    const keyMap = new Map<string, FactKey>();
    for (const [id, fact] of expected.entries()) {
      if (!covered.has(id)) {
        keyMap.set(id, fact.key);
      }
    }
    for (const [id, fact] of observation.facts.entries()) {
      if (!covered.has(id)) {
        keyMap.set(id, fact.key);
      }
    }
    const keys = [...keyMap.values()].sort(compareFactKeys);
    compared[deviceHost.host] = keys.length;

    const outcomes = new Map<string, ClassifyOutcome>();
    const unknownByKey = new Map<string, Unknown>();
    const usedCauses = new Set<Unknown>();

    for (const key of keys) {
      const id = factKeyId(key);
      const want = expected.get(id);
      const have = observation.facts.get(id);
      const cause = observation.unknown.find(
        (u) =>
          (want !== undefined && unknownCovers(u, want)) ||
          (have !== undefined && unknownCovers(u, have)),
      );
      if (cause !== undefined) {
        outcomes.set(id, ClassifyOutcome.Diff({ kind: "incomplete" }));
        unknownByKey.set(id, cause);
        usedCauses.add(cause);
        continue;
      }
      const outcome = classifyPair(key, want?.value, have?.value, observation);
      outcomes.set(id, outcome);
      if (key.surface === "tree" && ClassifyOutcome.$is("Same")(outcome)) {
        trees += 1;
      }
    }

    for (const cause of observation.unknown) {
      if (!usedCauses.has(cause)) {
        differences.push({
          kind: "incomplete",
          key: null,
          expected: null,
          observed: null,
          entry: null,
          follows: null,
          host: deviceHost.host,
          detail: `${cause.source}: ${cause.reason}`,
          cause,
        });
      }
    }

    for (const key of keys) {
      const id = factKeyId(key);
      const outcome = outcomes.get(id);
      if (outcome === undefined || ClassifyOutcome.$is("Same")(outcome)) {
        continue;
      }
      const want = expected.get(id);
      const have = observation.facts.get(id);
      const fact = want ?? have;
      if (fact === undefined) {
        continue;
      }
      const follows = fact.follows;
      const followsOutcome =
        follows !== null ? outcomes.get(factKeyId(follows)) : undefined;
      if (
        followsOutcome !== undefined &&
        ClassifyOutcome.$is("Note")(followsOutcome) &&
        (followsOutcome.kind === "unavailable" ||
          followsOutcome.kind === "residue" ||
          followsOutcome.kind === "dormant")
      ) {
        continue;
      }
      if (
        ClassifyOutcome.$is("Diff")(outcome) &&
        outcome.kind === "approval" &&
        followsOutcome !== undefined &&
        ClassifyOutcome.$is("Diff")(followsOutcome) &&
        followsOutcome.kind === "missing"
      ) {
        continue;
      }
      if (ClassifyOutcome.$is("Note")(outcome)) {
        notes.push({
          kind: outcome.kind,
          host: deviceHost.host,
          subject: key.subject,
          detail: noteDetail(outcome.kind, want, have),
        });
        continue;
      }
      const entryName =
        fact.entry ??
        (follows !== null
          ? (expected.get(factKeyId(follows))?.entry ?? null)
          : null);
      const entry: EntryRef | null =
        entryName !== null
          ? { name: entryName, visibility: entryVisibility(setup, entryName) }
          : null;
      const folded =
        follows !== null &&
        followsOutcome !== undefined &&
        ClassifyOutcome.$is("Diff")(followsOutcome) &&
        (followsOutcome.kind === "missing" ||
          followsOutcome.kind === "extra" ||
          followsOutcome.kind === "incomplete")
          ? follows
          : null;
      const cause = unknownByKey.get(id) ?? null;
      differences.push({
        kind: outcome.kind,
        key,
        expected: want?.value ?? null,
        observed: have?.value ?? null,
        entry,
        follows: folded,
        host: null,
        detail: cause !== null ? `${cause.source}: ${cause.reason}` : "",
        cause,
      });
    }
  }

  differences.sort(compareDifferences);

  let finalDifferences: ReadonlyArray<Difference> = differences;
  let finalNotes: ReadonlyArray<Note> = notes;
  if (options?.applyExpectedUnmanaged === true) {
    const deviceExpected = setup.expectedUnmanaged[device.deviceList] ?? [];
    const profileExpected = options?.profile?.expectedUnmanaged ?? [];
    const seen = new Set<string>();
    const expectedList: Array<FactKey> = [];
    for (const key of [...profileExpected, ...deviceExpected]) {
      const id = factKeyId(key);
      if (!seen.has(id)) {
        seen.add(id);
        expectedList.push(key);
      }
    }
    const filtered = applyExpectedUnmanagedFilter(
      expectedList,
      differences,
      device.deviceList,
      observedHosts,
    );
    finalDifferences = filtered.filtered;
    finalNotes = [...notes, ...filtered.notes];
  }

  let publicEntries = 0;
  let privateEntries = 0;
  for (const item of [
    ...Object.values(setup.packages),
    ...Object.values(setup.repos),
    ...Object.values(setup.loose),
  ]) {
    if (item.visibility === "public") {
      publicEntries += 1;
    } else {
      privateEntries += 1;
    }
  }

  return {
    platform: device.platform,
    deviceList: device.deviceList,
    roots: {
      public: setup.roots.publicRoot,
      private: setup.roots.privateRoot,
    },
    hosts: versions,
    entries: { public: publicEntries, private: privateEntries },
    compared,
    trees,
    differences: finalDifferences,
    notes: finalNotes,
  } satisfies DiffResult;
});

function toPlainPin(pin: Pin): Record<string, unknown> {
  return Pin.$match(pin, {
    Pinned: (p) => ({ type: "Pinned", commit: p.commit }),
    Released: (r) => ({ type: "Released", version: r.version }),
    Unpinned: () => ({ type: "Unpinned" }),
  });
}

export function toPlainValue(value: FactValue | null): unknown {
  if (value === null) {
    return null;
  }
  return FactValue.$match(value, {
    GitMarketplace: (v) => ({
      type: "GitMarketplace",
      url: v.url,
      commit: v.commit,
    }),
    CheckoutMarketplace: (v) => ({
      type: "CheckoutMarketplace",
      url: v.url,
      commit: v.commit,
    }),
    EngineMarketplace: (v) => ({
      type: "EngineMarketplace",
      plugins: [...v.plugins].sort(compareCodeUnits),
    }),
    PluginValue: (v) => ({
      type: "PluginValue",
      enabled: v.enabled,
      pin: toPlainPin(v.pin),
      file_on: v.fileOn,
      kept_current: v.keptCurrent,
    }),
    SkillMode: (v) => v.mode,
    TreeValue: (v) => ({ type: "TreeValue", digest: v.digest }),
    FileValue: (v) => ({ type: "FileValue", digest: v.digest }),
    WorkingCopy: (v) => ({
      type: "WorkingCopy",
      url: v.url,
      within: v.within,
    }),
    Approved: (v) => ({ type: "Approved", hooks: v.hooks }),
    RuntimeCatalog: (v) => ({
      type: "RuntimeCatalog",
      version: v.version,
      registered: v.registered,
      problem: v.problem,
    }),
  });
}

/** exit is the command's own status, because sync and drift count different rows. */
export function diffToJsonObject(
  diff: DiffResult,
  exit: number,
): Record<string, unknown> {
  return {
    platform: diff.platform,
    exit,
    hosts: { ...diff.hosts },
    compared: { ...diff.compared },
    trees: diff.trees,
    differences: diff.differences.map((d) => ({
      verdict: verdictOf(d),
      kind: d.kind,
      host: d.key?.host ?? d.host ?? null,
      surface: d.key?.surface ?? null,
      subject: d.key?.subject ?? null,
      entry: d.entry?.name ?? null,
      visibility: d.entry?.visibility ?? null,
      expected: toPlainValue(d.expected),
      observed: toPlainValue(d.observed),
      follows: d.follows?.subject ?? null,
      detail: d.detail || null,
    })),
    notes: diff.notes.map((n) => ({
      kind: n.kind,
      host: n.host,
      subject: n.subject,
      detail: n.detail,
    })),
  };
}

export function diffToJson(diff: DiffResult, exit: number): string {
  return JSON.stringify(diffToJsonObject(diff, exit), null, 1);
}

function shortHome(p: string | null): string {
  if (p === null) {
    return "none";
  }
  const home = os.homedir();
  return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}

/** A row's text with the step that clears it. */
function withFix(
  text: string,
  kind: DifferenceKind,
  roots: DiffResult["roots"],
): string {
  if (kind === "approval") {
    const standalone = roots.public !== null && roots.private === null;
    return text + (standalone ? PUBLIC_APPROVE_HINT : APPROVE_HINT);
  }
  return kind === "incomplete" ? withStep(text) : text;
}

export function renderDiff(
  diff: DiffResult,
  options?: {
    readonly full?: boolean | undefined;
    readonly notes?: boolean | undefined;
  },
): string {
  const full = options?.full === true;
  const showNotes = options?.notes === true;
  const hostValues = Object.values(diff.hosts).filter(
    (v): v is string => v !== undefined,
  );
  const comparedParts = Object.entries(diff.compared).map(
    ([host, count]) => `${host} ${String(count ?? 0)} facts`,
  );
  const lines: Array<string> = [
    `description  public  ${shortHome(diff.roots.public).padEnd(40)} ${String(diff.entries.public)} entries`,
    `             private ${shortHome(diff.roots.private).padEnd(40)} ${String(diff.entries.private)} entries`,
    `device       ${diff.deviceList} · ${hostValues.join(" · ")}`,
    `compared     ${comparedParts.join(" · ")} · ${String(diff.trees)} trees verified`,
    "",
  ];

  if (diff.differences.length === 0) {
    lines.push("In step. No differences.");
  }

  const foldedCounts = new Map<string, number>();
  for (const d of diff.differences) {
    if (d.follows !== null && !full && verdictOf(d) === "drift") {
      const id = factKeyId(d.follows);
      foldedCounts.set(id, (foldedCounts.get(id) ?? 0) + 1);
    }
  }

  const sections: ReadonlyArray<readonly [Verdict, string]> = [
    ["drift", "drift (sync fixes these)"],
    ["attention", "attention"],
  ];
  for (const [verdict, title] of sections) {
    const chosen = diff.differences.filter(
      (d) =>
        verdictOf(d) === verdict &&
        (full || d.follows === null || verdict === "attention"),
    );
    if (chosen.length === 0) {
      continue;
    }
    lines.push(title);
    for (const d of chosen) {
      const label =
        d.entry !== null
          ? `${d.entry.name}${d.entry.visibility === "private" ? " (private)" : ""}`
          : "-";
      if (d.key === null) {
        let what: string;
        if (d.kind === "host-absent" && d.host !== null) {
          what = `${d.host}  was not found on this machine, and this setup needs it · install it and run this command again, or set ${d.host.toUpperCase()}_CLI to its path if it is installed elsewhere · agents: ask the user before installing it`;
        } else if (d.kind === "stale-lock" || d.kind === "uncommitted") {
          what = d.detail;
        } else {
          what = `${d.host ?? ""}  ${withFix(d.detail, d.kind, diff.roots)}`;
        }
        lines.push(`  ${label.padEnd(30)} ${d.kind.padEnd(11)} ${what}`);
        continue;
      }

      let change: string;
      if (d.kind === "incomplete" || d.kind === "refused") {
        change = d.detail;
      } else if (
        d.expected !== null &&
        d.observed !== null &&
        FactValue.$is("EngineMarketplace")(d.expected) &&
        FactValue.$is("EngineMarketplace")(d.observed)
      ) {
        const expPlugins = d.expected.plugins;
        const obsPlugins = d.observed.plugins;
        const gone = [...obsPlugins]
          .filter((p) => !expPlugins.has(p))
          .sort(compareCodeUnits);
        const added = [...expPlugins]
          .filter((p) => !obsPlugins.has(p))
          .sort(compareCodeUnits);
        const parts: Array<string> = [];
        if (gone.length > 0) parts.push(`drop ${gone.join(", ")}`);
        if (added.length > 0) parts.push(`add ${added.join(", ")}`);
        change = parts.join(" · ");
      } else if (d.expected === null && d.observed === null) {
        change = "want absent · have an entry that names it";
      } else {
        change = `want ${spellValue(d.expected)} · have ${spellValue(d.observed)}`;
        if (d.kind === "local-edit" && d.detail) {
          change += ` · ${d.detail}`;
        }
      }
      lines.push(
        `  ${label.padEnd(30)} ${d.key.host.padEnd(6)} ${d.key.surface.padEnd(11)} ${d.key.subject}  ${d.kind}  ${withFix(change, d.kind, diff.roots)}`,
      );
      const foldCount = foldedCounts.get(factKeyId(d.key)) ?? 0;
      if (foldCount > 0) {
        lines.push(`  ${"".padEnd(30)} + ${String(foldCount)} facts follow it`);
      }
    }
  }

  const unread = Map.groupBy(
    diff.differences.filter((d) => verdictOf(d) === "unread"),
    (d) => d.detail,
  );
  if (unread.size > 0) {
    lines.push(
      "not checked (it depends on the account that Codex is signed in to, and a sync does the rest)",
    );
    for (const [detail, rows] of unread) {
      lines.push(
        `  ${String(rows.length)} facts  ${detail} · if this stays, check that Codex, or the standalone launcher if one is named here, is up to date and signed in to the right account, then pull`,
      );
    }
  }

  if (showNotes) {
    lines.push("", "notes");
    const sortedNotes = [...diff.notes].sort((a, b) => {
      const kindCmp =
        ALL_NOTE_KINDS.indexOf(a.kind) - ALL_NOTE_KINDS.indexOf(b.kind);
      if (kindCmp !== 0) return kindCmp;
      return compareCodeUnits(a.host, b.host);
    });
    for (const note of sortedNotes) {
      lines.push(
        `  ${note.kind.padEnd(13)} ${note.host.padEnd(7)} ${note.subject}: ${note.detail}`,
      );
    }
  } else {
    lines.push("", "notes (not differences; --notes lists each)");
    for (const kind of ALL_NOTE_KINDS) {
      const counts = new Map<Host, number>();
      let total = 0;
      for (const note of diff.notes) {
        if (note.kind === kind) {
          counts.set(note.host, (counts.get(note.host) ?? 0) + 1);
          total += 1;
        }
      }
      if (total > 0) {
        const byHost = [...counts.entries()]
          .sort(([a], [b]) => compareCodeUnits(a, b))
          .map(([h, c]) => `${h} ${String(c)}`)
          .join(", ");
        lines.push(
          `  ${kind.padEnd(13)} ${String(total).padStart(3)}  ${byHost}`,
        );
      }
    }
  }
  if (diff.notes.length === 0) {
    lines.push("  none");
  }
  return `${lines.join("\n")}\n`;
}

export function driftDifferences(diff: DiffResult): ReadonlyArray<Difference> {
  return [...diff.differences]
    .filter((d) => verdictOf(d) === "drift")
    .sort((a, b) => {
      const sA = a.key !== null ? SURFACE_ORDER[a.key.surface] : 10;
      const sB = b.key !== null ? SURFACE_ORDER[b.key.surface] : 10;
      if (sA !== sB) return sA - sB;
      const eCmp = compareCodeUnits(a.entry?.name ?? "", b.entry?.name ?? "");
      if (eCmp !== 0) return eCmp;
      if (a.key !== null && b.key !== null)
        return compareFactKeys(a.key, b.key);
      return compareCodeUnits(a.detail, b.detail);
    });
}
