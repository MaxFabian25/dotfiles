import * as fs from "node:fs/promises";
import * as path from "node:path";
import { CommandRunner } from "@dotfiles/platform";
import { Effect, Schema } from "effect";

const DENYLIST_REL = path.join("config", "privacy", "public-denylist.txt");
const DENYLIST_COMMENT = /(?:^|\s)#/u;

export class LeakScanError extends Schema.TaggedError<
  LeakScanError,
  { readonly brand: unique symbol }
>()("LeakScanError", {
  message: Schema.String,
}) {}

export interface LeakScanOptions {
  readonly publicRoot: string;
  readonly privateRoot: string;
  readonly messageFile?: string | undefined;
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

export const scanLeaks = Effect.fn("scanLeaks")(function* (
  options: LeakScanOptions,
) {
  const patterns = yield* loadDenylistPatterns(options.privateRoot);
  const runner = yield* CommandRunner;
  const patternArgs = patterns.flatMap((pattern) => ["-e", pattern]);

  const grepRes = yield* runner
    .run({
      cmd: [
        "git",
        "-C",
        options.publicRoot,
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
    })
    .pipe(
      Effect.mapError(
        (error) =>
          new LeakScanError({
            message: `git grep failed: ${error.message}`,
          }),
      ),
    );
  if (grepRes.exitCode !== 0 && grepRes.exitCode !== 1) {
    return yield* new LeakScanError({
      message: `git grep failed in ${options.publicRoot}: ${grepRes.stderr.trim()}`,
    });
  }

  const hits: Array<string> = [];
  for (const line of grepRes.stdout.split(/\r?\n/u)) {
    if (line.length === 0) {
      continue;
    }
    const parts = line.split(":");
    if (parts.length >= 2) {
      hits.push(`${parts[0] ?? ""}:${parts[1] ?? ""}`);
    }
  }

  const headCheck = yield* runner
    .run({
      cmd: [
        "git",
        "-C",
        options.publicRoot,
        "rev-parse",
        "--verify",
        "--quiet",
        "HEAD",
      ],
    })
    .pipe(
      Effect.mapError(
        (error) =>
          new LeakScanError({
            message: `git rev-parse failed: ${error.message}`,
          }),
      ),
    );

  if (headCheck.exitCode !== 0 && headCheck.exitCode !== 1) {
    return yield* new LeakScanError({
      message: `git rev-parse failed in ${options.publicRoot}: ${headCheck.stderr.trim()}`,
    });
  }

  if (headCheck.exitCode === 0 && headCheck.stdout.trim().length > 0) {
    const revList = yield* runner
      .run({
        cmd: [
          "git",
          "-C",
          options.publicRoot,
          "rev-list",
          "HEAD",
          "--not",
          "--remotes",
        ],
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new LeakScanError({
              message: `git rev-list failed: ${error.message}`,
            }),
        ),
      );
    if (revList.exitCode !== 0) {
      return yield* new LeakScanError({
        message: `git rev-list failed in ${options.publicRoot}: ${revList.stderr.trim()}`,
      });
    }
    const commits = revList.stdout
      .split(/\s+/u)
      .filter((entry) => entry.length > 0);
    if (commits.length > 0) {
      const commitGrep = yield* runner
        .run({
          cmd: [
            "git",
            "-C",
            options.publicRoot,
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
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new LeakScanError({
                message: `git grep on commits failed: ${error.message}`,
              }),
          ),
        );
      if (commitGrep.exitCode !== 0 && commitGrep.exitCode !== 1) {
        return yield* new LeakScanError({
          message: `git grep on commits failed in ${options.publicRoot}: ${commitGrep.stderr.trim()}`,
        });
      }
      for (const line of commitGrep.stdout.split(/\r?\n/u)) {
        if (line.length === 0) {
          continue;
        }
        const parts = line.split(":");
        if (parts.length >= 3) {
          hits.push(
            `commit ${(parts[0] ?? "").slice(0, 12)}: ${parts[1] ?? ""}:${parts[2] ?? ""}`,
          );
        }
      }
      for (const commit of commits) {
        const msgRes = yield* runner
          .run({
            cmd: [
              "git",
              "-C",
              options.publicRoot,
              "show",
              "-s",
              "--format=%B",
              commit,
            ],
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new LeakScanError({
                  message: `git show failed: ${error.message}`,
                }),
            ),
          );
        if (msgRes.exitCode !== 0) {
          return yield* new LeakScanError({
            message: `git show failed in ${options.publicRoot}: ${msgRes.stderr.trim()}`,
          });
        }
        const lowered = msgRes.stdout.toLowerCase();
        if (
          patterns.some((pattern) => lowered.includes(pattern.toLowerCase()))
        ) {
          hits.push(`commit ${commit.slice(0, 12)}: its message`);
        }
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
    const lowered = msgText.toLowerCase();
    if (patterns.some((pattern) => lowered.includes(pattern.toLowerCase()))) {
      hits.push("the public commit message");
    }
  }

  return hits;
});
