import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { CommandRunner } from "@dotfiles/platform";
import { Effect, Schema } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { cloneUrl, isPlainRecord } from "./host-state.ts";
import { STEPS, stopText } from "./stop-steps.ts";

const DENYLIST_REL = path.join("config", "privacy", "public-denylist.txt");
const DENYLIST_COMMENT = /(?:^|\s)#/u;
const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const ALL_ZERO_OID = /^0+$/u;
const MIN_DISPLAY_NAME_LENGTH = 6;
const COMMON_DISPLAY_NAMES = new Set([
  "common",
  "config",
  "custom",
  "default",
  "desktop",
  "dotfiles",
  "general",
  "internal",
  "laptop",
  "local",
  "personal",
  "plugins",
  "private",
  "public",
  "scripts",
  "setup",
  "shared",
  "skills",
  "system",
  "tools",
  "workstation",
]);

export class LeakScanError extends Schema.TaggedError<
  LeakScanError,
  { readonly brand: unique symbol }
>()("LeakScanError", {
  message: Schema.String,
}) {}

export interface PushUpdates {
  readonly tips: ReadonlyArray<string>;
  readonly published: ReadonlyArray<string>;
}

export interface LeakScanOptions {
  readonly publicRoot: string;
  readonly privateRoot: string;
  readonly messageFile?: string | undefined;
  readonly pushed?: PushUpdates | undefined;
  /** When false, scans only the hand-maintained denylist (used for side-by-side baseline comparison tests). Defaults to true. */
  readonly includePrivateDisplayNames?: boolean | undefined;
  /** Whether anyone can read this repository on GitHub. Defaults to asking GitHub without a sign-in. */
  readonly isPublicRepository?:
    ((url: string) => Effect.Effect<boolean>) | undefined;
}

/** A display name of the private setup, with the GitHub repositories that its package is built from. They are null when
 * one file with this name has a source that isn't on GitHub, or none that it tells. */
interface PrivateName {
  readonly name: string;
  readonly repositories: ReadonlySet<string> | null;
}

function collectTomlFiles(dir: string, out: Array<string>): void {
  let entries: ReadonlyArray<fsSync.Dirent>;
  try {
    entries = fsSync.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTomlFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith(".toml")) {
      out.push(full);
    }
  }
}

function extractDisplayNames(value: unknown, out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      extractDisplayNames(item, out);
    }
    return;
  }
  if (typeof value !== "object" || value === null) {
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (key === "display_name" && typeof entry === "string") {
      const trimmed = entry.trim();
      if (trimmed.length > 0) {
        out.add(trimmed);
      }
    } else {
      extractDisplayNames(entry, out);
    }
  }
}

const GITHUB_REPOSITORY = /^https:\/\/github\.com\/([^/]+)\/[^/]+\.git$/u;

/** The GitHub repositories that a setup file names as its source, or null when it names none or another place too. */
function sourceRepositories(file: unknown): ReadonlySet<string> | null {
  const source = isPlainRecord(file) ? file["source"] : undefined;
  if (!isPlainRecord(source)) return null;
  const origins = isPlainRecord(source["origins"])
    ? Object.values(source["origins"])
    : [];
  const named = [
    ...("repository" in source ? [source["repository"]] : []),
    ...origins.map((origin) =>
      isPlainRecord(origin) ? origin["repository"] : undefined,
    ),
  ].map((url) => (typeof url === "string" ? cloneUrl(url) : ""));
  return named.length > 0 && named.every((url) => GITHUB_REPOSITORY.test(url))
    ? new Set(named)
    : null;
}

function readSetupDisplayNames(root: string): ReadonlyArray<PrivateName> {
  const setupDir = path.join(root, "setup");
  const files: Array<string> = [];
  collectTomlFiles(setupDir, files);
  const found = new Map<string, PrivateName>();
  for (const file of files) {
    try {
      const parsed: unknown = Bun.TOML.parse(fsSync.readFileSync(file, "utf8"));
      const names = new Set<string>();
      extractDisplayNames(parsed, names);
      const repositories = sourceRepositories(parsed);
      for (const name of names) {
        const lowered = name.toLowerCase();
        const before = found.get(lowered);
        found.set(
          lowered,
          before === undefined
            ? { name, repositories }
            : {
                name: before.name,
                repositories:
                  before.repositories === null || repositories === null
                    ? null
                    : new Set([...before.repositories, ...repositories]),
              },
        );
      }
    } catch {
      // Ignore non-TOML or unreadable scratch files; denylist scanning still runs.
    }
  }
  return [...found.values()];
}

function isDistinctiveDisplayName(name: string): boolean {
  if (name.length < MIN_DISPLAY_NAME_LENGTH) {
    return false;
  }
  const lowered = name.toLowerCase();
  if (COMMON_DISPLAY_NAMES.has(lowered)) {
    return false;
  }
  // Multi-word names, hyphen/underscore/digit identifiers, camel/PascalCase, or long single tokens are distinctive.
  return (
    /\s/u.test(name) ||
    /[-_./\d]/u.test(name) ||
    /[a-z][A-Z]/u.test(name) ||
    name.length >= 10
  );
}

/** The distinctive display names that only the private setup has (in memory, never persisted). */
function privateNames(
  publicRoot: string,
  privateRoot: string,
): ReadonlyArray<PrivateName> {
  const publicLower = new Set(
    readSetupDisplayNames(publicRoot).map(({ name }) => name.toLowerCase()),
  );
  return readSetupDisplayNames(privateRoot).filter(
    ({ name }) =>
      !publicLower.has(name.toLowerCase()) && isDistinctiveDisplayName(name),
  );
}

/** Compute literal, distinctive display names present only in the private setup (in memory, never persisted). */
export const computePrivateDisplayNames = (
  publicRoot: string,
  privateRoot: string,
): ReadonlyArray<string> =>
  privateNames(publicRoot, privateRoot)
    .map(({ name }) => name)
    .sort();

const loadDenylistPatterns = Effect.fn("loadDenylistPatterns")(function* (
  privateRoot: string,
) {
  const denylistPath = path.join(privateRoot, DENYLIST_REL);
  const rawBytes = yield* Effect.tryPromise({
    try: (signal) => fs.readFile(denylistPath, { signal }),
    catch: () =>
      new LeakScanError({
        message: `${denylistPath} is missing, so nothing checks the public side for the strings it names`,
      }),
  });
  const text = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(rawBytes),
    catch: (error) =>
      new LeakScanError({
        message: `${denylistPath} is not valid UTF-8 (${error instanceof Error ? error.message : String(error)})`,
      }),
  });
  if (text.includes("\0")) {
    return yield* new LeakScanError({
      message: `${denylistPath} holds a NUL byte, as a UTF-16 file does`,
    });
  }
  const patterns = text
    .replaceAll("\uFEFF", "")
    .split(/\r?\n/u)
    .map((line) => (line.split(DENYLIST_COMMENT)[0] ?? "").trim())
    .filter((pattern) => pattern.length > 0);
  if (patterns.length === 0) {
    return yield* new LeakScanError({
      message: `${denylistPath} lists no strings, so nothing checks the public side`,
    });
  }
  return patterns;
});

const runGit = Effect.fn("runLeakGit")(function* (
  publicRoot: string,
  args: ReadonlyArray<string>,
  allowedExitCodes: ReadonlyArray<number> = [0],
  label?: string,
) {
  const runner = yield* CommandRunner;
  const op = label ?? `git ${args[0] ?? ""}`;
  const result = yield* runner
    .run({
      cmd: ["git", "-C", publicRoot, ...args],
    })
    .pipe(
      Effect.timeout(300_000),
      Effect.mapError(
        (error) =>
          new LeakScanError({
            message: `${op} failed: ${error instanceof Error ? error.message : String(error)}`,
          }),
      ),
    );
  if (!allowedExitCodes.includes(result.exitCode)) {
    return yield* new LeakScanError({
      message: `${op} failed in ${publicRoot}: ${result.stderr.trim()}`,
    });
  }
  return result;
});

/** Stop at a folder inside a checkout, such as its setup folder, because the scan would leave out all that lies beside it. */
const refuseInnerFolder = Effect.fnUntraced(function* (folder: string) {
  const inner = yield* runGit(folder, ["rev-parse", "--show-prefix"], [0, 128]);
  const depth = inner.stdout.split("/").length - 1;
  if (inner.exitCode === 0 && depth > 0) {
    return yield* new LeakScanError({
      message: stopText({
        problem: `${folder} is a folder inside a checkout, and this check needs the whole one`,
        step: STEPS.setupFolder(
          path.resolve(folder, ...Array.from({ length: depth }, () => "..")),
        ),
      }),
    });
  }
});

/** Whether GitHub shows a repository to somebody who isn't signed in. No answer counts as no. */
const answersAnyone = (url: string) =>
  HttpClient.head(url.replace(/\.git$/u, "")).pipe(
    Effect.timeout(10_000),
    Effect.map(({ status }) => status === 200),
    Effect.orElseSucceed(() => false),
    Effect.provide(FetchHttpClient.layer),
  );

/** The names that say nothing private, because their packages come only from other people's public repositories. Without
 * the owner of the private checkout, any repository could be the user's own, so there are none then. */
const namesOfPublicProjects = Effect.fnUntraced(function* (
  names: ReadonlyArray<PrivateName>,
  privateRoot: string,
  isPublic: (url: string) => Effect.Effect<boolean>,
) {
  const none: ReadonlySet<string> = new Set();
  const origin = yield* runGit(
    privateRoot,
    ["remote", "get-url", "origin"],
    [0, 2, 128],
  );
  const ownerOf = (url: string) =>
    GITHUB_REPOSITORY.exec(url)?.[1]?.toLowerCase();
  const owner = ownerOf(cloneUrl(origin.stdout.trim()));
  if (owner === undefined) return none;
  const known = yield* Effect.filter(
    names,
    ({ repositories }) =>
      repositories === null ||
      [...repositories].some((url) => ownerOf(url) === owner)
        ? Effect.succeed(false)
        : Effect.map(
            Effect.forEach(repositories, isPublic, { concurrency: 1 }),
            (answers) => !answers.includes(false),
          ),
    { concurrency: 8 },
  );
  return new Set(known.map(({ name }) => name));
});

export const parsePushUpdates = Effect.fn("parsePushUpdates")(function* (
  publicRoot: string,
  stdinText: string,
  destination: string,
) {
  const tips: Array<string> = [];
  const published: Array<string> = [];
  const lines = stdinText.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line === "" && i === lines.length - 1) {
      continue;
    }
    const fields = line.trim().split(/\s+/u);
    const localOid = fields[1];
    const remoteOid = fields[3];
    if (
      fields.length !== 4 ||
      localOid === undefined ||
      remoteOid === undefined ||
      !OBJECT_ID_PATTERN.test(localOid) ||
      !OBJECT_ID_PATTERN.test(remoteOid)
    ) {
      return yield* new LeakScanError({
        message: `Malformed pre-push input at line ${String(i + 1)}`,
      });
    }
    if (!ALL_ZERO_OID.test(localOid)) {
      tips.push(localOid);
      if (!ALL_ZERO_OID.test(remoteOid)) {
        published.push(remoteOid);
      }
    }
  }
  if (tips.length > 0) {
    const lsRemote = yield* runGit(publicRoot, [
      "ls-remote",
      "--refs",
      "--",
      destination,
    ]).pipe(
      Effect.mapError(
        () =>
          new LeakScanError({
            message:
              "Cannot read the push destination refs, so its published history is unknown",
          }),
      ),
    );
    for (const line of lsRemote.stdout.split(/\r?\n/u)) {
      if (line.length === 0) {
        continue;
      }
      const fields = line.trim().split(/\s+/u);
      const oid = fields[0];
      if (
        fields.length !== 2 ||
        oid === undefined ||
        !OBJECT_ID_PATTERN.test(oid)
      ) {
        return yield* new LeakScanError({
          message: "Malformed push destination refs",
        });
      }
      published.push(oid);
    }
  }
  return {
    tips: [...new Set(tips)],
    published: [...new Set(published)],
  } satisfies PushUpdates;
});

function hasAnyPattern(
  text: string,
  loweredPatterns: ReadonlyArray<string>,
): boolean {
  const lowered = text.toLowerCase();
  return loweredPatterns.some((pattern) => lowered.includes(pattern));
}

export const scanLeaks = Effect.fn("scanLeaks")(function* (
  options: LeakScanOptions,
) {
  if (options.pushed !== undefined && options.pushed.tips.length === 0) {
    const none: ReadonlyArray<string> = [];
    return none;
  }
  yield* refuseInnerFolder(options.publicRoot);
  yield* refuseInnerFolder(options.privateRoot);
  const denylist = yield* loadDenylistPatterns(options.privateRoot);
  const names =
    options.includePrivateDisplayNames === false
      ? []
      : privateNames(options.publicRoot, options.privateRoot);
  const scan = (those: ReadonlyArray<PrivateName>) =>
    scanFor(options, [...denylist, ...those.map(({ name }) => name)]);
  const hits = yield* scan(names);
  if (hits.length === 0) return hits;
  // Only a scan that found something asks GitHub, so that a clean one needs no network.
  const known = yield* namesOfPublicProjects(
    names,
    options.privateRoot,
    options.isPublicRepository ?? answersAnyone,
  );
  return known.size === 0
    ? hits
    : yield* scan(names.filter(({ name }) => !known.has(name)));
});

const scanFor = Effect.fnUntraced(function* (
  options: LeakScanOptions,
  wanted: ReadonlyArray<string>,
) {
  const seenLower = new Set<string>();
  const patterns: Array<string> = [];
  for (const pattern of wanted) {
    const lowered = pattern.toLowerCase();
    if (!seenLower.has(lowered)) {
      seenLower.add(lowered);
      patterns.push(pattern);
    }
  }
  const loweredPatterns = patterns.map((p) => p.toLowerCase());
  const patternArgs = patterns.flatMap((pattern) => ["-e", pattern]);
  const hits: Array<string> = [];

  if (options.pushed === undefined) {
    const grepRes = yield* runGit(
      options.publicRoot,
      [
        "grep",
        "-n",
        "-I",
        "-i",
        "-F",
        "--untracked",
        "--full-name",
        ...patternArgs,
        "--",
      ],
      [0, 1],
    );
    for (const line of grepRes.stdout.split(/\r?\n/u)) {
      if (line.length === 0) continue;
      const parts = line.split(":");
      if (parts.length >= 2) {
        hits.push(`${parts[0] ?? ""}:${parts[1] ?? ""}`);
      }
    }
  }

  let commits: Array<string> = [];
  if (options.pushed === undefined) {
    const headCheck = yield* runGit(
      options.publicRoot,
      ["rev-parse", "--verify", "--quiet", "HEAD"],
      [0, 1],
    );
    if (headCheck.exitCode === 0 && headCheck.stdout.trim().length > 0) {
      const revList = yield* runGit(options.publicRoot, [
        "rev-list",
        "HEAD",
        "--not",
        "--remotes",
      ]);
      commits = revList.stdout
        .split(/\s+/u)
        .filter((entry) => entry.length > 0);
    }
  } else {
    const excluded: Array<string> = [];
    for (const remote of options.pushed.published) {
      const check = yield* runGit(
        options.publicRoot,
        ["rev-parse", "--verify", "--quiet", `${remote}^{object}`],
        [0, 1, 128],
      );
      if (check.stdout.trim().length > 0) {
        excluded.push(remote);
      }
    }

    for (const initialTip of options.pushed.tips) {
      let tip = initialTip;
      while (true) {
        const typeRes = yield* runGit(options.publicRoot, [
          "cat-file",
          "-t",
          tip,
        ]);
        const kind = typeRes.stdout.trim();
        if (kind === "tag") {
          const tagRes = yield* runGit(options.publicRoot, [
            "cat-file",
            "tag",
            tip,
          ]);
          if (hasAnyPattern(tagRes.stdout, loweredPatterns)) {
            hits.push(`object ${tip.slice(0, 12)}: its tag message`);
          }
          const firstLine = tagRes.stdout.split(/\r?\n/u)[0] ?? "";
          tip = firstLine.startsWith("object ")
            ? firstLine.slice("object ".length)
            : firstLine;
          continue;
        }
        if (kind === "blob") {
          const blobRes = yield* runGit(options.publicRoot, [
            "cat-file",
            "blob",
            tip,
          ]);
          if (hasAnyPattern(blobRes.stdout, loweredPatterns)) {
            hits.push(`object ${tip.slice(0, 12)}: its content`);
          }
        } else if (kind === "tree") {
          const treeGrep = yield* runGit(
            options.publicRoot,
            [
              "grep",
              "-n",
              "-I",
              "-i",
              "-F",
              "--full-name",
              ...patternArgs,
              tip,
              "--",
            ],
            [0, 1],
          );
          for (const line of treeGrep.stdout.split(/\r?\n/u)) {
            if (line.length === 0) continue;
            const parts = line.split(":");
            if (parts.length >= 3) {
              hits.push(
                `object ${tip.slice(0, 12)}: ${parts[1] ?? ""}:${parts[2] ?? ""}`,
              );
            }
          }
        }
        break;
      }
    }

    const revList = yield* runGit(options.publicRoot, [
      "rev-list",
      ...options.pushed.tips,
      "--not",
      ...excluded,
    ]);
    commits = revList.stdout.split(/\s+/u).filter((entry) => entry.length > 0);
  }

  if (commits.length > 0) {
    const commitGrep = yield* runGit(
      options.publicRoot,
      [
        "grep",
        "-n",
        "-I",
        "-i",
        "-F",
        "--full-name",
        ...patternArgs,
        ...commits,
        "--",
      ],
      [0, 1],
      "git grep on commits",
    );
    for (const line of commitGrep.stdout.split(/\r?\n/u)) {
      if (line.length === 0) continue;
      const parts = line.split(":");
      if (parts.length >= 3) {
        hits.push(
          `commit ${(parts[0] ?? "").slice(0, 12)}: ${parts[1] ?? ""}:${parts[2] ?? ""}`,
        );
      }
    }
    for (const commit of commits) {
      const msgRes = yield* runGit(options.publicRoot, [
        "show",
        "-s",
        "--format=%B",
        commit,
      ]);
      if (hasAnyPattern(msgRes.stdout, loweredPatterns)) {
        hits.push(`commit ${commit.slice(0, 12)}: its message`);
      }
    }
  }

  if (options.messageFile !== undefined) {
    const msgText = yield* Effect.tryPromise({
      try: (signal) =>
        fs.readFile(options.messageFile ?? "", { encoding: "utf8", signal }),
      catch: (error) =>
        new LeakScanError({
          message: `Cannot read message file: ${error instanceof Error ? error.message : String(error)}`,
        }),
    });
    if (hasAnyPattern(msgText, loweredPatterns)) {
      hits.push("the public commit message");
    }
  }

  return hits;
});
