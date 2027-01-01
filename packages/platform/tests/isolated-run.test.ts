import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Schema } from "effect";
import {
  IS_WINDOWS,
  makeTempDir,
  removeTempDir,
} from "@dotfiles/platform/testing";
import { ALLOWED } from "../testing/isolated-run.ts";

const ROOT = path.resolve(import.meta.dir, "../../..");
const LAUNCHER = "packages/platform/testing/isolated-run.ts";
const testPosix = test.skipIf(IS_WINDOWS);
/** Made up. No value may reach a test or its children. */
const SECRETS = {
  AGENT_OP_TOKEN: "made-up-1",
  ANTHROPIC_API_KEY: "made-up-2",
  BASH_ENV: "/made-up-3",
  CLAUDE_CONFIG_DIR: "/made-up-4",
  CODEX_HOME: "/made-up-5",
  DBUS_SESSION_BUS_ADDRESS: "unix:path=/made-up-6",
  NEW_SERVICE_LOGIN: "made-up-7",
  SSH_AUTH_SOCK: "/made-up-8",
  T3CODE_THREAD_ID: "made-up-9",
  XDG_CONFIG_HOME: "/made-up-10",
};

/** The names of the variables, and the home folder. */
const decodeSeen = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Tuple([Schema.Array(Schema.String), Schema.String]),
  ),
  { onExcessProperty: "error" },
);

let root: string;
let home: string;
let tmp: string;

beforeEach(() => {
  root = makeTempDir("isolated-run-");
  home = path.join(root, "user");
  tmp = path.join(root, "tmp");
  fs.mkdirSync(home);
  fs.mkdirSync(tmp);
});

afterEach(() => {
  removeTempDir(root);
});

function fixture(name: string, body: string): string {
  const file = path.join(root, `${name}.test.ts`);
  fs.writeFileSync(
    file,
    `import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
test("${name}", async () => {
${body}
});
`,
  );
  return file;
}

/** Starts Bun as a session with a home folder and secrets does. */
function start(
  args: ReadonlyArray<string>,
  cwd = ROOT,
  extra: Readonly<Record<string, string>> = {},
) {
  return Bun.spawn([process.execPath, ...args], {
    cwd,
    env: {
      PATH: process.env["PATH"],
      HOME: home,
      USERPROFILE: home,
      TMPDIR: tmp,
      TEMP: tmp,
      SystemRoot: process.env["SystemRoot"],
      TEST_TRANSLATIONS: path.join(root, "kept/@t@"),
      ...SECRETS,
      ...extra,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function finish(child: ReturnType<typeof start>) {
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { said: out + err, code };
}

const LOOK = `
  const report = (names, folder) => fs.appendFileSync(import.meta.dir + "/seen",
    JSON.stringify([names, folder]) + "\\n");
  const names = Object.keys(process.env);
  report(names, os.homedir());
  const script = "console.log(JSON.stringify([Object.keys(process.env), require('node:os').homedir()]))";
  const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script]);
  report(...JSON.parse(child.stdout.toString()));
  const worker = new Worker("data:text/javascript," + encodeURIComponent(
    'import * as os from "node:os"; postMessage([Object.keys(process.env), os.homedir()])'));
  report(...await new Promise((resolve) => { worker.onmessage = ({ data }) => resolve(data); }));
  fs.mkdirSync(path.join(os.homedir(), ".config"), { recursive: true });
  fs.writeFileSync(path.join(os.homedir(), ".config/written"), "");`;

test.each([
  // Windows refuses a plain run, because the preload can't repeat its arguments there.
  ...(IS_WINDOWS
    ? []
    : ([
        ["a plain bun test", ["test"], "."],
        ["a plain bun test in a package's folder", ["test"], "packages/core"],
      ] as const)),
  ["the parallel run of the scripts", [LAUNCHER, "test", "--parallel=2"], "."],
] as const)(
  "%s gives tests and their children a home folder of the run's own and no secret",
  async (_, args, cwd) => {
    const files = [fixture("one", LOOK), fixture("two", LOOK)];
    const run = await finish(start([...args, ...files], path.join(ROOT, cwd)));
    expect(run.said).toContain("2 pass");
    expect(run.code).toBe(0);
    const seen = fs
      .readFileSync(path.join(root, "seen"), "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => decodeSeen(line));
    expect(seen).toHaveLength(6);
    for (const [names, folder] of seen) {
      expect(names.filter((name) => name in SECRETS)).toEqual([]);
      expect(path.dirname(folder)).toBe(tmp);
    }
    // The process that starts the run may leave a cache here, in ~/.bun or on a Mac in ~/Library. The tests may not.
    expect(fs.existsSync(path.join(home, ".config"))).toBe(false);
    expect(fs.readdirSync(tmp)).toEqual([]);
  },
);

test("a parallel run without the launcher runs no test and names the command to use", async () => {
  const body = 'fs.writeFileSync(import.meta.dir + "/ran", "");';
  const run = await finish(
    start(["test", "--parallel=2", fixture("a", body), fixture("b", body)]),
  );
  expect(run.code).not.toBe(0);
  expect(run.said).toContain("bun run test:paths FILE");
  expect(fs.existsSync(path.join(root, "ran"))).toBe(false);
});

test.each([
  ["fails", "expect(1).toBe(2);"],
  [
    "is killed",
    'process.kill(process.pid, "SIGKILL"); await Bun.sleep(3_600_000);',
  ],
])(
  "a run that %s leaves no home folder and explains the empty one",
  async (_, body) => {
    const run = await finish(start([LAUNCHER, "test", fixture("bad", body)]));
    expect(run.code).not.toBe(0);
    expect(run.said).toContain(LAUNCHER);
    expect(fs.readdirSync(tmp)).toEqual([]);
  },
);

testPosix(
  "a stopped run stops its tests and leaves no home folder",
  async () => {
    const child = start([
      "test",
      fixture(
        "slow",
        'fs.writeFileSync(process.env["TMPDIR"] + "/pid", String(process.pid)); await Bun.sleep(3_600_000);',
      ),
    ]);
    const pidFile = path.join(tmp, "pid");
    while (!fs.existsSync(pidFile) || fs.statSync(pidFile).size === 0)
      await Bun.sleep(20);
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    child.kill("SIGTERM");
    expect((await finish(child)).code).toBe(143);
    expect(() => process.kill(pid, 0)).toThrow();
    expect(fs.readdirSync(tmp)).toEqual(["pid"]);
  },
);

testPosix.each([
  ["--cwd FOLDER", ["--cwd", "inner"]],
  ["--cwd=FOLDER", ["--cwd=inner"]],
])("a plain bun test takes a relative folder as %s", async (_, cwd) => {
  const inner = path.join(fs.realpathSync(root), "inner");
  fs.mkdirSync(inner);
  // Bun reads this one from the folder that --cwd names.
  fs.writeFileSync(
    path.join(inner, "bunfig.toml"),
    `[test]\npreload = [${JSON.stringify(path.join(ROOT, LAUNCHER))}]\n`,
  );
  const body = `expect(process.cwd()).toBe(${JSON.stringify(inner)});`;
  fs.renameSync(fixture("folder", body), path.join(inner, "folder.test.ts"));
  const run = await finish(start(["test", ...cwd, "./folder.test.ts"], root));
  expect(run.said).toContain("1 pass");
  expect(run.code).toBe(0);
});

testPosix.each([
  ["-t", "--cwd"],
  ["-t", "--cwd=inner"],
  ["--test-name-pattern", "--cwd"],
])("a plain bun test keeps the name filter %s %s", async (option, name) => {
  fs.writeFileSync(
    path.join(root, "bunfig.toml"),
    `[test]\npreload = [${JSON.stringify(path.join(ROOT, LAUNCHER))}]\n`,
  );
  fs.renameSync(fixture(name, ""), path.join(root, "named.test.ts"));
  fs.copyFileSync(
    path.join(root, "named.test.ts"),
    path.join(root, "other.test.ts"),
  );
  const run = await finish(
    start(["test", option, name, "./named.test.ts"], root),
  );
  expect(run.said).toContain("1 pass");
  expect(run.code).toBe(0);
});

// oxlint-disable-next-line anti-slop/require-excess-property-error -- the workflow holds many fields beyond the ones checked here
const decodeWorkflow = Schema.decodeUnknownSync(
  Schema.Struct({
    jobs: Schema.Struct({
      test: Schema.Struct({
        if: Schema.optional(Schema.Unknown),
        with: Schema.Struct({ "setup-command": Schema.String }),
      }),
    }),
  }),
  { onExcessProperty: "ignore" },
);
const job = decodeWorkflow(
  Bun.YAML.parse(
    fs.readFileSync(path.join(ROOT, ".github/workflows/tests.yml"), "utf8"),
  ),
).jobs.test;
const launcherCheck = job.with["setup-command"];

test("CI checks the launcher on every system and in every run", () => {
  expect(launcherCheck).toContain(LAUNCHER);
  expect(job.if).toBeUndefined();
});

testPosix.each([
  "return 0;",
  "return status === 1 ? 0 : status;",
  'return args.includes("test") ? 0 : status;',
])("a launcher with `%s` fails the CI run", (plant) => {
  const setup = path.join(root, path.dirname(LAUNCHER));
  fs.cpSync(path.join(ROOT, path.dirname(LAUNCHER)), setup, {
    recursive: true,
  });
  const passes = () =>
    Bun.spawnSync(["bash", "-euo", "pipefail", "-c", launcherCheck], {
      cwd: root,
    }).exitCode === 0;
  expect(passes()).toBe(true);
  const source = fs.readFileSync(path.join(root, LAUNCHER), "utf8");
  const broken = source.replace("return status;", plant);
  expect(broken).not.toBe(source);
  fs.writeFileSync(path.join(root, LAUNCHER), broken);
  expect(passes()).toBe(false);
});

test("the next run removes what a killed one left, and leaves a running one alone", async () => {
  const gone = Bun.spawnSync([process.execPath, "--version"]).pid;
  const old = new Date(Date.now() - 2 * 3_600_000);
  const dirs = {
    left: `dotfiles-test-home-${String(gone)}-a`,
    running: `dotfiles-test-home-${String(process.pid)}-b`,
    fresh: `dotfiles-test-home-${String(gone)}-c`,
  };
  for (const name of Object.values(dirs)) fs.mkdirSync(path.join(tmp, name));
  for (const name of [dirs.left, dirs.running])
    fs.utimesSync(path.join(tmp, name), old, old);
  expect(
    (await finish(start([LAUNCHER, "test", fixture("ok", "")]))).code,
  ).toBe(0);
  expect(fs.readdirSync(tmp).sort()).toEqual([dirs.running, dirs.fresh].sort());
});

testPosix(
  "the vault's commands are off unless a test brings a stand-in",
  () => {
    for (const name of ["agent-op", "op"]) {
      const run = Bun.spawnSync([name, "read", "op://made-up"], {
        stderr: "pipe",
      });
      expect(run.exitCode).toBe(97);
      expect(run.stderr.toString()).toContain("Give the test a stand-in");
    }
  },
);

/** Loads a file that is long enough for Bun to keep, and says where its home folder keeps it. */
function translating(): string {
  const long = path.join(root, "long.ts");
  fs.writeFileSync(
    long,
    Array.from(
      { length: 3000 },
      (_, at) => `export const n${String(at)}: number = ${String(at)};\n`,
    ).join(""),
  );
  return fixture(
    "translating",
    `  expect((await import(${JSON.stringify(long)})).n7).toBe(7);
  const place = path.join(os.homedir(), ".bun/install/cache/@t@");
  const isLink = fs.lstatSync(place, { throwIfNoEntry: false })?.isSymbolicLink() === true;
  fs.writeFileSync(import.meta.dir + "/is-link", String(isLink));`,
  );
}
const isLinked = () => fs.readFileSync(path.join(root, "is-link"), "utf8");
const kept = () => path.join(root, "kept/@t@");

testPosix(
  "runs share what Bun translated, and the end of a run removes none of it",
  async () => {
    const file = translating();
    expect((await finish(start(["test", file]))).code).toBe(0);
    const first = fs.readdirSync(kept()).sort();
    expect(first.length).toBeGreaterThan(0);
    const dates = () =>
      first.map((name) => fs.statSync(path.join(kept(), name)).mtimeMs);
    const before = dates();
    expect((await finish(start(["test", file]))).code).toBe(0);
    expect(isLinked()).toBe("true");
    expect(fs.readdirSync(kept()).sort()).toEqual(first);
    expect(dates()).toEqual(before);
    expect(fs.readdirSync(tmp)).toEqual([]);
  },
);

testPosix.skipIf(process.getuid?.() === 0)(
  "a run that can only read the shared translations uses them once there are some",
  async () => {
    const file = translating();
    fs.mkdirSync(kept(), { recursive: true });
    fs.chmodSync(kept(), 0o555);
    expect((await finish(start(["test", file]))).code).toBe(0);
    expect(isLinked()).toBe("false");
    fs.chmodSync(kept(), 0o755);
    fs.writeFileSync(path.join(kept(), "0123456789abcdef.pile"), "");
    fs.chmodSync(kept(), 0o555);
    expect((await finish(start(["test", file]))).code).toBe(0);
    expect(isLinked()).toBe("true");
    fs.chmodSync(kept(), 0o000);
    expect((await finish(start(["test", file]))).code).toBe(0);
    expect(isLinked()).toBe("false");
    fs.chmodSync(kept(), 0o755);
  },
);

testPosix(
  "a run goes on without shared translations in CI and where their folder can't be made",
  async () => {
    const file = translating();
    expect((await finish(start(["test", file], ROOT, { CI: "1" }))).code).toBe(
      0,
    );
    expect(isLinked()).toBe("false");
    expect(fs.existsSync(kept())).toBe(false);
    fs.writeFileSync(path.join(root, "kept"), "");
    expect((await finish(start(["test", file]))).code).toBe(0);
    expect(isLinked()).toBe("false");
  },
);

test("no allowed variable is one that holds a secret or leads to one", () => {
  const risky =
    /TOKEN|SECRET|KEY|PASS|CRED|AUTH|LOGIN|COOKIE|SESSION|THREAD|SOCK|BUS|HOME|XDG|CLAUDE|ANTHROPIC|OPENAI|^BUN_|^GIT_|^NODE_|_ENV$|_URL$/u;
  expect([...ALLOWED].filter((name) => risky.test(name))).toEqual([]);
});

test("every folder with tests loads the preload when Bun starts there", async () => {
  const packages = fs.readdirSync(path.join(ROOT, "packages"));
  expect(packages).toContain("skills");
  for (const dir of [".", ...packages.map((name) => `packages/${name}`)]) {
    const preload = [
      LAUNCHER,
      "packages/platform/testing/default-timeout.ts",
    ].map((file) => {
      const name = path.posix.relative(dir, file);
      return name.startsWith("..") ? name : `./${name}`;
    });
    expect(
      Bun.TOML.parse(
        await Bun.file(path.join(ROOT, dir, "bunfig.toml")).text(),
      ),
      dir,
    ).toMatchObject({ test: { preload } });
  }
});
