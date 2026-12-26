#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { Console, Effect, Result, Schema } from "effect";
import { openModule } from "../module.ts";
import type { Report } from "../module.ts";

const USAGE = `usage: hidden_records.mjs [--json] FILE...
       hidden_records.mjs --remove [--output NEW | --in-place] [--json] FILE...

Shows which hidden records a PNG, JPEG, WebP, PDF, DOCX, PPTX or XLSX carries: who made it, with what, when and where.

  --remove      write NAME.clean.EXT beside each file, without the records
  --output NEW  write to NEW instead (for one file)
  --in-place    replace the file itself. A second hard link to it keeps the old content, and the file's extended
                attributes, such as a download's source, aren't copied.
  --json        print one JSON object for each file

A line with "stays" names something that is still in the file:
  - what the file needs, such as the names on comments, and what this tool doesn't know
  - content behind a mark that this tool knows for hidden, unused or cut away, such as a hidden sheet or the rest of a
    cropped picture. The line gives its place and not its words, and --remove leaves it there.
"no records" is printed only when there is no such line either.

Six things are never shown:
  - content that only looks hidden, by its colour, its size, its position or something on top of it
  - text on layouts, masters and handouts, and what a click or a menu shows, such as a closed note
  - the part of a picture that a shape or a PDF's clipping path hides. A browser that prints a page to PDF keeps it.
  - a mark in the picture or the words themselves, such as SynthID
  - what the maker of a font wrote into the font
  - a value other than a title that is only a number, an id or a word that the format itself uses, such as "Page", and
    the program's name in a workbook from Excel

Exit status: 0 nothing found, or nothing left after --remove. 1 records found, or something stays, also after --remove,
so that a command behind && doesn't run. 2 wrong call. 3 a file was left alone, with the reason.`;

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

/**
 * Writes the new bytes to a file beside the target, and gives it the target's name once they are whole. So a full disk or
 * a stop leaves no cut-off file under a name that looks finished.
 */
const write = Effect.fnUntraced(function* (
  target: string,
  mode: number,
  bytes: Uint8Array,
  finish: (draft: string) => Effect.Effect<void, Problem>,
) {
  const draft = `${target}.${String(process.pid)}.tmp`;
  yield* Effect.try({
    try: () => {
      const file = fs.openSync(draft, "wx", mode);
      try {
        fs.writeFileSync(file, bytes);
        // Some disks say that they are full only now.
        fs.fsyncSync(file);
      } finally {
        fs.closeSync(file);
      }
    },
    catch: problem("WRITE"),
  }).pipe(
    Effect.andThen(finish(draft)),
    Effect.ensuring(
      Effect.sync(() => {
        fs.rmSync(draft, { force: true });
      }),
    ),
  );
});

/** Never writes over a file, also not over one that appears at the same moment, because a link fails when its name is taken. */
const writeNew = (file: string, bytes: Uint8Array) =>
  write(
    file,
    0o666,
    bytes,
    Effect.fnUntraced(function* (draft) {
      const linked = yield* Effect.result(
        Effect.try({
          try: () => {
            fs.linkSync(draft, file);
          },
          catch: problem("WRITE"),
        }),
      );
      if (Result.isSuccess(linked)) return;
      // `existsSync` says no for a broken link, and the rename below would replace it.
      if (fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined)
        return yield* new Problem({
          code: "WRITE",
          message: `${file} exists already. Name another file with --output, or move it away.`,
        });
      // A disk without hard links, such as many USB sticks.
      yield* Effect.try({
        try: () => {
          fs.renameSync(draft, file);
        },
        catch: problem("WRITE"),
      });
    }),
  );

/** A link stays a link, and the file behind it keeps its permissions. */
const replace = Effect.fnUntraced(function* (file: string, bytes: Uint8Array) {
  const { target, mode } = yield* Effect.try({
    try: () => {
      const target = fs.realpathSync(file);
      // A rename asks for no permission to write the file itself.
      fs.accessSync(target, fs.constants.W_OK);
      return { target, mode: fs.statSync(target).mode & 0o777 };
    },
    catch: problem("WRITE"),
  });
  yield* write(target, mode, bytes, (draft) =>
    Effect.try({
      try: () => {
        fs.chmodSync(draft, mode);
        fs.renameSync(draft, target);
      },
      catch: problem("WRITE"),
    }),
  );
});

function cleanName(file: string) {
  const { dir, name, ext } = path.parse(file);
  return path.join(dir, `${name}.clean${ext}`);
}

const plural = (count: number) =>
  `${String(count)} record${count === 1 ? "" : "s"}`;

function lines(file: string, found: Report, written: string | undefined) {
  const { format, records, kept } = found;
  const count =
    records.length > 0
      ? plural(records.length)
      : kept.length > 0
        ? "nothing to remove, but this stays"
        : "no records";
  const end =
    written === undefined
      ? ""
      : records.length === 0
        ? ", so nothing was written"
        : ` removed, written to ${written}`;
  return [
    `${file} (${format}): ${count}${end}`,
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
      return found.records.length + found.kept.length > 0 ? 1 : 0;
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
    return cleaned.report.kept.length > 0 ? 1 : 0;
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
