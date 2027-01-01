import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CommandRunner, ProcessLock } from "@dotfiles/platform";
import { Effect, Layer, Result } from "effect";
import {
  ConfigurationItem,
  DescriptionError,
  DeviceRoots,
  HostProfileError,
  defaultHostProfile,
  desiredConfigurations,
  diffSetup,
  hostConfigPath,
  inspectCodexRuntime,
  isPlainRecord,
  loadHostProfileForRoots,
  loadSetup,
  parseProfileToml,
  planProjection,
  profileHasCapability,
  profileIncludesHarness,
  pull,
  resolveHostProfile,
  resolveProfileDefinitions,
  resolveRoots,
  schedule,
  scheduledCommand,
  setupForPlatform,
} from "../src/index.ts";
import type {
  DeviceInfo,
  HostProfile,
  RuntimePin,
  Setup,
} from "../src/index.ts";
import {
  ENV,
  Pair,
  commitRelease,
  fakeSync,
  listener,
} from "./pull-fixtures.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const tempDirs: Array<string> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function makeMinimalSetupRoot(rootDir: string): string {
  const setupDir = path.join(rootDir, "setup");
  writeFile(
    path.join(setupDir, "setup.toml"),
    "schema = 1\npublic = true\npublic_repositories = []\n",
  );
  return setupDir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("HostProfile loading and inheritance", () => {
  test("loads starter profiles from this repository's setup/profiles/", async () => {
    const roots = resolveRoots({
      publicRoot: path.join(REPO_ROOT, "setup"),
      publicOnly: true,
    });
    expect(roots.privateRoot).toBeNull();
    const setup = await Effect.runPromise(loadSetup(roots));
    expect(setup.profiles?.["public-default"]).toEqual({
      id: "public-default",
      capabilities: ["desktop", "browser", "cua"],
      harnesses: ["claude", "codex"],
      homeLayers: [],
      ruleLayers: [],
      vault: null,
      expectedUnmanaged: [],
      accountHomes: [],
    });
    expect(setup.profiles?.["headless-linux"]).toEqual({
      id: "headless-linux",
      platform: "linux",
      capabilities: [],
      harnesses: [],
      homeLayers: [],
      ruleLayers: [],
      vault: null,
      expectedUnmanaged: [],
      accountHomes: [],
    });
  });

  test("resolves single-parent extends and lets private profiles override public ones", async () => {
    const base = makeTempDir("dotfiles-profile-inherit-");
    const pubSetup = makeMinimalSetupRoot(path.join(base, "pub"));
    const privSetup = path.join(base, "priv", "setup");
    fs.mkdirSync(privSetup, { recursive: true });

    writeFile(
      path.join(pubSetup, "profiles", "base.toml"),
      [
        'capabilities = ["desktop", "browser"]',
        'harnesses = ["claude", "codex"]',
        'home_layers = ["common"]',
        "",
      ].join("\n"),
    );
    writeFile(
      path.join(pubSetup, "profiles", "child.toml"),
      [
        'extends = "base"',
        'platform = "linux"',
        'capabilities = ["desktop"]',
        'rule_layers = ["linux"]',
        "",
      ].join("\n"),
    );
    writeFile(
      path.join(privSetup, "profiles", "child.toml"),
      [
        'extends = "base"',
        'platform = "linux"',
        'capabilities = ["desktop", "docker"]',
        'vault = "Agents"',
        'account_homes = [".local/share/app/*/home"]',
        "[expected_unmanaged.codex]",
        'plugin = ["extra@personal"]',
        "",
      ].join("\n"),
    );

    const setup = await Effect.runPromise(
      loadSetup({ publicRoot: pubSetup, privateRoot: privSetup }),
    );
    expect(setup.profiles?.["child"]).toEqual({
      id: "child",
      platform: "linux",
      extends: "base",
      capabilities: ["desktop", "docker"],
      harnesses: ["claude", "codex"],
      homeLayers: ["common"],
      ruleLayers: [],
      vault: "Agents",
      expectedUnmanaged: [
        { host: "codex", surface: "plugin", subject: "extra@personal" },
      ],
      accountHomes: [".local/share/app/*/home"],
    });
  });

  test("skip_packages switches a package off on that machine only, and names no package that is missing", async () => {
    const dir = makeTempDir("dotfiles-profile-skip-");
    const publicRoot = makeMinimalSetupRoot(path.join(dir, "pub"));
    const root = path.join(dir, "priv", "setup");
    writeFile(
      path.join(root, "packages", "kit.toml"),
      '[codex]\ninstall = [{ via = "openai-curated", enabled = true }]\n',
    );
    writeFile(
      path.join(root, "profiles", "base.toml"),
      'platform = "linux"\nskip_packages = ["kit"]\nskip_home_files = [".cargo/bin/cargo"]\n',
    );
    writeFile(path.join(root, "profiles", "child.toml"), 'extends = "base"\n');
    writeFile(
      path.join(root, "profiles", "other.toml"),
      'platform = "linux"\n',
    );
    const load = () =>
      Effect.runPromise(
        Effect.result(loadSetup({ publicRoot, privateRoot: root })),
      );
    const loaded = await load();
    if (Result.isFailure(loaded)) throw loaded.failure;
    const setup = loaded.success;
    const enabled = (id: string) =>
      setupForPlatform(setup, "linux", {
        profile: setup.profiles?.[id],
      }).packages["kit"]?.codex?.installs.map((install) => install.enabled);
    expect(enabled("base")).toEqual([false]);
    expect(enabled("child")).toEqual([false]);
    expect(enabled("other")).toEqual([true]);
    expect(setup.profiles?.["child"]?.skipHomeFiles).toEqual([
      ".cargo/bin/cargo",
    ]);

    fs.rmSync(path.join(root, "packages", "kit.toml"));
    const missing = await load();
    expect(Result.isFailure(missing) && missing.failure.message).toContain(
      "base.toml:skip_packages: the setup has no package kit",
    );
    // A name that every object has is no package either.
    writeFile(
      path.join(root, "profiles", "base.toml"),
      'platform = "linux"\nskip_packages = ["constructor"]\n',
    );
    const inherited = await load();
    expect(Result.isFailure(inherited) && inherited.failure.message).toContain(
      "the setup has no package constructor",
    );
  });

  test("rejects inheritance cycles, unknown parents, unknown keys, and invalid account_homes", async () => {
    const cycleDir = makeTempDir("dotfiles-profile-cycle-");
    const cycleSetup = makeMinimalSetupRoot(cycleDir);
    writeFile(path.join(cycleSetup, "profiles", "a.toml"), 'extends = "b"\n');
    writeFile(path.join(cycleSetup, "profiles", "b.toml"), 'extends = "a"\n');
    const cycleResult = await Effect.runPromise(
      Effect.result(loadSetup({ publicRoot: cycleSetup, privateRoot: null })),
    );
    expect(Result.isFailure(cycleResult)).toBe(true);
    if (Result.isFailure(cycleResult)) {
      expect(cycleResult.failure).toBeInstanceOf(DescriptionError);
      expect(cycleResult.failure.message).toMatch(/cycle/u);
    }

    const missingParentDir = makeTempDir("dotfiles-profile-missing-parent-");
    const missingParentSetup = makeMinimalSetupRoot(missingParentDir);
    writeFile(
      path.join(missingParentSetup, "profiles", "orphan.toml"),
      'extends = "ghost"\n',
    );
    const missingResult = await Effect.runPromise(
      Effect.result(
        loadSetup({ publicRoot: missingParentSetup, privateRoot: null }),
      ),
    );
    expect(Result.isFailure(missingResult)).toBe(true);
    if (Result.isFailure(missingResult)) {
      expect(missingResult.failure.message).toMatch(/unknown parent profile/u);
    }

    const badKeyDir = makeTempDir("dotfiles-profile-bad-key-");
    const badKeySetup = makeMinimalSetupRoot(badKeyDir);
    writeFile(
      path.join(badKeySetup, "profiles", "bad.toml"),
      'capabilities = []\nunknown_field = "nope"\n',
    );
    const badKeyResult = await Effect.runPromise(
      Effect.result(loadSetup({ publicRoot: badKeySetup, privateRoot: null })),
    );
    expect(Result.isFailure(badKeyResult)).toBe(true);

    const badGlobDir = makeTempDir("dotfiles-profile-bad-glob-");
    const badGlobSetup = makeMinimalSetupRoot(badGlobDir);
    writeFile(
      path.join(badGlobSetup, "profiles", "badglob.toml"),
      'account_homes = ["/etc/passwd"]\n',
    );
    const badGlobResult = await Effect.runPromise(
      Effect.result(loadSetup({ publicRoot: badGlobSetup, privateRoot: null })),
    );
    expect(Result.isFailure(badGlobResult)).toBe(true);
    if (Result.isFailure(badGlobResult)) {
      expect(badGlobResult.failure.message).toMatch(/account_homes/u);
    }
  });
});

describe("resolveHostProfile precedence and fail-closed errors", () => {
  const profiles: Readonly<Record<string, HostProfile>> = {
    "public-default": {
      id: "public-default",
      capabilities: ["desktop", "browser", "cua"],
      harnesses: ["claude", "codex"],
      homeLayers: [],
      ruleLayers: [],
      vault: null,
      expectedUnmanaged: [],
      accountHomes: [],
    },
    "headless-linux": {
      id: "headless-linux",
      platform: "linux",
      capabilities: [],
      harnesses: [],
      homeLayers: [],
      ruleLayers: [],
      vault: null,
      expectedUnmanaged: [],
      accountHomes: [],
    },
    "claude-only": {
      id: "claude-only",
      capabilities: ["desktop"],
      harnesses: ["claude"],
      homeLayers: [],
      ruleLayers: [],
      vault: null,
      expectedUnmanaged: [],
      accountHomes: [],
    },
  };

  test("honors --profile > DOTFILES_PROFILE > host.toml > OS default fallback", () => {
    const home = makeTempDir("dotfiles-host-toml-");
    writeFile(hostConfigPath(home), 'profile = "claude-only"\n');

    expect(
      resolveHostProfile({
        profiles,
        platform: "linux",
        wsl: false,
        home,
        cliProfile: "headless-linux",
        env: { DOTFILES_PROFILE: "public-default" },
      }).id,
    ).toBe("headless-linux");

    expect(
      resolveHostProfile({
        profiles,
        platform: "linux",
        wsl: false,
        home,
        env: { DOTFILES_PROFILE: "public-default" },
      }).id,
    ).toBe("public-default");

    expect(
      resolveHostProfile({
        profiles,
        platform: "linux",
        wsl: false,
        home,
        env: {},
      }).id,
    ).toBe("claude-only");

    const emptyHome = makeTempDir("dotfiles-host-empty-");
    const fallback = resolveHostProfile({
      profiles,
      platform: "linux",
      wsl: true,
      home: emptyHome,
      env: {},
    });
    expect(fallback.id).toBe("wsl");
    expect(fallback.capabilities).toEqual([
      "desktop",
      "browser",
      "cua",
      "systemd",
      "codex-runtime",
    ]);
    // A machine without a profile keeps every app that its setup turns on.
    expect(fallback.harnesses).toEqual([
      "claude",
      "codex",
      "antigravity",
      "opencode",
    ]);
  });

  test("fails closed on missing explicit profile, platform mismatch, or malformed host.toml", () => {
    const home = makeTempDir("dotfiles-host-err-");
    expect(() =>
      resolveHostProfile({
        profiles,
        platform: "linux",
        wsl: false,
        home,
        cliProfile: "does-not-exist",
        env: {},
      }),
    ).toThrow(HostProfileError);
    expect(() =>
      resolveHostProfile({
        profiles,
        platform: "linux",
        wsl: false,
        home,
        cliProfile: "does-not-exist",
        env: {},
      }),
    ).toThrow(/headless-linux/u);

    expect(() =>
      resolveHostProfile({
        profiles,
        platform: "macos",
        wsl: false,
        home,
        cliProfile: "headless-linux",
        env: {},
      }),
    ).toThrow(/requires platform linux, but this host is macos/u);

    writeFile(hostConfigPath(home), 'profile = "claude-only"\nextra = true\n');
    expect(() =>
      resolveHostProfile({
        profiles,
        platform: "linux",
        wsl: false,
        home,
        env: {},
      }),
    ).toThrow(HostProfileError);
  });

  test("defaultHostProfile preserves zero-break defaults per OS", () => {
    expect(defaultHostProfile("linux", false).capabilities).toContain(
      "wayland",
    );
    expect(defaultHostProfile("linux", true).capabilities).not.toContain(
      "wayland",
    );
    expect(defaultHostProfile("macos", false).capabilities).toContain(
      "launchd",
    );
    expect(defaultHostProfile("windows", false).capabilities).toEqual([
      "desktop",
      "browser",
      "cua",
    ]);
    expect(profileHasCapability(undefined, "browser")).toBe(true);
    expect(profileIncludesHarness(undefined, "claude")).toBe(true);
  });
});

describe("HostProfile gating across blockers", () => {
  const headlessLinux: HostProfile = {
    id: "headless-linux",
    platform: "linux",
    capabilities: [],
    harnesses: [],
    homeLayers: [],
    ruleLayers: [],
    vault: null,
    expectedUnmanaged: [],
    accountHomes: [],
  };

  test("desiredConfigurations skips chrome.toml when browser capability is absent", () => {
    const base = makeTempDir("dotfiles-chrome-gate-");
    const home = path.join(base, "home");
    fs.mkdirSync(home, { recursive: true });
    writeFile(
      path.join(base, "pub", "config", "agent-browser", "chrome.toml"),
      [
        'macos = ["/nonexistent/chrome"]',
        'linux = ["/nonexistent/chrome"]',
        'windows = ["C:\\\\nonexistent\\\\chrome.exe"]',
        "",
      ].join("\n"),
    );
    const roots = DeviceRoots.current({ home, engine: path.join(base, "pub") });

    const withBrowser = desiredConfigurations({
      publicRoot: path.join(base, "pub"),
      privateRoot: null,
      roots,
      platform: "linux",
      environ: {},
    });
    expect(
      withBrowser.some(
        (item) =>
          ConfigurationItem.$is("BlockedConfiguration")(item) &&
          item.name === "agent-browser",
      ),
    ).toBe(true);

    const withoutBrowser = desiredConfigurations({
      publicRoot: path.join(base, "pub"),
      privateRoot: null,
      roots,
      platform: "linux",
      environ: {},
      profile: headlessLinux,
    });
    expect(withoutBrowser.some((item) => item.name === "agent-browser")).toBe(
      false,
    );
  });

  test.each(["linux", "macos"] as const)(
    "a machine with %s that names Ardia's launcher keeps it through a pull",
    (platform) => {
      const base = makeTempDir("dotfiles-ardia-agent-");
      const home = path.join(base, "home");
      const launcher = path.join(home, ".local", "bin", "ardia-agent");
      writeFile(launcher, "");
      writeFile(
        path.join(home, ".agent-browser", "config.json"),
        JSON.stringify({ executablePath: launcher }),
      );
      const publicRoot = path.resolve(import.meta.dir, "../../..");
      const item = desiredConfigurations({
        publicRoot,
        privateRoot: null,
        roots: DeviceRoots.current({ home, engine: publicRoot }),
        platform,
        environ: {},
      }).find(({ name }) => name === "agent-browser");
      expect(item).toMatchObject({
        fields: [[["executablePath"], launcher]],
      });
    },
  );

  test("diffSetup skips host-absent for harnesses omitted from profile.harnesses", async () => {
    const base = makeTempDir("dotfiles-harness-gate-");
    const home = path.join(base, "home");
    fs.mkdirSync(home, { recursive: true });
    const setupDir = makeMinimalSetupRoot(base);
    const loaded = await Effect.runPromise(
      loadSetup({ publicRoot: setupDir, privateRoot: null }),
    );
    const setup: Setup = {
      ...loaded,
      rules: {
        text: new TextEncoder().encode("# Rules\n"),
        digest: `sha256:${"0".repeat(64)}`,
      },
    };
    const device: DeviceInfo = {
      platform: "linux",
      deviceList: "linux",
      roots: DeviceRoots.current({ home, engine: base }),
      hosts: [],
      absent: ["codex", "claude"],
      wsl: false,
    };

    const defaultDiff = await Effect.runPromise(
      diffSetup(setup, device).pipe(Effect.provide(CommandRunner.layer)),
    );
    expect(
      defaultDiff.differences
        .filter((d) => d.kind === "host-absent")
        .map((d) => d.host),
    ).toEqual(["claude", "codex"]);

    const headlessDiff = await Effect.runPromise(
      diffSetup(setup, device, { profile: headlessLinux }).pipe(
        Effect.provide(CommandRunner.layer),
      ),
    );
    expect(
      headlessDiff.differences.filter((d) => d.kind === "host-absent"),
    ).toEqual([]);

    const claudeOnly: HostProfile = {
      ...headlessLinux,
      id: "claude-only",
      harnesses: ["claude"],
    };
    const claudeOnlyDiff = await Effect.runPromise(
      diffSetup(setup, device, { profile: claudeOnly }).pipe(
        Effect.provide(CommandRunner.layer),
      ),
    );
    expect(
      claudeOnlyDiff.differences
        .filter((d) => d.kind === "host-absent")
        .map((d) => d.host),
    ).toEqual(["claude"]);
  });

  test("inspectCodexRuntime and setupForPlatform give each computer its own pin, and none without the capability", async () => {
    const home = makeTempDir("dotfiles-runtime-gate-");
    const roots = DeviceRoots.current({ home, engine: REPO_ROOT });
    const pin: RuntimePin = {
      target: "linux-x64",
      version: "0.1.0",
      url: "https://persistent.oaistatic.com/codex-primary-runtime/0.1.0/linux-x64.tar.gz",
      archive: `sha256:${"a".repeat(64)}`,
      archiveBytes: 100,
      tree: `sha256:${"b".repeat(64)}`,
      treeBytes: 200,
      plugins: [],
    };
    const macPin: RuntimePin = { ...pin, target: "darwin-arm64" };

    const withoutCap = await Effect.runPromise(
      inspectCodexRuntime(pin, roots, new Set(), "x86_64", [], headlessLinux),
    );
    expect(withoutCap).toEqual([]);

    const withCapArm64 = await Effect.runPromise(
      inspectCodexRuntime(
        pin,
        roots,
        new Set(),
        "aarch64",
        [],
        defaultHostProfile("linux", false),
      ),
    );
    expect(withCapArm64).toEqual([]);

    const setup: Setup = {
      roots: { publicRoot: path.join(REPO_ROOT, "setup"), privateRoot: null },
      packages: {},
      repos: {},
      loose: {},
      hostSkills: {},
      rules: null,
      noteRules: [],
      publicRepositories: new Set(),
      lock: {},
      expectedUnmanaged: {},
      runtime: [pin, macPin],
      accountHomes: {},
    };
    const linux = defaultHostProfile("linux", false);
    const mac = defaultHostProfile("macos", false);
    const cases = [
      ["linux", linux, "x86_64", [pin]],
      ["linux", linux, "aarch64", null],
      ["linux", headlessLinux, "x86_64", null],
      ["macos", mac, "arm64", [macPin]],
      ["macos", mac, "x86_64", null],
      [
        "macos",
        { ...mac, capabilities: headlessLinux.capabilities },
        "arm64",
        null,
      ],
      ["windows", defaultHostProfile("windows", false), "x86_64", null],
    ] as const;
    for (const [platform, profile, machine, expected] of cases) {
      expect(
        setupForPlatform(setup, platform, { profile, machine }).runtime,
      ).toEqual(expected);
    }
  });

  test("planProjection plans nothing for an app that the profile leaves out, omits mcp.cua-driver without requiring cua-driver when profile lacks cua, and omits Wayland env when profile has cua but lacks wayland", () => {
    const base = makeTempDir("dotfiles-wayland-gate-");
    const home = path.join(base, "home");
    const privRepo = path.join(base, "priv");
    const pubRepo = path.join(base, "pub");
    fs.mkdirSync(home, { recursive: true });
    writeFile(
      path.join(privRepo, "config", "opencode", "setup.toml"),
      ["enabled = true", 'baseline = "codex"', 'mcp = ["cua-driver"]', ""].join(
        "\n",
      ),
    );
    writeFile(
      path.join(privRepo, "config", "mcp-tool-filters", "filters.json"),
      JSON.stringify({ claude_deny_rules: [] }),
    );
    const setup: Setup = {
      roots: {
        publicRoot: path.join(pubRepo, "setup"),
        privateRoot: path.join(privRepo, "setup"),
      },
      packages: {},
      repos: {},
      loose: {},
      hostSkills: {},
      rules: null,
      noteRules: [],
      publicRepositories: new Set(),
      lock: {},
      expectedUnmanaged: {},
      runtime: null,
      accountHomes: {},
    };
    const roots = DeviceRoots.current({ home, engine: pubRepo });
    const prevPath = process.env["PATH"];

    expect(
      planProjection({
        kind: "opencode",
        setup,
        roots,
        platform: "linux",
        profile: { ...headlessLinux, harnesses: ["claude", "codex"] },
      }),
    ).toBeNull();
    const withOpenCode: HostProfile = {
      ...headlessLinux,
      harnesses: ["opencode"],
    };

    // 1. Without the cua capability, planProjection must succeed even with no cua-driver on PATH and omit mcp.cua-driver.
    process.env["PATH"] = path.join(base, "empty-bin");
    try {
      const headlessPlan = planProjection({
        kind: "opencode",
        setup,
        roots,
        platform: "linux",
        profile: withOpenCode,
      });
      expect(headlessPlan).not.toBeNull();
      const opencodeConfig = headlessPlan?.configurations.find(
        (c) =>
          ConfigurationItem.$is("JsonConfiguration")(c) &&
          c.name === "opencode",
      );
      expect(opencodeConfig).toBeDefined();
      if (
        opencodeConfig !== undefined &&
        ConfigurationItem.$is("JsonConfiguration")(opencodeConfig)
      ) {
        const mcpField = opencodeConfig.fields.find(
          ([fp]) => fp.join(".") === "mcp.cua-driver",
        );
        expect(mcpField).toBeUndefined();
      }
    } finally {
      process.env["PATH"] = prevPath;
    }

    // 2. With cua capability but without wayland capability, mcp.cua-driver is projected without CUA_DRIVER_RS_ENABLE_WAYLAND.
    const binDir = path.join(base, "bin");
    const cuaBin = path.join(
      binDir,
      process.platform === "win32" ? "cua-driver.exe" : "cua-driver",
    );
    writeFile(cuaBin, "#!/bin/sh\n");
    if (process.platform !== "win32") {
      fs.chmodSync(cuaBin, 0o755);
    }
    process.env["PATH"] = `${binDir}${path.delimiter}${prevPath ?? ""}`;
    try {
      const cuaOnlyProfile: HostProfile = {
        ...withOpenCode,
        id: "cua-no-wayland",
        capabilities: ["cua"],
      };
      const plan = planProjection({
        kind: "opencode",
        setup,
        roots,
        platform: "linux",
        profile: cuaOnlyProfile,
      });
      expect(plan).not.toBeNull();
      const opencodeConfig = plan?.configurations.find(
        (c) =>
          ConfigurationItem.$is("JsonConfiguration")(c) &&
          c.name === "opencode",
      );
      expect(opencodeConfig).toBeDefined();
      if (
        opencodeConfig !== undefined &&
        ConfigurationItem.$is("JsonConfiguration")(opencodeConfig)
      ) {
        const mcpField = opencodeConfig.fields.find(
          ([fp]) => fp.join(".") === "mcp.cua-driver",
        );
        const mcpVal = mcpField?.[1];
        expect(isPlainRecord(mcpVal)).toBe(true);
        if (isPlainRecord(mcpVal) && isPlainRecord(mcpVal["environment"])) {
          expect(
            mcpVal["environment"]["CUA_DRIVER_RS_ENABLE_WAYLAND"],
          ).toBeUndefined();
        }
      }
    } finally {
      process.env["PATH"] = prevPath;
    }
  });

  test("Object.prototype names are rejected as parent and profile ids, and omitted capabilities re-infer for target platform/WSL", () => {
    const errors: Array<string> = [];
    const badChild = parseProfileToml(
      "child",
      "child.toml",
      { extends: "constructor" },
      errors,
    );
    expect(badChild).toBeDefined();
    resolveProfileDefinitions(
      badChild !== undefined ? { child: badChild } : {},
      errors,
    );
    expect(
      errors.some((e) => e.includes('unknown parent profile "constructor"')),
    ).toBe(true);

    const baseMac = parseProfileToml(
      "base-mac",
      "base-mac.toml",
      { platform: "macos" },
      [],
    );
    const childLinux = parseProfileToml(
      "child-linux",
      "child-linux.toml",
      { extends: "base-mac", platform: "linux" },
      [],
    );
    const defErrors: Array<string> = [];
    const profiles = resolveProfileDefinitions(
      {
        ...(baseMac !== undefined ? { "base-mac": baseMac } : {}),
        ...(childLinux !== undefined ? { "child-linux": childLinux } : {}),
      },
      defErrors,
    );
    expect(defErrors).toEqual([]);

    const home = makeTempDir("dotfiles-proto-check-");
    for (const badId of ["constructor", "toString", "__proto__"]) {
      expect(() =>
        resolveHostProfile({
          profiles,
          platform: "linux",
          wsl: false,
          home,
          cliProfile: badId,
        }),
      ).toThrow(HostProfileError);
    }

    // child-linux omits capabilities and overrides platform = "linux": on WSL it must infer WSL capabilities (no wayland, no macOS launchd).
    const resolvedWsl = resolveHostProfile({
      profiles,
      platform: "linux",
      wsl: true,
      home,
      cliProfile: "child-linux",
    });
    expect(resolvedWsl.capabilities).not.toContain("wayland");
    expect(resolvedWsl.capabilities).not.toContain("launchd");
    expect(resolvedWsl.capabilities).toContain("systemd");
  });

  test("pull skips cua-driver MCP server pointing when profile lacks cua capability", async () => {
    const p = new Pair();
    try {
      commitRelease(
        p.private,
        "config/cua-driver/mcp.toml",
        "wrapper = true\n",
      );
      const sync = fakeSync(0);
      const heard = listener();
      const ending = await Effect.runPromise(
        pull({
          root: p.public,
          privateRoot: p.private,
          resolvedProfile: headlessLinux,
          update: false,
          apply: false,
          notes: false,
          waitSeconds: 0,
          home: p.home,
          platform: "linux",
          env: ENV,
          command: "dotfiles pull",
          say: heard.say,
          syncStdout: "inherit",
        }).pipe(Effect.provide(Layer.merge(ProcessLock.layer, sync.layer))),
      );
      expect(ending.exitCode).toBe(0);
      expect(ending.steps.some((s) => s.step === "mcp-servers")).toBe(false);
    } finally {
      p.dispose();
    }
  });
});

describe("public-only standalone mode and schedule", () => {
  test("resolveRoots suppresses sibling dotfiles-private when publicOnly or DOTFILES_PUBLIC_ONLY is set", () => {
    const base = makeTempDir("dotfiles-public-only-");
    const engineDir = path.join(base, "dotfiles");
    const pubSetup = path.join(engineDir, "setup");
    const siblingPriv = path.join(base, "dotfiles-private", "setup");
    fs.mkdirSync(pubSetup, { recursive: true });
    fs.mkdirSync(siblingPriv, { recursive: true });

    expect(resolveRoots({ engineDir, env: {} }).privateRoot).toBe(siblingPriv);
    expect(
      resolveRoots({ engineDir, publicOnly: true, env: {} }).privateRoot,
    ).toBeNull();
    expect(
      resolveRoots({ engineDir, env: { DOTFILES_PUBLIC_ONLY: "1" } })
        .privateRoot,
    ).toBeNull();
    expect(() =>
      resolveRoots({
        engineDir,
        publicOnly: true,
        privateRoot: siblingPriv,
        env: {},
      }),
    ).toThrow(DescriptionError);
  });

  test("resolveRoots finds the private/ beside a release worktree, after dotfiles-private", () => {
    const base = makeTempDir("dotfiles-release-worktree-");
    const engineDir = path.join(base, "public");
    const found = (publicOnly?: boolean) =>
      resolveRoots({ engineDir, publicOnly, env: {} }).privateRoot;
    expect(found()).toBeNull();
    const release = path.join(base, "private", "setup");
    fs.mkdirSync(release, { recursive: true });
    expect(found()).toBe(release);
    expect(found(true)).toBeNull();
    const usual = path.join(base, "dotfiles-private", "setup");
    fs.mkdirSync(usual, { recursive: true });
    expect(found()).toBe(usual);
  });

  test("resolveRoots takes a folder named private beside a checkout of another name for somebody else's", () => {
    const base = makeTempDir("dotfiles-not-a-release-");
    fs.mkdirSync(path.join(base, "private", "setup"), { recursive: true });
    expect(
      resolveRoots({ engineDir: path.join(base, "dotfiles"), env: {} })
        .privateRoot,
    ).toBeNull();
  });

  test("scheduledCommand supports public-only (privateRoot: null) and --profile", () => {
    expect(
      scheduledCommand("/repo", null, "/bin/bun", {
        profile: "headless-linux",
      }),
    ).toEqual([
      "/bin/bun",
      path.join("/repo", "packages", "cli", "src", "index.ts"),
      "pull",
      "--root",
      "/repo",
      "--public-only",
      "--profile",
      "headless-linux",
      "--update",
      "--apply",
    ]);
  });

  test("schedule fails cleanly on Linux when systemd is unavailable and supports privateRoot: null", async () => {
    const p = new Pair();
    try {
      const sync = fakeSync(0);
      const heard = listener();
      const ending = await Effect.runPromise(
        schedule({
          root: p.public,
          privateRoot: null,
          profile: "headless-linux",
          install: true,
          home: p.home,
          platform: "linux",
          env: ENV,
          bun: "/bin/bun",
          user: "fixture",
          uid: 1000,
          say: heard.say,
          syncStdout: "inherit",
          hasSystemd: () => false,
        }).pipe(Effect.provide(sync.layer)),
      );
      expect(ending.exitCode).toBe(3);
      expect(ending.stop).toMatch(/systemd user services are unavailable/u);
      expect(sync.requests).toEqual([]);
      expect(fs.existsSync(path.join(p.home, ".config/systemd/user"))).toBe(
        false,
      );

      const sync2 = fakeSync(0);
      const ending2 = await Effect.runPromise(
        schedule({
          root: p.public,
          privateRoot: null,
          profile: "headless-linux",
          install: true,
          home: p.home,
          platform: "linux",
          env: ENV,
          bun: "/bin/bun",
          user: "fixture",
          uid: 1000,
          say: listener().say,
          syncStdout: "inherit",
          hasSystemd: () => true,
          register: () => Effect.void,
        }).pipe(Effect.provide(sync2.layer)),
      );
      expect(ending2.exitCode).toBe(0);
      expect(sync2.requests[0]?.privateRoot).toBeNull();
      expect(sync2.requests[0]?.profile).toBe("headless-linux");
    } finally {
      p.dispose();
    }
  });

  test("loadHostProfileForRoots loads starter profiles directly", () => {
    const home = makeTempDir("dotfiles-load-roots-");
    const profile = loadHostProfileForRoots({
      publicSetupRoot: path.join(REPO_ROOT, "setup"),
      privateSetupRoot: null,
      platform: "linux",
      wsl: false,
      home,
      cliProfile: "headless-linux",
      env: {},
    });
    expect(profile.id).toBe("headless-linux");
    expect(profile.capabilities).toEqual([]);
  });
});
