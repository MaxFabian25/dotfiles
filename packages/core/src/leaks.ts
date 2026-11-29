import * as fs from "node:fs/promises";
import * as path from "node:path";
import { CommandRunner } from "@dotfiles/platform";
import { Effect, Schema } from "effect";

const DENYLIST_REL = path.join("config", "privacy", "public-denylist.txt");
const DENYLIST_COMMENT = /(?:^|\s)#/u;
const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const ALL_ZERO_OID = /^0+$/u;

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
}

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
    const empty: ReadonlyArray<string> = [];
    return empty;
  }
  const patterns = yield* loadDenylistPatterns(options.privateRoot);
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
