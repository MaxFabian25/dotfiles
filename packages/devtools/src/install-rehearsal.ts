import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isPlainRecord, withCodex } from "@dotfiles/core";
import { runTree } from "@dotfiles/platform";
import { configUpsert, hooksList } from "@dotfiles/platform/codex";
import { Clock, Console, Effect, Schema } from "effect";
import { runTool } from "./stream-lines.ts";

/**
 * Fails when a release can't be installed over the one that computers have now. It installs `origin/tested` into an empty
 * home folder with the real Codex and Claude Code, then this checkout's HEAD twice. The second time, nothing may be left to
 * change. `sync --candidate` can't see such a fault, because it installs nothing.
 *
 * Without --private, a small private half that is written here stands in for the real one. --programs names a folder with
 * `codex` and `claude` to use in place of a download.
 */
const USAGE =
  "usage: bun packages/devtools/src/install-rehearsal.ts [--private CHECKOUT --profile NAME] [--public CHECKOUT] [--public-base REV] [--public-head REV] [--private-base REV] [--private-head REV] [--programs FOLDER]";

interface Side {
  readonly checkout: string;
  readonly base: string;
  readonly head: string;
}

export class RehearsalError extends Schema.TaggedError<
  RehearsalError,
  { readonly brand: unique symbol }
>()("RehearsalError", { message: Schema.String }) {}

const Ending = Schema.fromJsonString(
  Schema.Struct({
    status: Schema.Finite,
    stop: Schema.optional(Schema.String),
    report: Schema.optional(Schema.Struct({ summary: Schema.String })),
  }),
);
type Ending = typeof Ending.Type;

/** Skill rows of each kind that a private half has, for skills that another program put there. */
const SMALL_PRIVATE: Readonly<Record<string, string>> = {
  "rules/AGENTS.md": "Shared rules.\n",
  "hosts/codex.toml": `[skills]
named-on = "on"
named-off = "off"
"{agents_home}/skills/by-path/SKILL.md" = "off"
`,
  "hosts/claude.toml": `[skills]
named-on = "on"
named-off = "off"
`,
  "profiles/rehearsal.toml": `capabilities = ["desktop", "browser"]
harnesses = ["claude", "codex"]
[expected_unmanaged.claude]
loose_skill = ["{claude_home}/skills/named-on", "{claude_home}/skills/named-off"]
[expected_unmanaged.codex]
loose_skill = ["{agents_home}/skills/named-on", "{agents_home}/skills/named-off", "{agents_home}/skills/by-path"]
`,
};

const attempt = <A>(use: () => A) =>
  Effect.try({
    try: use,
    catch: (error) =>
      new RehearsalError({
        message: error instanceof Error ? error.message : String(error),
      }),
  });

/** Runs a program to its end and returns what it printed. */
const run = Effect.fnUntraced(function* (
  cmd: ReadonlyArray<string>,
  cwd: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const child = yield* attempt(() =>
    Bun.spawnSync([...cmd], { cwd, env, stdin: "ignore", stderr: "pipe" }),
  );
  if (child.exitCode !== 0) {
    return yield* new RehearsalError({
      message: `${cmd.slice(0, 4).join(" ")} exited ${String(child.exitCode)}: ${child.stderr.toString().trim()}`,
    });
  }
  return child.stdout.toString().trim();
});

/**
 * A commit of this checkout, fetched when it isn't there yet. People work in this checkout and its worktrees, so the fetch
 * adds no reference, and no `--depth`, which would cut the history of all of them.
 */
const commitOf = Effect.fnUntraced(function* (checkout: string, rev: string) {
  const find = (name: string) =>
    run(["git", "rev-parse", "--verify", `${name}^{commit}`], checkout);
  const wanted = rev.replace(/^origin\//u, "");
  return yield* find(rev).pipe(
    Effect.catch(() =>
      Effect.andThen(
        run(
          ["git", "fetch", "--quiet", "--no-tags", "origin", wanted],
          checkout,
        ),
        find("FETCH_HEAD"),
      ),
    ),
  );
});

/** A repository in the rehearsal's home that reads its commits from this checkout. */
const share = Effect.fnUntraced(function* (checkout: string, target: string) {
  const common = path.resolve(
    checkout,
    yield* run(["git", "rev-parse", "--git-common-dir"], checkout),
  );
  yield* run(["git", "init", "--quiet", target], checkout);
  yield* attempt(() => {
    fs.writeFileSync(
      path.join(target, ".git/objects/info/alternates"),
      `${path.join(common, "objects")}\n`,
    );
    const shallow = path.join(common, "shallow");
    if (fs.existsSync(shallow))
      fs.copyFileSync(shallow, path.join(target, ".git/shallow"));
  });
});

const tomlFiles = Effect.fnUntraced(function* (folder: string) {
  const names = yield* attempt(() =>
    fs.existsSync(folder) ? fs.readdirSync(folder) : [],
  );
  return names
    .filter((name) => name.endsWith(".toml"))
    .map((name) => path.join(folder, name));
});

const readToml = Effect.fnUntraced(function* (file: string) {
  const read: unknown = yield* attempt(() =>
    Bun.TOML.parse(fs.readFileSync(file, "utf8")),
  );
  return isPlainRecord(read) ? read : {};
});

/** What Git says about a repository that is closed to somebody who isn't signed in. Any other failure ends the rehearsal. */
const NEEDS_SIGN_IN =
  /could not read Username|terminal prompts disabled|Authentication failed|Repository not found/u;

/** The entries whose source this computer can't read without signing in, and the description of each such source. */
const unreadable = Effect.fnUntraced(function* (
  setup: string,
  env: Readonly<Record<string, string>>,
) {
  const entries = yield* Effect.forEach(
    ["repos", "packages", "skills"],
    Effect.fnUntraced(function* (kind) {
      const files = yield* tomlFiles(path.join(setup, kind));
      return yield* Effect.forEach(
        files,
        (file) =>
          Effect.map(readToml(file), (text) => {
            const source = isPlainRecord(text["source"]) ? text["source"] : {};
            const url = kind === "repos" ? text["url"] : source["repository"];
            return {
              kind,
              file,
              name: path.basename(file, ".toml"),
              repo: source["repo"],
              url: typeof url === "string" ? url : undefined,
            };
          }),
        { concurrency: 1 },
      );
    }),
    { concurrency: 1 },
  ).pipe(Effect.map((kinds) => kinds.flat()));
  const closed = new Set<string>();
  for (const url of new Set(entries.flatMap(({ url }) => url ?? []))) {
    yield* run(["git", "ls-remote", url, "HEAD"], setup, env).pipe(
      Effect.catchIf(
        ({ message }) => NEEDS_SIGN_IN.test(message),
        () => Effect.sync(() => closed.add(url)),
      ),
    );
  }
  const repos = new Set<unknown>(
    entries.flatMap(({ kind, name, url }) =>
      kind === "repos" && url !== undefined && closed.has(url) ? [name] : [],
    ),
  );
  return entries.filter(
    ({ repo, url }) =>
      (url !== undefined && closed.has(url)) || repos.has(repo),
  );
});

const HOMES = new Map([
  ["{agents_home}", ".agents"],
  ["{claude_home}", ".claude"],
  ["{codex_home}", ".codex"],
]);

/** Puts an empty stand-in where another program's skill or the browser lies on a real computer. */
const addStandIns = Effect.fnUntraced(function* (
  profileFile: string,
  home: string,
) {
  yield* attempt(() => {
    const programs = path.join(home, ".local/bin");
    fs.mkdirSync(programs, { recursive: true });
    // An install stops without a browser that config/agent-browser/chrome.toml names. Some CI runners have none.
    fs.writeFileSync(path.join(programs, "ardia-agent"), "");
  });
  const expected = (yield* readToml(profileFile))["expected_unmanaged"];
  const skills = Object.values(isPlainRecord(expected) ? expected : {}).flatMap(
    (host): ReadonlyArray<unknown> => {
      const named = isPlainRecord(host) ? host["loose_skill"] : undefined;
      return Array.isArray(named) ? named : [];
    },
  );
  for (const skill of skills) {
    const [root = "", ...rest] = String(skill).split("/");
    const folder = HOMES.get(root);
    if (folder === undefined) continue;
    const target = path.join(home, folder, ...rest);
    yield* attempt(() => {
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(
        path.join(target, "SKILL.md"),
        `---\nname: ${path.basename(target)}\ndescription: A stand-in.\n---\nNothing.\n`,
      );
    });
  }
});

/** Bun's store of packages lies in the real home folder, which a test run replaces. With it, a second run downloads nothing. */
const withDownloads = Effect.sync(() => ({
  ...process.env,
  BUN_INSTALL_CACHE_DIR: path.join(os.userInfo().homedir, ".bun/install/cache"),
}));

/** Codex as the release pins it and the newest Claude Code, because the computers take each new one on its first day. */
const download = Effect.fnUntraced(function* (
  { checkout, head }: Side,
  work: string,
) {
  const text = yield* run(
    ["git", "show", `${head}:config/mise/config.toml`],
    checkout,
  );
  const pins: unknown = yield* attempt(() => Bun.TOML.parse(text));
  const tools = isPlainRecord(pins) ? pins["tools"] : undefined;
  const codex = isPlainRecord(tools) ? tools["npm:@openai/codex"] : undefined;
  if (typeof codex !== "string") {
    return yield* new RehearsalError({
      message: "config/mise/config.toml pins no npm:@openai/codex",
    });
  }
  const programs = path.join(work, "programs");
  yield* attempt(() => {
    fs.mkdirSync(programs);
    fs.writeFileSync(path.join(programs, "package.json"), "{}\n");
  });
  yield* run(
    [
      process.execPath,
      "add",
      "--ignore-scripts",
      "--minimum-release-age=0",
      `@openai/codex@${codex}`,
      "@anthropic-ai/claude-code@latest",
    ],
    programs,
    yield* withDownloads,
  );
  const host = `${process.platform}-${process.arch}`;
  const find = Effect.fnUntraced(function* (pattern: string) {
    const [found] = yield* attempt(() => [
      ...new Bun.Glob(pattern).scanSync({ cwd: programs, dot: true }),
    ]);
    if (found === undefined) {
      return yield* new RehearsalError({
        message: `The download has no ${pattern}`,
      });
    }
    return path.join(programs, found);
  });
  return {
    codex: yield* find(`node_modules/@openai/codex-${host}/vendor/*/**/codex`),
    claude: yield* find(
      `node_modules/@anthropic-ai/claude-code-${host}/claude`,
    ),
  };
});

/** The folder that a release finds its programs in. */
const installPrograms = Effect.fnUntraced(function* (
  release: Side,
  work: string,
  given: string | undefined,
) {
  const { claude, codex } =
    given === undefined
      ? yield* download(release, work)
      : {
          codex: path.resolve(given, "codex"),
          claude: path.resolve(given, "claude"),
        };
  const bin = path.join(work, "bin");
  yield* attempt(() => {
    fs.mkdirSync(bin);
    fs.symlinkSync(codex, path.join(bin, "codex"));
    fs.symlinkSync(claude, path.join(bin, "claude"));
    fs.symlinkSync(process.execPath, path.join(bin, "bun"));
    // The tools that a release pins are not part of the rehearsal.
    fs.writeFileSync(path.join(bin, "mise"), "#!/bin/sh\nexit 0\n", {
      mode: 0o755,
    });
  });
  return bin;
});

const rehearse = Effect.fn("rehearse")(function* (
  work: string,
  publicSide: Side,
  privateSide: Side | undefined,
  profile: string,
  programs: string | undefined,
) {
  const home = path.join(work, "home");
  const publicRoot = path.join(home, "dotfiles");
  const privateRoot = path.join(home, "dotfiles-private");
  const setup = path.join(privateRoot, "setup");
  const profileFile = path.join(setup, "profiles", `${profile}.toml`);
  yield* attempt(() =>
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true }),
  );
  const bin = yield* installPrograms(publicSide, work, programs);
  const env = {
    HOME: home,
    PATH: [bin, "/usr/local/bin", "/usr/bin", "/bin"].join(path.delimiter),
    LANG: "C.UTF-8",
    TMPDIR: os.tmpdir(),
    GIT_TERMINAL_PROMPT: "0",
  };
  yield* share(publicSide.checkout, publicRoot);
  if (privateSide === undefined) {
    yield* run(["git", "init", "--quiet", privateRoot], work);
    yield* attempt(() => {
      for (const [name, text] of Object.entries(SMALL_PRIVATE)) {
        const file = path.join(setup, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
      }
    });
  } else {
    yield* share(privateSide.checkout, privateRoot);
  }

  /** Puts both halves of a release where a computer has them. */
  const checkOut = Effect.fnUntraced(function* (which: "base" | "head") {
    const move = (side: Side, root: string) =>
      run(
        ["git", "checkout", "--quiet", "--force", "--detach", side[which]],
        root,
      );
    yield* move(publicSide, publicRoot);
    yield* run(
      [process.execPath, "install", "--frozen-lockfile", "--ignore-scripts"],
      publicRoot,
      yield* withDownloads,
    );
    if (privateSide !== undefined) {
      yield* move(privateSide, privateRoot);
      const left = yield* unreadable(setup, env);
      for (const file of yield* tomlFiles(path.join(setup, "profiles"))) {
        const skipped = (yield* readToml(file))["skip_packages"];
        if (!Array.isArray(skipped)) continue;
        // A profile that skips a package that the setup lacks stops the sync.
        const kept = skipped.filter(
          (skip) =>
            !left.some(
              ({ kind, name }) => kind === "packages" && name === skip,
            ),
        );
        yield* attempt(() => {
          fs.writeFileSync(
            file,
            fs
              .readFileSync(file, "utf8")
              .replace(
                /^skip_packages\s*=\s*\[[^\]]*\]/mu,
                () => `skip_packages = ${JSON.stringify(kept)}`,
              ),
          );
        });
      }
      yield* attempt(() => {
        const lock = path.join(setup, "lock.toml");
        let locked = fs.readFileSync(lock, "utf8");
        for (const { file, name } of left) {
          fs.rmSync(file);
          // A lock without its entry stops the sync.
          locked = locked.replace(
            new RegExp(
              `^\\[${RegExp.escape(name)}\\]\\n(?:(?!\\[).*\\n?)*`,
              "mu",
            ),
            "",
          );
        }
        fs.writeFileSync(lock, locked);
        // Codex's own runtime is a download of 350 MB, and its installer has tests.
        fs.writeFileSync(
          profileFile,
          fs
            .readFileSync(profileFile, "utf8")
            .replace(/"codex-runtime",? ?/u, ""),
        );
      });
      if (left.length > 0) {
        yield* Console.log(
          `Left out, because their source needs a sign-in: ${left.map(({ kind, name }) => `${kind}/${name}`).join(", ")}`,
        );
      }
    }
    yield* addStandIns(profileFile, home);
  });

  const install = Effect.fnUntraced(function* (what: string) {
    yield* Console.log(`\n== ${what}`);
    const ending = path.join(work, "ending.json");
    yield* attempt(() => fs.rmSync(ending, { force: true }));
    const started = yield* Clock.currentTimeMillis;
    yield* runTree({
      cmd: [
        process.execPath,
        "--no-env-file",
        path.join(import.meta.dirname, "release-sync.ts"),
        publicRoot,
        privateRoot,
        profile,
        path.join(home, ".local/state/dotfiles"),
        ending,
      ],
      cwd: home,
      env,
      timeoutSeconds: 960,
      stdout: "inherit",
      stderr: "inherit",
    }).pipe(Effect.mapError(({ message }) => new RehearsalError({ message })));
    const ended: Ending = fs.existsSync(ending)
      ? // oxlint-disable-next-line anti-slop/require-excess-property-error -- a release says more about its sync than the rehearsal reads
        yield* Schema.decodeEffect(Ending, { onExcessProperty: "ignore" })(
          fs.readFileSync(ending, "utf8"),
        ).pipe(
          Effect.mapError(({ message }) => new RehearsalError({ message })),
        )
      : { status: 3, stop: "the install crashed, as its output above says" };
    const seconds = ((yield* Clock.currentTimeMillis) - started) / 1000;
    yield* Console.log(
      `== ${what}: status ${String(ended.status)} after ${String(Math.round(seconds))} s`,
    );
    return ended;
  });

  /** Trusts each plugin hook that Codex hasn't seen before, as a person does once. Returns every hook there is now. */
  const trustNewHooks = (known: ReadonlySet<string>) =>
    withCodex(
      {
        cli: [path.join(bin, "codex")],
        codexHome: path.join(home, ".codex"),
        env,
        clientName: "install_rehearsal",
        limit: "1 minute",
      },
      (codex) =>
        Effect.gen(function* () {
          const { data } = yield* codex.ask(hooksList([home]));
          const hooks = data
            .flatMap((entry) => entry.hooks)
            .filter(({ source }) => source === "plugin");
          const fresh = hooks.filter(({ key }) => !known.has(key));
          if (fresh.length > 0) {
            yield* codex.ask(
              configUpsert({
                filePath: path.join(home, ".codex/config.toml"),
                keyPath: "hooks.state",
                value: Object.fromEntries(
                  fresh.flatMap(({ key, currentHash }) =>
                    currentHash === undefined
                      ? []
                      : [[key, { trusted_hash: currentHash }] as const],
                  ),
                ),
              }),
            );
          }
          return new Set([...known, ...hooks.map(({ key }) => key)]);
        }),
    ).pipe(Effect.mapError(({ message }) => new RehearsalError({ message })));

  yield* checkOut("base");
  yield* install("the release that computers have, into an empty home");
  const known = yield* trustNewHooks(new Set());
  yield* install("the same release again");
  yield* checkOut("head");
  yield* install("the new release");
  yield* trustNewHooks(known);
  return yield* install("the new release again");
});

const OPTIONS = new Set([
  "public",
  "private",
  "profile",
  "public-base",
  "public-head",
  "private-base",
  "private-head",
  "programs",
]);

const parse = Effect.fnUntraced(function* (argv: ReadonlyArray<string>) {
  const values = new Map<string, string>();
  for (let at = 0; at < argv.length; at += 2) {
    const name = argv[at]?.replace(/^--/u, "") ?? "";
    const value = argv[at + 1];
    if (!OPTIONS.has(name) || value === undefined) {
      return yield* new RehearsalError({ message: USAGE });
    }
    values.set(name, value);
  }
  if (values.has("private") !== values.has("profile")) {
    return yield* new RehearsalError({ message: USAGE });
  }
  return values;
});

export const runInstallRehearsal = Effect.fn("runInstallRehearsal")(function* (
  argv: ReadonlyArray<string>,
) {
  const values = yield* parse(argv);
  const side = Effect.fnUntraced(function* (
    checkout: string,
    name: "public" | "private",
  ) {
    return {
      checkout: path.resolve(checkout),
      base: yield* commitOf(
        checkout,
        values.get(`${name}-base`) ?? "origin/tested",
      ),
      head: yield* commitOf(checkout, values.get(`${name}-head`) ?? "HEAD"),
    };
  });
  const publicSide = yield* side(
    values.get("public") ?? path.resolve(import.meta.dirname, "../../.."),
    "public",
  );
  const privateCheckout = values.get("private");
  const privateSide =
    privateCheckout === undefined
      ? undefined
      : yield* side(privateCheckout, "private");
  const ended = yield* Effect.acquireUseRelease(
    attempt(() =>
      fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), "install-rehearsal-")),
      ),
    ),
    (work) =>
      rehearse(
        work,
        publicSide,
        privateSide,
        values.get("profile") ?? "rehearsal",
        values.get("programs"),
      ),
    (work) =>
      attempt(() => fs.rmSync(work, { recursive: true, force: true })).pipe(
        Effect.catch(({ message }) =>
          Console.error(`The rehearsal's folder stays behind: ${message}`),
        ),
      ),
  );
  if (ended.status === 0) {
    yield* Console.log(
      "\nThe new release installs over the one that computers have, and a second install finds nothing to change.",
    );
    return 0;
  }
  yield* Console.error(
    `\nNo computer could finish this release: after installing it twice, the second install ended with status ${String(ended.status)}. ${ended.stop ?? ended.report?.summary ?? ""}\nThe rows above say what it still wants to change. On a computer, every pull would stop there, and so would each release after it.`,
  );
  return 1;
});

if (import.meta.main) {
  await runTool(
    Effect.sync(() => process.argv.slice(2)).pipe(
      Effect.flatMap(runInstallRehearsal),
      Effect.catch(({ message }) =>
        Effect.as(Console.error(`Install rehearsal stopped: ${message}`), 2),
      ),
    ),
  );
}
