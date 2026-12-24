#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { Console, Effect, Schema } from "effect";
import { openModule } from "../module.ts";
import type { Report } from "../module.ts";

const USAGE = `usage: hidden_records.mjs [--json] FILE...
       hidden_records.mjs --remove [--output NEW | --in-place] [--json] FILE...

Shows which hidden records a PNG, JPEG, WebP, PDF, DOCX, PPTX or XLSX carries: who made it, with what, when and where.

  --remove      write NAME.clean.EXT beside each file, without the records
  --output NEW  write to NEW instead (for one file)
  --in-place    replace the file itself
  --json        print one JSON object for each file

It can't see a mark in the picture or the words themselves, such as SynthID.

Exit status: 0 no records, or all removed. 1 records found. 2 wrong call. 3 a file was left alone, with the reason.`;

class Problem extends Schema.TaggedError<
  Problem,
  { readonly brand: unique symbol }
>()("Problem", { code: Schema.String, message: Schema.String }) {}

const problem = (code: string) => (cause: unknown) =>
  new Problem({
    code,
    message: cause instanceof Error ? cause.message : String(cause),
  });

const readArguments = (args: ReadonlyArray<string>) =>
  Effect.try({
    try: () => {
      const { values, positionals } = parseArgs({
        args: [...args],
        allowPositionals: true,
        options: {
          remove: { type: "boolean", default: false },
          output: { type: "string" },
          "in-place": { type: "boolean", default: false },
          json: { type: "boolean", default: false },
          help: { type: "boolean", short: "h", default: false },
        },
      });
      const { output, "in-place": inPlace, ...rest } = values;
      if (rest.help) return { ...rest, inPlace, output, files: positionals };
      if (positionals.length === 0) throw new Error("Name a file.");
      if (!rest.remove && (inPlace || output !== undefined))
        throw new Error("--output and --in-place need --remove.");
      if (inPlace && output !== undefined)
        throw new Error("Choose --output or --in-place.");
      if (output !== undefined && positionals.length > 1)
        throw new Error("--output takes one file.");
      return { ...rest, inPlace, output, files: positionals };
    },
    catch: problem("USAGE"),
  });

/** Never writes over a file, also not over one that appears at the same moment. */
const writeNew = Effect.fnUntraced(function* (file: string, bytes: Uint8Array) {
  yield* Effect.try({
    try: () => {
      fs.writeFileSync(file, bytes, { flag: "wx" });
    },
    catch: (cause) =>
      cause instanceof Error && "code" in cause && cause.code === "EEXIST"
        ? problem("WRITE")(
            `${file} exists already. Name another file with --output, or move it away.`,
          )
        : problem("WRITE")(cause),
  });
});

/**
 * A link stays a link, and the file behind it keeps its permissions. The new bytes are whole in a file beside it before
 * they take its place, so a full disk or a stop leaves the old file as it was.
 */
const replace = Effect.fnUntraced(function* (file: string, bytes: Uint8Array) {
  const { target, mode } = yield* Effect.try({
    try: () => {
      const target = fs.realpathSync(file);
      return { target, mode: fs.statSync(target).mode & 0o777 };
    },
    catch: problem("WRITE"),
  });
  const draft = `${target}.${String(process.pid)}.tmp`;
  yield* Effect.try({
    try: () => {
      fs.writeFileSync(draft, bytes, { flag: "wx" });
      fs.chmodSync(draft, mode);
      fs.renameSync(draft, target);
    },
    catch: problem("WRITE"),
  }).pipe(
    Effect.tapError(() =>
      Effect.sync(() => {
        fs.rmSync(draft, { force: true });
      }),
    ),
  );
});

function cleanName(file: string) {
  const { dir, name, ext } = path.parse(file);
  return path.join(dir, `${name}.clean${ext}`);
}

const plural = (count: number) =>
  `${count === 0 ? "no" : String(count)} record${count === 1 ? "" : "s"}`;

function lines(file: string, found: Report, written: string | undefined) {
  const { format, records, kept } = found;
  const head =
    written === undefined
      ? `${file} (${format}): ${plural(records.length)}`
      : records.length === 0
        ? `${file} (${format}): no records, so nothing was written`
        : `${file} (${format}): ${plural(records.length)} removed, written to ${written}`;
  return [
    head,
    ...records.map(({ kind, place, bytes, fields }) => {
      const values = fields.map(({ name, value }) => `${name}: ${value}`);
      return `  ${kind} (${place}, ${String(bytes)} bytes)${values.map((value) => `\n    ${value}`).join("")}`;
    }),
    ...kept.map(
      ({ what, value }) =>
        `  stays: ${what}${value === "" ? "" : ` (${value})`}`,
    ),
  ].join("\n");
}

const program = Effect.gen(function* () {
  const options = yield* readArguments(process.argv.slice(2));
  if (options.help) {
    yield* Console.log(USAGE);
    return 0;
  }
  const module = yield* Effect.try({
    try: () =>
      fs.readFileSync(path.join(import.meta.dirname, "hidden_records.wasm")),
    catch: problem("MODULE"),
  }).pipe(Effect.flatMap(openModule));

  const one = Effect.fn("one")(function* (file: string) {
    const bytes = yield* Effect.try({
      try: () => new Uint8Array(fs.readFileSync(file)),
      catch: problem("READ"),
    });
    if (!options.remove) {
      const found = yield* module.report(bytes);
      yield* options.json
        ? Console.log(JSON.stringify({ file, ...found }))
        : Console.log(lines(file, found, undefined));
      return found.records.length > 0 ? 1 : 0;
    }
    const cleaned = yield* module.clean(bytes);
    const written = options.inPlace
      ? file
      : (options.output ?? cleanName(file));
    const isWritten = cleaned.report.records.length > 0;
    if (isWritten)
      yield* options.inPlace
        ? replace(file, cleaned.bytes)
        : writeNew(written, cleaned.bytes);
    yield* options.json
      ? Console.log(
          JSON.stringify({
            file,
            ...cleaned.report,
            written: isWritten ? written : null,
          }),
        )
      : Console.log(lines(file, cleaned.report, written));
    return 0;
  });

  const statuses = yield* Effect.forEach(
    options.files,
    (file) =>
      one(file).pipe(
        Effect.catch(({ code, message }) =>
          (options.json
            ? Console.log(JSON.stringify({ file, code, message }))
            : Console.error(`${file}: left alone. ${message}`)
          ).pipe(Effect.as(3)),
        ),
      ),
    { concurrency: 1 },
  );
  return Math.max(...statuses);
});

process.exitCode = await Effect.runPromise(
  program.pipe(
    Effect.catch(({ code, message }) =>
      Console.error(code === "USAGE" ? `${message}\n\n${USAGE}` : message).pipe(
        Effect.as(code === "USAGE" ? 2 : 3),
      ),
    ),
  ),
);
