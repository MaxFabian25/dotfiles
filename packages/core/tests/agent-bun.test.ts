import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  makeTempDir as makePlatformTempDir,
  removeTempDir,
} from "@dotfiles/platform/testing";
import { Effect, Result, Schema } from "effect";
import {
  AGENT_BUN_SHIM_SCHEMA_VERSION,
  materializeNodePathShims,
  syncAgentBun,
} from "../src/index.ts";

const tempDirs: Array<string> = [];

function makeTempDir(prefix: string): string {
  const dir = makePlatformTempDir(prefix);
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    removeTempDir(dir);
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
  test("materializes root main and subpath shims for a pure-ESM exports-only package and resolves strictly inside NODE_PATH under --install=disable", async () => {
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

    // Bun < 1.5.0 could not resolve pure-ESM exports-only packages through NODE_PATH without shims.
    if (Bun.semver.order(Bun.version, "1.5.0") < 0) {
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
    }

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
    const patchedPkg = Schema.decodeSync(
      Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
      { onExcessProperty: "error" },
    )(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
    expect(patchedPkg["main"]).toBe("./dist/index.js");
    const testingShim = Schema.decodeSync(
      Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
      { onExcessProperty: "error" },
    )(fs.readFileSync(path.join(pkgDir, "testing", "package.json"), "utf8"));
    expect(testingShim["main"]).toBe("../dist/testing/index.js");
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
    const parsed = Schema.decodeSync(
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

    // 5. Non-normalized subpath keys (.. or empty segments) are rejected
    const pkgDotDot = path.join(nodeModulesDir, "bad-dotdot");
    fs.mkdirSync(path.join(pkgDotDot, "dist"), { recursive: true });
    fs.writeFileSync(path.join(pkgDotDot, "dist", "index.js"), "export {};\n");
    fs.writeFileSync(
      path.join(pkgDotDot, "package.json"),
      JSON.stringify({
        name: "bad-dotdot",
        exports: {
          ".": "./dist/index.js",
          "./a/../testing": "./dist/index.js",
        },
      }),
    );
    const badDotDotResult = await Effect.runPromise(
      Effect.result(materializeNodePathShims(nodeModulesDir, ["bad-dotdot"])),
    );
    expect(Result.isFailure(badDotDotResult)).toBe(true);

    const pkgEmptySeg = path.join(nodeModulesDir, "bad-empty-seg");
    fs.mkdirSync(path.join(pkgEmptySeg, "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(pkgEmptySeg, "dist", "index.js"),
      "export {};\n",
    );
    fs.writeFileSync(
      path.join(pkgEmptySeg, "package.json"),
      JSON.stringify({
        name: "bad-empty-seg",
        exports: {
          ".": "./dist/index.js",
          "./a//testing": "./dist/index.js",
        },
      }),
    );
    const badEmptySegResult = await Effect.runPromise(
      Effect.result(
        materializeNodePathShims(nodeModulesDir, ["bad-empty-seg"]),
      ),
    );
    expect(Result.isFailure(badEmptySegResult)).toBe(true);

    // 6. Legitimate entry literally named ..foo inside pkgRoot is allowed
    const pkgDoubleDotName = path.join(nodeModulesDir, "dotdot-name");
    fs.mkdirSync(path.join(pkgDoubleDotName, "..foo"), { recursive: true });
    fs.writeFileSync(
      path.join(pkgDoubleDotName, "..foo", "index.js"),
      "export const ok = 1;\n",
    );
    fs.writeFileSync(
      path.join(pkgDoubleDotName, "package.json"),
      JSON.stringify({
        name: "dotdot-name",
        type: "module",
        exports: { ".": "./..foo/index.js" },
      }),
    );
    const dotDotOk = await Effect.runPromise(
      materializeNodePathShims(nodeModulesDir, ["dotdot-name"]),
    );
    expect(dotDotOk.patchedRoots).toEqual(["dotdot-name"]);
  });

  test("rejects node_modules symlinks escaping node_modules and symlinked package.json, while allowing in-node_modules symlinks", async () => {
    const sandbox = makeTempDir("dotfiles-agent-bun-symlink-");
    const nodeModulesDir = path.join(sandbox, "env", "node_modules");
    fs.mkdirSync(nodeModulesDir, { recursive: true });

    // 1. Out-of-node_modules symlink: rejected and target package.json stays untouched
    const outsidePkg = path.join(sandbox, "outside-pkg");
    fs.mkdirSync(path.join(outsidePkg, "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(outsidePkg, "dist", "index.js"),
      "export const v = 1;\n",
    );
    const outsidePkgJsonPath = path.join(outsidePkg, "package.json");
    const originalOutsidePkgJson = `${JSON.stringify({ name: "ext-pkg", type: "module", exports: { ".": "./dist/index.js", "./sub": "./dist/index.js" } }, null, 2)}\n`;
    fs.writeFileSync(outsidePkgJsonPath, originalOutsidePkgJson, "utf8");
    fs.symlinkSync(
      outsidePkg,
      path.join(nodeModulesDir, "ext-pkg"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const escapeResult = await Effect.runPromise(
      Effect.result(materializeNodePathShims(nodeModulesDir, ["ext-pkg"])),
    );
    expect(Result.isFailure(escapeResult)).toBe(true);
    if (Result.isFailure(escapeResult)) {
      expect(escapeResult.failure.message).toContain("outside node_modules");
    }
    expect(fs.readFileSync(outsidePkgJsonPath, "utf8")).toBe(
      originalOutsidePkgJson,
    );
    expect(fs.existsSync(path.join(outsidePkg, "sub"))).toBe(false);

    // 2. Symlinked package.json inside package dir: rejected (file symlinks require elevated privileges on non-dev Windows)
    if (process.platform !== "win32") {
      const symPkgDir = path.join(nodeModulesDir, "sym-pkg-json");
      fs.mkdirSync(path.join(symPkgDir, "dist"), { recursive: true });
      fs.writeFileSync(
        path.join(symPkgDir, "dist", "index.js"),
        "export {};\n",
      );
      fs.symlinkSync(outsidePkgJsonPath, path.join(symPkgDir, "package.json"));
      const symPkgJsonResult = await Effect.runPromise(
        Effect.result(
          materializeNodePathShims(nodeModulesDir, ["sym-pkg-json"]),
        ),
      );
      expect(Result.isFailure(symPkgJsonResult)).toBe(true);
      if (Result.isFailure(symPkgJsonResult)) {
        expect(symPkgJsonResult.failure.message).toContain("non-symlink file");
      }
    }

    // 3. In-node_modules symlink (Bun isolated store .bun/<pkg>/node_modules/<pkg>): allowed
    const storePkgDir = path.join(
      nodeModulesDir,
      ".bun",
      "isolated-pkg@1.0.0",
      "node_modules",
      "isolated-pkg",
    );
    fs.mkdirSync(path.join(storePkgDir, "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(storePkgDir, "dist", "index.js"),
      "export const isolated = true;\n",
    );
    fs.writeFileSync(
      path.join(storePkgDir, "package.json"),
      JSON.stringify({
        name: "isolated-pkg",
        type: "module",
        exports: { ".": "./dist/index.js" },
      }),
    );
    fs.symlinkSync(
      storePkgDir,
      path.join(nodeModulesDir, "isolated-pkg"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const inStoreResult = await Effect.runPromise(
      materializeNodePathShims(nodeModulesDir, ["isolated-pkg"]),
    );
    expect(inStoreResult.patchedRoots).toEqual(["isolated-pkg"]);
  });

  test("resolves bun, node, and array fallback export conditions under --install=disable", async () => {
    const sandbox = makeTempDir("dotfiles-agent-bun-conditions-");
    const nodeModulesDir = path.join(sandbox, "env", "node_modules");
    const workDir = path.join(sandbox, "isolated-cwd");
    const fakeHome = path.join(sandbox, "home");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });

    const pkgDir = path.join(nodeModulesDir, "cond-pkg");
    fs.mkdirSync(path.join(pkgDir, "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "dist", "bun.js"),
      'export const src = "bun";\n',
    );
    fs.writeFileSync(
      path.join(pkgDir, "dist", "node.js"),
      'export const src = "node";\n',
    );
    fs.writeFileSync(
      path.join(pkgDir, "dist", "array.js"),
      'export const src = "array";\n',
    );
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({
        name: "cond-pkg",
        type: "module",
        exports: {
          ".": { bun: "./dist/bun.js", node: "./dist/node.js" },
          "./node-only": { node: { import: "./dist/node.js" } },
          "./arr": [
            { types: "./dist/arr.d.ts" },
            { import: "./dist/array.js" },
          ],
        },
      }),
    );

    const shims = await Effect.runPromise(
      materializeNodePathShims(nodeModulesDir, ["cond-pkg"]),
    );
    expect(shims.patchedRoots).toEqual(["cond-pkg"]);
    expect(shims.writtenSubpaths).toEqual([
      "cond-pkg/arr",
      "cond-pkg/node-only",
    ]);

    const probe = path.join(workDir, "probe.ts");
    fs.writeFileSync(
      probe,
      [
        'import { src as rootSrc } from "cond-pkg";',
        'import { src as nodeSrc } from "cond-pkg/node-only";',
        'import { src as arrSrc } from "cond-pkg/arr";',
        "console.log(JSON.stringify({ rootSrc, nodeSrc, arrSrc }));",
      ].join("\n"),
    );
    const run = runIsolatedScript(probe, workDir, nodeModulesDir, fakeHome);
    expect(run.exitCode).toBe(0);
    const out = Schema.decodeSync(
      Schema.fromJsonString(
        Schema.Struct({
          rootSrc: Schema.String,
          nodeSrc: Schema.String,
          arrSrc: Schema.String,
        }),
      ),
      { onExcessProperty: "error" },
    )(run.stdout.toString());
    expect(out).toEqual({ rootSrc: "bun", nodeSrc: "node", arrSrc: "array" });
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
    const stateJson = Schema.decodeSync(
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
      ...Schema.decodeSync(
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
    const repairedPkg = Schema.decodeSync(
      Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
      { onExcessProperty: "error" },
    )(fs.readFileSync(installedPkgJson, "utf8"));
    expect(repairedPkg["main"]).toBe("./dist/index.js");

    // 6. Missing subpath shim (leaf package.json deleted leaving empty dir, and parent shim deleted with nested child intact)
    const testingShimJson = path.join(
      targetDir,
      "node_modules",
      "fake-effect",
      "testing",
      "package.json",
    );
    fs.rmSync(testingShimJson);
    const checkMissingSubpath = await Effect.runPromise(
      syncAgentBun(home, { apply: false, install: fakeInstall }),
    );
    expect(checkMissingSubpath?.status).toBe("pending");
    expect(checkMissingSubpath?.reason).toContain(
      "missing subpath shim fake-effect/testing",
    );
    const repairedSubpath = await Effect.runPromise(
      syncAgentBun(home, { apply: true, install: fakeInstall }),
    );
    expect(repairedSubpath?.status).toBe("synced");
    expect(fs.existsSync(testingShimJson)).toBe(true);

    const uiShimJson = path.join(
      targetDir,
      "node_modules",
      "fake-effect",
      "ui",
      "package.json",
    );
    fs.rmSync(uiShimJson);
    const checkMissingParentShim = await Effect.runPromise(
      syncAgentBun(home, { apply: false, install: fakeInstall }),
    );
    expect(checkMissingParentShim?.status).toBe("pending");
    expect(checkMissingParentShim?.reason).toContain(
      "missing subpath shim fake-effect/ui",
    );
    // Repair without deleting node_modules (simulating bun install leaving shim dirs intact)
    const noopInstall = () => Effect.void;
    const repairedParentShim = await Effect.runPromise(
      syncAgentBun(home, { apply: true, install: noopInstall }),
    );
    expect(repairedParentShim?.status).toBe("synced");
    expect(fs.existsSync(uiShimJson)).toBe(true);
  });

  test("stays idempotent for no-exports and subpath-only packages, and invalidates .sync-state.json on mid-repair failure", async () => {
    const home = makeTempDir("dotfiles-agent-bun-edge-");
    const configDir = path.join(home, ".config", "agent-bun");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, "package.json"),
      JSON.stringify({
        name: "agent-bun",
        dependencies: {
          "@types/fake": "1.0.0",
          "subpath-only": "1.0.0",
        },
      }),
    );
    fs.writeFileSync(
      path.join(configDir, "bun.lock"),
      '{"lockfileVersion":1}\n',
    );

    let installCalls = 0;
    const installDeps = (targetDir: string) =>
      Effect.sync(() => {
        installCalls += 1;
        const typesDir = path.join(targetDir, "node_modules", "@types", "fake");
        fs.mkdirSync(typesDir, { recursive: true });
        fs.writeFileSync(
          path.join(typesDir, "package.json"),
          JSON.stringify({ name: "@types/fake", types: "index.d.ts" }),
        );

        const subpathPkg = path.join(targetDir, "node_modules", "subpath-only");
        fs.mkdirSync(path.join(subpathPkg, "dist"), { recursive: true });
        fs.writeFileSync(
          path.join(subpathPkg, "dist", "cli.js"),
          "export const cli = true;\n",
        );
        fs.writeFileSync(
          path.join(subpathPkg, "package.json"),
          JSON.stringify({
            name: "subpath-only",
            type: "module",
            exports: { "./cli": "./dist/cli.js" },
          }),
        );
      });

    const synced = await Effect.runPromise(
      syncAgentBun(home, { apply: true, install: installDeps }),
    );
    expect(synced?.status).toBe("synced");
    expect(installCalls).toBe(1);

    // Check and apply must both report up-to-date even though neither package has a root main.
    const checkAfter = await Effect.runPromise(
      syncAgentBun(home, { apply: false, install: installDeps }),
    );
    expect(checkAfter?.status).toBe("up-to-date");
    const applyAfter = await Effect.runPromise(
      syncAgentBun(home, { apply: true, install: installDeps }),
    );
    expect(applyAfter?.status).toBe("up-to-date");
    expect(installCalls).toBe(1);

    // Mid-repair failure invalidates .sync-state.json so the next run never falsely reports up-to-date.
    const targetDir = path.join(home, ".local", "share", "agent-bun");
    fs.rmSync(
      path.join(
        targetDir,
        "node_modules",
        "subpath-only",
        "cli",
        "package.json",
      ),
    );
    const brokenInstall = (dir: string) =>
      Effect.sync(() => {
        // Restore valid cli shim on disk? No: inject a traversal export so materializeNodePathShims fails mid-way.
        const subpathPkg = path.join(dir, "node_modules", "subpath-only");
        fs.writeFileSync(
          path.join(subpathPkg, "package.json"),
          JSON.stringify({
            name: "subpath-only",
            type: "module",
            exports: {
              "./cli": "./dist/cli.js",
              "./bad": "../../escape.js",
            },
          }),
        );
      });
    const failedRepair = await Effect.runPromise(
      Effect.result(
        syncAgentBun(home, { apply: true, install: brokenInstall }),
      ),
    );
    expect(Result.isFailure(failedRepair)).toBe(true);
    expect(fs.existsSync(path.join(targetDir, ".sync-state.json"))).toBe(false);

    const checkAfterFailure = await Effect.runPromise(
      syncAgentBun(home, { apply: false, install: installDeps }),
    );
    expect(checkAfterFailure?.status).toBe("pending");
  });

  test("propagates install subprocess failure output, spawn errors, and enforces timeout", async () => {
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

    const spawnFailed = await Effect.runPromise(
      Effect.result(
        syncAgentBun(home, {
          apply: true,
          installCommand: [path.join(home, "definitely-missing-binary")],
        }),
      ),
    );
    expect(Result.isFailure(spawnFailed)).toBe(true);
    if (Result.isFailure(spawnFailed)) {
      expect(spawnFailed.failure.message).toContain("did not start");
    }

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
