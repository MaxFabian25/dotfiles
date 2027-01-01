import { Effect, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

/**
 * A site that publishes skills can list them in one JSON file, with the address and the SHA-256 checksum of each file.
 * A feed of such a site compares that list with the checksums that somebody last looked at.
 */
export class SkillsIndexError extends Schema.TaggedError<
  SkillsIndexError,
  { readonly brand: unique symbol }
>()("SkillsIndexError", {
  message: Schema.String,
}) {}

export const SKILL_CHECKSUM_PATTERN = /^[0-9a-f]{64}$/u;

/** The checksum of each file, by its path `SKILL/FILE`. */
export type SkillChecksums = Readonly<Record<string, string>>;

export interface IndexedSkillFile {
  readonly url: string;
  readonly sha256: string;
}

const Checksum = Schema.String.check(
  Schema.isPattern(SKILL_CHECKSUM_PATTERN, {
    expected: "a SHA-256 checksum in lowercase hex",
  }),
);

/** A file's path inside its skill. It ends up in reports and in a feed file, so it can't leave the skill's folder. */
const FileName = Schema.String.check(
  Schema.isPattern(/^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[\w.-]+(?:\/[\w.-]+)*$/u, {
    expected: "a relative path",
  }),
);

const SkillsIndex = Schema.Struct({
  skills: Schema.NonEmptyArray(
    Schema.Struct({
      slug: Schema.String.check(
        Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/u, {
          expected: "a skill's short name",
        }),
      ),
      url: Schema.String,
      sha256: Checksum,
      files: Schema.Array(
        Schema.Struct({
          name: FileName,
          url: Schema.String,
          sha256: Checksum,
        }),
      ),
    }),
  ),
});

/** Every file that the site lists, by its path `SKILL/FILE`. A list that can't be read, has another form or names no skill is an error. */
export const readSkillsIndex = Effect.fn("readSkillsIndex")(function* (
  address: string,
) {
  const failed = (error: { readonly message: string }) =>
    new SkillsIndexError({
      // On one line, so that a value from the list can't look like a line of the report.
      message: `cannot read the skills list ${address}: ${error.message.replaceAll(/\s+/gu, " ")}`,
    });
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.filterStatusOk,
    HttpClient.retryTransient({ times: 2 }),
  );
  const index = yield* client
    .get(address)
    .pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(SkillsIndex)),
      Effect.timeout("60 seconds"),
      Effect.mapError(failed),
    );

  const origin = URL.parse(address)?.origin;
  // The parser drops line breaks, so what counts as checked is the address that it gives back, and not the text of the list.
  const files = new Map<string, IndexedSkillFile>();
  for (const skill of index.skills) {
    for (const file of [{ ...skill, name: "SKILL.md" }, ...skill.files]) {
      const name = `${skill.slug}/${file.name}`;
      if (files.has(name)) {
        return yield* failed({ message: `it lists ${name} twice` });
      }
      const url = URL.parse(file.url);
      if (
        url === null ||
        url.origin !== origin ||
        /[\p{Cc}\p{Zl}\p{Zp}]/u.test(file.url)
      ) {
        return yield* failed({
          message: `the address of ${name} is on another site or isn't a plain address`,
        });
      }
      files.set(name, { url: url.href, sha256: file.sha256 });
    }
  }
  return files;
});

/** One ID for a set of checksums, as long as a Git commit's, because the report and the plan name what was reviewed by one. */
export function checksumsId(checksums: SkillChecksums): string {
  const hasher = new Bun.CryptoHasher("sha256");
  for (const name of Object.keys(checksums).toSorted()) {
    hasher.update(`${name}\0${checksums[name] ?? ""}\n`);
  }
  return hasher.digest("hex").slice(0, 40);
}
