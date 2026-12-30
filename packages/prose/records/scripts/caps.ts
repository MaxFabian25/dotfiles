/**
 * Fails when a Blood package under the current folder doesn't say in `caps` what it may use.
 *
 * Blood lets a package without `caps` use everything: files, the network and other programs. `caps: []` allows nothing.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Console, Effect, Schema } from "effect";

export class CapsMissing extends Schema.TaggedError<
  CapsMissing,
  { readonly brand: unique symbol }
>()("CapsMissing", { message: Schema.String }) {}

/** Whether a manifest has a `caps` of its own. That of a `Dep` or a `Grant` limits only another package. */
export const namesCaps = (manifest: string) => {
  let depth = 0;
  // Text and comments come first, so that nothing inside them counts.
  for (const [part] of manifest.matchAll(
    /"(?:\\.|[^"\\])*"|\/\/[^\n]*|[{}]|\bcaps\s*:/gu,
  )) {
    if (part === "{") depth += 1;
    else if (part === "}") depth -= 1;
    else if (part.startsWith("caps") && depth === 1) return true;
  }
  return false;
};

/** Passes when the folder holds packages and each one names its `caps`. Fetched packages and built files don't count. */
export const checkCaps = (folder: string) =>
  Effect.gen(function* () {
    const found = yield* Effect.try({
      try: () =>
        [...new Bun.Glob("**/package.blood").scanSync({ cwd: folder })]
          .filter((file) => !/(?:^|\/)(?:node_modules|dist)\//u.test(file))
          .toSorted()
          .map((file) => ({
            file,
            named: namesCaps(fs.readFileSync(path.join(folder, file), "utf8")),
          })),
      catch: (cause) => new CapsMissing({ message: String(cause) }),
    });
    if (found.length === 0)
      return yield* new CapsMissing({
        message: `${folder} holds no package.blood`,
      });
    const open = found.filter(({ named }) => !named).map(({ file }) => file);
    if (open.length > 0)
      return yield* new CapsMissing({
        message: `No \`caps\`, so these may use everything: ${open.join(", ")}\nName what each one needs, such as \`caps: [.Fs, .Stdio]\`, or \`caps: []\` for nothing.`,
      });
    yield* Console.log(
      `caps: every package names them (${String(found.length)})`,
    );
  });

if (import.meta.main)
  await Effect.runPromise(
    checkCaps(path.resolve(".")).pipe(
      Effect.catch((error) =>
        Console.error(error.message).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.exitCode = 1;
            }),
          ),
        ),
      ),
    ),
  );
