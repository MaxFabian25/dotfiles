import { execFileSync } from "node:child_process";
import { Console, Effect } from "effect";

/**
 * Prints for `effect-config tests` which names of `.effect-tests.json` the change since $BASE_SHA can affect. CI
 * leaves the others out, on main too, so a test that reads a new place needs that place here.
 */

/** They read files across the checkout, including files outside their packages. */
const guards = [
  "packages/core/tests/script-languages.test.ts",
  "packages/platform/tests/default-timeout.test.ts",
  "packages/platform/tests/fixtures.test.ts",
  "packages/skills/tests/agents-pointers.test.ts",
  "packages/skills/tests/skill-help-copies.test.ts",
  "packages/skills/tests/skill-sizes.test.ts",
];

/** The files and folders with tests that these changes can affect, and other names of `.effect-tests.json`. */
function affected(
  files: ReadonlyArray<string>,
): ReadonlySet<string> | { readonly everything: string } {
  const names = new Set(guards);
  for (const file of files) {
    if (/^(?:AGENTS\.md|README\.md|docs\/.*\.md)$/u.test(file)) continue;

    // bunfig.toml preloads both files for every test, and each package has a bunfig.toml of its own.
    if (
      /^packages\/platform\/testing\/(?:default-timeout|isolated-run)\.ts$|(?:^|\/)bunfig\.toml$/u.test(
        file,
      )
    )
      return { everything: `every test loads ${file}` };

    if (
      /^packages\/(?:core|cli|devtools|platform)\/(?:src|tests|testing)\//u.test(
        file,
      )
    ) {
      if (!file.startsWith("packages/cli/")) names.add("packages/devtools/");
      if (/\/src\/(?:install-rehearsal|release-sync)\.ts$/u.test(file))
        names.add("install-rehearsal");
      if (file.startsWith("packages/devtools/")) continue;
      if (file.startsWith("packages/platform/")) {
        names.add("packages/platform/");
        names.add("packages/prose/");
        names.add("packages/visual/");
      }
    } else if (file.startsWith("packages/prose/")) {
      names.add("packages/prose/");
      // The module takes a minute to build, so only a change to its source or to the module itself builds it.
      if (file.startsWith("packages/prose/records/") || file.endsWith(".wasm"))
        names.add("hidden-records");
    } else if (file.startsWith("packages/visual/")) {
      names.add("packages/visual/");
    } else if (
      !/^(?:packages\/skills\/|skills\/|setup\/|config\/)/u.test(file)
    ) {
      return { everything: `no rule says what reads ${file}` };
    }

    // The setup and plugin checks build the installed files and run the CLI.
    names.add("packages/core/");
    names.add("packages/cli/");
    names.add("packages/skills/");
    names.add("install-rehearsal");
  }
  return names;
}

function git(...args: ReadonlyArray<string>): ReadonlyArray<string> {
  return execFileSync("git", args, {
    encoding: "utf8",
    timeout: 15_000,
    stdio: ["ignore", "pipe", "pipe"],
  })
    .split("\0")
    .filter(Boolean);
}

function select() {
  const base = process.env["BASE_SHA"];
  if (!base) return { everything: "BASE_SHA names no commit" };
  if (
    git("ls-files", "--stage", "-z").some((entry) => !entry.startsWith("100"))
  )
    return { everything: "a link or a submodule can lead anywhere" };
  const names = affected([
    ...git("diff", "--no-renames", "--name-only", "-z", base, "--"),
    ...git("ls-files", "--others", "--exclude-standard", "-z"),
  ]);
  if ("everything" in names) return names;
  const isAffected = (test: string) =>
    [...names].some(
      (name) => name === test || (name.endsWith("/") && test.startsWith(name)),
    );
  return [
    ...git(
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "-z",
    ).filter((file) => file.endsWith(".test.ts") && isAffected(file)),
    ...["hidden-records", "install-rehearsal"].filter((name) =>
      names.has(name),
    ),
  ];
}

// `effect-config tests` runs everything when this fails.
await Effect.runPromise(
  Effect.sync(select).pipe(
    Effect.flatMap((selection) => Console.log(JSON.stringify(selection))),
  ),
);
