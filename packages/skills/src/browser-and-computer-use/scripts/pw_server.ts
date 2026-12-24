import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Clock, Duration, Effect, Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import { runScript, Stdio } from "../../lib/cli.ts";
import { decodeJson } from "../../lib/json.ts";

export const NO_MATCH_ERROR =
  "No matching browser for this project version." as const;

export const USAGE = `Resolve a project's Playwright browser and manage isolated containerised WebKit servers.

  pw_server.mjs resolve --project DIR --engine chromium|webkit|firefox [--mode smoke|exact] [--version SEMVER] [--image IMAGE]
      Resolve the browser route for DIR and print JSON.
      - chromium + --mode smoke: selects installed Google Chrome when available; falls back to the project's Playwright build.
      - chromium + --mode exact (default): stays pinned to the project's Playwright build.
      - webkit: uses a runnable local Playwright WebKit build if present, otherwise matches the project's Playwright version to a container image.
      - firefox: stays pinned to the project's Playwright build.
      Refuses an unavailable or mismatched version with: ${NO_MATCH_ERROR}

  pw_server.mjs start --project DIR --engine webkit [--version SEMVER] [--image IMAGE]
      Start one project-matched Playwright server container on a private 127.0.0.1 loopback port and print JSON with wsEndpoint and containerName.

  pw_server.mjs stop CONTAINER
      Stop and remove only CONTAINER.

  pw_server.mjs run --project DIR --engine webkit [--version SEMVER] [--image IMAGE] -- COMMAND [ARG...]
      Start one private containerised server, set PW_TEST_CONNECT_WS_ENDPOINT, run COMMAND, and clean up only that run's container on exit.

Run each as \`bun --no-env-file --config=/dev/null scripts/pw_server.mjs ...\`.
`;

export type BrowserEngine = "chromium" | "webkit" | "firefox";
export type RunMode = "smoke" | "exact";

export class PwServerError extends Schema.TaggedError<
  PwServerError,
  { readonly brand: unique symbol }
>()("PwServerError", { message: Schema.String }) {}

const fail = (message: string) => new PwServerError({ message });

export interface ResolveOptions {
  readonly projectDir: string;
  readonly engine: BrowserEngine;
  readonly mode?: RunMode | undefined;
  readonly playwrightVersion?: string | undefined;
  readonly containerImage?: string | undefined;
}

export type ResolvedBrowser =
  | {
      readonly kind: "installed-chrome";
      readonly engine: "chromium";
      readonly mode: "smoke";
      readonly projectVersion: string;
      readonly executablePath: string;
      readonly channel: "chrome";
    }
  | {
      readonly kind: "local-playwright";
      readonly engine: BrowserEngine;
      readonly mode: RunMode;
      readonly projectVersion: string;
      readonly browserPath: string;
    }
  | {
      readonly kind: "container";
      readonly engine: "webkit";
      readonly mode: RunMode;
      readonly projectVersion: string;
      readonly image: string;
    };

export interface ContainerStartRequest {
  readonly containerName: string;
  readonly image: string;
  readonly port: number;
  readonly projectVersion: string;
}

export interface ContainerRuntime {
  readonly isAvailable: Effect.Effect<boolean>;
  readonly listImages?: Effect.Effect<ReadonlyArray<string>> | undefined;
  readonly startContainer: (
    request: ContainerStartRequest,
  ) => Effect.Effect<void, PwServerError>;
  readonly waitUntilReady?:
    | ((request: ContainerStartRequest) => Effect.Effect<void, PwServerError>)
    | undefined;
  readonly stopContainer: (
    containerName: string,
  ) => Effect.Effect<void, PwServerError>;
}

export interface PwHost {
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly findInstalledChrome: () => string | null;
  readonly findLocalPlaywrightBrowser: (
    projectDir: string,
    engine: BrowserEngine,
    projectVersion: string,
  ) => string | null;
  readonly allocateLoopbackPort: Effect.Effect<number, PwServerError>;
  readonly randomId: () => string;
  readonly containerRuntime: ContainerRuntime;
  readonly runChildCommand: (
    argv: ReadonlyArray<string>,
    env: Readonly<Record<string, string | undefined>>,
  ) => Effect.Effect<number, PwServerError>;
}

export interface LaunchedServer {
  readonly runId: string;
  readonly containerName: string;
  readonly port: number;
  readonly wsEndpoint: string;
  readonly image: string;
  readonly projectVersion: string;
  readonly cleanup: Effect.Effect<void, PwServerError>;
}

const SEMVER_EXACT = /^(\d+\.\d+\.\d+)(?:-[A-Za-z0-9.-]+)?$/u;
const SEMVER_RANGE = /^(?:\^|~|>=|=)?\s*(\d+\.\d+\.\d+)(?:-[A-Za-z0-9.-]+)?$/u;
const PLAYWRIGHT_IMAGE_VERSION = /:v(\d+\.\d+\.\d+)(?:-[A-Za-z0-9._-]+)?$/u;
const CONTAINER_NAME_RE = /^pw-server-[A-Za-z0-9_.-]+$/u;

export function parsePlaywrightSemver(raw: string): string | null {
  const trimmed = raw.trim();
  const exact = SEMVER_EXACT.exec(trimmed);
  if (exact?.[1] !== undefined) {
    return exact[1];
  }
  const range = SEMVER_RANGE.exec(trimmed);
  return range?.[1] ?? null;
}

function toUnknownRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = v;
  }
  return out;
}

function readJsonRecord(filePath: string): Record<string, unknown> | null {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    const parsed: unknown = decodeJson(fs.readFileSync(filePath, "utf8"));
    return toUnknownRecord(parsed);
  } catch {
    return null;
  }
}

/** Resolve the exact Playwright version declared or installed in a project directory. */
export function resolveProjectPlaywrightVersion(
  projectDir: string,
): string | null {
  const root = path.resolve(projectDir);
  const installedCandidates = [
    path.join(root, "node_modules", "playwright-core", "package.json"),
    path.join(root, "node_modules", "@playwright", "test", "package.json"),
    path.join(root, "node_modules", "playwright", "package.json"),
  ];
  for (const pkgPath of installedCandidates) {
    const record = readJsonRecord(pkgPath);
    if (record !== null && typeof record["version"] === "string") {
      const parsed = parsePlaywrightSemver(record["version"]);
      if (parsed !== null) {
        return parsed;
      }
    }
  }

  const pkg = readJsonRecord(path.join(root, "package.json"));
  if (pkg === null) {
    return null;
  }
  const depKeys = ["devDependencies", "dependencies"] as const;
  const pkgNames = ["@playwright/test", "playwright", "playwright-core"];
  for (const section of depKeys) {
    const entries = toUnknownRecord(pkg[section]);
    if (entries === null) {
      continue;
    }
    for (const name of pkgNames) {
      const value = entries[name];
      if (typeof value === "string") {
        const parsed = parsePlaywrightSemver(value);
        if (parsed !== null) {
          return parsed;
        }
      }
    }
  }
  return null;
}

export function defaultContainerImage(projectVersion: string): string {
  return `mcr.microsoft.com/playwright:v${projectVersion}-noble`;
}

export function extractContainerImageVersion(image: string): string | null {
  const match = PLAYWRIGHT_IMAGE_VERSION.exec(image.trim());
  return match?.[1] ?? null;
}

/** Match the project's exact Playwright version to a container image, or return null on mismatch. */
export function matchPlaywrightContainerImage(
  projectVersion: string,
  requestedImage?: string,
  availableImages?: ReadonlyArray<string>,
): string | null {
  if (requestedImage !== undefined && requestedImage.trim().length > 0) {
    const imgVersion = extractContainerImageVersion(requestedImage);
    return imgVersion === projectVersion ? requestedImage.trim() : null;
  }
  if (availableImages !== undefined) {
    const matched = availableImages.find(
      (img) => extractContainerImageVersion(img) === projectVersion,
    );
    return matched ?? null;
  }
  return defaultContainerImage(projectVersion);
}

export function findInstalledChromeOnHost(
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const override = env["PLAYWRIGHT_CHROME_PATH"] ?? env["CHROME_PATH"];
  if (
    override !== undefined &&
    override.length > 0 &&
    fs.existsSync(override)
  ) {
    return override;
  }
  const candidates: Array<string> = [];
  if (platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    );
  } else if (platform === "win32") {
    const roots = [
      env["ProgramFiles"],
      env["ProgramFiles(x86)"],
      env["LOCALAPPDATA"],
    ].filter((v): v is string => typeof v === "string" && v.length > 0);
    for (const root of roots) {
      candidates.push(
        path.join(root, "Google", "Chrome", "Application", "chrome.exe"),
      );
    }
  } else {
    const onPath =
      Bun.which("google-chrome", { PATH: env["PATH"] ?? "" }) ??
      Bun.which("google-chrome-stable", { PATH: env["PATH"] ?? "" });
    if (onPath !== null) {
      candidates.push(onPath);
    }
    candidates.push("/usr/bin/google-chrome", "/usr/bin/google-chrome-stable");
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function defaultPlaywrightCacheDir(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const configured = env["PLAYWRIGHT_BROWSERS_PATH"];
  if (configured !== undefined && configured.length > 0 && configured !== "0") {
    return configured;
  }
  const home = env["HOME"] ?? os.homedir();
  if (platform === "darwin") {
    return path.join(home, "Library", "Caches", "ms-playwright");
  }
  if (platform === "win32") {
    return path.join(
      env["LOCALAPPDATA"] ?? path.join(home, "AppData", "Local"),
      "ms-playwright",
    );
  }
  return path.join(home, ".cache", "ms-playwright");
}

function readExpectedRevision(
  projectDir: string,
  engine: BrowserEngine,
): string | null {
  const browsersJsonPath = path.join(
    path.resolve(projectDir),
    "node_modules",
    "playwright-core",
    "browsers.json",
  );
  const parsed = readJsonRecord(browsersJsonPath);
  if (parsed === null || !Array.isArray(parsed["browsers"])) {
    return null;
  }
  for (const rawEntry of parsed["browsers"]) {
    const entry = toUnknownRecord(rawEntry);
    if (
      entry !== null &&
      entry["name"] === engine &&
      typeof entry["revision"] === "string"
    ) {
      return entry["revision"];
    }
  }
  return null;
}

export function findLocalPlaywrightBrowserOnHost(
  projectDir: string,
  engine: BrowserEngine,
  _projectVersion: string,
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const revision = readExpectedRevision(projectDir, engine);
  if (revision === null) {
    return null;
  }
  const cacheDir = defaultPlaywrightCacheDir(platform, env);
  const candidate = path.join(cacheDir, `${engine}-${revision}`);
  return fs.existsSync(candidate) ? candidate : null;
}

/** Allocate an unused private loopback port on 127.0.0.1. */
export const allocateLoopbackPortOnHost: Effect.Effect<number, PwServerError> =
  Effect.callback<number, PwServerError>((resume) => {
    const server = net.createServer();
    server.unref();
    server.once("error", (error) => {
      resume(
        Effect.fail(
          fail(`Failed to allocate a private loopback port: ${error.message}`),
        ),
      );
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => {
          resume(Effect.fail(fail("Could not allocate a loopback TCP port")));
        });
        return;
      }
      const { port } = address;
      server.close((closeErr) => {
        if (closeErr !== undefined && closeErr !== null) {
          resume(
            Effect.fail(
              fail(
                `Failed to release probed loopback port: ${closeErr.message}`,
              ),
            ),
          );
        } else {
          resume(Effect.succeed(port));
        }
      });
    });
    return Effect.sync(() => {
      server.close();
    });
  });

function spawnText(
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
): Effect.Effect<
  {
    readonly exitCode: number;
    readonly stdout: string;
    readonly stderr: string;
  },
  PwServerError
> {
  return Effect.tryPromise({
    try: async (signal) => {
      const proc = Bun.spawn([...argv], {
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const onAbort = () => {
        proc.kill();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        const [exitCode, stdout, stderr] = await Promise.all([
          proc.exited,
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        return { exitCode, stdout, stderr };
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
    catch: (error) =>
      fail(
        `Failed to run ${argv[0] ?? "command"}: ${error instanceof Error ? error.message : String(error)}`,
      ),
  });
}

const DEFAULT_READY_TIMEOUT_MS = 60_000;
const DEFAULT_READY_POLL_MS = 200;

function parsePositiveIntEnv(
  raw: string | undefined,
  fallback: number,
): number {
  if (raw === undefined) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Probe 127.0.0.1:<port> for an HTTP response, proving the Playwright server inside the container is listening (not just Docker's userland proxy). */
export function probePlaywrightServerReady(
  port: number,
  timeoutMs: number,
): Effect.Effect<boolean> {
  return Effect.callback<boolean>((resume) => {
    let settled = false;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/",
        method: "GET",
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        if (!settled) {
          settled = true;
          resume(Effect.succeed(true));
        }
      },
    );
    const finishFalse = () => {
      if (!settled) {
        settled = true;
        resume(Effect.succeed(false));
      }
    };
    req.once("timeout", () => {
      req.destroy();
      finishFalse();
    });
    req.once("error", finishFalse);
    req.end();
    return Effect.sync(() => {
      settled = true;
      req.destroy();
    });
  });
}

export function createDockerContainerRuntime(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ContainerRuntime {
  const dockerBin = () =>
    Bun.which("docker", { PATH: env["PATH"] ?? "" }) ?? "docker";
  const readyTimeoutMs = parsePositiveIntEnv(
    env["PW_SERVER_READY_TIMEOUT_MS"],
    DEFAULT_READY_TIMEOUT_MS,
  );
  const readyPollMs = parsePositiveIntEnv(
    env["PW_SERVER_READY_POLL_MS"],
    DEFAULT_READY_POLL_MS,
  );
  return {
    isAvailable: Effect.sync(() => {
      const bin = Bun.which("docker", { PATH: env["PATH"] ?? "" });
      if (bin === null) {
        return false;
      }
      const probe = Bun.spawnSync([bin, "info", "--format", "{{.ID}}"], {
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      return probe.exitCode === 0;
    }),
    startContainer: (req) =>
      Effect.gen(function* () {
        const res = yield* spawnText(
          [
            dockerBin(),
            "run",
            "-d",
            "--rm",
            "--name",
            req.containerName,
            "--init",
            "--ipc=host",
            "-p",
            `127.0.0.1:${String(req.port)}:${String(req.port)}`,
            req.image,
            "npx",
            "-y",
            `playwright@${req.projectVersion}`,
            "run-server",
            "--port",
            String(req.port),
            "--host",
            "0.0.0.0",
          ],
          env,
        );
        if (res.exitCode !== 0) {
          return yield* fail(
            `Failed to start Playwright container ${req.containerName}: ${res.stderr.trim() || res.stdout.trim()}`,
          );
        }
      }),
    waitUntilReady: (req) =>
      Effect.gen(function* () {
        const startMs = yield* Clock.currentTimeMillis;
        const deadline = startMs + readyTimeoutMs;
        for (;;) {
          const nowMs = yield* Clock.currentTimeMillis;
          if (nowMs >= deadline) {
            break;
          }
          const remainingMs = Math.max(100, deadline - nowMs);
          const ready = yield* probePlaywrightServerReady(
            req.port,
            Math.min(1_000, remainingMs),
          );
          if (ready) {
            return;
          }
          const inspect = yield* spawnText(
            [
              dockerBin(),
              "inspect",
              "-f",
              "{{.State.Running}}",
              req.containerName,
            ],
            env,
          );
          if (inspect.exitCode !== 0 || inspect.stdout.trim() !== "true") {
            return yield* fail(
              `Playwright container ${req.containerName} exited before becoming ready on 127.0.0.1:${String(req.port)}`,
            );
          }
          yield* Effect.sleep(Duration.millis(readyPollMs));
        }
        return yield* fail(
          `Playwright container ${req.containerName} did not become ready on 127.0.0.1:${String(req.port)} within ${String(readyTimeoutMs)}ms`,
        );
      }),
    stopContainer: (containerName) =>
      Effect.gen(function* () {
        if (!CONTAINER_NAME_RE.test(containerName)) {
          return yield* fail(
            `Refusing to remove non-pw-server container: ${containerName}`,
          );
        }
        const res = yield* spawnText(
          [dockerBin(), "rm", "-f", containerName],
          env,
        );
        if (res.exitCode !== 0 && !/No such container/i.test(res.stderr)) {
          return yield* fail(
            `Failed to clean up container ${containerName}: ${res.stderr.trim() || res.stdout.trim()}`,
          );
        }
      }),
  };
}

export function createDefaultHost(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): PwHost {
  return {
    platform,
    env,
    findInstalledChrome: () => findInstalledChromeOnHost(platform, env),
    findLocalPlaywrightBrowser: (projectDir, engine, projectVersion) =>
      findLocalPlaywrightBrowserOnHost(
        projectDir,
        engine,
        projectVersion,
        platform,
        env,
      ),
    allocateLoopbackPort: allocateLoopbackPortOnHost,
    randomId: () => crypto.randomUUID().replaceAll("-", "").slice(0, 12),
    containerRuntime: createDockerContainerRuntime(env),
    runChildCommand: (argv, childEnv) =>
      Effect.tryPromise({
        try: async (signal) => {
          const proc = Bun.spawn([...argv], {
            env: childEnv,
            stdin: "inherit",
            stdout: "inherit",
            stderr: "inherit",
          });
          const onAbort = () => {
            proc.kill();
          };
          signal.addEventListener("abort", onAbort, { once: true });
          try {
            return await proc.exited;
          } finally {
            signal.removeEventListener("abort", onAbort);
          }
        },
        catch: (error) =>
          fail(
            `Failed to run child command ${argv[0] ?? ""}: ${error instanceof Error ? error.message : String(error)}`,
          ),
      }),
  };
}

/** Resolve the appropriate browser target for a project, engine, and run mode. */
export const resolveBrowser = (
  options: ResolveOptions,
  host: PwHost = createDefaultHost(),
): Effect.Effect<ResolvedBrowser, PwServerError> =>
  Effect.gen(function* () {
    const mode: RunMode = options.mode ?? "exact";
    const projectVersion =
      options.playwrightVersion !== undefined
        ? parsePlaywrightSemver(options.playwrightVersion)
        : resolveProjectPlaywrightVersion(options.projectDir);

    if (projectVersion === null) {
      return yield* fail(NO_MATCH_ERROR);
    }

    if (options.engine === "chromium" && mode === "smoke") {
      const chromePath = host.findInstalledChrome();
      if (chromePath !== null) {
        return {
          kind: "installed-chrome",
          engine: "chromium",
          mode: "smoke",
          projectVersion,
          executablePath: chromePath,
          channel: "chrome",
        } satisfies ResolvedBrowser;
      }
      const localChromium = host.findLocalPlaywrightBrowser(
        options.projectDir,
        "chromium",
        projectVersion,
      );
      if (localChromium !== null) {
        return {
          kind: "local-playwright",
          engine: "chromium",
          mode: "smoke",
          projectVersion,
          browserPath: localChromium,
        } satisfies ResolvedBrowser;
      }
      return yield* fail(NO_MATCH_ERROR);
    }

    if (options.engine === "chromium" || options.engine === "firefox") {
      const localBrowser = host.findLocalPlaywrightBrowser(
        options.projectDir,
        options.engine,
        projectVersion,
      );
      if (localBrowser !== null) {
        return {
          kind: "local-playwright",
          engine: options.engine,
          mode,
          projectVersion,
          browserPath: localBrowser,
        } satisfies ResolvedBrowser;
      }
      return yield* fail(NO_MATCH_ERROR);
    }

    // WebKit: when an explicit container image is requested, route directly to container matching.
    // Otherwise prefer a runnable local build, falling back to a version-matched container.
    const hasExplicitImage =
      options.containerImage !== undefined &&
      options.containerImage.trim().length > 0;
    if (!hasExplicitImage) {
      const localWebkit = host.findLocalPlaywrightBrowser(
        options.projectDir,
        "webkit",
        projectVersion,
      );
      if (localWebkit !== null) {
        return {
          kind: "local-playwright",
          engine: "webkit",
          mode,
          projectVersion,
          browserPath: localWebkit,
        } satisfies ResolvedBrowser;
      }
    }

    const dockerReady = yield* host.containerRuntime.isAvailable;
    if (!dockerReady) {
      return yield* fail(NO_MATCH_ERROR);
    }

    const availableImages =
      host.containerRuntime.listImages !== undefined
        ? yield* host.containerRuntime.listImages
        : undefined;
    const image = matchPlaywrightContainerImage(
      projectVersion,
      options.containerImage,
      availableImages,
    );
    if (image === null) {
      return yield* fail(NO_MATCH_ERROR);
    }

    return {
      kind: "container",
      engine: "webkit",
      mode,
      projectVersion,
      image,
    } satisfies ResolvedBrowser;
  });

/** Launch an isolated containerised Playwright WebKit server on a private 127.0.0.1 port. */
export const launchContainerServer = (
  options: Omit<ResolveOptions, "engine"> & {
    readonly engine?: "webkit" | undefined;
  },
  host: PwHost = createDefaultHost(),
): Effect.Effect<LaunchedServer, PwServerError> =>
  Effect.gen(function* () {
    const resolved = yield* resolveBrowser(
      { ...options, engine: "webkit" },
      host,
    );
    if (resolved.kind !== "container") {
      const target =
        resolved.kind === "local-playwright"
          ? resolved.browserPath
          : resolved.executablePath;
      return yield* fail(
        `Local WebKit is already available at ${target}; container server is not needed.`,
      );
    }
    const port = yield* host.allocateLoopbackPort;
    const runId = host.randomId();
    const containerName = `pw-server-${runId}`;
    const startRequest: ContainerStartRequest = {
      containerName,
      image: resolved.image,
      port,
      projectVersion: resolved.projectVersion,
    };
    yield* host.containerRuntime.startContainer(startRequest);

    if (host.containerRuntime.waitUntilReady !== undefined) {
      yield* host.containerRuntime
        .waitUntilReady(startRequest)
        .pipe(
          Effect.onError(() =>
            Effect.ignore(host.containerRuntime.stopContainer(containerName)),
          ),
        );
    }

    let cleaned = false;
    const cleanup = Effect.gen(function* () {
      if (cleaned) {
        return;
      }
      cleaned = true;
      yield* host.containerRuntime.stopContainer(containerName);
    });

    return {
      runId,
      containerName,
      port,
      wsEndpoint: `ws://127.0.0.1:${String(port)}/`,
      image: resolved.image,
      projectVersion: resolved.projectVersion,
      cleanup,
    } satisfies LaunchedServer;
  });

/** Run a command against a private containerised WebKit server, always cleaning up only that run's container. */
export const runWithContainerServer = (
  options: Omit<ResolveOptions, "engine">,
  commandArgv: ReadonlyArray<string>,
  host: PwHost = createDefaultHost(),
): Effect.Effect<number, PwServerError> =>
  Effect.gen(function* () {
    if (commandArgv.length === 0) {
      return yield* fail("run requires a command after --");
    }
    const launched = yield* launchContainerServer(options, host);
    return yield* host
      .runChildCommand(commandArgv, {
        ...host.env,
        PW_TEST_CONNECT_WS_ENDPOINT: launched.wsEndpoint,
      })
      .pipe(Effect.ensuring(Effect.ignore(launched.cleanup)));
  });

interface ParsedFlags {
  readonly projectDir: string;
  readonly engine: BrowserEngine;
  readonly mode: RunMode;
  readonly playwrightVersion?: string | undefined;
  readonly containerImage?: string | undefined;
  readonly rest: ReadonlyArray<string>;
}

function parseBrowserFlags(
  argv: ReadonlyArray<string>,
  defaultEngine: BrowserEngine,
): Effect.Effect<ParsedFlags, PwServerError> {
  return Effect.gen(function* () {
    let projectDir = process.cwd();
    let engine: BrowserEngine = defaultEngine;
    let mode: RunMode = "exact";
    let playwrightVersion: string | undefined;
    let containerImage: string | undefined;
    let rest: ReadonlyArray<string> = [];

    for (let i = 0; i < argv.length; i += 1) {
      const arg = argv[i] ?? "";
      if (arg === "--") {
        rest = argv.slice(i + 1);
        break;
      }
      if (arg === "--project" && i + 1 < argv.length) {
        i += 1;
        projectDir = argv[i] ?? projectDir;
      } else if (arg === "--engine" && i + 1 < argv.length) {
        i += 1;
        const val = argv[i];
        if (val !== "chromium" && val !== "webkit" && val !== "firefox") {
          return yield* fail(
            `Unknown --engine ${val ?? ""}; expected chromium, webkit, or firefox`,
          );
        }
        engine = val;
      } else if (arg === "--mode" && i + 1 < argv.length) {
        i += 1;
        const val = argv[i];
        if (val !== "smoke" && val !== "exact") {
          return yield* fail(
            `Unknown --mode ${val ?? ""}; expected smoke or exact`,
          );
        }
        mode = val;
      } else if (arg === "--version" && i + 1 < argv.length) {
        i += 1;
        playwrightVersion = argv[i];
      } else if (arg === "--image" && i + 1 < argv.length) {
        i += 1;
        containerImage = argv[i];
      } else {
        return yield* fail(`Unknown or incomplete argument: ${arg}`);
      }
    }

    return {
      projectDir,
      engine,
      mode,
      playwrightVersion,
      containerImage,
      rest,
    };
  });
}

export const main = (
  argv: ReadonlyArray<string>,
  host: PwHost = createDefaultHost(),
): Effect.Effect<number, never, Stdio> =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    const [command, ...rest] = argv;
    if (command === undefined || command === "--help" || command === "-h") {
      yield* stdio.out(USAGE);
      return command === undefined ? 2 : 0;
    }

    const body = Effect.gen(function* () {
      if (command === "resolve") {
        const flags = yield* parseBrowserFlags(rest, "chromium");
        const resolved = yield* resolveBrowser(
          {
            projectDir: flags.projectDir,
            engine: flags.engine,
            mode: flags.mode,
            playwrightVersion: flags.playwrightVersion,
            containerImage: flags.containerImage,
          },
          host,
        );
        yield* stdio.out(`${jsonText(resolved)}\n`);
        return 0;
      }

      if (command === "start") {
        const flags = yield* parseBrowserFlags(rest, "webkit");
        if (flags.engine !== "webkit") {
          return yield* fail(
            "start supports containerised --engine webkit only",
          );
        }
        const launched = yield* launchContainerServer(
          {
            projectDir: flags.projectDir,
            mode: flags.mode,
            playwrightVersion: flags.playwrightVersion,
            containerImage: flags.containerImage,
          },
          host,
        );
        yield* stdio.out(
          `${jsonText({
            runId: launched.runId,
            containerName: launched.containerName,
            port: launched.port,
            wsEndpoint: launched.wsEndpoint,
            image: launched.image,
            projectVersion: launched.projectVersion,
          })}\n`,
        );
        return 0;
      }

      if (command === "stop") {
        const containerName = rest[0];
        if (containerName === undefined || rest.length !== 1) {
          return yield* fail("stop takes exactly one CONTAINER name");
        }
        yield* host.containerRuntime.stopContainer(containerName);
        yield* stdio.out(`${jsonText({ stopped: containerName })}\n`);
        return 0;
      }

      if (command === "run") {
        const flags = yield* parseBrowserFlags(rest, "webkit");
        if (flags.engine !== "webkit") {
          return yield* fail("run supports containerised --engine webkit only");
        }
        return yield* runWithContainerServer(
          {
            projectDir: flags.projectDir,
            mode: flags.mode,
            playwrightVersion: flags.playwrightVersion,
            containerImage: flags.containerImage,
          },
          flags.rest,
          host,
        );
      }

      return yield* fail(`Unknown command: ${command}`);
    });

    return yield* body.pipe(
      Effect.catch((error: PwServerError) =>
        Effect.gen(function* () {
          yield* stdio.err(`${error.message}\n`);
          return 1;
        }),
      ),
    );
  });

if (import.meta.main) {
  runScript(main(process.argv.slice(2)));
}
