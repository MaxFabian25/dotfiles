import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Context, Effect, Layer, Match, Schema } from "effect";

export const TargetOs = Schema.Literals(["linux", "windows", "macos"]);
export type TargetOs = typeof TargetOs.Type;

export interface HostEnvironment {
  readonly os: TargetOs;
  readonly isWsl: boolean;
  readonly homeDir: string;
  readonly stateDir: string;
}

const mapPlatformToOs = (platform: NodeJS.Platform): TargetOs =>
  Match.value(platform).pipe(
    Match.when("win32", () => "windows" as const),
    Match.when("darwin", () => "macos" as const),
    Match.orElse(() => "linux" as const),
  );

/** Files that Docker and Podman put into each container. */
const CONTAINER_MARKS = ["/.dockerenv", "/run/.containerenv"];

/** Whether a Linux with this kernel and these files is a WSL distribution. A container on a WSL machine shares its
 * kernel, but it has neither Windows' files nor its programs, so it counts as any other Linux. */
export function isWslSystem(
  release: string,
  exists: (file: string) => boolean,
): boolean {
  return (
    release.toLowerCase().includes("microsoft") && !CONTAINER_MARKS.some(exists)
  );
}

/** Whether this machine is a WSL distribution. */
export const isWslMachine = Effect.sync(() =>
  isWslSystem(os.release(), fs.existsSync),
);

export class HostInfo extends Context.Service<
  HostInfo,
  {
    readonly current: Effect.Effect<HostEnvironment>;
  }
>()("@dotfiles/platform/host-info/HostInfo") {
  static readonly layer = Layer.succeed(
    HostInfo,
    HostInfo.of({
      current: Effect.map(isWslMachine, (wsl) => {
        const targetOs = mapPlatformToOs(process.platform);
        const isWsl = targetOs === "linux" && wsl;
        const homeDir = os.homedir();
        const stateDir = path.join(homeDir, ".local", "state", "dotfiles");
        return {
          os: targetOs,
          isWsl,
          homeDir,
          stateDir,
        } satisfies HostEnvironment;
      }),
    }),
  );
}
