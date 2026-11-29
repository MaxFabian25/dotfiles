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

export class HostInfo extends Context.Service<
  HostInfo,
  {
    readonly current: Effect.Effect<HostEnvironment>;
  }
>()("@dotfiles/platform/host-info/HostInfo") {
  static readonly layer = Layer.succeed(
    HostInfo,
    HostInfo.of({
      current: Effect.sync(() => {
        const targetOs = mapPlatformToOs(process.platform);
        const isWsl =
          targetOs === "linux" &&
          os.release().toLowerCase().includes("microsoft");
        const homeDir = os.homedir();
        const stateDir =
          targetOs === "windows"
            ? path.join(homeDir, "AppData", "Local", "dotfiles")
            : path.join(homeDir, ".local", "state", "dotfiles");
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
