import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Result, Schema } from "effect";
import {
  AGENT_BUN_SHIM_SCHEMA_VERSION,
  materializeNodePathShims,
  syncAgentBun,
} from "../src/index.ts";

const tempDirs: Array<string> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeExportsOnlyPackage(
  nodeModulesDir: string,
  name = "fake-effect",
): string {
  const pkgDir = path.join(nodeModulesDir, ...name.split("/"));
  fs.mkdirSync(path.join(pkgDir, "dist", "testing"), { recursive: true });
  fs.mkdirSync(path.join(pkgDir, "dist", "ui", "testing"), { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, "dist", "index.js"),
    'export const rootValue = "from-root";\n',
    "utf8",
  );
  fs.writeFileSync(
    path.join(pkgDir, "dist", "testing", "index.js"),
    'export const testingValue = "from-testing";\n',
    "utf8",
  );
  fs.writeFileSync(
    path.join(pkgDir, "dist", "ui", "index.js"),
    'export const uiValue = "from-ui";\n',
    "utf8",
  );
  fs.writeFileSync(
    path.join(pkgDir, "dist", "ui", "testing", "index.js"),
    'export const uiTestingValue = "from-ui-testing";\n',
    "utf8",
  );
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    `${JSON.stringify(
      {
        name,
        version: "1.0.0",
        type: "module",
        exports: {
          "./package.json": "./package.json",
          ".": "./dist/index.js",
          "./testing": {
            import: "./dist/testing/index.js",
            default: "./dist/testing/index.js",
          },
          "./ui": "./dist/ui/index.js",
          "./ui/testing": {
            default: "./dist/ui/testing/index.js",
          },
          "./types-only": {
            types: "./dist/types.d.ts",
          },
          "./*": "./dist/*.js",
          "./internal/*": null,
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  return pkgDir;
}

function minimalNodePathEnv(
  nodeModulesDir: string,
  home: string,
): Record<string, string> {
  const env: Record<string, string> = {
    NODE_PATH: nodeModulesDir,
    HOME: home,
    USERPROFILE: home,
  };
  for (const key of [
    "PATH",
    "Path",
    "SYSTEMROOT",
    "SystemRoot",
    "COMSPEC",
    "ComSpec",
    "TMP",
    "TEMP",
  ]) {
    const val = process.env[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }
  return env;
}

function runIsolatedScript(
  scriptPath: string,
  cwd: string,
  nodeModulesDir: string,
  home: string,
) {
  return Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      `--config=${os.devNull}`,
      "--install=disable",
      scriptPath,
    ],
    {
      cwd,
      env: minimalNodePathEnv(nodeModulesDir, home),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}

describe("materializeNodePathShims", () => {
  test("pure-ESM exports-only package fails static import under --install=disable before shims and succeeds for root and subpaths after", async () => {
    const sandbox = makeTempDir("dotfiles-agent-bun-esm-");
    const nodeModulesDir = path.join(sandbox, "env", "node_modules");
    const workDir = path.join(sandbox, "isolated-cwd");
    const fakeHome = path.join(sandbox, "home");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });
    const pkgDir = writeExportsOnlyPackage(nodeModulesDir, "fake-effect");

    const rootScript = path.join(workDir, "check-root.ts");
    fs.writeFileSync(
      rootScript,
      [
        'import { rootValue } from "fake-effect";',
        'console.log(JSON.stringify({ rootValue, resolved: import.meta.resolve("fake-effect") }));',
        "",
      ].join("\n"),
      "utf8",
    );

    const subpathScript = path.join(workDir, "check-subpath.ts");
    fs.writeFileSync(
      subpathScript,
      [
        'import { rootValue } from "fake-effect";',
        'import { testingValue } from "fake-effect/testing";',
        'import { uiValue } from "fake-effect/ui";',
        'import { uiTestingValue } from "fake-effect/ui/testing";',
        "console.log(JSON.stringify({",
        "  rootValue,",
        "  testingValue,",
        "  uiValue,",
        "  uiTestingValue,",
        '  rootResolved: import.meta.resolve("fake-effect"),',
        '  testingResolved: import.meta.resolve("fake-effect/testing"),',
        "}));",
        "",
      ].join("\n"),
      "utf8",
    );

    // Negative control: before shims, both root and subpath imports MUST fail under --install=disable.
    const beforeRoot = runIsolatedScript(
      rootScript,
      workDir,
      nodeModulesDir,
      fakeHome,
    );
    expect(beforeRoot.exitCode).not.toBe(0);

    const beforeSubpath = runIsolatedScript(
      subpathScript,
      workDir,
      nodeModulesDir,
      fakeHome,
    );
    expect(beforeSubpath.exitCode).not.toBe(0);

    // Materialize shims.
    const shims = await Effect.runPromise(
      materializeNodePathShims(nodeModulesDir, ["fake-effect"]),
    );
    expect(shims.patchedRoots).toEqual(["fake-effect"]);
    expect(shims.writtenSubpaths).toEqual([
      "fake-effect/testing",
      "fake-effect/ui",
      "fake-effect/ui/testing",
    ]);
    expect(fs.existsSync(path.join(pkgDir, "types-only"))).toBe(false);
    expect(fs.existsSync(path.join(pkgDir, "*"))).toBe(false);

    // Positive check: after shims, root and nested static subpaths resolve strictly inside NODE_PATH.
    const afterSubpath = runIsolatedScript(
      subpathScript,
      workDir,
      nodeModulesDir,
      fakeHome,
    );
    expect(afterSubpath.exitCode).toBe(0);
    const parsed = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({
          rootValue: Schema.String,
          testingValue: Schema.String,
          uiValue: Schema.String,
          uiTestingValue: Schema.String,
          rootResolved: Schema.String,
          testingResolved: Schema.String,
        }),
      ),
      { onExcessProperty: "error" },
    )(afterSubpath.stdout.toString());
    expect(parsed.rootValue).toBe("from-root");
    expect(parsed.testingValue).toBe("from-testing");
    expect(parsed.uiValue).toBe("from-ui");
    expect(parsed.uiTestingValue).toBe("from-ui-testing");

    const realNodeModules = fs.realpathSync(nodeModulesDir);
    const resolvedRootPath = fs.realpathSync(
      Bun.fileURLToPath(parsed.rootResolved),
    );
    const resolvedTestingPath = fs.realpathSync(
      Bun.fileURLToPath(parsed.testingResolved),
    );
    expect(resolvedRootPath.startsWith(realNodeModules)).toBe(true);
    expect(resolvedTestingPath.startsWith(realNodeModules)).toBe(true);
  });

  test("never overwrites existing non-shim files or directories, but updates owned shims", async () => {
    const sandbox = makeTempDir("dotfiles-agent-bun-protect-");
    const nodeModulesDir = path.join(sandbox, "node_modules");
    const pkgDir = path.join(nodeModulesDir, "guarded-pkg");
    fs.mkdirSync(path.join(pkgDir, "dist"), { recursive: true });
    fs.mkdirSync(path.join(pkgDir, "realdir"), { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "dist", "index.js"),
      "export const x = 1;\n",
    );
    fs.writeFileSync(
      path.join(pkgDir, "dist", "real.js"),
      "export const r = 1;\n",
    );
    fs.writeFileSync(
      path.join(pkgDir, "realdir", "keep.txt"),
      "do-not-touch\n",
    );
    fs.writeFileSync(path.join(pkgDir, "realfile"), "plain-file\n");
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({
        name: "guarded-pkg",
        type: "module",
        exports: {
          ".": "./dist/index.js",
          "./realdir": "./dist/real.js",
          "./realfile": "./dist/real.js",
          "./safe": "./dist/real.js",
        },
      }),
    );

    const first = await Effect.runPromise(
      materializeNodePathShims(nodeModulesDir, ["guarded-pkg"]),
    );
    expect(first.skippedSubpaths).toEqual([
      "guarded-pkg/realdir",
      "guarded-pkg/realfile",
    ]);
    expect(first.writtenSubpaths).toEqual(["guarded-pkg/safe"]);
    expect(fs.existsSync(path.join(pkgDir, "realdir", "package.json"))).toBe(
      false,
    );
    expect(
      fs.readFileSync(path.join(pkgDir, "realdir", "keep.txt"), "utf8"),
    ).toBe("do-not-touch\n");
    expect(fs.readFileSync(path.join(pkgDir, "realfile"), "utf8")).toBe(
      "plain-file\n",
    );

    // Re-running updates the owned shim directory cleanly.
    const second = await Effect.runPromise(
      materializeNodePathShims(nodeModulesDir, ["guarded-pkg"]),
    );
    expect(second.writtenSubpaths).toEqual(["guarded-pkg/safe"]);
  });

  test("rejects path traversal in package names, export subpaths, and export targets", async () => {
    const sandbox = makeTempDir("dotfiles-agent-bun-traversal-");
    const nodeModulesDir = path.join(sandbox, "node_modules");
    fs.mkdirSync(nodeModulesDir, { recursive: true });

    // 1. Package name traversal
    const badPkgName = await Effect.runPromise(
      Effect.result(materializeNodePathShims(nodeModulesDir, ["../escape"])),
    );
    expect(Result.isFailure(badPkgName)).toBe(true);

    // 2. Root target traversal
    const pkgBadRoot = path.join(nodeModulesDir, "bad-root");
    fs.mkdirSync(pkgBadRoot, { recursive: true });
    fs.writeFileSync(
      path.join(pkgBadRoot, "package.json"),
      JSON.stringify({
        name: "bad-root",
        exports: { ".": "../outside.js" },
      }),
    );
    const badRootResult = await Effect.runPromise(
      Effect.result(materializeNodePathShims(nodeModulesDir, ["bad-root"])),
    );
    expect(Result.isFailure(badRootResult)).toBe(true);

    // 3. Subpath key traversal
    const pkgBadSubpath = path.join(nodeModulesDir, "bad-subpath");
    fs.mkdirSync(path.join(pkgBadSubpath, "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(pkgBadSubpath, "dist", "index.js"),
      "export {};\n",
    );
    fs.writeFileSync(
      path.join(pkgBadSubpath, "package.json"),
      JSON.stringify({
        name: "bad-subpath",
        exports: {
          ".": "./dist/index.js",
          "./../escape": "./dist/index.js",
        },
      }),
    );
    const badSubpathResult = await Effect.runPromise(
      Effect.result(materializeNodePathShims(nodeModulesDir, ["bad-subpath"])),
    );
    expect(Result.isFailure(badSubpathResult)).toBe(true);

    // 4. Subpath target traversal
    const pkgBadTarget = path.join(nodeModulesDir, "bad-target");
    fs.mkdirSync(path.join(pkgBadTarget, "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(pkgBadTarget, "dist", "index.js"),
      "export {};\n",
    );
    fs.writeFileSync(
      path.join(pkgBadTarget, "package.json"),
      JSON.stringify({
        name: "bad-target",
        exports: {
          ".": "./dist/index.js",
          "./ok": "./../../outside.js",
        },
      }),
    );
    const badTargetResult = await Effect.runPromise(
      Effect.result(materializeNodePathShims(nodeModulesDir, ["bad-target"])),
    );
    expect(Result.isFailure(badTargetResult)).toBe(true);
  });
});

describe("syncAgentBun", () => {
  test("skips cleanly when ~/.config/agent-bun package.json or bun.lock is absent", async () => {
    const home = makeTempDir("dotfiles-agent-bun-missing-");

    expect(
      await Effect.runPromise(syncAgentBun(home, { apply: true })),
    ).toBeNull();

    const configDir = path.join(home, ".config", "agent-bun");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, "package.json"),
      JSON.stringify({ name: "agent-bun", dependencies: {} }),
    );
    // bun.lock still absent
    expect(
      await Effect.runPromise(syncAgentBun(home, { apply: true })),
    ).toBeNull();
    expect(fs.existsSync(path.join(home, ".local", "share", "agent-bun"))).toBe(
      false,
    );
  });

  test("handles check mode, apply, idempotency, lock change re-sync, and missing-main repair", async () => {
    const home = makeTempDir("dotfiles-agent-bun-lifecycle-");
    const configDir = path.join(home, ".config", "agent-bun");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, "package.json"),
      `${JSON.stringify({ name: "agent-bun", dependencies: { "fake-effect": "1.0.0" } }, null, 2)}\n`,
    );
    fs.writeFileSync(
      path.join(configDir, "bun.lock"),
      '{"lockfileVersion":1,"rev":1}\n',
    );

    let installCount = 0;
    const fakeInstall = (targetDir: string) =>
      Effect.sync(() => {
        installCount += 1;
        writeExportsOnlyPackage(
          path.join(targetDir, "node_modules"),
          "fake-effect",
        );
      });

    // 1. Check mode reports pending without creating target dir or calling installer.
    const check = await Effect.runPromise(
      syncAgentBun(home, { apply: false, install: fakeInstall }),
    );
    expect(check?.status).toBe("pending");
    expect(installCount).toBe(0);
    expect(fs.existsSync(path.join(home, ".local", "share", "agent-bun"))).toBe(
      false,
    );

    // 2. First apply runs install, materializes shims, and writes .sync-state.json.
    const first = await Effect.runPromise(
      syncAgentBun(home, { apply: true, install: fakeInstall }),
    );
    expect(first).not.toBeNull();
    if (first === null) {
      throw new Error("expected first sync result");
    }
    expect(first.status).toBe("synced");
    expect(installCount).toBe(1);
    expect(first.shims?.patchedRoots).toEqual(["fake-effect"]);
    const targetDir = path.join(home, ".local", "share", "agent-bun");
    const stateJson = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({
          digest: Schema.String,
          schemaVersion: Schema.String,
        }),
      ),
      { onExcessProperty: "error" },
    )(fs.readFileSync(path.join(targetDir, ".sync-state.json"), "utf8"));
    expect(stateJson.digest).toBe(first.digest);
    expect(stateJson.schemaVersion).toBe(AGENT_BUN_SHIM_SCHEMA_VERSION);

    // 3. Idempotent second apply skips install completely.
    const second = await Effect.runPromise(
      syncAgentBun(home, { apply: true, install: fakeInstall }),
    );
    expect(second?.status).toBe("up-to-date");
    expect(installCount).toBe(1);

    // 4. Lockfile change triggers re-sync with new digest.
    fs.writeFileSync(
      path.join(configDir, "bun.lock"),
      '{"lockfileVersion":1,"rev":2}\n',
    );
    const afterLockChange = await Effect.runPromise(
      syncAgentBun(home, { apply: true, install: fakeInstall }),
    );
    expect(afterLockChange?.status).toBe("synced");
    expect(afterLockChange?.digest).not.toBe(first?.digest);
    expect(installCount).toBe(2);

    // 5. Missing-main repair: strip main from installed package.json while state matches.
    const installedPkgJson = path.join(
      targetDir,
      "node_modules",
      "fake-effect",
      "package.json",
    );
    const parsedInstalled = {
      ...Schema.decodeUnknownSync(
        Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
        { onExcessProperty: "error" },
      )(fs.readFileSync(installedPkgJson, "utf8")),
    };
    delete parsedInstalled["main"];
    fs.writeFileSync(
      installedPkgJson,
      JSON.stringify(parsedInstalled, null, 2),
    );

    const checkMissingMain = await Effect.runPromise(
      syncAgentBun(home, { apply: false, install: fakeInstall }),
    );
    expect(checkMissingMain?.status).toBe("pending");
    expect(checkMissingMain?.reason).toContain("missing string main");

    const repaired = await Effect.runPromise(
      syncAgentBun(home, { apply: true, install: fakeInstall }),
    );
    expect(repaired?.status).toBe("synced");
    expect(installCount).toBe(3);
    const repairedPkg = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
      { onExcessProperty: "error" },
    )(fs.readFileSync(installedPkgJson, "utf8"));
    expect(repairedPkg["main"]).toBe("./dist/index.js");
  });

  test("propagates install subprocess failure output and enforces timeout", async () => {
    const home = makeTempDir("dotfiles-agent-bun-errors-");
    const configDir = path.join(home, ".config", "agent-bun");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, "package.json"),
      JSON.stringify({ name: "agent-bun", dependencies: {} }),
    );
    fs.writeFileSync(
      path.join(configDir, "bun.lock"),
      '{"lockfileVersion":1}\n',
    );

    const failed = await Effect.runPromise(
      Effect.result(
        syncAgentBun(home, {
          apply: true,
          installCommand: [
            process.execPath,
            "-e",
            'console.error("frozen lockfile mismatch"); process.exit(1);',
          ],
        }),
      ),
    );
    expect(Result.isFailure(failed)).toBe(true);
    if (Result.isFailure(failed)) {
      expect(failed.failure.message).toContain("frozen lockfile mismatch");
    }

    const timedOut = await Effect.runPromise(
      Effect.result(
        syncAgentBun(home, {
          apply: true,
          timeoutMs: 200,
          installCommand: [process.execPath, "-e", "await Bun.sleep(5000);"],
        }),
      ),
    );
    expect(Result.isFailure(timedOut)).toBe(true);
    if (Result.isFailure(timedOut)) {
      expect(timedOut.failure.message).toContain("timed out after 200 ms");
    }
  });
});
