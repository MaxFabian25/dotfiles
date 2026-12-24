/**
 * Damages files on purpose and looks at what the module does with them: `bun fuzz.ts [--seconds N] [--seed N] FILE...`.
 *
 * A trial fails when the module stops, takes longer than a second for a small file, or writes a file that it can't read
 * again or that still holds a record. The input of a failed trial is saved, and belongs in the tests once it's fixed.
 */
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { Console, Effect, Result, Schema } from "effect";
import { openModule } from "../host/module.ts";
import type { Refusal } from "../host/module.ts";
import { damage, FAULTS, randomFrom } from "./damage.ts";

const MODULE = path.resolve(
  import.meta.dirname,
  "../../plugin/skills/prose/scripts/hidden_records.wasm",
);
const SLOW = 1000;

class FuzzError extends Schema.TaggedError<
  FuzzError,
  { readonly brand: unique symbol }
>()("FuzzError", { message: Schema.String }) {}

const readArguments = Effect.try({
  try: () =>
    parseArgs({
      allowPositionals: true,
      options: {
        seconds: { type: "string", default: "10" },
        seed: { type: "string", default: "1" },
      },
    }),
  catch: (cause) => new FuzzError({ message: String(cause) }),
});

const outcome = (
  result: Result.Result<
    { readonly report: { readonly records: ReadonlyArray<unknown> } },
    Refusal
  >,
) =>
  Result.isFailure(result)
    ? `${result.failure.code}: ${result.failure.message.replaceAll(/\d+/gu, "N").replace(/(chunk|part|object) .*/u, "$1 …")}`
    : result.success.report.records.length > 0
      ? "records removed"
      : "nothing to remove";

const program = Effect.gen(function* () {
  const { values, positionals } = yield* readArguments;
  const module = yield* openModule(fs.readFileSync(MODULE));
  let faults = 0;
  for (const file of positionals) {
    const original = new Uint8Array(fs.readFileSync(file));
    const random = randomFrom(Number(values.seed));
    const outcomes = new Map<string, number>();
    const end = performance.now() + Number(values.seconds) * 1000;
    let trials = 0;
    while (performance.now() < end) {
      const input = damage(original, random);
      let began = performance.now();
      const result = yield* Effect.result(module.clean(input));
      let took = performance.now() - began;
      if (took > SLOW) {
        // A busy computer can stop any trial for a second, but hardly the same one twice.
        began = performance.now();
        yield* Effect.result(module.clean(input));
        took = Math.min(took, performance.now() - began);
      }
      trials += 1;
      const seen =
        took > SLOW ? `SLOW: more than ${String(SLOW)} ms` : outcome(result);
      outcomes.set(seen, (outcomes.get(seen) ?? 0) + 1);
      const isFault =
        took > SLOW ||
        (Result.isFailure(result) && FAULTS.has(result.failure.code));
      if (!isFault) continue;
      faults += 1;
      const saved = path.join(
        tmpdir(),
        `records-fault-${String(faults)}${path.extname(file)}`,
      );
      fs.writeFileSync(saved, input);
      yield* Console.log(`${seen}\n  saved as ${saved}`);
      if (faults >= 5) break;
    }
    yield* Console.log(`${path.basename(file)}: ${String(trials)} trials`);
    for (const [name, count] of [...outcomes].sort((a, b) => b[1] - a[1]))
      yield* Console.log(`  ${String(count).padStart(7)}  ${name}`);
  }
  if (faults > 0)
    return yield* new FuzzError({ message: `${String(faults)} faults` });
});

process.exitCode = await Effect.runPromise(
  program.pipe(
    Effect.as(0),
    Effect.catch(({ message }) => Console.error(message).pipe(Effect.as(1))),
  ),
);
