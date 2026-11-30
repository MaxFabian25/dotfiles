// Argument lists for a tool shaped like the eval tools, with what Python's
// argparse (3.14) did with each: the values it stored, or its usage error.
import type { ArgValue, ParserSpec } from "../eval/harness.ts";

export const SPEC: ParserSpec = {
  prog: "tool.ts",
  description: "A tool.",
  args: [
    { dest: "label" },
    { dest: "seed", int: true },
    { dest: "runs", nargs: "+" },
    { flag: "--map", dest: "map", nargs: "true" },
    { flag: "--parallel", dest: "parallel", int: true, default: 3n },
    { flag: "--work", dest: "work" },
    { flag: "--workers", dest: "workers" },
  ],
};

export interface ArgumentCase {
  readonly argv: ReadonlyArray<string>;
  /** The values besides label "r1", seed 2 and SPEC's defaults, or argparse's error message. */
  readonly expected: Readonly<Record<string, ArgValue>> | string;
}

const HEAD = ["r1", "2"];

export const ARGUMENT_CASES: Record<string, ReadonlyArray<ArgumentCase>> = {
  // A word that starts with "-" is a value when it is "-", looks like a
  // negative number in any script's decimal digits, or holds a space; any
  // other one is an option.
  "words that start with a dash": [
    ...[
      "-",
      "-1",
      "-1.5",
      "-.5",
      "-1x",
      "-a b",
      "- x",
      "--a b",
      "-٣",
      "-.٥",
      "-١.٥",
    ].flatMap((word) => [
      {
        argv: [...HEAD, "a", "--work", word],
        expected: { runs: ["a"], work: word },
      },
      {
        argv: [...HEAD, "--work", word, "a"],
        expected: { runs: ["a"], work: word },
      },
      { argv: [...HEAD, word], expected: { runs: [word] } },
    ]),
    { argv: ["r1", "-٣", "a"], expected: { seed: -3n, runs: ["a"] } },
    {
      argv: [...HEAD, "a", "--help=x"],
      expected: "argument -h/--help: ignored explicit argument 'x'",
    },
    {
      argv: [...HEAD, "a", "-h=x"],
      expected: "argument -h/--help: ignored explicit argument 'x'",
    },
    {
      argv: [...HEAD, "a", "--work", "-x"],
      expected: "argument --work: expected one argument",
    },
    { argv: [...HEAD, "a", "-x"], expected: "unrecognized arguments: -x" },
    {
      argv: [...HEAD, "a", "--work", "-a"],
      expected: "argument --work: expected one argument",
    },
  ],

  // "--" ends the options: every later word is a positional, flags included.
  "words after a double dash": [
    {
      argv: [...HEAD, "--", "--work", "-h", "--map"],
      expected: { runs: ["--work", "-h", "--map"] },
    },
    {
      argv: ["--work", "w", ...HEAD, "a", "--", "--map", "-x"],
      expected: { runs: ["a", "--map", "-x"], work: "w" },
    },
    {
      argv: ["--", "r1", "2", "--parallel"],
      expected: { runs: ["--parallel"] },
    },
    {
      argv: [...HEAD, "--", "-1", "--", "-"],
      expected: { runs: ["-1", "--", "-"] },
    },
  ],
};
