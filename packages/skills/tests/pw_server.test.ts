import { describe, expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  makeTempDir,
  removeTempDir,
  withTempDir,
} from "@dotfiles/platform/testing";
import { Effect } from "effect";
import {
  extractContainerImageVersion,
  launchContainerServer,
  main,
  matchPlaywrightContainerImage,
  NO_MATCH_ERROR,
  PwServerError,
  resolveBrowser,
  resolveProjectPlaywrightVersion,
  runWithContainerServer,
} from "../src/browser-and-computer-use/scripts/pw_server.ts";
import type {
  ContainerRuntime,
  ContainerStartRequest,
  PwHost,
} from "../src/browser-and-computer-use/scripts/pw_server.ts";
import { recordingStdio } from "../src/lib/cli.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

interface FakeRuntimeState {
  readonly started: Array<ContainerStartRequest>;
  readonly waited: Array<ContainerStartRequest>;
  readonly running: Set<string>;
  readonly stopped: Array<string>;
  readonly runtime: ContainerRuntime;
}

function makeFakeContainerRuntime(options?: {
  readonly available?: boolean | undefined;
  readonly images?: ReadonlyArray<string> | undefined;
  readonly waitUntilReady?:
    | ((request: ContainerStartRequest) => Effect.Effect<void, PwServerError>)
    | undefined;
}): FakeRuntimeState {
  const started: Array<ContainerStartRequest> = [];
  const waited: Array<ContainerStartRequest> = [];
  const running = new Set<string>();
  const stopped: Array<string> = [];
  const available = options?.available ?? true;
  const runtime: ContainerRuntime = {
    isAvailable: Effect.succeed(available),
    ...(options?.images !== undefined
      ? { listImages: Effect.succeed(options.images ?? []) }
      : {}),
    startContainer: (req) =>
      Effect.sync(() => {
        started.push(req);
        running.add(req.containerName);
      }),
    waitUntilReady: (req) =>
      Effect.gen(function* () {
        waited.push(req);
        if (options?.waitUntilReady !== undefined) {
          yield* options.waitUntilReady(req);
        }
      }),
    stopContainer: (containerName) =>
      Effect.sync(() => {
        stopped.push(containerName);
        running.delete(containerName);
      }),
  };
  return { started, waited, running, stopped, runtime };
}

function makeFakeHost(overrides?: {
  readonly chromePath?: string | null | undefined;
  readonly localBrowsers?: Readonly<Record<string, string>> | undefined;
  readonly containerRuntime?: ContainerRuntime | undefined;
  readonly ports?: ReadonlyArray<number> | undefined;
  readonly ids?: ReadonlyArray<string> | undefined;
  readonly runChildCommand?: PwHost["runChildCommand"] | undefined;
}): PwHost {
  let portIndex = 0;
  let idIndex = 0;
  const ports = overrides?.ports ?? [41001, 41002, 41003, 41004];
  const ids = overrides?.ids ?? ["run-alpha01", "run-beta002", "run-gamma03"];
  const fakeRuntime =
    overrides?.containerRuntime ?? makeFakeContainerRuntime().runtime;

  return {
    platform: "linux",
    env: {},
    findInstalledChrome: () => overrides?.chromePath ?? null,
    findLocalPlaywrightBrowser: (_dir, engine) =>
      overrides?.localBrowsers?.[engine] ?? null,
    allocateLoopbackPort: Effect.sync(() => {
      const port = ports[portIndex] ?? 42000 + portIndex;
      portIndex += 1;
      return port;
    }),
    randomId: () => {
      const id = ids[idIndex] ?? `run-${String(idIndex)}`;
      idIndex += 1;
      return id;
    },
    containerRuntime: fakeRuntime,
    runChildCommand: overrides?.runChildCommand ?? (() => Effect.succeed(0)),
  };
}

function writeProjectJson(
  dir: string,
  relPath: string,
  data: Record<string, unknown>,
): void {
  const full = path.join(dir, ...relPath.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

describe("pw_server (S07)", () => {
  test("resolves project Playwright version from installed node_modules first, then package.json", () => {
    withTempDir("pw-version-", (dir) => {
      writeProjectJson(dir, "package.json", {
        devDependencies: { "@playwright/test": "^1.50.1" },
      });
      expect(resolveProjectPlaywrightVersion(dir)).toBe("1.50.1");

      writeProjectJson(dir, "node_modules/playwright-core/package.json", {
        name: "playwright-core",
        version: "1.52.3",
      });
      expect(resolveProjectPlaywrightVersion(dir)).toBe("1.52.3");
    });
  });

  test("interchangeable Chromium smoke run selects installed Chrome; exact check stays pinned", async () => {
    const dir = makeTempDir("pw-chromium-");
    try {
      writeProjectJson(dir, "package.json", {
        devDependencies: { "@playwright/test": "1.52.0" },
      });
      const hostWithChromeOnly = makeFakeHost({
        chromePath: "/usr/bin/google-chrome",
        localBrowsers: {},
      });

      const smoke = await Effect.runPromise(
        resolveBrowser(
          { projectDir: dir, engine: "chromium", mode: "smoke" },
          hostWithChromeOnly,
        ),
      );
      expect(smoke).toEqual({
        kind: "installed-chrome",
        engine: "chromium",
        mode: "smoke",
        projectVersion: "1.52.0",
        executablePath: "/usr/bin/google-chrome",
        channel: "chrome",
      });

      // Exact mode must NOT substitute installed Chrome when the pinned Playwright build is absent.
      const exactMissing = await Effect.runPromise(
        resolveBrowser(
          { projectDir: dir, engine: "chromium", mode: "exact" },
          hostWithChromeOnly,
        ).pipe(Effect.flip),
      );
      expect(exactMissing.message).toBe(NO_MATCH_ERROR);

      // Exact mode selects the pinned Playwright build when present.
      const hostWithPinned = makeFakeHost({
        chromePath: "/usr/bin/google-chrome",
        localBrowsers: { chromium: "/cache/ms-playwright/chromium-1169" },
      });
      const exactPinned = await Effect.runPromise(
        resolveBrowser(
          { projectDir: dir, engine: "chromium", mode: "exact" },
          hostWithPinned,
        ),
      );
      expect(exactPinned).toEqual({
        kind: "local-playwright",
        engine: "chromium",
        mode: "exact",
        projectVersion: "1.52.0",
        browserPath: "/cache/ms-playwright/chromium-1169",
      });
    } finally {
      removeTempDir(dir);
    }
  });

  test("unavailable WebKit matches project Playwright version to a container and refuses version mismatch", async () => {
    const dir = makeTempDir("pw-webkit-");
    try {
      writeProjectJson(dir, "node_modules/playwright-core/package.json", {
        name: "playwright-core",
        version: "1.52.0",
      });

      const matchingRuntime = makeFakeContainerRuntime({
        available: true,
        images: [
          "mcr.microsoft.com/playwright:v1.51.0-noble",
          "mcr.microsoft.com/playwright:v1.52.0-noble",
        ],
      });
      const resolved = await Effect.runPromise(
        resolveBrowser(
          { projectDir: dir, engine: "webkit" },
          makeFakeHost({ containerRuntime: matchingRuntime.runtime }),
        ),
      );
      expect(resolved).toEqual({
        kind: "container",
        engine: "webkit",
        mode: "exact",
        projectVersion: "1.52.0",
        image: "mcr.microsoft.com/playwright:v1.52.0-noble",
      });

      // Explicit mismatched image tag must be refused with the exact error.
      const mismatchedExplicit = await Effect.runPromise(
        resolveBrowser(
          {
            projectDir: dir,
            engine: "webkit",
            containerImage: "mcr.microsoft.com/playwright:v1.49.0-noble",
          },
          makeFakeHost({ containerRuntime: matchingRuntime.runtime }),
        ).pipe(Effect.flip),
      );
      expect(mismatchedExplicit.message).toBe(NO_MATCH_ERROR);

      // Available images with only a different Playwright version must be refused.
      const mismatchedPool = makeFakeContainerRuntime({
        available: true,
        images: ["mcr.microsoft.com/playwright:v1.49.0-noble"],
      });
      const mismatchedFromPool = await Effect.runPromise(
        resolveBrowser(
          { projectDir: dir, engine: "webkit" },
          makeFakeHost({ containerRuntime: mismatchedPool.runtime }),
        ).pipe(Effect.flip),
      );
      expect(mismatchedFromPool.message).toBe(NO_MATCH_ERROR);

      // Unavailable Docker runtime with no local WebKit must also refuse with NO_MATCH_ERROR.
      const noDocker = makeFakeContainerRuntime({ available: false });
      const refusedNoDocker = await Effect.runPromise(
        resolveBrowser(
          { projectDir: dir, engine: "webkit" },
          makeFakeHost({ containerRuntime: noDocker.runtime }),
        ).pipe(Effect.flip),
      );
      expect(refusedNoDocker.message).toBe(NO_MATCH_ERROR);

      // Explicitly empty available image pool [] must return null / refuse with NO_MATCH_ERROR.
      expect(matchPlaywrightContainerImage("1.52.0", undefined, [])).toBeNull();
      const emptyPool = makeFakeContainerRuntime({
        available: true,
        images: [],
      });
      const refusedEmptyPool = await Effect.runPromise(
        resolveBrowser(
          { projectDir: dir, engine: "webkit" },
          makeFakeHost({ containerRuntime: emptyPool.runtime }),
        ).pipe(Effect.flip),
      );
      expect(refusedEmptyPool.message).toBe(NO_MATCH_ERROR);

      // Explicit --image override must bypass local WebKit on disk and validate the image tag.
      const hostWithLocalWebkit = makeFakeHost({
        localBrowsers: { webkit: "/cache/ms-playwright/webkit-2158" },
        containerRuntime: matchingRuntime.runtime,
      });
      const forcedContainer = await Effect.runPromise(
        resolveBrowser(
          {
            projectDir: dir,
            engine: "webkit",
            containerImage: "mcr.microsoft.com/playwright:v1.52.0-noble",
          },
          hostWithLocalWebkit,
        ),
      );
      expect(forcedContainer).toEqual({
        kind: "container",
        engine: "webkit",
        mode: "exact",
        projectVersion: "1.52.0",
        image: "mcr.microsoft.com/playwright:v1.52.0-noble",
      });

      const forcedMismatch = await Effect.runPromise(
        resolveBrowser(
          {
            projectDir: dir,
            engine: "webkit",
            containerImage: "mcr.microsoft.com/playwright:v1.49.0-noble",
          },
          hostWithLocalWebkit,
        ).pipe(Effect.flip),
      );
      expect(forcedMismatch.message).toBe(NO_MATCH_ERROR);
    } finally {
      removeTempDir(dir);
    }
  });

  test("two simultaneous fake launches allocate distinct private loopback ports and clean up only their own container", async () => {
    const dir = makeTempDir("pw-simultaneous-");
    try {
      writeProjectJson(dir, "package.json", {
        devDependencies: { "@playwright/test": "1.52.0" },
      });
      const fake = makeFakeContainerRuntime({ available: true });
      const host = makeFakeHost({
        containerRuntime: fake.runtime,
        ports: [45101, 45102],
        ids: ["launch-one", "launch-two"],
      });

      const [first, second] = await Effect.runPromise(
        Effect.all(
          [
            launchContainerServer({ projectDir: dir }, host),
            launchContainerServer({ projectDir: dir }, host),
          ],
          { concurrency: 2 },
        ),
      );

      expect(first.port).not.toBe(second.port);
      expect(first.wsEndpoint).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/$/u);
      expect(second.wsEndpoint).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/$/u);
      expect(first.containerName).not.toBe(second.containerName);
      expect(fake.running.has(first.containerName)).toBe(true);
      expect(fake.running.has(second.containerName)).toBe(true);
      expect(fake.started).toHaveLength(2);

      // Clean up ONLY the first launch's container; the second must remain running.
      await Effect.runPromise(first.cleanup);
      expect(fake.stopped).toEqual([first.containerName]);
      expect(fake.running.has(first.containerName)).toBe(false);
      expect(fake.running.has(second.containerName)).toBe(true);

      // Cleanup is idempotent.
      await Effect.runPromise(first.cleanup);
      expect(fake.stopped).toEqual([first.containerName]);

      // Cleaning up the second launch stops only the second container.
      await Effect.runPromise(second.cleanup);
      expect(fake.stopped).toEqual([first.containerName, second.containerName]);
      expect(fake.running.size).toBe(0);
    } finally {
      removeTempDir(dir);
    }
  });

  test("runWithContainerServer exports private wsEndpoint and cleans up only its container even when child exits non-zero", async () => {
    const dir = makeTempDir("pw-run-");
    try {
      writeProjectJson(dir, "package.json", {
        devDependencies: { playwright: "1.53.0" },
      });
      const fake = makeFakeContainerRuntime({ available: true });
      fake.running.add("pw-server-unrelated");
      let seenEndpoint: string | undefined;
      const host = makeFakeHost({
        containerRuntime: fake.runtime,
        ports: [46201],
        ids: ["run-fail"],
        runChildCommand: (_argv, env) =>
          Effect.sync(() => {
            seenEndpoint = env["PW_TEST_CONNECT_WS_ENDPOINT"];
            return 7;
          }),
      });

      const code = await Effect.runPromise(
        runWithContainerServer({ projectDir: dir }, ["bun", "test"], host),
      );
      expect(code).toBe(7);
      expect(seenEndpoint).toBe("ws://127.0.0.1:46201/");
      expect(fake.waited).toHaveLength(1);
      expect(fake.stopped).toEqual(["pw-server-run-fail"]);
      expect(fake.running.has("pw-server-unrelated")).toBe(true);
    } finally {
      removeTempDir(dir);
    }
  });

  test("readiness failure cleans up only that run's container and does not run the child command", async () => {
    const dir = makeTempDir("pw-ready-fail-");
    try {
      writeProjectJson(dir, "package.json", {
        devDependencies: { playwright: "1.53.0" },
      });
      const fake = makeFakeContainerRuntime({
        available: true,
        waitUntilReady: (req) =>
          Effect.fail(
            new PwServerError({
              message: `Playwright container ${req.containerName} exited before becoming ready on 127.0.0.1:${String(req.port)}`,
            }),
          ),
      });
      fake.running.add("pw-server-unrelated");
      let childInvoked = false;
      const host = makeFakeHost({
        containerRuntime: fake.runtime,
        ports: [46301],
        ids: ["ready-fail"],
        runChildCommand: () =>
          Effect.sync(() => {
            childInvoked = true;
            return 0;
          }),
      });

      const err = await Effect.runPromise(
        runWithContainerServer({ projectDir: dir }, ["bun", "test"], host).pipe(
          Effect.flip,
        ),
      );
      expect(err.message).toContain("pw-server-ready-fail");
      expect(err.message).toContain("before becoming ready");
      expect(childInvoked).toBe(false);
      expect(fake.started).toHaveLength(1);
      expect(fake.waited).toHaveLength(1);
      expect(fake.stopped).toEqual(["pw-server-ready-fail"]);
      expect(fake.running.has("pw-server-ready-fail")).toBe(false);
      expect(fake.running.has("pw-server-unrelated")).toBe(true);
    } finally {
      removeTempDir(dir);
    }
  });

  test("CLI main handles resolve, version mismatch error, and image helper parsing", async () => {
    expect(
      extractContainerImageVersion(
        "mcr.microsoft.com/playwright:v1.52.0-noble",
      ),
    ).toBe("1.52.0");
    expect(
      matchPlaywrightContainerImage(
        "1.52.0",
        "mcr.microsoft.com/playwright:v1.51.0-noble",
      ),
    ).toBeNull();

    const dir = makeTempDir("pw-cli-");
    try {
      writeProjectJson(dir, "package.json", {
        devDependencies: { "@playwright/test": "1.52.0" },
      });
      const stdio = recordingStdio();
      const host = makeFakeHost({
        chromePath: "/opt/google/chrome/chrome",
      });
      const exitCode = await Effect.runPromise(
        main(
          [
            "resolve",
            "--project",
            dir,
            "--engine",
            "chromium",
            "--mode",
            "smoke",
          ],
          host,
        ).pipe(Effect.provide(stdio.layer)),
      );
      expect(exitCode).toBe(0);
      expect(JSON.parse(stdio.text("out"))).toMatchObject({
        kind: "installed-chrome",
        projectVersion: "1.52.0",
      });

      const mismatchStdio = recordingStdio();
      const mismatchCode = await Effect.runPromise(
        main(
          [
            "resolve",
            "--project",
            dir,
            "--engine",
            "webkit",
            "--image",
            "mcr.microsoft.com/playwright:v1.48.0-noble",
          ],
          host,
        ).pipe(Effect.provide(mismatchStdio.layer)),
      );
      expect(mismatchCode).toBe(1);
      expect(mismatchStdio.text("err").trim()).toBe(NO_MATCH_ERROR);
    } finally {
      removeTempDir(dir);
    }
  });
});

describe("Wave 6 browser & pstack skill policy regressions (S07, S34, D04, D13, X20)", () => {
  test("S07: browser skill references pw_server.mjs in SKILL.md and page-checks.md", () => {
    const skill = fs.readFileSync(
      path.join(REPO_ROOT, "skills/browser-and-computer-use/SKILL.md"),
      "utf8",
    );
    const pageChecks = fs.readFileSync(
      path.join(
        REPO_ROOT,
        "skills/browser-and-computer-use/references/page-checks.md",
      ),
      "utf8",
    );
    expect(skill).toContain("scripts/pw_server.mjs");
    expect(pageChecks).toContain("pw_server.mjs");
    expect(pageChecks).toContain(NO_MATCH_ERROR);
  });

  test("S34: pstack.toml no-prose replacement preserves operational facts when pruning prose", () => {
    const pstack = fs.readFileSync(
      path.join(REPO_ROOT, "setup/packages/pstack.toml"),
      "utf8",
    );
    expect(pstack).toContain(
      "1. Delete Tier 0 prose only after a planted fault fails the existing check. Split mixed instructions first. After each cut, follow every affected route. Identify where its exceptions and recovery steps survive. Check the meaning against the source and restore a short pointer if needed.",
    );
  });

  test("D04: mattpocock-skills.toml patches to-spec and to-tickets to return open testing choices to parent", () => {
    const mp = fs.readFileSync(
      path.join(REPO_ROOT, "setup/packages/mattpocock-skills.toml"),
      "utf8",
    );
    const expectedSentence =
      "When delegated, carry forward confirmed choices and the exact permission to draft or publish. Return open test coverage and dependency questions to the parent, with a recommendation. Keep dependent tickets waiting for the answer.";
    expect(mp).toContain("path = 'skills/engineering/to-spec/SKILL.md'");
    expect(mp).toContain("path = 'skills/engineering/to-tickets/SKILL.md'");
    const occurrences = mp.split(expectedSentence).length - 1;
    expect(occurrences).toBe(2);
  });

  test("D13 & X20: computer-use.md enforces pre-entry private-input verification and sensitive-capture visibility check", () => {
    const computerUse = fs.readFileSync(
      path.join(
        REPO_ROOT,
        "skills/browser-and-computer-use/references/computer-use.md",
      ),
      "utf8",
    );
    expect(computerUse).toContain(
      "Before any private input, confirm the intended application, dialog and field without exposing the value. If uncertain, have the user complete that step through the approved private prompt. Confirm the result before continuing. Never repeat uncertain input.",
    );
    expect(computerUse).toContain(
      "- Before a sensitive screenshot or accessibility-tree read, confirm that the view contains only the requested records. If unsure, read the specific field or stop.",
    );
    const d13Index = computerUse.indexOf(
      "- Before a sensitive screenshot or accessibility-tree read",
    );
    const loopIndex = computerUse.indexOf(
      "- A loop that polls a window or page",
    );
    expect(d13Index).toBeGreaterThan(-1);
    expect(loopIndex).toBeGreaterThan(d13Index);
  });
});
