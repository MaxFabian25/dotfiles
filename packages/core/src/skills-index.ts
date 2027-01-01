import { Duration, Effect, Predicate, Schema } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { jsonText } from "@dotfiles/platform/json";
import { compareCodeUnits } from "./host-state.ts";

/** The `source` of a feed that follows a site's list of skills instead of a Git repository. */
export const SKILLS_INDEX_SOURCE = "skills-index";
export const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

const ANSWER_TIMEOUT = Duration.seconds(60);

export class SkillsIndexError extends Schema.TaggedError<
  SkillsIndexError,
  { readonly brand: unique symbol }
>()("SkillsIndexError", {
  message: Schema.String,
}) {}

/** One file in a site's list, such as `SKILL/SKILL.md`. */
export interface IndexedFile {
  readonly path: string;
  readonly sha256: string;
  readonly url: string;
}

/** The checksum of each file by its path. */
export type FileChecksums = Readonly<Record<string, string>>;
/** The address of each file by its path. */
export type FileAddresses = Readonly<Record<string, string>>;

export const IndexChangeSchema = Schema.Struct({
  change: Schema.Literals(["changed", "added", "gone"]),
  path: Schema.String,
  /** For a file that is gone, the address that it had. */
  url: Schema.String,
  reviewed: Schema.NullOr(Schema.String),
  now: Schema.NullOr(Schema.String),
});
export type IndexChange = typeof IndexChangeSchema.Type;

/** Another program's text as one printable line, so that it can't add lines to a report. */
const oneLine = (text: string): string =>
  text
    .trim()
    .replace(/\s+/gu, " ")
    .replace(
      /[^\x20-\x7e]/gu,
      (char) => `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`,
    )
    .slice(0, 300);

const quoted = (value: string): string =>
  oneLine(jsonText(value.slice(0, 200)));

/**
 * Whether a path names a file in a skill's folder. The few characters that it allows hold no space and nothing that
 * ends a line, because the paths stand in lists that people and programs read.
 */
export function isIndexedPath(value: string): boolean {
  const parts = value.split("/");
  return (
    parts.length > 1 &&
    parts.every(
      (part) => /^[\w.][\w.-]*$/u.test(part) && part !== "." && part !== "..",
    )
  );
}

function parseUrl(raw: string): URL | null {
  // The parser drops line breaks and tabs in silence.
  return /^[\x21-\x7e]+$/u.test(raw) ? URL.parse(raw) : null;
}

/** The address of a file from a site's list, or null when it isn't an https:// one of that site without a sign-in. */
export function siteAddress(raw: string, indexUrl: string): string | null {
  const url = parseUrl(raw);
  return url?.protocol === "https:" &&
    url.origin === URL.parse(indexUrl)?.origin &&
    url.username === "" &&
    url.password === ""
    ? url.href
    : null;
}

/** Where a file stands unless its feed says otherwise. */
export const usualAddress = (indexUrl: string, path: string): string =>
  `${URL.parse(indexUrl)?.origin ?? ""}/skills/${path}`;

/** What is wrong with the address of a list in a feed file, or null. */
export function indexAddressProblem(raw: string): string | null {
  const url = parseUrl(raw);
  if (url === null || url.protocol !== "https:") {
    return "expected a full https:// address of the list";
  }
  if (url.username !== "" || url.password !== "" || url.hash !== "") {
    return "the address of the list can't hold a sign-in or a #";
  }
  return url.href === raw ? null : `write the address as ${url.href}`;
}

const Sha256 = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[0-9a-f]{64}$/iu)),
);
/** A site may say more about a skill than this program reads. */
const withOtherKeys = <F extends Schema.Struct.Fields>(fields: F) =>
  Schema.StructWithRest(Schema.Struct(fields), [
    Schema.Record(Schema.String, Schema.Unknown),
  ]);
const SkillsIndex = withOtherKeys({
  skills: Schema.NonEmptyArray(
    withOtherKeys({
      slug: Schema.String,
      url: Schema.String,
      sha256: Sha256,
      // Without this key the list has another form. Read as empty, it would call each further file gone.
      files: Schema.Array(
        withOtherKeys({
          name: Schema.String,
          url: Schema.String,
          sha256: Sha256,
        }),
      ),
    }),
  ),
});
const decodeIndex = Schema.decodeUnknownEffect(
  Schema.fromJsonString(SkillsIndex),
  { onExcessProperty: "error" },
);

/** Reads a whole list, or fails. One bad entry makes the rest of the list doubtful too. */
const parseSkillsIndex = Effect.fn("parseSkillsIndex")(function* (
  text: string,
  indexUrl: string,
): Effect.fn.Return<ReadonlyArray<IndexedFile>, SkillsIndexError> {
  const index = yield* decodeIndex(text).pipe(
    Effect.mapError(
      (error) =>
        new SkillsIndexError({
          message: `${indexUrl} is no list of skills in the known form: ${oneLine(String(error))}`,
        }),
    ),
  );
  const files = new Map<string, IndexedFile>();
  for (const skill of index.skills) {
    for (const { name, url, sha256 } of [
      { name: "SKILL.md", url: skill.url, sha256: skill.sha256 },
      ...skill.files,
    ]) {
      const path = `${skill.slug}/${name}`;
      // A slash in the slug would move the files of a skill to other paths, and the old ones would look gone.
      if (skill.slug.includes("/") || !isIndexedPath(path)) {
        return yield* new SkillsIndexError({
          message: `${indexUrl} names a file that can't be a path: ${quoted(path)}`,
        });
      }
      const address = siteAddress(url, indexUrl);
      if (address === null) {
        return yield* new SkillsIndexError({
          message: `${indexUrl} gives ${path} an address that isn't an https:// one of the same site without a sign-in`,
        });
      }
      if (files.has(path)) {
        return yield* new SkillsIndexError({
          message: `${indexUrl} holds ${path} twice`,
        });
      }
      files.set(path, {
        path,
        sha256: sha256.toLowerCase(),
        url: address,
      });
    }
  }
  return [...files.values()].sort((a, b) => compareCodeUnits(a.path, b.path));
});

/** The cause names what went wrong, such as a host that can't be found, where the message says only that it did. */
const withCause = (error: Error): string =>
  error.cause instanceof Error
    ? `${error.message}: ${error.cause.message}`
    : error.message;

/** Asks a site for its list. Every answer but a whole list is an error, and so is a redirect. */
export const fetchSkillsIndex = Effect.fn("fetchSkillsIndex")(
  function* (indexUrl: string) {
    const text = yield* Effect.gen(function* () {
      const response = yield* HttpClient.get(indexUrl);
      if (response.status !== 200) {
        return yield* new SkillsIndexError({
          message: `${indexUrl} answered with status ${String(response.status)}`,
        });
      }
      return yield* response.text;
    }).pipe(
      Effect.timeout(ANSWER_TIMEOUT),
      Effect.mapError((error) =>
        Predicate.isTagged(error, "SkillsIndexError")
          ? error
          : new SkillsIndexError({
              message: `${indexUrl} could not be read: ${oneLine(withCause(error))}`,
            }),
      ),
    );
    return yield* parseSkillsIndex(text, indexUrl);
  },
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  Effect.provide(FetchHttpClient.layer),
);

/** A name for one state of a set of files, which stands where a Git feed has a commit. */
export function revisionOf(checksums: FileChecksums): string {
  const hasher = new Bun.CryptoHasher("sha256");
  for (const path of Object.keys(checksums).sort(compareCodeUnits)) {
    hasher.update(`${checksums[path] ?? ""}  ${path}\n`);
  }
  return hasher.digest("hex");
}

export const checksumsOf = (files: ReadonlyArray<IndexedFile>): FileChecksums =>
  Object.fromEntries(files.map(({ path, sha256 }) => [path, sha256]));

export function compareWithIndex(
  reviewed: FileChecksums,
  listed: ReadonlyArray<IndexedFile>,
  reviewedAddress: (path: string) => string,
): ReadonlyArray<IndexChange> {
  const now = new Set(listed.map(({ path }) => path));
  const changes: Array<IndexChange> = [];
  for (const { path, sha256, url } of listed) {
    const before = reviewed[path];
    if (before === sha256) continue;
    changes.push({
      change: before === undefined ? "added" : "changed",
      path,
      url,
      reviewed: before ?? null,
      now: sha256,
    });
  }
  for (const [path, sha256] of Object.entries(reviewed)) {
    if (!now.has(path)) {
      changes.push({
        change: "gone",
        path,
        url: reviewedAddress(path),
        reviewed: sha256,
        now: null,
      });
    }
  }
  return changes.sort((a, b) => compareCodeUnits(a.path, b.path));
}

export const changeLine = ({ change, path, url }: IndexChange): string =>
  `${change}: ${path} ${url}`;

/**
 * What the next scan compares itself with and what the reader of a report gets. It holds the checksums, so that a second
 * change at the same address gives another text.
 */
export function renderIndexChanges(
  indexUrl: string,
  changes: ReadonlyArray<IndexChange>,
): string {
  const lines = [
    `list: ${indexUrl}`,
    "The list holds checksums only. What changed in a file stands at its address.",
  ];
  for (const change of changes) {
    lines.push(
      "",
      changeLine(change),
      `  reviewed: ${change.reviewed ?? "never"}`,
      `  now: ${change.now ?? "not in the list"}`,
    );
  }
  return `${lines.join("\n")}\n`;
}
