/**
 * Writes what the module and its tests take from the standards: `bun words.ts OPEN_XML_SDK ARLINGTON`.
 *
 * The first argument is a clone of github.com/dotnet/Open-XML-SDK, which holds ECMA-376 and Microsoft's additions as data.
 * The second is one of github.com/pdf-association/arlington-pdf-model, which holds ISO 32000's keys. From both it takes
 * the words that they define, for `src/words.blood`, and every place whose type lets it hold free text or a time, for the
 * test that plants a name, a path and a day in each.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Console, Effect, Schema } from "effect";
import { main, ToolchainError } from "./blood.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const WORDS = path.join(ROOT, "src/words.blood");
const PLACES = path.join(ROOT, "../tests/fixtures/hidden-records/places.json");

/** Words of the standards that are also what people are called. A file with one of them shows it. */
const NAMES = new Set(
  "April Dale Dan Dawn Eve Frank Gene Glen Grant Hans Holly Iris Ivory Jan Joy June Kai Ken Kim Lars Lin Mark Max May Miles Miller Olive Pat Penny Per Ray Rich Rob Rose Rune Tan Tim Tom Val Violet Will april emma grant hans holly jan june mark may miller rich will".split(
    " ",
  ),
);

const Attribute = Schema.Struct({ QName: Schema.String, Type: Schema.String });
const Schemas = Schema.fromJsonString(
  Schema.Struct({
    Types: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          Name: Schema.String,
          BaseClass: Schema.optionalKey(Schema.String),
          Attributes: Schema.optionalKey(Schema.Array(Attribute)),
        }),
      ),
    ),
    Enums: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          Facets: Schema.Array(
            Schema.Struct({
              Name: Schema.optionalKey(Schema.String),
              Value: Schema.optionalKey(Schema.String),
            }),
          ),
        }),
      ),
    ),
  }),
);
const Part = Schema.fromJsonString(
  Schema.Struct({
    Name: Schema.String,
    ContentType: Schema.optionalKey(Schema.String),
  }),
);
const Prefixes = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ Prefix: Schema.String })),
);

const failed = (cause: unknown) =>
  new ToolchainError({
    message: cause instanceof Error ? cause.message : String(cause),
  });

const read = <S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  ...file: ReadonlyArray<string>
) =>
  Effect.try({
    try: () => fs.readFileSync(path.join(...file), "utf8"),
    catch: failed,
  }).pipe(
    Effect.flatMap(
      // oxlint-disable-next-line anti-slop/require-excess-property-error -- the standards' data says more about each element than this script reads
      Schema.decodeUnknownEffect(schema, { onExcessProperty: "ignore" }),
    ),
    Effect.mapError(failed),
  );

const runs = (text: string) => text.match(/\p{L}+/gu) ?? [];

/** The types of attribute that can hold a name, a path or a time. The rest are numbers, switches and fixed words. */
const OPEN = new Set([
  "StringValue",
  "ListValue<StringValue>",
  "DateTimeValue",
]);

const office = (sdk: string) =>
  Effect.gen(function* () {
    const words = new Set<string>();
    const places = new Map<string, Set<string>>();
    const prefixes = yield* read(Prefixes, sdk, "data/namespaces.json");
    for (const { Prefix } of prefixes)
      for (const word of runs(Prefix)) words.add(word);
    const folder = path.join(sdk, "data/schemas");
    for (const file of fs.readdirSync(folder)) {
      const { Types = [], Enums = [] } = yield* read(Schemas, folder, file);
      for (const { Facets } of Enums)
        for (const { Name = "", Value = Name } of Facets)
          for (const word of runs(Value)) words.add(word);
      for (const { Name, BaseClass, Attributes = [] } of Types) {
        const element = Name.split("/")[1] ?? "";
        if (!/^[\w.-]+:[\w.-]+$/u.test(element)) continue;
        const open = places.get(element) ?? new Set<string>();
        if (BaseClass === "OpenXmlLeafTextElement") open.add("");
        for (const { QName, Type } of Attributes)
          if (OPEN.has(Type)) open.add(QName.replace(/^:/u, ""));
        if (open.size > 0) places.set(element, open);
      }
    }
    const parts = new Map<string, string>();
    for (const file of fs.readdirSync(path.join(sdk, "data/parts"))) {
      const { Name, ContentType } = yield* read(Part, sdk, "data/parts", file);
      if (ContentType === undefined) continue;
      parts.set(Name, ContentType);
      for (const word of runs(ContentType)) words.add(word);
    }
    return { words, places, parts };
  });

/** The model has one table for each kind of object, with a row for each key. */
const pdf = Effect.fnUntraced(function* (model: string) {
  const words = new Set<string>();
  const places = new Map<string, Set<string>>();
  const folder = path.join(model, "tsv/latest");
  const files = yield* Effect.try({
    try: () => fs.readdirSync(folder),
    catch: failed,
  });
  for (const file of files) {
    if (!file.endsWith(".tsv")) continue;
    const [head = [], ...rows] = fs
      .readFileSync(path.join(folder, file), "utf8")
      .trimEnd()
      .split(/\r?\n/u)
      .map((line) => line.split("\t"));
    const open = new Set<string>();
    for (const row of rows) {
      const [key = ""] = row;
      const type = row[head.indexOf("Type")] ?? "";
      for (const word of [
        ...runs(key),
        ...runs(row[head.indexOf("PossibleValues")] ?? ""),
      ])
        words.add(word);
      if (/^[A-Z]/iu.test(key) && /string|date/u.test(type)) open.add(key);
    }
    if (open.size > 0) places.set(file.slice(0, -4), open);
  }
  return { words, places };
});

const lists = (text: string) =>
  new Map(
    text
      .replaceAll(/^#.*$/gmu, "")
      .split(/^\[/mu)
      .slice(1)
      .map((part) => {
        const [name = "", ...rest] = part.split("]");
        return [name, runs(rest.join("]"))] as const;
      }),
  );

const array = (name: string, words: Iterable<string>) => {
  const list = [...new Set(words)]
    .filter((word) => word.length > 1)
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const rows: Array<string> = [];
  for (let at = 0; at < list.length; at += 12)
    rows.push(
      `    ${list
        .slice(at, at + 12)
        .map((word) => `"${word}"`)
        .join(", ")}`,
    );
  return `pub const ${name}: [str; ${String(list.length)}] = [\n${rows.join("\n")}\n]\n`;
};

const listed = (places: ReadonlyMap<string, ReadonlySet<string>>) =>
  Object.fromEntries(
    [...places]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, open]) => [name, [...open].sort().join(" ")]),
  );

const program = Effect.gen(function* () {
  const [sdk = "", model = ""] = process.argv.slice(2);
  const fromOffice = yield* office(sdk);
  const fromPdf = yield* pdf(model);
  const own = lists(
    fs.readFileSync(path.join(import.meta.dirname, "words.txt"), "utf8"),
  );
  const words = [
    ...fromOffice.words,
    ...fromPdf.words,
    ...(own.get("office") ?? []),
    ...(own.get("pdf") ?? []),
  ].filter((word) => !NAMES.has(word));
  fs.writeFileSync(
    WORDS,
    `/// The words that the standards define and that programs write by themselves. \`scripts/words.ts\` writes this file.\nnamespace records.words\n\n${array("KNOWN", words)}\n${array("FONTS", own.get("fonts") ?? [])}\n${array("PROFILES", own.get("profiles") ?? [])}`,
  );
  // The element's text stands as an empty name, which `listed` puts first.
  fs.writeFileSync(
    PLACES,
    `${JSON.stringify({ office: listed(fromOffice.places), parts: Object.fromEntries(fromOffice.parts), pdf: listed(fromPdf.places) }, null, 1)}\n`,
  );
  yield* Console.log(
    `${String(fromOffice.places.size)} elements and ${String(fromPdf.places.size)} kinds of PDF object can hold free text.`,
  );
});

await main(program);
