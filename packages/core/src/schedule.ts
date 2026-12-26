import * as fs from "node:fs";
import * as path from "node:path";
import { runTree } from "@dotfiles/platform";
import { Clock, Effect, Schema } from "effect";
import { DeviceRoots } from "./host-state.ts";
import { stateFolder, osErrorText, wallClockNanos } from "./portable.ts";
import { clean, endingOf, SyncStep, syncTimeoutSeconds } from "./pull.ts";
import type { Say, StepRecord } from "./pull.ts";
import { Files, backupDirectory, contents } from "./sync-files.ts";
import { which } from "./which.ts";
import type { WhichOptions } from "./which.ts";

export const SCHEDULE_LABEL = "dev.dotfiles.pull";
const LOOK_LABEL = "dev.dotfiles.look";

export class ScheduleError extends Schema.TaggedError<
  ScheduleError,
  { readonly brand: unique symbol }
>()("ScheduleError", {
  message: Schema.String,
}) {}

/** Locate bun for a scheduled pull, preferring a sibling mise shim when PATH points into a versioned mise install so
 * bun upgrades do not leave timers pointing at a pruned directory. */
export function resolveBun(options: WhichOptions = {}): string | null {
  const found = which("bun", options);
  if (found === null) {
    return null;
  }
  const match = /^(.*)[\\/]installs[\\/]bun[\\/]/u.exec(found);
  if (match?.[1] === undefined) {
    return found;
  }
  const platform = options.platform ?? process.platform;
  const shimPath =
    platform === "win32"
      ? path.win32.join(match[1], "shims", "bun")
      : path.posix.join(match[1], "shims", "bun");
  return which(shimPath, options) ?? found;
}

function engineCommand(
  command: "look" | "pull",
  root: string,
  privateRoot: string | null,
  bun: string | null,
): Array<string> {
  if (bun === null) {
    throw new ScheduleError({
      message: "Install bun before scheduling dotfiles",
    });
  }
  return [
    bun,
    path.join(root, "packages", "cli", "src", "index.ts"),
    command,
    "--root",
    root,
    ...(privateRoot === null ? ["--public-only"] : ["--private", privateRoot]),
  ];
}

/** What the schedule runs every two minutes, to start the pull below as soon as a new release is out. */
export const lookCommand = (
  root: string,
  privateRoot: string | null,
  bun: string | null,
) => engineCommand("look", root, privateRoot, bun);

/** What the schedule runs every half hour: this engine's pull through bun. */
export function scheduledCommand(
  root: string,
  privateRoot: string | null,
  bun: string | null,
  options?: {
    readonly profile?: string | undefined;
  },
): Array<string> {
  return [
    ...engineCommand("pull", root, privateRoot, bun),
    ...(options?.profile !== undefined ? ["--profile", options.profile] : []),
    "--update",
    "--apply",
  ];
}

/** Arguments joined for a Windows command line, as Python's subprocess.list2cmdline joins them. */
export function windowsCommandLine(args: ReadonlyArray<string>): string {
  const result: Array<string> = [];
  for (const arg of args) {
    let backslashes = 0;
    if (result.length > 0) {
      result.push(" ");
    }
    const quote = arg.includes(" ") || arg.includes("\t") || arg === "";
    if (quote) {
      result.push('"');
    }
    for (const char of arg) {
      if (char === "\\") {
        backslashes += 1;
      } else if (char === '"') {
        result.push("\\".repeat(backslashes * 2), '\\"');
        backslashes = 0;
      } else {
        result.push("\\".repeat(backslashes), char);
        backslashes = 0;
      }
    }
    result.push("\\".repeat(backslashes));
    if (quote) {
      result.push("\\".repeat(backslashes), '"');
    }
  }
  return result.join("");
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

type PlistValue =
  string | number | boolean | ReadonlyArray<PlistValue> | PlistDict;
interface PlistDict {
  readonly [key: string]: PlistValue;
}

function isPlistArray(value: PlistValue): value is ReadonlyArray<PlistValue> {
  return Array.isArray(value);
}

/** A property list as Python's plistlib.dumps writes it: keys sorted, one tab per level. */
function plist(value: PlistValue): string {
  const lines: Array<string> = [];
  const emit = (item: PlistValue, depth: number) => {
    const indent = "\t".repeat(depth);
    if (typeof item === "string") {
      lines.push(`${indent}<string>${xmlEscape(item)}</string>`);
    } else if (typeof item === "boolean") {
      lines.push(`${indent}<${String(item)}/>`);
    } else if (typeof item === "number") {
      lines.push(`${indent}<integer>${String(item)}</integer>`);
    } else if (isPlistArray(item)) {
      lines.push(`${indent}<array>`);
      for (const entry of item) {
        emit(entry, depth + 1);
      }
      lines.push(`${indent}</array>`);
    } else {
      lines.push(`${indent}<dict>`);
      const entries: ReadonlyArray<readonly [string, PlistValue]> =
        Object.entries(item);
      for (const [key, entry] of [...entries].sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      )) {
        lines.push(`${indent}\t<key>${xmlEscape(key)}</key>`);
        emit(entry, depth + 1);
      }
      lines.push(`${indent}</dict>`);
    }
  };
  emit(value, 0);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    ...lines,
    "</plist>",
    "",
  ].join("\n");
}

function utf16WithBom(text: string): Uint8Array {
  const bytes = new Uint8Array(2 + text.length * 2);
  bytes[0] = 0xff;
  bytes[1] = 0xfe;
  for (let at = 0; at < text.length; at += 1) {
    const unit = text.charCodeAt(at);
    bytes[2 + at * 2] = unit & 0xff;
    bytes[3 + at * 2] = unit >> 8;
  }
  return bytes;
}

export interface RenderContext {
  readonly nowMs: number;
  readonly user: string;
}

/** The command line of each scheduled job. */
export interface ScheduledCommands {
  readonly pull: ReadonlyArray<string>;
  readonly look: ReadonlyArray<string>;
}

/** The files that install this device's schedule, path to bytes, in the order they are written: a pull every half hour
 * and, except on Windows, a look for a new release every two minutes. */
export function renderSchedule(
  platform: NodeJS.Platform,
  home: string,
  commands: ScheduledCommands,
  context: RenderContext,
): Array<readonly [string, Uint8Array]> {
  const state = stateFolder(home);
  const encode = (value: string) => new TextEncoder().encode(value);
  if (platform === "darwin") {
    const agent = (
      label: string,
      argv: ReadonlyArray<string>,
      seconds: number,
      log: string,
    ) => {
      const data = plist({
        Label: label,
        ProgramArguments: argv,
        RunAtLoad: true,
        StartInterval: seconds,
        Nice: 10,
        // Without a type, launchd slows the pull and all it starts as much as with Background. On a busy Mac they then
        // got a twentieth of a core and ran into their time limits.
        ProcessType: "Interactive",
        StandardOutPath: path.join(state, `${log}.log`),
        StandardErrorPath: path.join(state, `${log}-error.log`),
        EnvironmentVariables: {
          PATH: [
            path.join(home, ".local/bin"),
            path.join(home, ".local/share/mise/shims"),
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/usr/bin",
            "/bin",
          ].join(":"),
        },
      });
      return [
        path.join(home, "Library/LaunchAgents", `${label}.plist`),
        encode(data),
      ] as const;
    };
    return [
      agent(SCHEDULE_LABEL, commands.pull, 1800, "pull"),
      agent(LOOK_LABEL, commands.look, 120, "look"),
    ];
  }
  if (platform === "win32") {
    const args = xmlEscape(windowsCommandLine(commands.pull.slice(1)));
    const start = `${new Date(context.nowMs + 60_000).toISOString().slice(0, 19)}+00:00`;
    const user = xmlEscape(context.user);
    const xml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
 <RegistrationInfo><Description>Pull verified dotfiles releases for this user</Description></RegistrationInfo>
 <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${user}</UserId></LogonTrigger>
 <TimeTrigger><StartBoundary>${start}</StartBoundary><Enabled>true</Enabled>
 <Repetition><Interval>PT30M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition></TimeTrigger></Triggers>
 <Principals><Principal id="User"><UserId>${user}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
 <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><StartWhenAvailable>true</StartWhenAvailable><ExecutionTimeLimit>PT25M</ExecutionTimeLimit><Enabled>true</Enabled></Settings>
 <Actions Context="User"><Exec><Command>${xmlEscape(commands.pull[0] ?? "")}</Command><Arguments>${args}</Arguments></Exec></Actions>
</Task>`;
    return [[path.join(state, "pull-task.xml"), utf16WithBom(xml)]];
  }
  const quote = (value: string) =>
    `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`;
  const searchPath = [
    path.join(home, ".local/bin"),
    path.join(home, ".local/share/mise/shims"),
    path.join(home, ".cargo/bin"),
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ].join(":");
  const service = (
    description: string,
    argv: ReadonlyArray<string>,
    more = "",
  ) =>
    encode(
      `[Unit]\nDescription=${description}\n\n[Service]\nType=oneshot\nEnvironment=${quote(`PATH=${searchPath}`)}\nExecStart=${argv.map(quote).join(" ")}\n${more}`,
    );
  const timer =
    "[Unit]\nDescription=Check dotfiles every 30 minutes\n\n[Timer]\nOnStartupSec=2min\nOnUnitActiveSec=30min\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n";
  const lookTimer =
    "[Unit]\nDescription=Look for a new dotfiles release every 2 minutes\n\n[Timer]\nOnStartupSec=2min\nOnUnitActiveSec=2min\nAccuracySec=10s\n\n[Install]\nWantedBy=timers.target\n";
  // systemd's own lines for 720 starts a day are at the level info. What the look itself says is a notice, and stays.
  const quiet = "SyslogLevel=notice\nLogLevelMax=notice\n";
  const folder = path.join(home, ".config/systemd/user");
  return [
    [
      path.join(folder, "dotfiles-pull.service"),
      service("Pull verified dotfiles releases", commands.pull),
    ],
    [path.join(folder, "dotfiles-pull.timer"), encode(timer)],
    [
      path.join(folder, "dotfiles-look.service"),
      service("Look for a new dotfiles release", commands.look, quiet),
    ],
    [path.join(folder, "dotfiles-look.timer"), encode(lookTimer)],
  ];
}

/** A command the install runs to register the schedule; one with check false may fail. */
export interface Registration {
  readonly cmd: ReadonlyArray<string>;
  readonly check: boolean;
}

function registrations(
  platform: NodeJS.Platform,
  files: ReadonlyArray<string>,
  uid: number,
): Array<Registration> {
  if (platform === "darwin") {
    const domain = `gui/${String(uid)}`;
    return files.flatMap((file) => [
      {
        // Without --wait, bootstrap fails while a running pull still ends, and the Mac is left without a schedule.
        cmd: [
          "launchctl",
          "bootout",
          "--wait",
          `${domain}/${path.basename(file, ".plist")}`,
        ],
        check: false,
      },
      { cmd: ["launchctl", "bootstrap", domain, file], check: true },
    ]);
  }
  if (platform === "win32") {
    return [
      {
        cmd: [
          "schtasks.exe",
          "/Create",
          "/TN",
          SCHEDULE_LABEL,
          "/XML",
          files[0] ?? "",
          "/F",
        ],
        check: true,
      },
    ];
  }
  return [
    { cmd: ["systemctl", "--user", "daemon-reload"], check: true },
    {
      cmd: [
        "systemctl",
        "--user",
        "enable",
        "--now",
        "dotfiles-pull.timer",
        "dotfiles-look.timer",
      ],
      check: true,
    },
  ];
}

const runRegistration = (registration: Registration) =>
  runTree({ cmd: registration.cmd, stdout: "inherit", stderr: "inherit" }).pipe(
    Effect.mapError(
      (error) =>
        new ScheduleError({
          message: `${registration.cmd[0] ?? ""} did not run: ${error._tag}`,
        }),
    ),
    Effect.flatMap((result) =>
      registration.check && result.exitCode !== 0
        ? new ScheduleError({
            message: `${registration.cmd.join(" ")} exited ${String(result.exitCode)}`,
          })
        : Effect.void,
    ),
  );

export interface ScheduleOptions {
  readonly root: string;
  readonly privateRoot: string | null;
  readonly profile?: string | undefined;
  readonly install: boolean;
  readonly home: string;
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly bun: string | null;
  readonly user: string;
  readonly uid: number;
  readonly say: Say;
  readonly syncStdout: number | "inherit";
  readonly register?:
    | ((registration: Registration) => Effect.Effect<void, ScheduleError>)
    | undefined;
  readonly hasSystemd?: (() => boolean) | undefined;
}

/** Render this device's pull schedule, or with install, write and enable it once a sync check finds no drift. Never
 * fails: a stop is an ending with status 3 that names its reason. */
export const schedule = (options: ScheduleOptions) =>
  Effect.gen(function* () {
    const steps: Array<StepRecord> = [];
    const run = Effect.gen(function* () {
      const commands = yield* Effect.try({
        try: (): ScheduledCommands => ({
          pull: scheduledCommand(
            options.root,
            options.privateRoot,
            options.bun,
            { profile: options.profile },
          ),
          look: lookCommand(options.root, options.privateRoot, options.bun),
        }),
        catch: (error) =>
          error instanceof ScheduleError
            ? error
            : new ScheduleError({ message: String(error) }),
      });
      if (!options.install) {
        const files = renderSchedule(options.platform, options.home, commands, {
          nowMs: yield* Clock.currentTimeMillis,
          user: options.user,
        });
        for (const [target] of files) {
          yield* options.say.out(`would install ${target}`);
        }
        steps.push({
          step: "render",
          outcome: "changes",
          detail: `${String(files.length)} files`,
        });
        return endingOf("schedule", 0, steps, null);
      }
      const checkSystemd =
        options.hasSystemd ??
        (options.register === undefined
          ? () => fs.existsSync("/run/systemd/system")
          : () => true);
      if (options.platform === "linux" && !checkSystemd()) {
        return yield* new ScheduleError({
          message:
            "systemd user services are unavailable in this environment (/run/systemd/system is absent); run `dotfiles pull --update --apply` from cron, CI, or on demand instead",
        });
      }
      yield* clean(options.root, options.privateRoot, { env: options.env });
      steps.push({ step: "clean", outcome: "done" });
      const state = stateFolder(options.home);
      const sync = yield* SyncStep;
      const { status } = yield* sync.run({
        installRoot: options.root,
        root: options.root,
        privateRoot: options.privateRoot,
        ...(options.profile !== undefined ? { profile: options.profile } : {}),
        state,
        apply: false,
        notes: false,
        timeoutSeconds: syncTimeoutSeconds(options.platform),
        stdout: options.syncStdout,
      });
      if (status !== 0) {
        steps.push({ step: "sync", outcome: "failed" });
        return yield* new ScheduleError({
          message:
            "Resolve device drift before enabling its automatic pull schedule",
        });
      }
      steps.push({ step: "sync", outcome: "done" });
      // The clock is read after the check, so that a check longer than a minute leaves the first run ahead.
      const now = yield* Clock.currentTimeMillis;
      const files = renderSchedule(options.platform, options.home, commands, {
        nowMs: now,
        user: options.user,
      });
      const writer = new Files(
        backupDirectory(
          DeviceRoots.current({ home: options.home, env: options.env }),
          yield* wallClockNanos,
        ),
      );
      yield* Effect.try({
        try: () => fs.mkdirSync(state, { recursive: true }),
        catch: (error) => new ScheduleError({ message: osErrorText(error) }),
      });
      for (const [target, data] of files) {
        yield* writer.write(target, data, yield* contents(target));
      }
      steps.push({
        step: "write",
        outcome: "done",
        detail: `${String(files.length)} files`,
      });
      const register = options.register ?? runRegistration;
      for (const registration of registrations(
        options.platform,
        files.map(([target]) => target),
        options.uid,
      )) {
        yield* register(registration);
      }
      steps.push({ step: "register", outcome: "done" });
      yield* options.say.out(
        "Local pull schedule enabled; daily source review remains on the maintainer machine.",
      );
      return endingOf("schedule", 0, steps, null);
    });
    return yield* run.pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          yield* options.say.err(`Dotfiles schedule stopped: ${error.message}`);
          return endingOf("schedule", 3, steps, error.message);
        }),
      ),
    );
  });
