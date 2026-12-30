/**
 * Builds the module into Prose's plugin. With `--check` it leaves the plugin alone, and fails when Blood's lints find
 * something, when the package names no `caps`, or when the committed module differs from a fresh build.
 */
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { Console, Effect } from "effect";
import { main, toolchain, ToolchainError } from "./blood.ts";
import { checkCaps } from "./caps.ts";

const MODULE = path.resolve(
  import.meta.dirname,
  "../../plugin/skills/prose/scripts/hidden_records.wasm",
);

/** Only an empty store gives the same bytes again, because Blood orders a rebuild by what its store holds. */
const build = Effect.acquireUseRelease(
  Effect.sync(() => fs.mkdtempSync(path.join(tmpdir(), "blood-build-"))),
  (work) =>
    Effect.gen(function* () {
      const built = path.join(work, "records.wasm");
      const blood = yield* toolchain;
      yield* blood([
        "build",
        "records",
        "--cdylib",
        "--target",
        "wasm32-unknown-unknown",
        "--db",
        path.join(work, "store"),
        "-o",
        built,
      ]);
      return fs.readFileSync(built);
    }),
  (work) =>
    Effect.sync(() => {
      fs.rmSync(work, { recursive: true, force: true });
    }),
);

await main(
  Effect.gen(function* () {
    const isCheck = process.argv.includes("--check");
    if (isCheck) {
      yield* checkCaps(path.resolve(import.meta.dirname, "..")).pipe(
        Effect.mapError(({ message }) => new ToolchainError({ message })),
      );
      yield* Effect.flatMap(toolchain, (blood) => blood(["lint", "--dead"]));
    }
    const fresh = yield* build;
    if (!isCheck) {
      fs.writeFileSync(MODULE, fresh);
      return yield* Console.log(
        `Built ${path.basename(MODULE)}, ${String(fresh.length)} bytes`,
      );
    }
    if (!fs.existsSync(MODULE) || !fresh.equals(fs.readFileSync(MODULE)))
      return yield* new ToolchainError({
        message: `${path.basename(MODULE)} differs from a fresh build. Run \`bun run records:build\` and commit the result.`,
      });
    yield* Console.log(`${path.basename(MODULE)} is what its source builds`);
  }),
);
