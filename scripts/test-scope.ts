import { execFileSync } from "node:child_process";
import { Console, Effect } from "effect";

// These read files across the checkout, including files outside their packages.
const guards = [
  "packages/core/tests/script-languages.test.ts",
  "packages/platform/tests/fixtures.test.ts",
  "packages/skills/tests/agents-pointers.test.ts",
  "packages/skills/tests/skill-sizes.test.ts",
];

function selection(files: ReadonlyArray<string>) {
  const tests = new Set(guards);
  let faults = false;
  let records = false;
  for (const file of files) {
    if (/^(?:AGENTS\.md|README\.md|docs\/.*\.md)$/u.test(file)) continue;

    // bunfig.toml preloads both for every test file.
    if (
      /^packages\/platform\/testing\/(?:default-timeout|isolated-run)\.ts$/u.test(
        file,
      )
    )
      return undefined;

    if (
      /^packages\/(?:core|cli|devtools|platform)\/(?:src|tests|testing)\//u.test(
        file,
      )
    ) {
      faults = true;
      if (!file.startsWith("packages/cli/")) tests.add("packages/devtools");
      if (file.startsWith("packages/devtools/")) continue;
      if (file.startsWith("packages/platform/")) tests.add("packages/platform");
    } else if (file.startsWith("packages/prose/")) {
      tests.add("packages/prose/tests");
      tests.add("packages/prose/eval/tests");
      // The module takes a minute to build, so only a change to its source or to the module itself builds it.
      records ||=
        file.startsWith("packages/prose/records/") || file.endsWith(".wasm");
    } else if (file.startsWith("packages/visual/")) {
      tests.add("packages/visual/tests");
    } else if (
      !/^(?:packages\/skills\/|skills\/|setup\/|config\/)/u.test(file)
    ) {
      return undefined;
    }

    // The setup and plugin checks build the installed files and run the CLI.
    tests.add("packages/core");
    tests.add("packages/cli");
    tests.add("packages/skills");
  }
  for (const guard of guards) {
    if (tests.has(guard.split("/tests/")[0] ?? "")) tests.delete(guard);
  }
  return [
    "tests=" + [...tests].join(" "),
    ...(faults ? [] : ["faults=skip"]),
    ...(records ? [] : ["records=skip"]),
  ].join("\n");
}

function git(...args: ReadonlyArray<string>) {
  return execFileSync("git", args, {
    encoding: "utf8",
    timeout: 15_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// With no outputs the workflow runs every test, as it does on main.
function readScope() {
  const [, , base, head] = process.argv;
  if (
    !base ||
    !head ||
    git("show", "-s", "--format=%P", "HEAD").trim() !== base + " " + head
  )
    return undefined;
  if (
    git("ls-files", "--stage", "-z")
      .split("\0")
      .some((entry) => entry && !entry.startsWith("100"))
  )
    return undefined;
  const paths = git(
    "diff",
    "--no-renames",
    "--name-only",
    "-z",
    "HEAD^1",
    "HEAD",
    "--",
  );
  if (!paths.endsWith("\0")) return undefined;
  return selection(paths.slice(0, -1).split("\0"));
}

await Effect.runPromise(
  Effect.try({
    try: readScope,
    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  }).pipe(
    Effect.matchEffect({
      onFailure: (error) => Console.warn("Running the full suite:", error),
      onSuccess: (output) =>
        output === undefined
          ? Console.warn("No safe selection. Running the full suite.")
          : Console.log(output),
    }),
  ),
);
