import { expect, test, vi } from "vite-plus/test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Schema } from "effect";
import { commit, ENV, gitIn, repository, tempRoot } from "./pull-fixtures.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const WORKFLOW = path.resolve(
  import.meta.dirname,
  "../../../.github/workflows/tested.yml",
);
// oxlint-disable-next-line anti-slop/require-excess-property-error -- Read only the trigger and the job that writes tested.
const decodeWorkflow = Schema.decodeUnknownSync(
  Schema.Struct({
    on: Schema.Unknown,
    jobs: Schema.Struct({
      move: Schema.Struct({
        if: Schema.String,
        steps: Schema.Tuple([
          Schema.Struct({
            env: Schema.Record(Schema.String, Schema.String),
            run: Schema.String,
          }),
        ]),
      }),
    }),
  }),
  { onExcessProperty: "ignore" },
);

const workflow = decodeWorkflow(
  Bun.YAML.parse(fs.readFileSync(WORKFLOW, "utf8")),
);

test("the release job receives the result and revision of the main test suite", () => {
  const tests: unknown = Bun.YAML.parse(
    fs.readFileSync(path.join(path.dirname(WORKFLOW), "tests.yml"), "utf8"),
  );
  expect(tests).toMatchObject({
    name: "tests",
    on: { push: { branches: ["main"] }, workflow_dispatch: null },
  });
  expect(workflow.on).toEqual({
    workflow_run: {
      workflows: ["tests"],
      types: ["completed"],
      branches: ["main"],
    },
  });
  expect(workflow.jobs.move.if).toBe(
    "github.event.workflow_run.event != 'pull_request'",
  );
  expect(workflow.jobs.move.steps[0].env).toMatchObject({
    SHA: "${{ github.event.workflow_run.head_sha }}",
    RESULT: "${{ github.event.workflow_run.conclusion }}",
    EVENT: "${{ github.event.workflow_run.event }}",
    BRANCH: "${{ github.event.workflow_run.head_branch }}",
  });
});

const GH = `
const args = process.argv.slice(2);
const git = (...a) => Bun.spawnSync(["git", "-C", process.env.ORIGIN, ...a]);
const at = (ref) => git("rev-parse", "--verify", "--quiet", ref + "^{commit}").stdout.toString().trim();
const holds = (a, b) => git("merge-base", "--is-ancestor", a, b).exitCode === 0;
const refuse = (why) => { console.error("gh: " + why); process.exit(1); };
if (process.env.DOWN) refuse("Service Unavailable (HTTP 503)");
const tested = at("refs/heads/tested");
const value = (name) => args.find((arg) => arg.startsWith(name + "="))?.slice(name.length + 1);
const compare = /^repos\\/owner\\/name\\/compare\\/(\\w+)\\.\\.\\.(tested|main)$/.exec(args[1] ?? "");
if (args[0] === "api" && args[1] === "-X" && args[2] === "PATCH" && args[3] === "repos/owner/name/git/refs/heads/tested") {
  if (tested === "") refuse("Reference does not exist (HTTP 422)");
  const sha = value("sha") ?? "";
  if (value("force") !== "true" && !holds(tested, sha)) refuse("Update is not a fast forward (HTTP 422)");
  git("update-ref", "refs/heads/tested", sha);
} else if (args[0] === "api" && compare) {
  const head = at("refs/heads/" + compare[2]);
  if (head === "") refuse("Not Found (HTTP 404)");
  const base = compare[1];
  console.log(base === head ? "identical" : holds(base, head) ? "ahead" : holds(head, base) ? "behind" : "diverged");
} else refuse("unexpected call: " + args.join(" "));
`;

test.skipIf(process.platform === "win32")(
  "the workflow moves tested forward, accepts a late run and fails when the branch can't hold the commit",
  () => {
    const root = tempRoot();
    try {
      const origin = repository(root, "origin");
      const first = commit(origin, "content", "first");
      const second = commit(origin, "content", "second");
      const third = commit(origin, "content", "third");
      gitIn(origin, "switch", "-q", "-c", "rewritten", first);
      const elsewhere = commit(origin, "content", "elsewhere");
      fs.writeFileSync(path.join(root, "gh.ts"), GH);
      const bin = path.join(root, "bin");
      fs.mkdirSync(bin);
      fs.writeFileSync(
        path.join(bin, "gh"),
        `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${path.join(root, "gh.ts")}' "$@"\n`,
        { mode: 0o755 },
      );
      const { run } = workflow.jobs.move.steps[0];
      const move = (sha: string, env: Record<string, string> = {}) =>
        Bun.spawnSync(["bash", "-e", "-c", run], {
          env: {
            ...ENV,
            PATH: `${bin}:${process.env["PATH"] ?? ""}`,
            GITHUB_REPOSITORY: "owner/name",
            ORIGIN: origin,
            SHA: sha,
            BRANCH: "main",
            RESULT: "success",
            EVENT: "push",
            ...env,
          },
        }).exitCode === 0;
      const tested = () => gitIn(origin, "rev-parse", "refs/heads/tested");

      expect(move(first)).toBe(false);
      gitIn(origin, "update-ref", "refs/heads/tested", first);
      for (const other of [
        { RESULT: "failure" },
        { RESULT: "cancelled" },
        { EVENT: "pull_request" },
        { EVENT: "workflow_dispatch", BRANCH: "Main" },
        { EVENT: "workflow_dispatch", BRANCH: "topic" },
      ]) {
        expect([move(third, other), tested()]).toEqual([true, first]);
      }
      expect([
        move(elsewhere, { EVENT: "workflow_dispatch" }),
        tested(),
      ]).toEqual([false, first]);
      expect([move(second, { EVENT: "workflow_dispatch" }), tested()]).toEqual([
        true,
        second,
      ]);
      expect([move(third), tested()]).toEqual([true, third]);
      expect([move(third), tested()]).toEqual([true, third]);
      expect([move(second), tested()]).toEqual([true, third]);
      expect([move(elsewhere), tested()]).toEqual([false, third]);
      expect(move(third, { DOWN: "1" })).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
