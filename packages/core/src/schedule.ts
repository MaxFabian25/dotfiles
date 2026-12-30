import * as fs from "node:fs";
import * as path from "node:path";
import { runTree } from "@dotfiles/platform";
import { Clock, Effect } from "effect";
import { DeviceRoots } from "./host-state.ts";
import { osErrorText, stateFolder, wallClockNanos } from "./portable.ts";
import { clean, endingOf, SYNC_TIMEOUT_SECONDS, SyncStep } from "./pull.ts";
import type { Say, StepRecord } from "./pull.ts";
import {
  SCHEDULE_LABEL,
  ScheduleError,
  lookCommand,
  renderSchedule,
  scheduledCommand,
} from "./schedule-files.ts";
import type { ScheduledCommands } from "./schedule-files.ts";
import { Files, backupDirectory, contents } from "./sync-files.ts";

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
        timeoutSeconds: SYNC_TIMEOUT_SECONDS,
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
