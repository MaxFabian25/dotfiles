import { hashDeviceDescriptor } from "@dotfiles/core";
import type { TargetOs } from "@dotfiles/core";
import { Console, Effect, Match } from "effect";

const detectTargetOs = (platform: NodeJS.Platform): TargetOs =>
  Match.value(platform).pipe(
    Match.when("win32", () => "windows" as const),
    Match.when("darwin", () => "macos" as const),
    Match.orElse(() => "linux" as const),
  );

export const runCli = Effect.fn("runCli")(function* (
  args: ReadonlyArray<string>,
) {
  const command = args[0] ?? "version";
  if (command === "version") {
    const info = yield* hashDeviceDescriptor({
      id: "dotfiles-cli",
      os: detectTargetOs(process.platform),
      wsl: false,
    });
    yield* Console.log(info.canonical);
    return 0;
  }
  yield* Console.error(`Unknown dotfiles command: ${command}`);
  return 2;
});
