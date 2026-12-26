import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { runCli } from "../src/index.ts";
import { parseCommandOptions } from "../src/options.ts";

describe("parseCommandOptions", () => {
  test("parses single, repeated, boolean, inline =value, and positional arguments", () => {
    const res = parseCommandOptions(
      [
        "--public",
        "/pub",
        "--entry=first",
        "--entry",
        "second",
        "--write",
        "pos-arg",
      ],
      {
        values: ["--public", "--entry"],
        booleans: ["--write"],
        allowPositionals: true,
      },
    );
    expect(res.kind).toBe("run");
    if (res.kind !== "run") {
      return;
    }
    expect(res.parsed.values.get("--public")).toBe("/pub");
    expect(res.parsed.values.get("--entry")).toBe("second");
    expect(res.parsed.multiValues.get("--entry")).toEqual(["first", "second"]);
    expect(res.parsed.booleans.has("--write")).toBe(true);
    expect(res.parsed.positionals).toEqual(["pos-arg"]);
  });

  test("rejects option-like non-inline values while allowing inline --flag=--val", () => {
    const rejected = parseCommandOptions(["--private", "--apply"], {
      values: ["--private"],
      booleans: ["--apply"],
    });
    expect(rejected.kind).toBe("usage");
    if (rejected.kind === "usage") {
      expect(rejected.message).toContain("--private");
    }

    const accepted = parseCommandOptions(["--private=--literal"], {
      values: ["--private"],
    });
    expect(accepted.kind).toBe("run");
    if (accepted.kind === "run") {
      expect(accepted.parsed.values.get("--private")).toBe("--literal");
    }
  });

  test("validates every occurrence in token order before honoring --help and rejects option terminator --", () => {
    const badBeforeHelp = parseCommandOptions(["--wait", "bad", "--help"], {
      values: ["--wait"],
      help: "usage: demo",
      check: (_flag, value) => (value === "bad" ? "bad wait value" : null),
    });
    expect(badBeforeHelp).toEqual({ kind: "usage", message: "bad wait value" });

    const terminator = parseCommandOptions(["--"], {
      values: ["--wait"],
      help: "usage: demo",
    });
    expect(terminator).toEqual({
      kind: "usage",
      message: "unrecognized arguments: --",
    });

    const missingRequired = parseCommandOptions([], {
      values: ["--feed"],
      required: ["--feed"],
    });
    expect(missingRequired).toEqual({
      kind: "usage",
      message: "the following arguments are required: --feed",
    });
  });

  test("supports --help on every modularized subcommand", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        for (const cmd of [
          "sync",
          "drift",
          "leaks",
          "claims",
          "build",
          "lock",
          "pull",
          "look",
          "schedule",
          "codex-runtime",
          "feeds",
        ]) {
          expect(yield* runCli([cmd, "--help"])).toBe(0);
        }
      }),
    ));
});
