import { HANG_MS } from "@dotfiles/platform/testing";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Layer, Result } from "effect";
import {
  lookCommand,
  renderSchedule,
  scheduledCommand,
  SyncStep,
} from "../src/index.ts";
import type { Ending } from "../src/index.ts";
import { writeAppliedReceipt } from "../src/pull/post-sync.ts";
import {
  bun,
  commit,
  commitRelease,
  dig,
  fakeSync,
  gitIn,
  markReleased,
  listener,
  Pair,
  readPullRun,
  runIdOf,
  runPull,
  tempRoot,
} from "./pull-fixtures.ts";
import { writeStandInCodex } from "./stand-in-codex.ts";

const pairs: Array<Pair> = [];
function pair(): Pair {
  const made = new Pair();
  pairs.push(made);
  return made;
}
afterEach(() => {
  for (const made of pairs.splice(0)) {
    made.dispose();
  }
});

describe("pull steps", () => {
  test("an applied receipt that cannot be read is reported and never replaced", async () => {
    const state = tempRoot("dotfiles-applied-receipt-");
    const receipt = path.join(state, "last-applied.json");
    for (const text of ["{", "[]"]) {
      fs.writeFileSync(receipt, text);
      const outcome = await Effect.runPromise(
        Effect.result(
          writeAppliedReceipt(state, { public: "a", private: null }),
        ),
      );
      expect(Result.isFailure(outcome) && outcome.failure.message).toContain(
        `${receipt}: `,
      );
      expect(fs.readFileSync(receipt, "utf8")).toBe(text);
    }
    fs.rmSync(state, { recursive: true, force: true });
  });

  test("pull --apply runs scripts/deliver-agent.ts against the pull home, while --check and a blocked sync skip it", async () => {
    const p = pair();
    const script = [
      'import * as fs from "node:fs";',
      'import * as os from "node:os";',
      'import * as path from "node:path";',
      'const out = path.join(os.homedir(), ".local", "lib", "agent", "current", "agent.js");',
      "fs.mkdirSync(path.dirname(out), { recursive: true });",
      'fs.writeFileSync(out, "delivered\\n", "utf8");',
      'console.log(JSON.stringify({ digest: "abcdef0123456789", extra: true }));',
      "",
    ].join("\n");
    commitRelease(p.private, "scripts/deliver-agent.ts", script);
    const delivered = path.join(p.home, ".local/lib/agent/current/agent.js");

    const checkEnding = await runPull(p, { apply: false });
    expect(checkEnding.exitCode).toBe(0);
    expect(checkEnding.steps.map(({ step }) => step)).not.toContain(
      "agent-bundle",
    );
    expect(fs.existsSync(delivered)).toBe(false);

    const blockedEnding = await runPull(p, {
      apply: true,
      sync: fakeSync(2).layer,
    });
    expect(blockedEnding.exitCode).toBe(2);
    expect(blockedEnding.steps.map(({ step }) => step)).not.toContain(
      "agent-bundle",
    );
    expect(fs.existsSync(delivered)).toBe(false);

    const heard = listener();
    const applyEnding = await runPull(p, { apply: true, heard });
    expect(applyEnding.exitCode).toBe(0);
    expect(applyEnding.status).toBe("in-step");
    expect(fs.readFileSync(delivered, "utf8")).toBe("delivered\n");
    expect(heard.out).toContain("Agent bundle delivered: abcdef0123456789");
    const agentIndex = applyEnding.steps.findIndex(
      ({ step }) => step === "agent-bundle",
    );
    const homeIndex = applyEnding.steps.findIndex(
      ({ step }) => step === "home-files",
    );
    expect(agentIndex).toBeGreaterThan(-1);
    expect(agentIndex).toBeLessThan(homeIndex);
    expect(applyEnding.steps[agentIndex]).toEqual({
      step: "agent-bundle",
      outcome: "done",
      detail: "abcdef0123456789",
    });
    expect(fs.existsSync(p.receipt)).toBe(true);
  });

  test("a pull names hooks that may start slower, and still succeeds", async () => {
    const p = pair();
    const pullWith = async (slower: string | null) => {
      const printed = JSON.stringify({ digest: "abcdef", hooks: { slower } });
      commitRelease(
        p.private,
        "scripts/deliver-agent.ts",
        `console.log(${JSON.stringify(printed)});\n`,
      );
      const heard = listener();
      const ending = await runPull(p, { apply: true, heard });
      expect(ending.exitCode).toBe(0);
      expect(ending.steps).toContainEqual({
        step: "agent-bundle",
        outcome: "done",
        detail: "abcdef",
      });
      return heard.err;
    };

    expect(await pullWith("70 ms at best, and 50 ms before")).toEqual([
      "The new hooks are live, but may start slower: 70 ms at best, and 50 ms before",
    ]);
    expect(await pullWith(null)).toEqual([]);
  });

  test("a pull reads the agent bundle's digest whatever stands beside it", async () => {
    const p = pair();
    for (const beside of [
      {},
      { hooks: null },
      { hooks: {} },
      { hooks: { slower: 70 } },
      { hooks: "of another shape" },
    ]) {
      const printed = JSON.stringify({ digest: "abcdef", ...beside });
      commitRelease(
        p.private,
        "scripts/deliver-agent.ts",
        `console.log(${JSON.stringify(printed)});\n`,
      );
      const heard = listener();
      const ending = await runPull(p, { apply: true, heard });
      expect(ending.steps).toContainEqual({
        step: "agent-bundle",
        outcome: "done",
        detail: "abcdef",
      });
      expect(heard.err).toEqual([]);
    }
  });

  test("a pull says when the installed schedule is not the one that its release writes, and how to install it", async () => {
    const p = pair();
    const warnings = async (platform: NodeJS.Platform) => {
      const heard = listener();
      const ending = await runPull(p, { apply: true, platform, heard });
      expect(ending.exitCode).toBe(0);
      const said = heard.err.filter((line) => line.includes("schedule"));
      expect(
        ending.steps.flatMap(({ step, detail }) =>
          step === "schedule" ? [detail] : [],
        ),
      ).toEqual(said);
      return said;
    };
    const files = (platform: "linux" | "darwin", profile?: string) => {
      const roots = [p.public, null, "/a tool's/bun"] as const;
      return renderSchedule(
        platform,
        p.home,
        {
          pull: scheduledCommand(...roots, { profile }),
          look: lookCommand(...roots),
        },
        { nowMs: 0, user: "" },
      );
    };
    for (const platform of ["linux", "darwin"] as const) {
      expect(await warnings(platform)).toEqual([]);
      const written = files(platform, "headless-linux");
      for (const [target, data] of written) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, data);
      }
      // The pull itself runs with other checkouts than the schedule does, which makes no difference.
      expect(await warnings(platform)).toEqual([]);
      const last = written.at(-1)?.[0] ?? "";
      fs.appendFileSync(last, "\n");
      const entry = path.join(p.public, "packages", "cli", "src", "index.ts");
      const [warning = "", ...others] = await warnings(platform);
      expect(others).toEqual([]);
      expect(warning).toContain(`release writes: ${last} · run `);
      if (process.platform !== "win32") {
        expect(warning).toEndWith(
          `run \`bun ${entry} schedule --public-only --profile headless-linux --install\``,
        );
      }
      fs.rmSync(last);
      expect((await warnings(platform)).join()).toContain(last);
      const [first = ""] = written[0] ?? [];
      fs.writeFileSync(first, "written by hand\n");
      expect((await warnings(platform)).join()).toContain(
        "schedule --install`",
      );
    }
  });

  test("systemd reads its unit files again after a pull that changed one, and after a reload that failed", async () => {
    const p = pair();
    const file = (name: string) => path.join(p.root, name);
    const calls = file("calls");
    const refuse = file("refuse");
    // systemd itself keeps in mind that a unit file is newer than what it read.
    const stale = file("stale");
    fs.writeFileSync(
      file("systemctl.ts"),
      `import * as fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, args.join(" ") + "\\n");
if (args[1] === "show") {
  // As systemd answers: only the name of a loaded unit or a pattern that fits one brings up its state.
  const loaded = ["one.service", "two@a.service"];
  const old = fs.existsSync(${JSON.stringify(stale)}) ? fs.readFileSync(${JSON.stringify(stale)}, "utf8") : "";
  const asked = args.slice(args.indexOf("--") + 1).map((pattern) => new Bun.Glob(pattern));
  console.log(loaded.filter((unit) => asked.some((glob) => glob.match(unit))).map((unit) => (unit === old ? "yes" : "no")).join("\\n\\n"));
} else if (fs.existsSync(${JSON.stringify(refuse)})) {
  console.error("Failed to reload daemon");
  process.exit(1);
} else fs.rmSync(${JSON.stringify(stale)}, { force: true });
`,
    );
    const pullWith = async (options: {
      readonly apply?: boolean;
      readonly platform?: NodeJS.Platform;
    }) => {
      fs.rmSync(calls, { force: true });
      const heard = listener();
      const ending = await runPull(p, {
        apply: true,
        systemctl: [bun, file("systemctl.ts")],
        heard,
        ...options,
      });
      return {
        step: ending.steps.find(({ step }) => step === "home-files"),
        exitCode: ending.exitCode,
        steps: ending.steps.map(({ step }) => step),
        err: heard.err,
        calls: fs.existsSync(calls)
          ? fs.readFileSync(calls, "utf8").trim().split("\n")
          : [],
      };
    };
    const release = (name: string, text: string) => {
      commitRelease(p.private, `config/agent-env/home/${name}`, text);
    };
    const RELOAD = "--user daemon-reload";
    const units = ".config/systemd/user";
    release(`${units}/one.service`, "[Service]\n");
    release(`${units}/two@.service`, "[Service]\n");
    release(`${units}/three.timer.d/often.conf`, "[Timer]\n");
    expect((await pullWith({ apply: false })).calls).toEqual([]);
    expect((await pullWith({ platform: "darwin" })).calls).toEqual([]);
    release(`${units}/one.service`, "[Service]\nNice=10\n");
    expect((await pullWith({})).calls).toEqual([RELOAD]);

    const ASK = "--user show --property=NeedDaemonReload --value -- *";
    release(".local/bin/tool", "tool\n");
    expect((await pullWith({})).calls).toEqual([ASK]);

    // A changed template makes its running copies old, and systemd refuses a question about the template itself.
    release(`${units}/two@.service`, "[Service]\nNice=5\n");
    fs.writeFileSync(refuse, "");
    fs.writeFileSync(stale, "two@a.service");
    const failed = await pullWith({});
    expect(failed.calls).toEqual([RELOAD]);
    expect(failed.step).toMatchObject({ outcome: "left" });
    expect(failed.err).toEqual([
      "systemd still uses the old user units: Failed to reload daemon · run `systemctl --user daemon-reload`, or let the next pull try again",
    ]);
    fs.rmSync(refuse);
    const next = await pullWith({});
    expect(next.calls).toEqual([ASK, RELOAD]);
    expect(next.step).toMatchObject({ outcome: "done" });
    // The reload that failed held up nothing else, and the pull ends as with a home file that it left.
    expect(failed.steps).toEqual(next.steps);
    expect([failed.exitCode, next.exitCode]).toEqual([1, 0]);

    // A release that is taken back takes the unit along that only it had.
    release(`${units}/four.service`, "[Service]\n");
    expect((await pullWith({})).calls).toEqual([RELOAD]);
    for (const root of [p.privateOrigin, p.private]) {
      gitIn(root, "reset", "-q", "--hard", "HEAD~1");
    }
    markReleased(p.private);
    const back = await pullWith({});
    expect(back.step?.detail).toContain("1 removed");
    expect(back.calls).toEqual([RELOAD]);

    release(`${units}/one.service`, "[Service]\nNice=1\n");
    const gone = await runPull(p, {
      apply: true,
      systemctl: [file("no-such-program")],
    });
    expect(gone.steps.find(({ step }) => step === "home-files")).toMatchObject({
      outcome: "left",
    });
  });

  test("a pull says when the agent bundle stayed as it was, and --full-audit asks for a full delivery", async () => {
    const p = pair();
    commitRelease(
      p.private,
      "scripts/deliver-agent.ts",
      'const unchanged = !process.argv.includes("--full-audit");\nconsole.log(JSON.stringify({ digest: "abcdef", unchanged }));\n',
    );
    const pullWith = async (fullAudit: boolean) => {
      const heard = listener();
      const ending = await runPull(p, { apply: true, fullAudit, heard });
      expect(ending.exitCode).toBe(0);
      // The check of the installed tools compares this digest with the last one.
      expect(ending.steps).toContainEqual({
        step: "agent-bundle",
        outcome: "done",
        detail: "abcdef",
      });
      return heard.out.filter((line) => line.startsWith("Agent bundle"));
    };

    expect(await pullWith(false)).toEqual(["Agent bundle unchanged: abcdef"]);
    expect(await pullWith(true)).toEqual(["Agent bundle delivered: abcdef"]);
  });

  test("pull --apply delivers the agent bundle before Windows hook verification checks it", async () => {
    const p = pair();
    commitRelease(
      p.private,
      "config/agent-env/windows-hooks.json",
      JSON.stringify({
        files: {},
        registrations: {},
        requiresAgentBundle: true,
      }),
    );
    commitRelease(
      p.private,
      "scripts/deliver-agent.ts",
      [
        'import * as fs from "node:fs";',
        'import * as os from "node:os";',
        'import * as path from "node:path";',
        'const lib = path.join(os.homedir(), ".local", "lib", "agent");',
        'const runtime = path.join(lib, "runtime", "bun.exe");',
        "fs.mkdirSync(path.dirname(runtime), { recursive: true });",
        'fs.mkdirSync(path.join(lib, "current"), { recursive: true });',
        // A hard link would change the running Bun's ctime, which tests that run beside this one compare.
        "fs.copyFileSync(process.execPath, runtime);",
        'fs.writeFileSync(path.join(lib, "runtime", "bunfig.toml"), "# empty\\n");',
        'fs.writeFileSync(path.join(lib, "current", "agent.js"), "console.log(JSON.stringify({ok:true,securityGuardChecked:true}));\\n");',
        'console.log(JSON.stringify({ digest: "1234567890abcdef" }));',
        "",
      ].join("\n"),
    );
    const ending = await runPull(p, { apply: true, platform: "win32" });
    expect(ending.exitCode).toBe(0);
    expect(ending.steps).toContainEqual({
      step: "agent-bundle",
      outcome: "done",
      detail: "1234567890abcdef",
    });
    expect(ending.steps).toContainEqual({
      step: "home-files",
      outcome: "done",
      detail: "0 written, 0 left",
    });
  });

  test("a pull on macOS delivers home files, and a check-only pull there only reports them", async () => {
    const p = pair();
    commitRelease(
      p.private,
      "config/agent-env/home/.local/bin/tool",
      "tool 1\n",
    );
    const delivered = path.join(p.home, ".local/bin/tool");

    const check = await runPull(p, { apply: false, platform: "darwin" });
    expect(check.steps).toContainEqual({
      step: "home-files",
      outcome: "changes",
      detail: "1 written, 0 left",
    });
    expect(fs.existsSync(delivered)).toBe(false);

    const applied = await runPull(p, { apply: true, platform: "darwin" });
    expect(applied.steps).toContainEqual({
      step: "home-files",
      outcome: "changes",
      detail: "1 written, 0 left",
    });
    expect(fs.readFileSync(delivered, "utf8")).toBe("tool 1\n");
    fs.writeFileSync(delivered, "local edit\n");
    const afterEdit = await runPull(p, {
      runId: runIdOf("backed-up-home-file"),
      apply: true,
      platform: "darwin",
    });
    expect(afterEdit.exitCode).toBe(0);
    expect(fs.readFileSync(delivered, "utf8")).toBe("tool 1\n");
    const receipt = readPullRun(p, "backed-up-home-file");
    if (receipt.status === "running") {
      throw new Error("expected finished receipt");
    }
    const notices = receipt.attention.filter(
      (entry) => entry.step === "home-files",
    );
    expect(notices).toHaveLength(1);
    const prefix = "Home file edited by hand, backed up: ~/.local/bin/tool to ";
    expect(notices[0]?.detail).toStartWith(prefix);
    const backup = notices[0]?.detail.slice(prefix.length) ?? "";
    expect(fs.readFileSync(backup, "utf8")).toBe("local edit\n");
  });

  test("a pull leaves the home files that the profile skips as they are, and still delivers the others", async () => {
    const p = pair();
    const files = "config/agent-env/home";
    commitRelease(p.private, `${files}/.cargo/bin/cargo`, "stand-in\n");
    commitRelease(p.private, `${files}/.local/bin/cargo`, "stand-in\n");
    for (const [id, skip] of [
      ["cloud", '[".cargo/bin/cargo"]'],
      ["plain", "[]"],
    ]) {
      commitRelease(
        p.private,
        `setup/profiles/${id ?? ""}.toml`,
        `platform = "linux"\nskip_home_files = ${skip ?? ""}\n`,
      );
    }
    const real = path.join(p.home, ".cargo/bin/cargo");
    fs.mkdirSync(path.dirname(real), { recursive: true });
    fs.writeFileSync(real, "the real one\n");

    const cloud = await runPull(p, {
      apply: true,
      platform: "linux",
      profile: "cloud",
    });
    expect(cloud.exitCode).toBe(0);
    expect(fs.readFileSync(real, "utf8")).toBe("the real one\n");
    expect(fs.readFileSync(path.join(p.home, ".local/bin/cargo"), "utf8")).toBe(
      "stand-in\n",
    );

    const plain = await runPull(p, {
      apply: true,
      platform: "linux",
      profile: "plain",
    });
    expect(plain.exitCode).toBe(1);
  });

  test("a release that is taken back leaves the home files that the profile skips", async () => {
    const p = pair();
    const files = "config/agent-env/home";
    commitRelease(
      p.private,
      "setup/profiles/cloud.toml",
      'platform = "linux"\nskip_home_files = [".local/bin/own"]\n',
    );
    const before = gitIn(p.private, "rev-parse", "HEAD");
    commitRelease(p.private, `${files}/.local/bin/other`, "tool\n");
    commitRelease(p.private, `${files}/.local/bin/own`, "tool\n");
    const bin = path.join(p.home, ".local/bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "own"), "tool\n");
    const options = {
      apply: true,
      platform: "linux",
      profile: "cloud",
    } as const;
    await runPull(p, options);
    expect(fs.readdirSync(bin).sort()).toEqual(["other", "own"]);

    for (const root of [p.privateOrigin, p.private]) {
      gitIn(root, "reset", "-q", "--hard", before);
    }
    markReleased(p.private);
    await runPull(p, options);
    expect(fs.readdirSync(bin)).toEqual(["own"]);
  });

  test("a failing scripts/deliver-agent.ts leaves the pair unrecorded, reports attention, and still delivers home files", async () => {
    const p = pair();
    commitRelease(
      p.private,
      "config/agent-env/home/.local/bin/tool",
      "tool 1\n",
    );
    commitRelease(
      p.private,
      "scripts/deliver-agent.ts",
      [
        'console.error("deliver:agent failed (build): boom");',
        "process.exit(1);",
        "",
      ].join("\n"),
    );
    const heard = listener();
    const ending = await runPull(p, {
      apply: true,
      runId: runIdOf("agent-bundle-failed"),
      heard,
    });
    expect(ending.exitCode).toBe(1);
    expect(ending.status).toBe("changes-remain");
    expect(ending.steps).toContainEqual({
      step: "agent-bundle",
      outcome: "failed",
      detail: "deliver:agent failed (build): boom",
    });
    expect(ending.steps).toContainEqual({
      step: "home-files",
      outcome: "changes",
      detail: "1 written, 0 left",
    });
    expect(ending.steps).toContainEqual({
      step: "tools-after-sync",
      outcome: "done",
    });
    expect(heard.err).toContain(
      "Agent bundle not delivered: deliver:agent failed (build): boom",
    );
    expect(heard.err.join("\n")).toContain(
      "the pair is not recorded as applied",
    );
    expect(fs.existsSync(p.receipt)).toBe(false);
    expect(fs.readFileSync(path.join(p.home, ".local/bin/tool"), "utf8")).toBe(
      "tool 1\n",
    );
    const receipt = readPullRun(p, "agent-bundle-failed");
    expect(receipt).toMatchObject({
      status: "changes_remain",
      exitCode: 1,
      stage: "sync",
      configApplied: true,
      toolsInstalled: true,
    });
    if (receipt.status === "running") {
      throw new Error("expected finished receipt");
    }
    expect(receipt.summary).toContain("deliver:agent failed (build): boom");
    expect(receipt.attention[0]).toEqual({
      step: "agent-bundle",
      kind: "failed",
      detail: "deliver:agent failed (build): boom",
    });
  });

  test("pull --apply runs scripts/reconcile-hooks.ts on POSIX after deliver-agent and home-files, and skips on --check, win32, or blocked sync", async () => {
    const p = pair();
    const orderFile = path.join(p.root, "order.log");
    commitRelease(
      p.private,
      "config/agent-env/home/.local/bin/tool",
      "tool 1\n",
    );
    commitRelease(
      p.private,
      "scripts/deliver-agent.ts",
      [
        'import * as fs from "node:fs";',
        `fs.appendFileSync(${JSON.stringify(orderFile)}, "deliver-agent\\n", "utf8");`,
        'console.log(JSON.stringify({ digest: "abcdef0123456789" }));',
        "",
      ].join("\n"),
    );
    commitRelease(
      p.private,
      "scripts/reconcile-hooks.ts",
      [
        'import * as fs from "node:fs";',
        'import * as os from "node:os";',
        'import * as path from "node:path";',
        `fs.appendFileSync(${JSON.stringify(orderFile)}, "reconcile-hooks\\n", "utf8");`,
        'const marker = path.join(os.homedir(), ".claude", "hooks-reconciled.txt");',
        "fs.mkdirSync(path.dirname(marker), { recursive: true });",
        'fs.writeFileSync(marker, "ok\\n", "utf8");',
        'console.log("reconciled 2 hosts");',
        "",
      ].join("\n"),
    );
    const marker = path.join(p.home, ".claude", "hooks-reconciled.txt");

    const checkEnding = await runPull(p, { apply: false, platform: "linux" });
    expect(checkEnding.steps.map(({ step }) => step)).not.toContain(
      "hooks-reconcile",
    );
    expect(fs.existsSync(marker)).toBe(false);

    const winEnding = await runPull(p, { apply: true, platform: "win32" });
    expect(winEnding.steps.map(({ step }) => step)).not.toContain(
      "hooks-reconcile",
    );
    expect(fs.existsSync(marker)).toBe(false);

    const blockedEnding = await runPull(p, {
      apply: true,
      platform: "linux",
      sync: fakeSync(2).layer,
    });
    expect(blockedEnding.exitCode).toBe(2);
    expect(blockedEnding.steps.map(({ step }) => step)).not.toContain(
      "hooks-reconcile",
    );
    expect(fs.existsSync(marker)).toBe(false);

    fs.rmSync(orderFile, { force: true });
    const heard = listener();
    const applyEnding = await runPull(p, {
      apply: true,
      platform: "linux",
      heard,
    });
    expect(applyEnding.exitCode).toBe(0);
    expect(applyEnding.status).toBe("in-step");
    expect(fs.readFileSync(marker, "utf8")).toBe("ok\n");
    expect(fs.readFileSync(orderFile, "utf8").trim().split("\n")).toEqual([
      "deliver-agent",
      "reconcile-hooks",
    ]);
    expect(heard.out).toContain("Hooks reconciled: reconciled 2 hosts");
    const homeIndex = applyEnding.steps.findIndex(
      ({ step }) => step === "home-files",
    );
    const hooksIndex = applyEnding.steps.findIndex(
      ({ step }) => step === "hooks-reconcile",
    );
    expect(hooksIndex).toBeGreaterThan(homeIndex);
    expect(applyEnding.steps[hooksIndex]).toEqual({
      step: "hooks-reconcile",
      outcome: "done",
      detail: "reconciled 2 hosts",
    });
    expect(fs.existsSync(p.receipt)).toBe(true);

    // Also runs on macOS ("darwin").
    fs.rmSync(marker, { force: true });
    const darwinEnding = await runPull(p, {
      apply: true,
      platform: "darwin",
    });
    expect(darwinEnding.exitCode).toBe(0);
    expect(darwinEnding.steps.map(({ step }) => step)).toContain(
      "hooks-reconcile",
    );
    expect(fs.existsSync(marker)).toBe(true);

    // Skips hooks-reconcile when deliver-agent.ts fails (avoids cascade failure).
    fs.rmSync(marker, { force: true });
    commitRelease(
      p.private,
      "scripts/deliver-agent.ts",
      ['console.error("agent boom");', "process.exit(1);", ""].join("\n"),
    );
    const agentFailEnding = await runPull(p, {
      apply: true,
      platform: "linux",
    });
    expect(agentFailEnding.exitCode).toBe(1);
    expect(agentFailEnding.steps.map(({ step }) => step)).not.toContain(
      "hooks-reconcile",
    );
    expect(fs.existsSync(marker)).toBe(false);
  });

  test("a failing or timing-out scripts/reconcile-hooks.ts records failed and withholds last-applied.json", async () => {
    const p = pair();
    commitRelease(
      p.private,
      "scripts/reconcile-hooks.ts",
      ['console.error("reconcile-hooks boom");', "process.exit(1);", ""].join(
        "\n",
      ),
    );
    const heardFail = listener();
    const failEnding = await runPull(p, {
      apply: true,
      platform: "linux",
      heard: heardFail,
    });
    expect(failEnding.exitCode).toBe(1);
    expect(failEnding.steps).toContainEqual({
      step: "hooks-reconcile",
      outcome: "failed",
      detail: "reconcile-hooks boom",
    });
    expect(heardFail.err).toContain(
      "Hooks not reconciled: reconcile-hooks boom",
    );
    expect(heardFail.err.join("\n")).toContain(
      "hook reconciliation failed; the pair is not recorded as applied",
    );
    expect(fs.existsSync(p.receipt)).toBe(false);

    commitRelease(
      p.private,
      "scripts/reconcile-hooks.ts",
      ["await Bun.sleep(3_600_000);", ""].join("\n"),
    );
    const heardTimeout = listener();
    const timeoutEnding = await runPull(p, {
      apply: true,
      platform: "linux",
      hooksReconcileTimeoutSeconds: 1,
      heard: heardTimeout,
    });
    expect(timeoutEnding.exitCode).toBe(1);
    expect(timeoutEnding.steps).toContainEqual({
      step: "hooks-reconcile",
      outcome: "failed",
      detail: "timed out after 1 seconds",
    });
    expect(heardTimeout.err).toContain(
      "Hooks not reconciled: timed out after 1 seconds",
    );
    expect(fs.existsSync(p.receipt)).toBe(false);
  });

  const EXPIRED =
    "Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.";
  // What Codex's error is on the engine that the private checkout pinned on 2026-12-23.
  const pinnedEngine = (messages: ReadonlyArray<string>, warnings = "") =>
    `hooks/list reported diagnostics: ${JSON.stringify({
      errors: messages.map((message) => ({ path: "/h", message })),
      warnings: warnings === "" ? [] : [warnings],
    })}`;
  /** How the private checkout's script ends, with every home that is not in order. */
  const scriptEnd = (
    ...failed: ReadonlyArray<readonly [target: string, error: string]>
  ) =>
    JSON.stringify({
      ok: false,
      apply: true,
      failed: failed.map(([target, error]) => ({
        app: "codex",
        target,
        error,
      })),
    });

  test("a pull goes on when Codex can't load its workspace's policy, and a later one approves the hooks", async () => {
    const p = pair();
    const hook = (trustStatus: string) => ({
      key: "user:PreToolUse:0",
      source: "user",
      sourcePath: path.join(p.home, ".codex", "hooks.json"),
      command: "guard",
      enabled: true,
      trustStatus,
      currentHash: "hash-1",
    });
    const listed = (hooks: ReadonlyArray<unknown>, errors: unknown) => ({
      data: [{ cwd: p.home, hooks, warnings: [], errors }],
    });
    const { cli, asked } = writeStandInCodex(path.join(p.root, "codex"), {
      "hooks/list": [listed([], [{ path: p.home, message: EXPIRED }])],
    });
    // The step as the private checkout's script takes it, on this engine.
    commitRelease(
      p.private,
      "scripts/reconcile-hooks.ts",
      `import { Effect, Result } from ${JSON.stringify(import.meta.resolve("effect"))};
import { reconcileCodexHookTrust } from ${JSON.stringify(pathToFileURL(path.resolve(import.meta.dir, "../src/index.ts")).href)};
const codexHome = ${JSON.stringify(path.join(p.home, ".codex"))};
const trust = await Effect.runPromise(Effect.result(reconcileCodexHookTrust({
  codexHome, cwd: ${JSON.stringify(p.home)}, managedCommands: ["guard"], apply: true, codexCli: ${JSON.stringify(cli)},
})));
if (Result.isFailure(trust)) {
  console.log(JSON.stringify({ ok: false, failed: [{ app: "codex", target: codexHome, error: trust.failure.message }] }));
  process.exit(1);
}
console.log("approved " + trust.success.approvedKeys.join());
`,
    );
    const heard = listener();
    const runId = runIdOf("policy-not-loaded");
    const ending = await runPull(p, { apply: true, heard, runId });

    const said = `${path.join(p.home, ".codex")}: Codex can't load its workspace's policy: `;
    const step = ending.steps.find((one) => one.step === "hooks-reconcile");
    expect(step?.outcome).toBe("skipped");
    expect(step?.detail).toStartWith(said);
    expect(heard.err.join("\n")).toContain(`Hooks not checked: ${said}`);
    expect(heard.err.join("\n")).toContain(EXPIRED);
    expect(asked().map(({ method }) => method)).toEqual(["hooks/list"]);
    expect(ending.exitCode).toBe(0);
    expect(readPullRun(p, runId)).toMatchObject({
      status: "done",
      attention: [{ step: "hooks-reconcile", kind: "skipped" }],
    });
    // The release counts as applied, and the next pull runs the step again all the same.
    expect(fs.existsSync(p.receipt)).toBe(true);

    const signedIn = writeStandInCodex(path.join(p.root, "codex"), {
      "hooks/list": [
        listed([hook("untrusted")], []),
        listed([hook("trusted")], []),
      ],
      "config/value/write": [{}],
    });
    const later = await runPull(p, { apply: true });
    expect(later.exitCode).toBe(0);
    expect(later.steps).toContainEqual({
      step: "hooks-reconcile",
      outcome: "done",
      detail: "approved user:PreToolUse:0",
    });
    expect(signedIn.asked()).toMatchObject([
      { method: "hooks/list" },
      {
        method: "config/value/write",
        params: { value: { "user:PreToolUse:0": { trusted_hash: "hash-1" } } },
      },
      { method: "hooks/list" },
    ]);
  });

  // Codex's words don't always say whether the sign-in, the network or the policy itself is at fault.
  test.each([
    EXPIRED,
    "Failed to load cloud config bundle (workspace-managed policies).",
    "timed out waiting for cloud config bundle after 20s",
    "invalid cloud config bundle: invalid TOML",
  ])(
    "a pull that can't load the policy names a logout only for a sign-in that has ended: %s",
    async (message) => {
      const p = pair();
      commitRelease(
        p.private,
        "scripts/reconcile-hooks.ts",
        `console.log(${JSON.stringify(scriptEnd(["/h/a", pinnedEngine([message])]))});\nprocess.exit(1);\n`,
      );
      const heard = listener();
      const ending = await runPull(p, { apply: true, heard });
      expect(ending.exitCode).toBe(0);
      const line = heard.err.find((one) => one.includes("Hooks not checked"));
      // The advice stands after Codex's own words.
      const advice = line?.split(" · ").at(-1) ?? "";
      expect(advice).toStartWith("a later pull checks them again");
      const aboutTheSignIn = advice
        .split(". ")
        .filter((sentence) => /sign-in|logout/u.test(sentence));
      expect(aboutTheSignIn).toHaveLength(1);
      expect(aboutTheSignIn[0]).toMatch(
        /^If its sign-in there has ended, .*`codex logout`/u,
      );
    },
  );

  test.each([
    ["the policy alone", true, scriptEnd(["/h/a", pinnedEngine([EXPIRED])])],
    [
      "the policy in two homes",
      true,
      scriptEnd(
        ["/h/a", pinnedEngine([EXPIRED])],
        ["/h/b", pinnedEngine([EXPIRED])],
      ),
    ],
    [
      "the policy in one home and a hook that is off in another",
      false,
      scriptEnd(
        ["/h/a", "Codex has not approved every managed hook, or one is off"],
        ["/h/b", pinnedEngine([EXPIRED])],
      ),
    ],
    [
      "a fault in the hooks",
      false,
      scriptEnd(["/h/a", pinnedEngine(["invalid hooks.json"])]),
    ],
    [
      "both in one home",
      false,
      scriptEnd(["/h/a", pinnedEngine([EXPIRED, "invalid hooks.json"])]),
    ],
    [
      "the policy and a warning",
      false,
      scriptEnd(["/h/a", pinnedEngine([EXPIRED], "odd hook")]),
    ],
    ["no error at all", false, scriptEnd(["/h/a", pinnedEngine([])])],
    ["no home at all", false, scriptEnd()],
    [
      "a fault that repeats the policy's words",
      false,
      scriptEnd(["/h/a", pinnedEngine([`unknown hook event ${EXPIRED}`])]),
    ],
    [
      "the policy, from a script that lists no reasons",
      false,
      `reconcile:hooks codex failed (codex-trust): Codex hook trust check failed for /h/a: HookReconcileError: ${pinnedEngine([EXPIRED])}`,
    ],
  ])(
    "a pull whose hook script fails over %s goes on: %p",
    async (name, goesOn, printed) => {
      const p = pair();
      commitRelease(
        p.private,
        "scripts/reconcile-hooks.ts",
        `console.log(${JSON.stringify(printed)});\nprocess.exit(1);\n`,
      );
      const ending = await runPull(p, { apply: true });
      expect(ending.exitCode).toBe(goesOn ? 0 : 1);
      const said = `Codex can't load its workspace's policy: ${EXPIRED}`;
      const homes =
        name === "the policy in two homes" ? ["/h/a", "/h/b"] : ["/h/a"];
      expect(ending.steps).toContainEqual({
        step: "hooks-reconcile",
        outcome: goesOn ? "skipped" : "failed",
        detail: goesOn
          ? homes.map((home) => `${home}: ${said}`).join("; ")
          : printed,
      });
      expect(fs.existsSync(p.receipt)).toBe(goesOn);
    },
  );

  test("pull --apply runs scripts/refresh-client-record.ts on POSIX before sync and after tools-after-sync, and skips on --check or win32", async () => {
    const p = pair();
    const orderFile = path.join(p.root, "client-record-order.log");
    commitRelease(
      p.private,
      "scripts/refresh-client-record.ts",
      [
        'import * as fs from "node:fs";',
        'import * as os from "node:os";',
        'import * as path from "node:path";',
        `fs.appendFileSync(${JSON.stringify(orderFile)}, "refresh\\n", "utf8");`,
        'const marker = path.join(os.homedir(), ".local", "share", "cliproxyapi", "client-install-record.json");',
        "fs.mkdirSync(path.dirname(marker), { recursive: true });",
        "const existed = fs.existsSync(marker);",
        'fs.writeFileSync(marker, JSON.stringify({ version: 1, clients: {} }) + "\\n", "utf8");',
        "if (!existed) console.log(JSON.stringify({ changed: true }));",
        "",
      ].join("\n"),
    );
    const marker = path.join(
      p.home,
      ".local",
      "share",
      "cliproxyapi",
      "client-install-record.json",
    );

    const checkEnding = await runPull(p, { apply: false, platform: "linux" });
    expect(checkEnding.steps.map(({ step }) => step)).not.toContain(
      "client-record-before-sync",
    );
    expect(checkEnding.steps.map(({ step }) => step)).not.toContain(
      "client-record-after-tools",
    );
    expect(fs.existsSync(marker)).toBe(false);

    const winEnding = await runPull(p, { apply: true, platform: "win32" });
    expect(winEnding.steps.map(({ step }) => step)).not.toContain(
      "client-record-before-sync",
    );
    expect(winEnding.steps.map(({ step }) => step)).not.toContain(
      "client-record-after-tools",
    );
    expect(fs.existsSync(marker)).toBe(false);

    const blockedEnding = await runPull(p, {
      apply: true,
      platform: "linux",
      sync: fakeSync(2).layer,
    });
    expect(blockedEnding.exitCode).toBe(2);
    expect(blockedEnding.steps.map(({ step }) => step)).toContain(
      "client-record-before-sync",
    );
    expect(blockedEnding.steps.map(({ step }) => step)).not.toContain(
      "client-record-after-tools",
    );

    fs.rmSync(orderFile, { force: true });
    fs.rmSync(marker, { force: true });
    const heard = listener();
    const syncLayer = Layer.succeed(
      SyncStep,
      SyncStep.of({
        run: () =>
          Effect.sync(() => {
            fs.appendFileSync(orderFile, "sync\n", "utf8");
            return { status: 0 as const };
          }),
      }),
    );
    const applyEnding = await runPull(p, {
      apply: true,
      platform: "darwin",
      heard,
      sync: syncLayer,
      installTools: () =>
        Effect.sync(() => {
          fs.appendFileSync(orderFile, "tools\n", "utf8");
        }),
    });
    expect(applyEnding.exitCode).toBe(0);
    expect(applyEnding.status).toBe("in-step");
    expect(fs.readFileSync(orderFile, "utf8").trim().split("\n")).toEqual([
      "tools",
      "refresh",
      "sync",
      "tools",
      "refresh",
    ]);
    expect(heard.out).toContain(
      'Client install record refreshed: {"changed":true}',
    );
    expect(
      heard.out.filter((line) =>
        line.startsWith("Client install record refreshed:"),
      ).length,
    ).toBe(1);
    const beforeIdx = applyEnding.steps.findIndex(
      ({ step }) => step === "client-record-before-sync",
    );
    const syncIdx = applyEnding.steps.findIndex(({ step }) => step === "sync");
    const toolsAfterIdx = applyEnding.steps.findIndex(
      ({ step }) => step === "tools-after-sync",
    );
    const afterIdx = applyEnding.steps.findIndex(
      ({ step }) => step === "client-record-after-tools",
    );
    expect(beforeIdx).toBeGreaterThan(-1);
    expect(beforeIdx).toBeLessThan(syncIdx);
    expect(afterIdx).toBeGreaterThan(toolsAfterIdx);
    expect(fs.existsSync(p.receipt)).toBe(true);
  });

  test("client-record-before-sync failure still lets tools-after-sync recover, while client-record-after-tools failure or timeout withholds last-applied.json", async () => {
    const p = pair();
    const readyFile = path.join(p.root, "tool-ready");
    commitRelease(
      p.private,
      "scripts/refresh-client-record.ts",
      [
        'import * as fs from "node:fs";',
        `if (!fs.existsSync(${JSON.stringify(readyFile)})) { console.error("not installed yet"); process.exit(1); }`,
        'console.log("recovered");',
        "",
      ].join("\n"),
    );
    let installs = 0;
    const recovered = await runPull(p, {
      apply: true,
      platform: "linux",
      installTools: () =>
        Effect.sync(() => {
          installs += 1;
          if (installs === 2) {
            fs.writeFileSync(readyFile, "ok\n", "utf8");
          }
        }),
    });
    expect(recovered.exitCode).toBe(0);
    expect(recovered.steps).toContainEqual({
      step: "client-record-before-sync",
      outcome: "failed",
      detail: "not installed yet",
    });
    expect(recovered.steps).toContainEqual({
      step: "client-record-after-tools",
      outcome: "done",
      detail: "recovered",
    });
    expect(fs.existsSync(p.receipt)).toBe(true);

    const pFail = pair();
    commitRelease(
      pFail.private,
      "scripts/refresh-client-record.ts",
      ['console.error("missing codex");', "process.exit(1);", ""].join("\n"),
    );
    const heardFail = listener();
    const failEnding = await runPull(pFail, {
      apply: true,
      platform: "linux",
      heard: heardFail,
    });
    expect(failEnding.exitCode).toBe(1);
    expect(failEnding.steps).toContainEqual({
      step: "client-record-after-tools",
      outcome: "failed",
      detail: "missing codex",
    });
    expect(heardFail.err).toContain(
      "Client install record not refreshed: missing codex",
    );
    expect(heardFail.err.join("\n")).toContain(
      "client install record refresh failed; the pair is not recorded as applied",
    );
    expect(fs.existsSync(pFail.receipt)).toBe(false);

    commitRelease(
      pFail.private,
      "scripts/refresh-client-record.ts",
      ["await Bun.sleep(3_600_000);", ""].join("\n"),
    );
    const heardTimeout = listener();
    const timeoutEnding = await runPull(pFail, {
      apply: true,
      platform: "linux",
      clientRecordRefreshTimeoutSeconds: 1,
      heard: heardTimeout,
    });
    expect(timeoutEnding.exitCode).toBe(1);
    expect(timeoutEnding.steps).toContainEqual({
      step: "client-record-after-tools",
      outcome: "failed",
      detail: "timed out after 1 seconds",
    });
    expect(fs.existsSync(pFail.receipt)).toBe(false);
  });

  describe("the check of the installed tools", () => {
    const SCRIPT = "scripts/check-installed.ts";
    const checkFile = (p: Pair) => path.join(p.state, "last-tool-check.json");
    const readCheck = (p: Pair): unknown =>
      JSON.parse(fs.readFileSync(checkFile(p), "utf8"));
    const findings = (value: unknown) =>
      `console.log(${JSON.stringify(JSON.stringify(value))});\n`;
    const publishBeforeExit = (p: Pair) =>
      `await Bun.write(${JSON.stringify(path.join(p.state, "installed-check.json"))}, JSON.stringify({
        public: process.argv[3], private: process.argv[4], at: new Date().toISOString(), broken: [], unclear: [],
      }));\n`;
    const stepsOf = (ending: Ending) => ending.steps.map(({ step }) => step);

    test("the installed release decides which check runs even if the checkout moves during installation", async () => {
      for (const hasCheck of [true, false]) {
        const p = pair();
        const approved = hasCheck
          ? commit(
              p.privateOrigin,
              SCRIPT,
              findings({ summary: "tested", broken: ["tool failed"] }),
            )
          : p.privateInitial;
        p.setTested(p.privateOrigin, approved);
        const pending = commit(
          p.privateOrigin,
          SCRIPT,
          findings({ summary: "pending", broken: [] }),
        );
        const ending = await runPull(p, {
          update: true,
          apply: true,
          installTools: () =>
            Effect.sync(() => {
              gitIn(p.private, "pull", "-q", "--ff-only", "origin", "main");
            }),
        });
        expect(p.head(p.private)).toBe(pending);
        expect(JSON.parse(fs.readFileSync(p.receipt, "utf8"))).toMatchObject({
          private: approved,
        });
        const check = ending.steps.find(
          ({ step }) => step === "installed-tools",
        );
        if (hasCheck) {
          expect(check).toMatchObject({
            outcome: "failed",
            detail: "tested; tool failed",
          });
        } else {
          expect(check).toBeUndefined();
        }
        expect(ending.exitCode).toBe(hasCheck ? 1 : 0);
      }
    });

    test("it gets the release as the last step of an applying pull, once the receipt is written", async () => {
      for (const platform of ["linux", "darwin"] as const) {
        const p = pair();
        const seen = path.join(p.root, "seen.json");
        commitRelease(
          p.private,
          SCRIPT,
          [
            'import * as fs from "node:fs";',
            `fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), home: process.env.HOME, receipt: JSON.parse(fs.readFileSync(${JSON.stringify(p.receipt)}, "utf8")) }));`,
            findings({ summary: "2 of 2 work, in 0.1 s", broken: [] }),
          ].join("\n"),
        );
        const heard = listener();
        const ending = await runPull(p, { apply: true, platform, heard });
        const release = {
          public: gitIn(p.public, "rev-parse", "HEAD"),
          private: gitIn(p.private, "rev-parse", "HEAD"),
        };
        expect(ending).toMatchObject({ exitCode: 0, status: "in-step" });
        expect(ending.steps.at(-1)).toEqual({
          step: "installed-tools",
          outcome: "done",
          detail: "2 of 2 work, in 0.1 s",
        });
        expect(heard.out).toContain(
          "Installed tools checked: 2 of 2 work, in 0.1 s",
        );
        expect(JSON.parse(fs.readFileSync(seen, "utf8"))).toMatchObject({
          args: ["--release", release.public, release.private],
          home: p.home,
          receipt: release,
        });
      }
    });

    test("a repeat skips the check when release and tools are unchanged, and renews last-tool-check.json", async () => {
      const p = pair();
      const runs = path.join(p.root, "runs");
      commitRelease(
        p.private,
        SCRIPT,
        [
          'import * as fs from "node:fs";',
          `fs.appendFileSync(${JSON.stringify(runs)}, "run\\n");`,
          findings({ summary: "2 of 2 work, in 0.1 s", broken: [] }),
        ].join("\n"),
      );
      const installed = {
        public: p.head(p.public),
        private: p.head(p.private),
      };
      const healthy = { ...installed, broken: [], unclear: [] };
      const first = await runPull(p, { apply: true });
      expect(first.exitCode).toBe(0);
      expect(fs.readFileSync(runs, "utf8").trim().split("\n")).toHaveLength(1);
      const prior = readCheck(p);
      expect(prior).toEqual({ ...healthy, at: dig(prior, "at") });
      const receipt = fs.readFileSync(p.receipt);

      // Repeat with unchanged release and tools: script does not run again,
      // last-tool-check.json keeps its exact 5-key shape and advances `at`.
      await Bun.sleep(5);
      const heard = listener();
      const second = await runPull(p, { apply: true, heard });
      expect(second.exitCode).toBe(0);
      expect(fs.readFileSync(runs, "utf8").trim().split("\n")).toHaveLength(1);
      expect(second.steps.at(-1)).toMatchObject({
        step: "installed-tools",
        outcome: "skipped",
      });
      expect(
        heard.out.some((line) =>
          line.startsWith("Installed tools check skipped: "),
        ),
      ).toBe(true);
      const renewed = readCheck(p);
      expect(renewed).toEqual({ ...healthy, at: dig(renewed, "at") });
      expect(String(dig(renewed, "at")) > String(dig(prior, "at"))).toBe(true);
      expect(fs.readFileSync(p.receipt)).toEqual(receipt);
    });

    test("a repeat re-runs when nested mise install binaries, hidden files, shims, or symlink targets change in place", async () => {
      const p = pair();
      const runs = path.join(p.root, "runs");
      commitRelease(
        p.private,
        SCRIPT,
        [
          'import * as fs from "node:fs";',
          `fs.appendFileSync(${JSON.stringify(runs)}, "run\\n");`,
          findings({ summary: "ok", broken: [] }),
        ].join("\n"),
      );

      // Seed nested mise install binary, hidden files, shims, and symlinked binary before first pass.
      const miseInstalls = path.join(
        p.home,
        ".local",
        "share",
        "mise",
        "installs",
      );
      const nestedBinDir = path.join(miseInstalls, "tool", "1.0", "bin");
      const miseShims = path.join(p.home, ".local", "share", "mise", "shims");
      const localBin = path.join(p.home, ".local", "bin");
      const externalDir = path.join(p.root, "external");
      fs.mkdirSync(nestedBinDir, { recursive: true });
      fs.mkdirSync(miseShims, { recursive: true });
      fs.mkdirSync(localBin, { recursive: true });
      fs.mkdirSync(externalDir, { recursive: true });

      const nestedBin = path.join(nestedBinDir, "tool");
      const hiddenManifest = path.join(miseInstalls, ".mise-installs.toml");
      const nestedHidden = path.join(miseInstalls, "tool", "1.0", ".meta");
      const shimHidden = path.join(miseShims, ".shim-meta");
      const externalTarget = path.join(externalDir, "real-bin");
      const localLink = path.join(localBin, "linked-tool");
      fs.writeFileSync(nestedBin, "bin-v1", "utf8");
      fs.writeFileSync(hiddenManifest, "v1\n", "utf8");
      fs.writeFileSync(nestedHidden, "m1\n", "utf8");
      fs.writeFileSync(shimHidden, "s1\n", "utf8");
      fs.writeFileSync(externalTarget, "ext-v1", "utf8");
      if (process.platform !== "win32") {
        fs.symlinkSync(externalTarget, localLink);
      }

      const runCount = () =>
        fs.readFileSync(runs, "utf8").trim().split("\n").length;

      expect((await runPull(p, { apply: true })).exitCode).toBe(0);
      expect(runCount()).toBe(1);

      // Unchanged repeat skips.
      const skipped = await runPull(p, { apply: true });
      expect(skipped.exitCode).toBe(0);
      expect(runCount()).toBe(1);
      expect(skipped.steps.at(-1)).toMatchObject({
        step: "installed-tools",
        outcome: "skipped",
      });

      // 1. Same-size in-place edit of nested binary under mise/installs/tool/1.0/bin/tool without changing parent dirs.
      fs.writeFileSync(nestedBin, "bin-v2", "utf8");
      const afterNestedEdit = await runPull(p, { apply: true });
      expect(afterNestedEdit.exitCode).toBe(0);
      expect(runCount()).toBe(2);
      expect(afterNestedEdit.steps.at(-1)).toMatchObject({
        step: "installed-tools",
        outcome: "done",
      });

      // 2. Same-size in-place edit of top-level hidden file under mise/installs.
      fs.writeFileSync(hiddenManifest, "v2\n", "utf8");
      expect((await runPull(p, { apply: true })).exitCode).toBe(0);
      expect(runCount()).toBe(3);

      // 3. Same-size in-place edit of nested hidden file under mise/installs/tool/1.0/.meta.
      fs.writeFileSync(nestedHidden, "m2\n", "utf8");
      expect((await runPull(p, { apply: true })).exitCode).toBe(0);
      expect(runCount()).toBe(4);

      // 4. Same-size in-place edit of hidden entry under mise/shims.
      fs.writeFileSync(shimHidden, "s2\n", "utf8");
      expect((await runPull(p, { apply: true })).exitCode).toBe(0);
      expect(runCount()).toBe(5);

      // 5. Same-size in-place edit of symlink target referenced from ~/.local/bin.
      if (process.platform !== "win32") {
        fs.writeFileSync(externalTarget, "ext-v2", "utf8");
        expect((await runPull(p, { apply: true })).exitCode).toBe(0);
        expect(runCount()).toBe(6);
      }

      // 6. Nested file added under ~/.local/bin subdirectory.
      const nestedLocalDir = path.join(localBin, "sub");
      fs.mkdirSync(nestedLocalDir, { recursive: true });
      fs.writeFileSync(path.join(nestedLocalDir, "helper"), "h1", "utf8");
      const expectedAfterSub = process.platform !== "win32" ? 7 : 6;
      expect((await runPull(p, { apply: true })).exitCode).toBe(0);
      expect(runCount()).toBe(expectedAfterSub);

      // Another unchanged repeat skips again.
      const skippedAgain = await runPull(p, { apply: true });
      expect(skippedAgain.exitCode).toBe(0);
      expect(runCount()).toBe(expectedAfterSub);
      expect(skippedAgain.steps.at(-1)).toMatchObject({
        step: "installed-tools",
        outcome: "skipped",
      });
    });

    test("a repeat re-runs when a tool that updates itself between releases changes", async () => {
      const p = pair();
      const runs = path.join(p.root, "runs");
      commitRelease(
        p.private,
        SCRIPT,
        [
          'import * as fs from "node:fs";',
          `fs.appendFileSync(${JSON.stringify(runs)}, "run\\n");`,
          findings({ summary: "ok", broken: [] }),
        ].join("\n"),
      );
      const systemRoot = path.join(p.root, "system");
      const app = path.join(p.root, "Browser.app", "Contents");
      const write = (file: string, text: string) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text, "utf8");
      };
      const proxy = path.join(p.home, ".local/share/cliproxyapi");
      const ardia = path.join(systemRoot, "usr/lib/ardia/ardia-launch");
      const packages = path.join(systemRoot, "var/lib/pacman/local");
      write(ardia, "v1");
      write(path.join(packages, "git-1", "desc"), "git");
      write(path.join(proxy, "bin/1.0/cliproxyapi"), "v1");
      write(path.join(app, "MacOS/Browser"), "stub");
      write(path.join(app, "Info.plist"), "v1");
      write(
        path.join(p.home, ".agent-browser/config.json"),
        JSON.stringify({ executablePath: path.join(app, "MacOS/Browser") }),
      );

      const checkRan = async () => {
        const before = fs.existsSync(runs) ? fs.statSync(runs).size : 0;
        const ending = await runPull(p, { apply: true, systemRoot });
        expect(ending.exitCode).toBe(0);
        return fs.statSync(runs).size > before;
      };
      expect(await checkRan()).toBe(true);
      expect(await checkRan()).toBe(false);

      const updates: ReadonlyArray<readonly [string, () => void]> = [
        ["Ardia", () => write(ardia, "v2")],
        [
          "the account proxy",
          () => write(path.join(proxy, "bin/1.1/cliproxyapi"), "v2"),
        ],
        ["a system package", () => fs.mkdirSync(path.join(packages, "curl-2"))],
        ["the macOS browser", () => write(path.join(app, "Info.plist"), "v2")],
      ];
      for (const [tool, update] of updates) {
        update();
        expect([tool, await checkRan()]).toEqual([tool, true]);
        expect([tool, await checkRan()]).toEqual([tool, false]);
      }

      // The proxy's log is no tool.
      write(path.join(proxy, "logs/main.log"), "line");
      expect(await checkRan()).toBe(false);
    });

    test("a skip lasts at most a day after the last real check", async () => {
      const p = pair();
      const runs = path.join(p.root, "runs");
      commitRelease(
        p.private,
        SCRIPT,
        [
          'import * as fs from "node:fs";',
          `fs.appendFileSync(${JSON.stringify(runs)}, "run\\n");`,
          findings({ summary: "ok", broken: [] }),
        ].join("\n"),
      );
      const stateFile = path.join(p.state, "tool-check-state.json");
      const checkRanAt = async (checkedAt: string) => {
        const saved: unknown = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        fs.writeFileSync(
          stateFile,
          JSON.stringify(Object.assign({}, saved, { checkedAt })),
        );
        const before = fs.statSync(runs).size;
        expect((await runPull(p, { apply: true })).exitCode).toBe(0);
        return fs.statSync(runs).size > before;
      };
      const minutesAgo = (minutes: number) =>
        new Date(Date.now() - minutes * 60_000).toISOString();
      expect((await runPull(p, { apply: true })).exitCode).toBe(0);

      const almostADay = minutesAgo(24 * 60 - 5);
      expect(await checkRanAt(almostADay)).toBe(false);
      // A skip that renewed this date would put off the next real check for ever.
      expect(JSON.parse(fs.readFileSync(stateFile, "utf8"))).toMatchObject({
        checkedAt: almostADay,
      });
      expect(await checkRanAt(minutesAgo(24 * 60 + 1))).toBe(true);
      expect(await checkRanAt(minutesAgo(-60))).toBe(true);
      expect(await checkRanAt("no date")).toBe(true);
    });

    test("a repeat re-runs when a tool, sync, release, state file, or --full-audit changes, and clears prior pass before starting", async () => {
      const p = pair();
      const crash = path.join(p.root, "crash");
      const seen = path.join(p.root, "seen");
      const runs = path.join(p.root, "runs");
      commitRelease(
        p.private,
        SCRIPT,
        [
          'import * as fs from "node:fs";',
          `fs.appendFileSync(${JSON.stringify(runs)}, "run\\n");`,
          `if (fs.existsSync(${JSON.stringify(crash)})) {`,
          `  fs.copyFileSync(${JSON.stringify(checkFile(p))}, ${JSON.stringify(seen)});`,
          '  console.error("checker unavailable");',
          "  process.exit(1);",
          "}",
          findings({ summary: "ok", broken: [] }),
        ].join("\n"),
      );
      const installed = {
        public: p.head(p.public),
        private: p.head(p.private),
      };
      const healthy = { ...installed, broken: [], unclear: [] };
      expect((await runPull(p, { apply: true })).exitCode).toBe(0);
      const receipt = fs.readFileSync(p.receipt);

      // 1. A tool binary added/changed under ~/.local/bin triggers a re-run and clears prior pass before crashing.
      const binDir = path.join(p.home, ".local", "bin");
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(path.join(binDir, "demo-tool"), "#!/bin/sh\n", "utf8");
      fs.writeFileSync(crash, "");
      expect((await runPull(p, { apply: true })).exitCode).toBe(1);
      const incomplete = readCheck(p);
      const started = dig(incomplete, "at");
      expect(started).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u);
      expect(incomplete).toEqual({
        ...installed,
        at: started,
        status: "incomplete",
      });
      expect(JSON.parse(fs.readFileSync(seen, "utf8"))).toEqual(incomplete);
      expect(fs.readFileSync(p.receipt)).toEqual(receipt);

      // 2. Recovery passes and stores fresh state; next unchanged pull skips.
      fs.rmSync(crash);
      expect((await runPull(p, { apply: true })).exitCode).toBe(0);
      const recovered = readCheck(p);
      const finished = dig(recovered, "at");
      expect(finished).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u);
      expect(recovered).toEqual({ ...healthy, at: finished });
      const runCountAfterRecovery = fs
        .readFileSync(runs, "utf8")
        .trim()
        .split("\n").length;

      // 3. --full-audit forces the tool check to run even when unchanged.
      expect(
        (await runPull(p, { apply: true, fullAudit: true })).exitCode,
      ).toBe(0);
      expect(fs.readFileSync(runs, "utf8").trim().split("\n").length).toBe(
        runCountAfterRecovery + 1,
      );

      // 4. Damaged or older-schema tool-check-state.json forces a re-run.
      const stateFile = path.join(p.state, "tool-check-state.json");
      fs.writeFileSync(stateFile, "{corrupt", "utf8");
      expect((await runPull(p, { apply: true })).exitCode).toBe(0);
      expect(fs.readFileSync(runs, "utf8").trim().split("\n").length).toBe(
        runCountAfterRecovery + 2,
      );

      fs.writeFileSync(
        stateFile,
        JSON.stringify({
          schema: 0,
          ...installed,
          toolsDigest: "sha256:old",
          checkedAt: String(finished),
        }),
        "utf8",
      );
      expect((await runPull(p, { apply: true })).exitCode).toBe(0);
      expect(fs.readFileSync(runs, "utf8").trim().split("\n").length).toBe(
        runCountAfterRecovery + 3,
      );

      // 5. A sync that applied changes forces a re-run even on the same release.
      const appliedSync = {
        layer: Layer.succeed(
          SyncStep,
          SyncStep.of({
            run: () => Effect.succeed({ status: 0, applied: true }),
          }),
        ),
      };
      expect(
        (await runPull(p, { apply: true, sync: appliedSync.layer })).exitCode,
      ).toBe(0);
      expect(fs.readFileSync(runs, "utf8").trim().split("\n").length).toBe(
        runCountAfterRecovery + 4,
      );
    });

    test("an unclear tool result is never treated as a clean pass to skip on the next pull", async () => {
      const p = pair();
      const runs = path.join(p.root, "runs");
      const unclearFlag = path.join(p.root, "unclear");
      fs.writeFileSync(unclearFlag, "");
      commitRelease(
        p.private,
        SCRIPT,
        [
          'import * as fs from "node:fs";',
          `fs.appendFileSync(${JSON.stringify(runs)}, "run\\n");`,
          `const unclear = fs.existsSync(${JSON.stringify(unclearFlag)}) ? ["browser: too busy"] : [];`,
          `console.log(JSON.stringify({ summary: "1 of 2 work, in 0.1 s", broken: [], unclear }));`,
        ].join("\n"),
      );
      expect((await runPull(p, { apply: true })).exitCode).toBe(0);
      expect((await runPull(p, { apply: true })).exitCode).toBe(0);
      expect(fs.readFileSync(runs, "utf8").trim().split("\n")).toHaveLength(2);

      // Even when tool-check-state.json already exists from a prior pass, an unclear last-tool-check.json must re-run.
      fs.rmSync(unclearFlag);
      expect((await runPull(p, { apply: true })).exitCode).toBe(0);
      expect(fs.readFileSync(runs, "utf8").trim().split("\n")).toHaveLength(3);
      const currentCheck = readCheck(p);
      fs.writeFileSync(
        checkFile(p),
        `${JSON.stringify(
          {
            public: dig(currentCheck, "public"),
            private: dig(currentCheck, "private"),
            at: dig(currentCheck, "at"),
            broken: [],
            unclear: ["browser: too busy"],
          },
          null,
          2,
        )}\n`,
      );
      expect((await runPull(p, { apply: true })).exitCode).toBe(0);
      expect(fs.readFileSync(runs, "utf8").trim().split("\n")).toHaveLength(4);
    });

    test("a check whose result cannot be recorded stops the pull and names its file", async () => {
      const p = pair();
      commitRelease(p.private, SCRIPT, findings({ summary: "ok", broken: [] }));
      fs.mkdirSync(checkFile(p), { recursive: true });
      const runId = runIdOf("cannot-record-tools");
      const ending = await runPull(p, { runId, apply: true });
      expect(ending.exitCode).toBe(3);
      expect(ending.stop).toContain(checkFile(p));
      expect(readPullRun(p, runId)).toMatchObject({
        stage: "finalize",
        attention: [{ step: "installed-tools" }],
      });
    });

    test("it does not run in a preview, on Windows, or when the installation is incomplete", async () => {
      const p = pair();
      const ran = path.join(p.root, "ran");
      commitRelease(
        p.private,
        SCRIPT,
        `await Bun.write(${JSON.stringify(ran)}, "");\n`,
      );
      const endings = [
        await runPull(p, { apply: false }),
        await runPull(p, { apply: true, platform: "win32" }),
        await runPull(p, { apply: true, sync: fakeSync(1).layer }),
        await runPull(p, { apply: true, sync: fakeSync(2).layer }),
      ];
      commitRelease(
        p.private,
        "scripts/reconcile-hooks.ts",
        "process.exit(1);\n",
      );
      endings.push(await runPull(p, { apply: true }));
      for (const ending of endings) {
        expect(stepsOf(ending)).toContain("sync");
        expect(stepsOf(ending)).not.toContain("installed-tools");
      }
      expect(fs.existsSync(ran)).toBe(false);
      expect(fs.existsSync(checkFile(p))).toBe(false);
    });

    test("a broken tool fails the pull and is named in its report, and the release stays installed", async () => {
      const p = pair();
      const broken = [
        "browser: `agent-browser batch`: exit 127: not found",
        "codex: `codex exec`: no answer after 60 s",
      ];
      const unclear = ["viewer: too busy"];
      commitRelease(
        p.private,
        SCRIPT,
        findings({ summary: "1 of 4 work, in 9.0 s", broken, unclear }),
      );
      const heard = listener();
      const runId = runIdOf("broken-tool");
      const ending = await runPull(p, { runId, apply: true, heard });
      expect(ending).toMatchObject({
        exitCode: 1,
        status: "changes-remain",
        stop: null,
      });
      expect(fs.existsSync(p.receipt)).toBe(true);
      expect(
        heard.err.filter((line) => line.startsWith("Installed tool broken: ")),
      ).toEqual(broken.map((line) => `Installed tool broken: ${line}`));
      expect(readCheck(p)).toMatchObject({ broken, unclear });
      expect(readPullRun(p, runId)).toMatchObject({
        status: "changes_remain",
        exitCode: 1,
        configApplied: true,
        toolsInstalled: true,
        summary: broken.join("; "),
        attention: broken.map((detail) => ({
          step: "installed-tools",
          kind: "failed",
          detail,
        })),
      });
    });

    test("a check that crashes, prints no findings or takes too long blames no tool", async () => {
      const p = pair();
      const cases = [
        {
          script: 'console.error("no such module"); process.exit(1);\n',
          why: "no such module",
        },
        {
          script:
            publishBeforeExit(p) +
            'console.error("late crash"); process.exit(1);\n',
          why: "late crash",
        },
        { script: 'console.log("hello");\n', why: "exited 0 without findings" },
        {
          script: findings({ summary: "busy", broken: [], unclear: "viewer" }),
          why: "exited 0 without findings",
        },
        {
          script: "await Bun.sleep(3_600_000);\n",
          why: "timed out after 1 seconds",
        },
      ];
      for (const { script, why } of cases) {
        commitRelease(p.private, SCRIPT, script);
        const heard = listener();
        const ending = await runPull(p, {
          apply: true,
          heard,
          ...(why.startsWith("timed")
            ? { installedCheckTimeoutSeconds: 1 }
            : {}),
        });
        expect(ending.exitCode).toBe(1);
        expect(ending.steps.at(-1)).toEqual({
          step: "installed-tools",
          outcome: "failed",
          detail: why,
        });
        if (why === "late crash") {
          const early: unknown = JSON.parse(
            fs.readFileSync(path.join(p.state, "installed-check.json"), "utf8"),
          );
          expect(early).toMatchObject({
            public: p.head(p.public),
            private: p.head(p.private),
            broken: [],
            unclear: [],
          });
        }
        expect(heard.err).toContain(`Installed tools not checked: ${why}`);
        expect(heard.err.join("\n")).not.toContain("Installed tool broken");
        expect(fs.existsSync(p.receipt)).toBe(true);
        expect(readCheck(p)).toMatchObject({
          private: p.head(p.private),
          status: "incomplete",
        });
      }
    });

    test.skipIf(process.platform === "win32")(
      "a check that the pull stops, at its limit or with itself, can first close what it started",
      async () => {
        const p = pair();
        const started = path.join(p.root, "started");
        const closed = path.join(p.root, "closed");
        commitRelease(
          p.private,
          SCRIPT,
          [
            'import * as fs from "node:fs";',
            `process.on("SIGTERM", () => setTimeout(() => { fs.writeFileSync(${JSON.stringify(closed)}, ""); process.exit(143); }, 300));`,
            publishBeforeExit(p),
            `fs.writeFileSync(${JSON.stringify(started)}, "");`,
            "await Bun.sleep(3_600_000);",
          ].join("\n"),
        );
        // A check that starts slower than the limit gets a longer one.
        for (const limit of [2, 10, 30]) {
          const ending = await runPull(p, {
            apply: true,
            installedCheckTimeoutSeconds: limit,
          });
          expect(ending.steps.at(-1)?.detail).toBe(
            `timed out after ${String(limit)} seconds`,
          );
          if (fs.existsSync(started)) break;
        }
        expect(fs.existsSync(closed)).toBe(true);

        fs.rmSync(started);
        fs.rmSync(closed);
        const runId = runIdOf("stop-installed-check");
        const child = Bun.spawn(
          [
            bun,
            "-e",
            [
              `const { runPull } = await import(${JSON.stringify(path.join(import.meta.dir, "pull-fixtures.ts"))});`,
              `await runPull(${JSON.stringify(p)}, { apply: true, runId: ${JSON.stringify(runId)} });`,
            ].join("\n"),
          ],
          { stdout: "ignore", stderr: "ignore" },
        );
        try {
          const deadline = Date.now() + HANG_MS;
          while (!fs.existsSync(started) && Date.now() < deadline) {
            await Bun.sleep(20);
          }
          expect(fs.existsSync(started)).toBe(true);
          child.kill("SIGTERM");
          expect(await child.exited).not.toBe(0);
          expect(fs.existsSync(closed)).toBe(true);
          expect(readCheck(p)).toMatchObject({ status: "incomplete" });
          expect(readPullRun(p, runId)).toMatchObject({
            status: "stopped",
            stage: "finalize",
            attention: [{ step: "installed-tools" }],
          });
        } finally {
          child.kill("SIGKILL");
        }
      },
    );
  });

  test("failed home-files or mcp-servers withholds last-applied.json", async () => {
    const pHome = pair();
    fs.mkdirSync(pHome.state, { recursive: true });
    fs.writeFileSync(path.join(pHome.state, "home-files.json"), "{invalid");
    const heardHome = listener();
    const homeEnding = await runPull(pHome, {
      apply: true,
      platform: "linux",
      heard: heardHome,
    });
    expect(homeEnding.exitCode).toBe(1);
    expect(
      homeEnding.steps.find(({ step }) => step === "home-files")?.outcome,
    ).toBe("failed");
    expect(heardHome.err.join("\n")).toContain(
      "home file delivery failed; the pair is not recorded as applied",
    );
    expect(fs.existsSync(pHome.receipt)).toBe(false);

    const pMcp = pair();
    commitRelease(
      pMcp.private,
      "config/cua-driver/mcp.toml",
      'wrapper = "yes"\n',
    );
    const heardMcp = listener();
    const mcpEnding = await runPull(pMcp, {
      apply: true,
      platform: "linux",
      heard: heardMcp,
    });
    expect(mcpEnding.exitCode).toBe(1);
    expect(
      mcpEnding.steps.find(({ step }) => step === "mcp-servers")?.outcome,
    ).toBe("failed");
    expect(heardMcp.err.join("\n")).toContain(
      "MCP server configuration failed; the pair is not recorded as applied",
    );
    expect(fs.existsSync(pMcp.receipt)).toBe(false);
  });

  test("a pull on macOS points the cua-driver MCP server when configured", async () => {
    const p = pair();
    commitRelease(p.private, "config/cua-driver/mcp.toml", "wrapper = true\n");
    commitRelease(
      p.private,
      "config/agent-env/home/.local/bin/cua-driver-defaults",
      "#!/bin/sh\n",
    );
    fs.mkdirSync(p.home, { recursive: true });
    const claudeConfig = path.join(p.home, ".claude.json");
    fs.writeFileSync(
      claudeConfig,
      JSON.stringify(
        {
          mcpServers: {
            "cua-driver": {
              command: "/usr/local/bin/cua-driver",
              args: ["mcp"],
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    const ending = await runPull(p, { apply: true, platform: "darwin" });
    expect(ending.exitCode).toBe(0);
    expect(ending.steps).toContainEqual({
      step: "mcp-servers",
      outcome: "changes",
      detail: "1 changed, 0 left",
    });
    const updated: unknown = JSON.parse(fs.readFileSync(claudeConfig, "utf8"));
    expect(dig(updated, "mcpServers", "cua-driver", "command")).toBe(
      path.join(p.home, ".local", "bin", "cua-driver-defaults"),
    );
    expect(
      dig(updated, "mcpServers", "cua-driver", "env", "CUA_DRIVER_BIN"),
    ).toBe("/usr/local/bin/cua-driver");
    expect(fs.existsSync(p.receipt)).toBe(true);

    commitRelease(
      p.private,
      "config/cua-driver/mcp.toml",
      "wrapper = true\nserver = false\n",
    );
    const next = await runPull(p, { apply: true, platform: "darwin" });
    expect(next.exitCode).toBe(0);
    expect(next.steps).toContainEqual({
      step: "mcp-servers",
      outcome: "changes",
      detail: "1 changed, 0 left",
    });
    expect(JSON.parse(fs.readFileSync(claudeConfig, "utf8"))).toEqual({
      mcpServers: {},
    });
  });
});
