// The host steps of a sync's apply, as sync_hosts.py runs them: marketplaces, the Codex runtime, the
// engine catalogs, each accepted artifact, the plugin and skill switches, hook trust and the account
// homes' mirrors. HostRehearsal runs the switches against the real settings files and writes nothing,
// so a --candidate run meets what a pull would meet.
import * as fs from "node:fs";
import * as path from "node:path";
import { decodeJson, LockHeldError } from "@dotfiles/platform";
import type { CommandRunner, ProcessLock } from "@dotfiles/platform";
import { Effect, Schema } from "effect";
import { AcceptedApply, ApplyError, HeldMoveError } from "./accepted-apply.ts";
import type { Prepared, SyncWarning, UnreadSources } from "./accepted-apply.ts";
import { AcceptedInstallations } from "./accepted-installations.ts";
import type { RuntimeValidator } from "./accepted-installations.ts";
import { inspectNativeMarketplace } from "./claude-host.ts";
import type { NativeMarketplaceInfo } from "./claude-host.ts";
import { RUNTIME_KEY, installCodexRuntime } from "./codex-runtime.ts";
import { EVERY_SKILL, OldPlugins } from "./codex-host.ts";
import {
  Install,
  isInstallManaged,
  installVia,
  packagePlacement,
  pluginId,
  repoMarketplace,
} from "./description.ts";
import type { HostMarketplace, Package, Repo, Setup } from "./description.ts";
import type { RuntimePin } from "./runtime-pin.ts";
import type { DeviceInfo, Difference } from "./drift.ts";
import {
  Detail,
  FactValue,
  Pin,
  cloneUrl,
  codexPluginLeftAlone,
  factKeyId,
  isLeftAlone,
  isPlainRecord,
  nativeCliEnvironment,
  pinsEqual,
} from "./host-state.ts";
import type { DeviceRoots, FactKey, Host, SkillMode } from "./host-state.ts";
import {
  ConcurrentEditError,
  exists,
  image,
  isDirectory,
  isLinked,
  same,
  samePath,
} from "./installed-image.ts";
import type { HeldRetries } from "./portable.ts";
import { lockHeldText, stagingFolder, utf8, whileHeld } from "./portable.ts";
import {
  applyMirrors,
  inspectProfilePlugins,
  preflightMirrors,
} from "./profile-plugins.ts";
import {
  compareCodePoints,
  decodeJsonBytes,
  equalJson,
  parseJson,
} from "./json-io.ts";
import { BuildError, resolveChildPath } from "./recipe-builder.ts";
import type { BuiltTree, PackageBuilder } from "./recipe-builder.ts";
import { STEPS, saidText, stopOf, stopText } from "./stop-steps.ts";
import type { HostPlan } from "./host-plan.ts";
import {
  Files,
  RehearsalFiles,
  backupDirectory,
  copyTree,
  failureText,
} from "./sync-files.ts";
import {
  everySkillOff,
  mergeCatalog,
  revokeHookTrust,
  setClaudePluginEnabled,
  setClaudeSkillOverride,
  setPluginEnabled,
  setSkillRow,
} from "./sync-settings.ts";

/** A host command that failed, timed out or wrote output that is not UTF-8, with the text Python's sync prints. */
export class HostCommandError extends Schema.TaggedError<
  HostCommandError,
  { readonly brand: unique symbol }
>()("HostCommandError", { message: Schema.String }) {}

/** A step of the apply that failed, with the text `Sync stopped:` prints after it. */
export class HostStepError extends Schema.TaggedError<
  HostStepError,
  { readonly brand: unique symbol }
>()("HostStepError", { message: Schema.String }) {}

const TIMEOUT_SECONDS = 180;

type Steps = Effect.Effect<
  void,
  HostStepError | HeldMoveError,
  CommandRunner | ProcessLock
>;

export type { HostPlan } from "./host-plan.ts";

export interface HostStepOptions {
  readonly warn?: SyncWarning | undefined;
  readonly held?: HeldRetries | undefined;
}

export type RuntimeInstaller = (
  pin: RuntimePin,
  roots: DeviceRoots,
) => Effect.Effect<string, Error, ProcessLock>;

export interface HostApplyOptions extends HostStepOptions {
  readonly writes?: AcceptedApply;
  // When the backup folder's stamp is taken, as nanoseconds since the epoch.
  readonly epochNanos: bigint;
  readonly installTools?: Effect.Effect<void, Error> | undefined;
  readonly installRuntime?: RuntimeInstaller | undefined;
  readonly oldPlugins?: OldPlugins | undefined;
}

// The names of the packages a plan changes a plugin, tree, skill or role of.
export function changedPackages(
  changes: ReadonlyArray<Difference>,
): ReadonlySet<string> {
  const names = new Set<string>();
  for (const difference of changes) {
    const surface = difference.key?.surface;
    if (
      difference.entry !== null &&
      (surface === "plugin" ||
        surface === "tree" ||
        surface === "skill" ||
        surface === "agent")
    ) {
      names.add(difference.entry.name);
    }
  }
  return names;
}

// Python's repr of a list of strings, as subprocess.TimeoutExpired names its command.
function pythonList(items: ReadonlyArray<string>): string {
  const quote = (text: string) => {
    const single = !text.includes("'") || text.includes('"');
    const mark = single ? "'" : '"';
    const body = text
      .replaceAll("\\", "\\\\")
      .replaceAll("\n", "\\n")
      .replaceAll("\r", "\\r")
      .replaceAll("\t", "\\t");
    return `${mark}${single ? body.replaceAll("'", "\\'") : body}${mark}`;
  };
  return `[${items.map(quote).join(", ")}]`;
}

function modeOf(difference: Difference): SkillMode | null {
  return difference.expected !== null &&
    FactValue.$is("SkillMode")(difference.expected)
    ? difference.expected.mode
    : null;
}

function pluginValue(value: FactValue | null | undefined) {
  return value !== null &&
    value !== undefined &&
    FactValue.$is("PluginValue")(value)
    ? value
    : null;
}

// A catalog plugin the description pins by version, held here at another version.
function behind(
  wanted: FactValue | null | undefined,
  installed: FactValue,
): boolean {
  const want = pluginValue(wanted);
  const have = pluginValue(installed);
  return (
    want !== null &&
    have !== null &&
    Pin.$is("Released")(want.pin) &&
    !pinsEqual(have.pin, want.pin)
  );
}

function relativePosix(from: string, to: string): string {
  return path.relative(from, to).split(path.sep).join("/");
}

function isUnder(target: string, folder: string): boolean {
  const relative = path.relative(folder, target);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

// The switches, skill rows and hook trust both an apply and a rehearsal run.
class HostSteps {
  readonly setup: Setup;
  readonly device: DeviceInfo;
  readonly current: HostPlan;
  readonly roots: DeviceRoots;
  readonly files: Files;
  // Each engine catalog that differs from what the description wants, with the plugins it must list.
  readonly catalogs: ReadonlyMap<string, ReadonlySet<string>>;
  readonly packages: ReadonlySet<string>;
  protected readonly warn: SyncWarning;

  constructor(
    setup: Setup,
    device: DeviceInfo,
    current: HostPlan,
    files: Files,
    options?: HostStepOptions,
  ) {
    this.setup = setup;
    this.device = device;
    this.current = current;
    this.roots = device.roots;
    this.files = files;
    this.warn =
      options?.warn ??
      ((line) => {
        process.stderr.write(`${line}\n`);
      });
    const catalogs = new Map<string, ReadonlySet<string>>();
    for (const difference of current.changes) {
      const expected = difference.expected;
      if (
        difference.key !== null &&
        difference.key.surface === "marketplace" &&
        expected !== null &&
        FactValue.$is("EngineMarketplace")(expected)
      ) {
        catalogs.set(
          `${difference.key.host}\0${difference.key.subject}`,
          expected.plugins,
        );
      }
    }
    this.catalogs = catalogs;
    const names = new Set(changedPackages(current.changes));
    for (const pkg of Object.values(setup.packages)) {
      for (const host of ["codex", "claude"] as const) {
        const placement = packagePlacement(pkg, host);
        if (
          placement !== null &&
          placement.installs.some(
            (install) =>
              catalogs.has(`${host}\0${installVia(install, host)}`) &&
              isInstallManaged(install),
          )
        ) {
          names.add(pkg.name);
        }
      }
    }
    this.packages = new Set(
      [...names].filter((name) => name in setup.packages),
    );
  }

  // The host's own command, run as sync_hosts.Apply.command runs it: the settings it may touch kept
  // in the backup first, CODEX_HOME and CLAUDE_CONFIG_DIR naming this device's homes, 180 seconds.
  command(host: Host, ...args: ReadonlyArray<string>): string {
    const state = this.device.hosts.find((item) => item.host === host);
    if (state === undefined) {
      throw new ApplyError({ message: `'${host}' is not installed` });
    }
    const protectedFiles =
      host === "codex"
        ? [path.join(this.roots.codexHome, "config.toml")]
        : [
            path.join(this.roots.claudeHome, "settings.json"),
            path.join(
              this.roots.claudeHome,
              "plugins",
              "installed_plugins.json",
            ),
            path.join(
              this.roots.claudeHome,
              "plugins",
              "known_marketplaces.json",
            ),
          ];
    for (const file of protectedFiles) {
      this.files.rememberSync(file);
    }
    const environment = nativeCliEnvironment();
    environment["CODEX_HOME"] = this.roots.codexHome;
    environment["CLAUDE_CONFIG_DIR"] = this.roots.claudeHome;
    const argv = [...state.cli, ...args];
    const result = Bun.spawnSync(argv, {
      cwd: this.roots.home,
      env: environment,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: TIMEOUT_SECONDS * 1000,
    });
    if (result.exitedDueToTimeout === true) {
      throw new HostCommandError({
        message: stopText({
          problem: `Command '${pythonList(argv)}' timed out after ${String(TIMEOUT_SECONDS)} seconds`,
          step: STEPS.pullAgain(),
        }),
      });
    }
    const decode = (bytes: Uint8Array) =>
      new TextDecoder("utf-8")
        .decode(bytes)
        .replaceAll("\r\n", "\n")
        .replaceAll("\r", "\n");
    if (result.exitCode !== 0) {
      const stderr = result.stderr;
      const said = decode(stderr.byteLength > 0 ? stderr : result.stdout);
      throw new HostCommandError({
        message: saidText({
          problem: `${host} ${args.slice(0, 3).join(" ")} failed`,
          said: Array.from(said).slice(-2000).join(""),
          step: STEPS.fixSaid(host === "codex" ? "Codex" : "Claude Code"),
        }),
      });
    }
    try {
      return new TextDecoder("utf-8", { fatal: true })
        .decode(result.stdout)
        .replaceAll("\r\n", "\n")
        .replaceAll("\r", "\n");
    } catch (error) {
      throw new HostCommandError({
        message: `its output is not UTF-8 (${failureText(error)}) from ${argv.join(" ")}`,
      });
    }
  }

  protected install(host: Host, identity: string): void {
    const key: FactKey = { host, surface: "plugin", subject: identity };
    const existing = this.current.observations[host]?.facts.get(factKeyId(key));
    // `codex plugin add` and `claude plugin install` switch the plugin on, possibly before they fail.
    const kept = Object.entries(this.setup.packages).some(([name, pkg]) =>
      (packagePlacement(pkg, host)?.installs ?? []).some(
        (install) =>
          pluginId(name, install, host) === identity &&
          isInstallManaged(install) &&
          !install.enabled,
      ),
    );
    try {
      if (host === "codex") {
        this.command(host, "plugin", "add", identity, "--json");
      } else if (existing === undefined && !this.hasClaudeCopy(identity)) {
        this.command(
          host,
          "plugin",
          "install",
          identity,
          "--scope",
          "user",
          "--json",
        );
      } else {
        this.command(
          host,
          "plugin",
          "update",
          identity,
          "--scope",
          "user",
          "--json",
        );
      }
    } catch (error) {
      if (kept) {
        try {
          if (this.hasSwitch(host, identity)) {
            this.enabled(host, identity, false);
          }
        } catch (failed) {
          const kind =
            typeof failed === "object" && failed !== null && "_tag" in failed
              ? String(failed._tag)
              : failed instanceof Error
                ? failed.name
                : typeof failed;
          this.warn(
            `${host}: could not switch ${identity} off after its failed install, so it may still be on: ${kind}: ${failureText(failed)}`,
          );
        }
      }
      throw error;
    }
    if (kept) {
      this.enabled(host, identity, false);
    }
  }

  /** Whether Claude Code holds a copy of a plugin, also when the plan has none because its build is gone. An install then
   * leaves the old copy as it is. */
  private hasClaudeCopy(identity: string): boolean {
    return this.claudeInstalls(identity).some(
      ({ installPath }) =>
        typeof installPath === "string" && isDirectory(installPath),
    );
  }

  private get claudeRecords(): string {
    return path.join(
      this.roots.claudeHome,
      "plugins",
      "installed_plugins.json",
    );
  }

  /** Claude Code's records of a plugin that it installed for the user and not for one project. */
  private claudeInstalls(
    identity: string,
  ): ReadonlyArray<Record<string, unknown>> {
    const held = tableIn(readJsonOr(this.claudeRecords), "plugins")[identity];
    return Array.isArray(held)
      ? held
          .filter((record: unknown) => isPlainRecord(record))
          .filter((record) => record["scope"] === "user")
      : [];
  }

  private hasSwitch(host: Host, identity: string): boolean {
    const file =
      host === "codex"
        ? path.join(this.roots.codexHome, "config.toml")
        : path.join(this.roots.claudeHome, "settings.json");
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      return false;
    }
    const text = utf8(fs.readFileSync(file));
    const parsed: unknown =
      host === "codex" ? Bun.TOML.parse(text) : decodeJson(text);
    const table = isPlainRecord(parsed)
      ? parsed[host === "codex" ? "plugins" : "enabledPlugins"]
      : undefined;
    return isPlainRecord(table) && identity in table;
  }

  /** What the description retired and this device still has. */
  protected get retired(): ReadonlyArray<Difference> {
    return this.current.changes.filter(
      ({ kind, entry }) => kind === "extra" && entry === null,
    );
  }

  /** Uninstalls what the description retired. An earlier sync can have stopped after any of these steps, so each one
   * looks at what the app still has. The switches of a plugin's skills go before it, because once it is gone nothing
   * says whose they are. A marketplace goes after its plugins. */
  protected retire(): void {
    const { retired } = this;
    const gone = (surface: "plugin" | "marketplace") =>
      retired.flatMap(({ key }) => (key?.surface === surface ? [key] : []));
    this.skills(retired);
    for (const { host, subject } of gone("plugin")) {
      if (host === "codex") {
        // Codex answers "ok" for a plugin that it no longer has.
        this.command(host, "plugin", "remove", subject, "--json");
      } else {
        this.retireClaudePlugin(subject);
      }
    }
    for (const { host, subject } of gone("marketplace")) {
      if (host === "codex") {
        this.command(
          host,
          "plugin",
          "marketplace",
          "remove",
          subject,
          "--json",
        );
      } else {
        this.retireClaudeMarketplace(subject);
      }
    }
  }

  /** Claude Code refuses to uninstall a plugin that it has no record of, so only the plugin's switch goes then. */
  private retireClaudePlugin(identity: string): void {
    if (this.claudeInstalls(identity).length > 0) {
      // Its data folder can hold what a user made with it.
      this.command(
        "claude",
        "plugin",
        "uninstall",
        identity,
        "--scope",
        "user",
        "--keep-data",
        "--json",
      );
    }
    if (this.hasSwitch("claude", identity)) {
      this.dropClaudeSetting("enabledPlugins", identity);
    }
  }

  private retireClaudeMarketplace(name: string): void {
    const own = (identity: string) => identity.endsWith(`@${name}`);
    const recorded = tableIn(readJsonOr(this.claudeRecords), "plugins");
    for (const identity of Object.keys(recorded).filter(own)) {
      this.retireClaudePlugin(identity);
    }
    // Claude Code uninstalls what is left of a marketplace that it removes, in projects too, and deletes the data
    // folders of those plugins. Without a record it leaves them.
    if (Object.keys(recorded).some(own)) {
      this.files.jsonSync(this.claudeRecords, (data) => {
        for (const identity of Object.keys(tableIn(data, "plugins"))) {
          if (own(identity)) delete tableIn(data, "plugins")[identity];
        }
      });
    }
    const home = this.roots.claudeHome;
    const registry = path.join(home, "plugins", "known_marketplaces.json");
    // Claude Code refuses to remove a marketplace that only its settings name.
    if (Object.hasOwn(tableIn({ all: readJsonOr(registry) }, "all"), name)) {
      this.command("claude", "plugin", "marketplace", "remove", name, "--json");
    }
    const settings = readJsonOr(path.join(home, "settings.json"));
    if (Object.hasOwn(tableIn(settings, "extraKnownMarketplaces"), name)) {
      this.dropClaudeSetting("extraKnownMarketplaces", name);
    }
  }

  private dropClaudeSetting(table: string, name: string): void {
    this.files.jsonSync(
      path.join(this.roots.claudeHome, "settings.json"),
      (data) => {
        delete tableIn(data, table)[name];
      },
    );
  }

  protected plugins(unread: UnreadSources = new Map()): void {
    const wanted = new Map<string, FactValue | null>();
    for (const difference of this.current.changes) {
      if (difference.key !== null && difference.key.surface === "plugin") {
        wanted.set(factKeyId(difference.key), difference.expected);
      }
    }
    for (const state of this.device.hosts) {
      const host = state.host;
      const observation = this.current.observations[host];
      for (const name of [...this.packages].sort(compareCodePoints)) {
        const pkg: Package | undefined = this.setup.packages[name];
        const placement =
          pkg === undefined ? null : packagePlacement(pkg, host);
        if (pkg === undefined || placement === null || unread.has(name)) {
          continue;
        }
        for (const install of placement.installs) {
          const identity = pluginId(name, install, host);
          const key: FactKey = { host, surface: "plugin", subject: identity };
          if (isLeftAlone(observation, key)) {
            continue;
          }
          const id = factKeyId(key);
          const existing = observation?.facts.get(id);
          const value = pluginValue(existing?.value);
          if (!install.enabled) {
            if (value !== null && (value.enabled || value.fileOn)) {
              this.enabled(host, identity, false);
            }
            continue;
          }
          if (
            pkg.source === null &&
            (existing === undefined || behind(wanted.get(id), existing.value))
          ) {
            this.install(host, identity);
          }
          if (existing === undefined || value === null || !value.enabled) {
            this.enabled(host, identity, true);
          }
        }
      }
    }
  }

  protected enabled(host: Host, identity: string, enabled: boolean): void {
    if (host === "codex") {
      this.files.tomlSync(
        path.join(this.roots.codexHome, "config.toml"),
        (document) => {
          setPluginEnabled(document, identity, enabled);
        },
      );
    } else {
      this.files.jsonSync(
        path.join(this.roots.claudeHome, "settings.json"),
        (data) => {
          setClaudePluginEnabled(data, identity, enabled);
        },
      );
    }
  }

  protected skills(
    changes: ReadonlyArray<Difference> = this.current.changes,
  ): void {
    // Codex applies the last row that matches a skill, so a path row that turns an entry on goes after
    // the name rows.
    const late = (difference: Difference) =>
      difference.key !== null &&
      difference.key.host === "codex" &&
      difference.key.subject.startsWith("{") &&
      modeOf(difference) === "on";
    const ordered = [
      ...changes.filter((difference) => !late(difference)),
      ...changes.filter(late),
    ];
    for (const difference of ordered) {
      const key = difference.key;
      if (key === null || key.surface !== "skill") {
        continue;
      }
      const mode = modeOf(difference);
      if (key.host === "codex" && key.subject.endsWith(`:${EVERY_SKILL}`)) {
        const detail = this.current.observations.codex?.details.get(
          factKeyId(key),
        );
        const names =
          detail !== undefined && Detail.$is("OffRows")(detail)
            ? detail.names
            : new Set<string>();
        this.everySkillOff(names);
      } else if (key.host === "codex") {
        const isPath = key.subject.startsWith("{");
        const name = isPath ? this.expand(key.subject) : key.subject;
        this.files.tomlSync(
          path.join(this.roots.codexHome, "config.toml"),
          (document) => {
            setSkillRow(document, isPath ? "path" : "name", name, mode);
          },
        );
      } else {
        let name = key.subject;
        if (key.subject.includes("@")) {
          const cut = key.subject.indexOf(":");
          const identity = cut === -1 ? key.subject : key.subject.slice(0, cut);
          const skill = cut === -1 ? "" : key.subject.slice(cut + 1);
          if (identity.endsWith("@codex-aligned")) {
            continue;
          }
          name = `${identity.split("@")[0] ?? ""}:${skill}`;
        }
        this.files.jsonSync(
          path.join(this.roots.claudeHome, "settings.json"),
          (data) => {
            setClaudeSkillOverride(data, name, mode);
          },
        );
      }
    }
  }

  // Codex's trust taken back from the hooks of each plugin whose hooks the description keeps untrusted.
  protected hooks(): void {
    const unwanted = this.current.changes.flatMap((difference) =>
      difference.key !== null &&
      difference.key.host === "codex" &&
      difference.key.surface === "hook" &&
      difference.expected === null
        ? [difference.key.subject]
        : [],
    );
    if (unwanted.length === 0) {
      return;
    }
    this.files.tomlSync(
      path.join(this.roots.codexHome, "config.toml"),
      (document) => {
        revokeHookTrust(document, unwanted);
      },
    );
  }

  private everySkillOff(names: ReadonlySet<string>): void {
    const file = path.join(this.roots.codexHome, "config.toml");
    this.files.tomlSync(file, (document) => {
      everySkillOff(document, names);
      let written: unknown;
      try {
        written = Bun.TOML.parse(document.render(file));
      } catch (error) {
        throw new HostStepError({
          message: `${file}: the off rows would leave TOML that does not parse: ${failureText(error)}`,
        });
      }
      const skills = isPlainRecord(written) ? written["skills"] : undefined;
      const rows =
        isPlainRecord(skills) && Array.isArray(skills["config"])
          ? skills["config"]
          : [];
      for (const name of names) {
        const states = new Set(
          rows.flatMap((row: unknown) =>
            isPlainRecord(row) && row["name"] === name ? [row["enabled"]] : [],
          ),
        );
        if (states.size !== 1 || !states.has(false)) {
          throw new HostStepError({
            message: `${file}: the off rows did not land; put the [[skills.config]] tables together`,
          });
        }
      }
    });
  }

  expand(value: string): string {
    const tokens = [
      ["home", this.roots.home],
      ["codex_home", this.roots.codexHome],
      ["claude_home", this.roots.claudeHome],
      ["agents_home", this.roots.agentsHome],
      ["engine", this.roots.engine],
    ] as const;
    for (const [token, base] of tokens) {
      const prefix = `{${token}}`;
      if (value === prefix || value.startsWith(`${prefix}/`)) {
        return resolveChildPath(
          base,
          value.slice(prefix.length).replace(/^\/+/u, ""),
        );
      }
    }
    throw new HostStepError({
      message: `Not a managed device-relative path: ${value}`,
    });
  }
}

/** sync_hosts.Rehearsal: the plugin and skill switches and the hook trust a pull would change, run on this
 * device's real settings with nothing written and no host command run. */
export class HostRehearsal extends HostSteps {
  constructor(
    setup: Setup,
    device: DeviceInfo,
    current: HostPlan,
    options?: HostStepOptions,
  ) {
    super(setup, device, current, new RehearsalFiles(), options);
  }

  override command(): string {
    return "";
  }

  run(): void {
    this.retire();
    this.plugins();
    this.skills();
    this.hooks();
  }
}

function step<A>(
  run: () => A,
): Effect.Effect<A, HostStepError | HeldMoveError> {
  return Effect.try({
    try: run,
    catch: (error) =>
      error instanceof HeldMoveError
        ? error
        : new HostStepError({ message: stopOf(error, failureText(error)) }),
  });
}

/** sync_hosts.Apply: prepare builds and stages what the plan changes, and run puts it in place. */
export class HostApply extends HostSteps {
  readonly owner: AcceptedInstallations;
  readonly writes: AcceptedApply;
  readonly builder: PackageBuilder;
  readonly held: Array<HeldMoveError> = [];
  /** What waits for a source that Git couldn't fetch. Nothing of it changes in this run. */
  unread: UnreadSources = new Map();
  private readonly options: HostApplyOptions;
  private readonly oldPlugins: OldPlugins;
  private prepared: Prepared | null = null;

  constructor(
    setup: Setup,
    device: DeviceInfo,
    current: HostPlan,
    builder: PackageBuilder,
    options: HostApplyOptions,
  ) {
    super(
      setup,
      device,
      current,
      new Files(backupDirectory(device.roots, options.epochNanos)),
      options,
    );
    this.builder = builder;
    this.options = options;
    this.oldPlugins =
      options.oldPlugins ?? new OldPlugins(this.roots, { warn: this.warn });
    this.writes =
      options.writes ??
      new AcceptedApply(
        new AcceptedInstallations(setup, device, {
          configurations: current.configurations,
        }),
        options,
      );
    this.owner = this.writes.owner;
  }

  protected override install(host: Host, identity: string): void {
    const native = () => {
      super.install(host, identity);
    };
    if (host !== "codex") {
      native();
      return;
    }
    const [name = "", marketplace = ""] = identity.split("@");
    const cache = path.join(this.roots.codexHome, "plugins", "cache");
    this.oldPlugins.replacing([path.join(cache, marketplace, name)], native);
  }

  private get built(): Readonly<Record<string, BuiltTree>> {
    return this.prepared?.built ?? {};
  }

  // prepare, with the runtime configuration validated between the builds and the final checks.
  prepare(validate: RuntimeValidator): Steps {
    return Effect.gen({ self: this }, function* () {
      const draft = yield* step(() =>
        this.writes.draft(
          this.current.observations,
          this.builder,
          this.packages,
        ),
      );
      yield* validate(this.owner.configurations, this.roots).pipe(
        // The plan after the sync reports it.
        Effect.catchTag("ModelNotOffered", () => Effect.void),
        Effect.mapError(
          (error) => new HostStepError({ message: failureText(error) }),
        ),
      );
      this.prepared = yield* step(() => this.writes.admit(draft));
      this.unread = draft.unread;
    });
  }

  run(): Steps {
    return Effect.gen({ self: this }, function* () {
      const prepared = this.prepared;
      if (prepared === null) {
        return yield* new HostStepError({ message: "prepare has not run" });
      }
      yield* step(() => {
        this.writes.preflight(prepared);
        preflightMirrors(this.current.profileMirrors);
      });
      // Before the first uninstall, so that a copy that fails stops the sync while everything still stands.
      yield* this.saveRetired();
      // While the catalogs still list the retired plugins, because each app looks a plugin up there.
      yield* step(() => {
        this.retire();
      });
      yield* this.marketplaces();
      yield* this.runtime();
      yield* step(() => {
        this.writes.preflight(prepared);
        this.catalogSteps(prepared);
      });
      for (const token of prepared.artifacts) {
        yield* step(() => {
          try {
            this.writes.apply(
              token,
              this.files,
              (host, identity) => {
                this.install(host, identity);
              },
              (identity, source) => {
                this.point(identity, source);
              },
            );
          } catch (error) {
            if (!(error instanceof HeldMoveError)) {
              throw error;
            }
            this.held.push(error);
          }
        });
      }
      // The loop writes the mise config after its plugin installs, and Codex runs through a launcher
      // that asks mise for the pinned Node, so the new pins install before the next Codex command.
      const tools = this.options.installTools;
      if (tools !== undefined) {
        yield* tools.pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              this.warn(
                `Sync: the tools the mise config pins did not install: ${failureText(error)}`,
              );
            }),
          ),
        );
      }
      yield* step(() => {
        this.plugins(this.unread);
        this.skills(
          this.current.changes.filter(
            ({ entry }) => entry === null || !this.unread.has(entry.name),
          ),
        );
        this.hooks();
      });
      // Planned again, because the steps above can replace the accepted ~/.codex copy the homes mirror.
      const owner = this.owner;
      const inspection = yield* inspectProfilePlugins(
        this.setup,
        this.roots,
        this.current.accountHomes,
        (identity) => owner.accepted(identity),
        null,
        codexPluginLeftAlone(this.current.observations.codex),
      ).pipe(
        Effect.mapError(
          (error) => new HostStepError({ message: failureText(error) }),
        ),
      );
      yield* step(() => {
        this.oldPlugins.replacing(
          inspection.mirrors.map(({ target }) => path.dirname(target)),
          () => {
            applyMirrors(
              inspection.mirrors,
              this.roots,
              (identity) => owner.accepted(identity),
              this.files,
              this.warn,
              this.options.held,
            );
          },
        );
      });
    });
  }

  close(): void {
    this.writes.close();
  }

  /** Copies all that goes with what is retired, with every edit, commit and file in it that is nowhere else. The originals
   * stay for the apps to delete, because Codex lists no plugin at all while a clone that its settings name is gone. */
  private saveRetired(): Steps {
    const homes = {
      codex: this.roots.codexHome,
      claude: this.roots.claudeHome,
    };
    const places = this.retired.flatMap(({ key }) =>
      key === null
        ? []
        : goesWith(key).map((place) => ({
            place: path.join(key.host, place),
            original: path.join(homes[key.host], place),
          })),
    );
    return Effect.forEach(
      places.filter(
        ({ place }) =>
          !places.some(
            (other) => other.place !== place && isUnder(place, other.place),
          ),
      ),
      ({ place, original }) =>
        this.files.copyAside(original, place).pipe(
          Effect.map((copy) => {
            if (copy === null) return;
            this.warn(
              `Retired and backed up before it is deleted: ${copy} holds what ${original} held`,
              "edited-backup",
            );
          }),
          Effect.mapError(({ message }) => new HostStepError({ message })),
        ),
      { concurrency: 1, discard: true },
    );
  }

  private marketplaces(): Steps {
    return Effect.gen({ self: this }, function* () {
      for (const difference of this.current.changes) {
        const key = difference.key;
        if (
          key === null ||
          key.surface !== "marketplace" ||
          difference.expected === null
        ) {
          continue;
        }
        const entry = difference.entry;
        const repo = entry === null ? undefined : this.setup.repos[entry.name];
        if (repo === undefined) {
          continue;
        }
        const spec = repoMarketplace(repo, key.host);
        if (key.host === "codex") {
          yield* step(() =>
            this.command(
              "codex",
              "plugin",
              "marketplace",
              "add",
              repo.url,
              "--ref",
              repo.commit,
              "--json",
            ),
          );
        } else if (spec !== null) {
          yield* this.claudeGitMarketplace(repo, spec);
        }
      }
    });
  }

  // The bundle, then its catalog, before any plugin from it. The catalog is registered whenever the
  // runtime changes, and registering it again at the same path is harmless.
  private runtime(): Steps {
    return Effect.gen({ self: this }, function* () {
      const id = factKeyId(RUNTIME_KEY);
      if (
        !this.current.changes.some(
          (difference) =>
            difference.key !== null && factKeyId(difference.key) === id,
        )
      ) {
        return;
      }
      const pin = this.setup.runtime?.[0];
      if (pin === undefined) {
        return yield* new HostStepError({
          message: "The Codex runtime changed, and the description pins none",
        });
      }
      const installer: RuntimeInstaller =
        this.options.installRuntime ??
        ((runtime, roots) =>
          installCodexRuntime(runtime, roots, { say: this.warn }));
      const catalog = yield* installer(pin, this.roots).pipe(
        Effect.mapError(
          (error) =>
            new HostStepError({
              message:
                error instanceof LockHeldError
                  ? lockHeldText(error.lockPath)
                  : failureText(error),
            }),
        ),
      );
      yield* step(() =>
        this.command(
          "codex",
          "plugin",
          "marketplace",
          "add",
          catalog,
          "--json",
        ),
      );
    });
  }

  private registration(spec: HostMarketplace, repo: Repo) {
    const settingsPath = path.join(this.roots.claudeHome, "settings.json");
    const registryPath = path.join(
      this.roots.claudeHome,
      "plugins",
      "known_marketplaces.json",
    );
    return Effect.gen({ self: this }, function* () {
      const { settings, registry } = yield* step(() => ({
        settings: readJsonOr(settingsPath),
        registry: readJsonOr(registryPath),
      }));
      const known = isPlainRecord(settings)
        ? settings["extraKnownMarketplaces"]
        : undefined;
      const configuredValue = isPlainRecord(known)
        ? known[spec.name]
        : undefined;
      const configured = isPlainRecord(configuredValue) ? configuredValue : {};
      const registeredValue = isPlainRecord(registry)
        ? registry[spec.name]
        : undefined;
      const registered = isPlainRecord(registeredValue)
        ? registeredValue
        : undefined;
      const native: NativeMarketplaceInfo | null =
        yield* inspectNativeMarketplace(
          this.roots,
          spec.name,
          configured,
          registered,
        ).pipe(
          Effect.mapError(
            (error) => new HostStepError({ message: error.message }),
          ),
        );
      if (native !== null && native.url !== cloneUrl(repo.url)) {
        return yield* new HostStepError({
          message: `Native marketplace has a different source: ${spec.name}: ${registryPath} does not name ${cloneUrl(repo.url)}, as the setup does`,
        });
      }
      return { configured, registered: registeredValue, native };
    });
  }

  private claudeGitMarketplace(repo: Repo, spec: HostMarketplace): Steps {
    const { claudeHome } = this.roots;
    const settingsPath = path.join(claudeHome, "settings.json");
    const registryPath = path.join(
      claudeHome,
      "plugins",
      "known_marketplaces.json",
    );
    return Effect.gen({ self: this }, function* () {
      let found = yield* this.registration(spec, repo);
      if (
        found.native !== null &&
        found.native.pinned &&
        found.native.commit === repo.commit
      ) {
        return;
      }
      if (found.native === null) {
        const destination = path.join(
          this.roots.claudeHome,
          "plugins",
          "marketplaces",
          spec.name,
        );
        if (
          Object.keys(found.configured).length > 0 ||
          exists(destination) ||
          isLinked(destination)
        ) {
          return yield* new HostStepError({
            message: `Unregistered native marketplace state preserved: ${spec.name}: known_marketplaces.json lacks it, but ${destination} or extraKnownMarketplaces in ${settingsPath} holds it`,
          });
        }
        const sparse =
          spec.sparse.length > 0 ? ["--sparse", ...spec.sparse] : [];
        yield* step(() =>
          this.command(
            "claude",
            "plugin",
            "marketplace",
            "add",
            repo.url,
            "--scope",
            "user",
            "--json",
            ...sparse,
          ),
        );
        found = yield* this.registration(spec, repo);
        if (found.native === null) {
          return yield* new HostStepError({
            message: `Native marketplace registration is missing: ${spec.name} in ${registryPath}`,
          });
        }
      }
      const { configured, registered } = found;
      const pinSource = (data: Record<string, unknown>, settings: boolean) => {
        const holder = settings ? data["extraKnownMarketplaces"] : data;
        const entries = isPlainRecord(holder) ? holder : {};
        const entry = entries[spec.name];
        if (
          !equalJson(
            entry ?? null,
            settings ? configured : (registered ?? null),
          )
        ) {
          throw new ConcurrentEditError({
            problem: `Native marketplace registration changed: ${spec.name} in ${settings ? settingsPath : registryPath}`,
            step: STEPS.pullAgain(),
          });
        }
        const source = isPlainRecord(entry) ? entry["source"] : undefined;
        if (!isPlainRecord(entry) || !isPlainRecord(source)) {
          throw new HostStepError({
            message: `Native marketplace registration names no source: ${spec.name} in ${settings ? settingsPath : registryPath}`,
          });
        }
        source["ref"] = repo.commit;
        entry["autoUpdate"] = false;
      };
      yield* step(() => {
        this.files.jsonSync(settingsPath, (data) => {
          pinSource(data, true);
        });
        this.files.jsonSync(registryPath, (data) => {
          pinSource(data, false);
        });
      });
      const pinned = yield* this.registration(spec, repo);
      const root = pinned.native?.root;
      if (root === undefined) {
        return yield* new HostStepError({
          message: `Native marketplace registration is missing: ${spec.name} in ${registryPath}`,
        });
      }
      yield* step(() =>
        this.builder.sources.checkout(repo.url, repo.commit, root),
      );
      const actual = (yield* this.registration(spec, repo)).native;
      if (actual === null || !actual.pinned || actual.commit !== repo.commit) {
        return yield* new HostStepError({
          message: `Native marketplace did not retain its exact pin: ${spec.name} in ${registryPath}`,
        });
      }
    });
  }

  // Each engine catalog gets the entries of the packages built in this run. One that differs from what
  // the description wants is rewritten to list exactly its managed plugins. A package is built for both
  // apps, so an app this device doesn't have gets no catalog, and one that a sync leaves alone keeps its own.
  private catalogSteps(prepared: Prepared): void {
    const hosts = new Set(this.device.hosts.map(({ host }) => host));
    const forCodex =
      hosts.has("codex") &&
      !isLeftAlone(this.current.observations.codex, {
        host: "codex",
        surface: "marketplace",
        subject: "personal",
      });
    const entries: Array<Record<string, unknown>> = [];
    for (const name of forCodex ? Object.keys(prepared.built) : []) {
      const pkg = this.setup.packages[name];
      const install = pkg?.codex?.installs.find(
        (item) => Install.$is("EngineInstall")(item) && isInstallManaged(item),
      );
      if (install === undefined) {
        continue;
      }
      const identity = `plugin:codex:${pluginId(name, install, "codex")}`;
      const source = this.writes.catalogSource(identity);
      if (source === null && this.writes.namesLater(identity)) {
        continue;
      }
      entries.push(this.entry(name, source));
    }
    const managed = this.catalogs.get("codex\0personal");
    if (entries.length > 0 || managed !== undefined) {
      const changed = this.files.jsonSync(
        path.join(this.roots.agentsHome, "plugins", "marketplace.json"),
        (data) => {
          mergeCatalog(data, "personal", entries, managed);
        },
      );
      if (changed || managed !== undefined) {
        this.command(
          "codex",
          "plugin",
          "marketplace",
          "add",
          path.dirname(this.roots.agentsHome),
          "--json",
        );
      }
    }
    const directories: ReadonlyArray<readonly [string, string]> = [
      [
        "codex-aligned",
        path.join(this.roots.claudeHome, "marketplaces", "codex-aligned"),
      ],
      ["personal-collections", path.join(this.roots.engine, "claude")],
    ];
    const listed = new Map<string, Array<Record<string, unknown>>>(
      directories.map(([name]) => [name, []]),
    );
    for (const [identity, built] of hosts.has("claude")
      ? Object.entries(prepared.claude)
      : []) {
      const cut = identity.indexOf("@");
      const name = identity.slice(0, cut);
      const marketplace = identity.slice(cut + 1);
      const catalog = directories.find(([known]) => known === marketplace)?.[1];
      if (cut === -1 || catalog === undefined) {
        continue;
      }
      const destination = path.join(catalog, "plugins", name, built.version);
      if (!samePath(destination, built.root)) {
        stageSource(built.root, destination);
      }
      listed.get(marketplace)?.push({
        name,
        source: `./${relativePosix(catalog, destination)}`,
        version: built.version,
      });
    }
    for (const [name, directory] of directories) {
      const catalogEntries = listed.get(name) ?? [];
      const managedHere = this.catalogs.get(`claude\0${name}`);
      if (catalogEntries.length === 0 && managedHere === undefined) {
        continue;
      }
      const file = path.join(directory, ".claude-plugin", "marketplace.json");
      let changed: boolean;
      if (name === "codex-aligned" && prepared.catalogs.has(file)) {
        changed = this.files.jsonSinceSync(
          file,
          prepared.catalogs.get(file) ?? null,
          (data) => {
            mergeCatalog(data, name, catalogEntries, managedHere);
          },
        );
      } else {
        changed = this.files.jsonSync(file, (data) => {
          mergeCatalog(data, name, catalogEntries, managedHere);
        });
      }
      if (changed || managedHere !== undefined) {
        this.command(
          "claude",
          "plugin",
          "marketplace",
          "add",
          directory,
          "--scope",
          "user",
          "--json",
        );
      }
    }
  }

  // A personal catalog entry that names source, or, when null, the release built in this run.
  private entry(name: string, given: string | null): Record<string, unknown> {
    let source = given;
    if (source === null) {
      const built = this.built[name];
      if (built === undefined) {
        throw new BuildError({
          message: `The release has no build of ${name} for the personal catalog`,
        });
      }
      source = built.root;
      if (!isUnder(source, path.dirname(this.roots.agentsHome))) {
        source = path.join(
          this.roots.agentsHome,
          "plugins",
          "sources",
          name,
          built.digest.replace(/^sha256:/u, ""),
        );
        stageSource(built.root, source);
      }
    }
    return {
      name,
      source: {
        source: "local",
        path: `./${relativePosix(path.dirname(this.roots.agentsHome), source)}`,
      },
      policy: { installation: "AVAILABLE", authentication: "ON_USE" },
      category: "Developer Tools",
    };
  }

  // Name source, or the release when null, as the plugin's source in the personal catalog, once the
  // plugin's folder is in place. The plugin's other staged sources go.
  private point(plugin: string, source: string | null): void {
    const name = plugin.split("@")[0] ?? plugin;
    const entry = this.entry(name, source);
    if (
      this.files.jsonSync(
        path.join(this.roots.agentsHome, "plugins", "marketplace.json"),
        (data) => {
          mergeCatalog(data, "personal", [entry]);
        },
      )
    ) {
      this.command(
        "codex",
        "plugin",
        "marketplace",
        "add",
        path.dirname(this.roots.agentsHome),
        "--json",
      );
    }
    const location = entry["source"];
    const relative = isPlainRecord(location) ? location["path"] : undefined;
    const named = path.join(
      path.dirname(this.roots.agentsHome),
      typeof relative === "string" ? relative : "",
    );
    const folder = path.join(this.roots.agentsHome, "plugins", "sources", name);
    if (!isDirectory(folder)) {
      return;
    }
    for (const child of fs.readdirSync(folder).sort(compareCodePoints)) {
      const held = path.join(folder, child);
      if (samePath(held, named) || !/^[0-9a-f]{64}$/u.test(child)) {
        continue;
      }
      let reason: string;
      try {
        if (
          isLinked(held) ||
          !isDirectory(held) ||
          this.roots.treeDigestSync(held) !== `sha256:${child}`
        ) {
          reason = "it is not the tree its name is the digest of";
        } else {
          fs.rmSync(held, { recursive: true, force: true });
          continue;
        }
      } catch (error) {
        reason = failureText(error);
      }
      this.warn(`Staged source left in place: ${held}: ${reason}`);
    }
  }
}

/** The files and folders, below the app's home, that go with a retired item. Codex 0.181.0-alpha.6 and Claude Code 2.1.358
 * deleted these in sealed homes on 2026-12-25. Claude Code deletes an installed copy only about two weeks later, and a
 * pull deletes the builds of codex-aligned after the machine has started again. */
function goesWith({ host, surface, subject }: FactKey): ReadonlyArray<string> {
  if (surface === "plugin") {
    const [name = "", marketplace = ""] = subject.split("@");
    const installed = path.join("plugins", "cache", marketplace, name);
    const builds = path.join("marketplaces", marketplace, "plugins", name);
    return host === "codex" ? [installed] : [installed, builds];
  }
  if (surface !== "marketplace") return [];
  if (host === "codex") return [path.join(".tmp", "marketplaces", subject)];
  const clone = path.join("plugins", "marketplaces", subject);
  // Claude Code uninstalls the marketplace's other plugins too.
  const installed = path.join("plugins", "cache", subject);
  return [clone, `${clone}.bak`, `${clone}.json`, installed];
}

/** A table of a JSON document, or an empty one. */
function tableIn(data: unknown, name: string): Record<string, unknown> {
  const table = isPlainRecord(data) ? data[name] : undefined;
  return isPlainRecord(table) ? table : {};
}

function readJsonOr(file: string): unknown {
  return fs.existsSync(file)
    ? parseJson(decodeJsonBytes(fs.readFileSync(file)))
    : {};
}

function stageSource(source: string, destination: string): void {
  const expected = image(source);
  const published = () => exists(destination) || isLinked(destination);
  if (!published()) {
    const parent = path.dirname(destination);
    fs.mkdirSync(parent, { recursive: true });
    const work = stagingFolder(".stage-source-", parent);
    const staged = path.join(work, "tree");
    try {
      copyTree(source, staged);
      whileHeld(() => {
        if (published()) {
          throw new ConcurrentEditError({
            problem: `Tree changed during replacement: ${destination}`,
            step: STEPS.pullAgain(),
          });
        }
        if (!same(image(staged), expected)) {
          throw new ConcurrentEditError({
            problem: `Staged source differs from prepared content: ${destination}`,
            step: STEPS.pullAgain(),
          });
        }
        fs.renameSync(staged, destination);
      });
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }
  if (!same(image(destination), expected)) {
    throw new ConcurrentEditError({
      problem: `Cached immutable source was edited: ${destination}`,
      step: STEPS.moveAside(destination),
    });
  }
}
