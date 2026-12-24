import * as path from "node:path";
import { Effect, FileSystem, Option } from "effect";

// The absolute path, with every part that exists resolved through its links.
export const resolvePath = Effect.fnUntraced(function* (given: string) {
  const files = yield* FileSystem.FileSystem;
  const absolute = path.resolve(given);
  let found = absolute;
  // Goes up to the first folder that exists. The root always does.
  for (;;) {
    const real = yield* Effect.option(files.realPath(found));
    const above = path.dirname(found);
    if (Option.isSome(real) || above === found) {
      return path.join(
        Option.getOrElse(real, () => found),
        path.relative(found, absolute),
      );
    }
    found = above;
  }
});
