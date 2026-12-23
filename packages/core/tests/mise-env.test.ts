import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { makeTempDir, removeTempDir } from "@dotfiles/platform/testing";
import {
  ConfigurationItem,
  DeviceRoots,
  desiredConfigurations,
} from "../src/index.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const MISE = Bun.which("mise");

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/u.test(key) ? key : JSON.stringify(key);
}

function formatTomlValue(value: unknown): string {
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "boolean" || typeof value === "number") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => formatTomlValue(item)).join(", ")}]`;
  }
  if (isPlainRecord(value)) {
    const entries = Object.entries(value).map(
      ([k, v]) => `${formatTomlKey(k)} = ${formatTomlValue(v)}`,
    );
    return `{ ${entries.join(", ")} }`;
  }
  throw new Error(`Unsupported TOML value: ${String(value)}`);
}

function renderTomlSections(
  prefix: ReadonlyArray<string>,
  table: Record<string, unknown>,
  lines: Array<string>,
): void {
  const scalars: Array<readonly [string, unknown]> = [];
  const children: Array<readonly [string, Record<string, unknown>]> = [];
  for (const [k, v] of Object.entries(table)) {
    if (isPlainRecord(v)) {
      children.push([k, v]);
    } else {
      scalars.push([k, v]);
    }
  }
  if (prefix.length > 0 && scalars.length > 0) {
    lines.push(
      `[${prefix.map((segment) => formatTomlKey(segment)).join(".")}]`,
    );
    for (const [k, v] of scalars) {
      lines.push(`${formatTomlKey(k)} = ${formatTomlValue(v)}`);
    }
    lines.push("");
  }
  for (const [k, child] of children) {
    renderTomlSections([...prefix, k], child, lines);
  }
}

describe("MiseEnvironmentTests", () => {
  // Shells that have only mise's shims don't get the PATH entry in [env].
  test("the selected npm stands before node, so that a shim runs it and not node's own", () => {
    const parsed = Bun.TOML.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "config", "mise", "config.toml"),
        "utf8",
      ),
    );
    if (!isPlainRecord(parsed) || !isPlainRecord(parsed["tools"])) {
      throw new Error("config/mise/config.toml must contain a [tools] table");
    }
    const names = Object.keys(parsed["tools"]);
    expect(names).toContain("npm:npm");
    expect(names.indexOf("npm:npm")).toBeLessThan(names.indexOf("node"));
  });

  test.skipIf(MISE === null)(
    "shells keep their tools while the selected npm is not installed",
    () => {
      if (MISE === null) {
        return;
      }
      const parsed = Bun.TOML.parse(
        fs.readFileSync(
          path.join(REPO_ROOT, "config", "mise", "config.toml"),
          "utf8",
        ),
      );
      expect(isPlainRecord(parsed)).toBe(true);
      if (!isPlainRecord(parsed) || !isPlainRecord(parsed["env"])) {
        throw new Error("config/mise/config.toml must contain an [env] table");
      }

      const folder = makeTempDir("dotfiles-mise-");
      try {
        // mise compares MISE_CEILING_PATHS with its resolved working folder, so behind a link it reads past the
        // ceiling into the real home's config.
        const home = fs.realpathSync(folder);
        const configDir = path.join(home, ".config", "mise");
        fs.mkdirSync(configDir, { recursive: true });

        const lines: Array<string> = [];
        renderTomlSections(
          [],
          {
            tools: { "npm:npm": "0.0.0" },
            env: parsed["env"],
          },
          lines,
        );
        fs.writeFileSync(
          path.join(configDir, "config.toml"),
          `${lines.join("\n")}\n`,
          "utf8",
        );

        const environment: Record<string, string> = {};
        for (const [key, value] of Object.entries(process.env)) {
          if (!key.startsWith("MISE_") && value !== undefined) {
            environment[key] = value;
          }
        }
        // mise on Windows ignores HOME and USERPROFILE, so MISE_GLOBAL_CONFIG_ROOT moves config_root as well.
        Object.assign(environment, {
          HOME: home,
          USERPROFILE: home,
          MISE_CONFIG_DIR: configDir,
          MISE_CEILING_PATHS: home,
          MISE_OFFLINE: "1",
          MISE_GLOBAL_CONFIG_ROOT: home,
          MISE_DATA_DIR: path.join(home, "data"),
          MISE_STATE_DIR: path.join(home, "state"),
          MISE_CACHE_DIR: path.join(home, "cache"),
          MISE_SYSTEM_CONFIG_DIR: path.join(home, "system_config"),
        });

        const result = Bun.spawnSync([MISE, "env", "--json"], {
          cwd: home,
          env: environment,
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(result.exitCode).toBe(0);

        const pathKey =
          Object.keys(environment).find((k) => k.toUpperCase() === "PATH") ??
          "PATH";
        const inherited = new Set(
          (environment[pathKey] ?? "").split(path.delimiter),
        );
        const rawOut: unknown = JSON.parse(result.stdout.toString());
        if (!isPlainRecord(rawOut)) {
          throw new Error("mise env --json did not return an object");
        }
        const outPathKey =
          Object.keys(rawOut).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
        const outPathVal = rawOut[outPathKey];
        const outPathStr = typeof outPathVal === "string" ? outPathVal : "";
        const added = outPathStr
          .split(path.delimiter)
          .filter((entry) => entry.length > 0 && !inherited.has(entry));
        expect(added.filter((entry) => fs.existsSync(entry))).toEqual([]);
      } finally {
        removeTempDir(folder);
      }
    },
    120_000,
  );

  test.skipIf(MISE === null)(
    "sets BASH_ENV to config_root/.config/agent-env/bash-env when unset and preserves preset BASH_ENV",
    () => {
      if (MISE === null) {
        return;
      }
      const parsed = Bun.TOML.parse(
        fs.readFileSync(
          path.join(REPO_ROOT, "config", "mise", "config.toml"),
          "utf8",
        ),
      );
      expect(isPlainRecord(parsed)).toBe(true);
      if (!isPlainRecord(parsed) || !isPlainRecord(parsed["env"])) {
        throw new Error("config/mise/config.toml must contain an [env] table");
      }

      const folder = makeTempDir("dotfiles-mise-");
      try {
        const home = fs.realpathSync(folder);
        const configDir = path.join(home, ".config", "mise");
        fs.mkdirSync(configDir, { recursive: true });

        const lines: Array<string> = [];
        renderTomlSections(
          [],
          {
            tools: { "npm:npm": "0.0.0" },
            env: parsed["env"],
          },
          lines,
        );
        fs.writeFileSync(
          path.join(configDir, "config.toml"),
          `${lines.join("\n")}\n`,
          "utf8",
        );

        const baseEnv: Record<string, string> = {};
        for (const [key, value] of Object.entries(process.env)) {
          if (
            !key.startsWith("MISE_") &&
            key.toUpperCase() !== "BASH_ENV" &&
            value !== undefined
          ) {
            baseEnv[key] = value;
          }
        }
        Object.assign(baseEnv, {
          HOME: home,
          USERPROFILE: home,
          MISE_CONFIG_DIR: configDir,
          MISE_CEILING_PATHS: home,
          MISE_OFFLINE: "1",
          MISE_GLOBAL_CONFIG_ROOT: home,
          MISE_DATA_DIR: path.join(home, "data"),
          MISE_STATE_DIR: path.join(home, "state"),
          MISE_CACHE_DIR: path.join(home, "cache"),
          MISE_SYSTEM_CONFIG_DIR: path.join(home, "system_config"),
        });

        // 1. Unset BASH_ENV resolves to <home>/.config/agent-env/bash-env
        const unsetResult = Bun.spawnSync([MISE, "env", "--json"], {
          cwd: home,
          env: baseEnv,
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(unsetResult.exitCode).toBe(0);
        const unsetOut: unknown = JSON.parse(unsetResult.stdout.toString());
        if (!isPlainRecord(unsetOut)) {
          throw new Error("mise env --json did not return an object");
        }
        expect(typeof unsetOut["BASH_ENV"]).toBe("string");
        expect(path.resolve(String(unsetOut["BASH_ENV"]))).toBe(
          path.resolve(home, ".config", "agent-env", "bash-env"),
        );

        // 2. Preset BASH_ENV is preserved verbatim
        const preset = path.join(home, "caller-bash-env");
        const presetResult = Bun.spawnSync([MISE, "env", "--json"], {
          cwd: home,
          env: { ...baseEnv, BASH_ENV: preset },
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(presetResult.exitCode).toBe(0);
        const presetOut: unknown = JSON.parse(presetResult.stdout.toString());
        if (!isPlainRecord(presetOut)) {
          throw new Error("mise env --json did not return an object");
        }
        expect(presetOut["BASH_ENV"]).toBe(preset);

        // 3. Explicit empty BASH_ENV="" is preserved rather than overwritten
        const emptyResult = Bun.spawnSync([MISE, "env", "--json"], {
          cwd: home,
          env: { ...baseEnv, BASH_ENV: "" },
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(emptyResult.exitCode).toBe(0);
        const emptyOut: unknown = JSON.parse(emptyResult.stdout.toString());
        if (!isPlainRecord(emptyOut)) {
          throw new Error("mise env --json did not return an object");
        }
        expect(emptyOut["BASH_ENV"]).toBe("");
      } finally {
        removeTempDir(folder);
      }
    },
    120_000,
  );

  test("desiredConfigurations emits mise [settings] fields and rejects unknown top-level tables", () => {
    const folder = makeTempDir("dotfiles-mise-config-");
    try {
      const home = fs.realpathSync(folder);
      const roots = DeviceRoots.current({ home, engine: REPO_ROOT });
      const items = desiredConfigurations({
        publicRoot: REPO_ROOT,
        privateRoot: null,
        roots,
        platform: "linux",
        environ: {},
      });
      const miseItem = items.find(
        (item) =>
          ConfigurationItem.$is("TomlConfiguration")(item) &&
          item.name === "mise-tools",
      );
      expect(miseItem).toBeDefined();
      if (
        miseItem === undefined ||
        !ConfigurationItem.$is("TomlConfiguration")(miseItem)
      ) {
        throw new Error("expected mise-tools TomlConfiguration");
      }
      expect(miseItem.fields).toContainEqual([
        ["settings", "idiomatic_version_file_enable_tools"],
        ["bun"],
      ]);

      const badPub = path.join(home, "bad-pub");
      fs.mkdirSync(path.join(badPub, "config", "mise"), { recursive: true });
      fs.writeFileSync(
        path.join(badPub, "config", "mise", "config.toml"),
        '[tools]\nbun = "1.5.0"\n\n[unexpected]\nfoo = true\n',
        "utf8",
      );
      expect(() =>
        desiredConfigurations({
          publicRoot: badPub,
          privateRoot: null,
          roots,
          platform: "linux",
          environ: {},
        }),
      ).toThrow(/tools table and optional env and settings tables/u);
    } finally {
      removeTempDir(folder);
    }
  });

  // rustup's own programs run its default version wherever RUSTUP_TOOLCHAIN is not set.
  test.skipIf(MISE === null || process.platform === "win32")(
    "the selected Rust becomes rustup's default when it is installed, and again when it already was",
    () => {
      if (MISE === null) {
        return;
      }
      const parsed = Bun.TOML.parse(
        fs.readFileSync(
          path.join(REPO_ROOT, "config", "mise", "config.toml"),
          "utf8",
        ),
      );
      if (
        !isPlainRecord(parsed) ||
        !isPlainRecord(parsed["tools"]) ||
        !isPlainRecord(parsed["tools"]["rust"])
      ) {
        throw new Error("config/mise/config.toml must give rust as a table");
      }
      const { rust } = parsed["tools"];
      const folder = makeTempDir("dotfiles-mise-rust-");
      try {
        const home = fs.realpathSync(folder);
        const config = path.join(home, ".config", "mise", "config.toml");
        const calls = path.join(home, "calls");
        const cargoBin = path.join(home, "cargo", "bin");
        for (const dir of [path.dirname(config), cargoBin]) {
          fs.mkdirSync(dir, { recursive: true });
        }
        fs.mkdirSync(path.join(home, "rustup"));
        fs.writeFileSync(path.join(home, "rustup", "settings.toml"), "");
        for (const name of ["rustup", "rustc", "cargo"]) {
          fs.writeFileSync(
            path.join(cargoBin, name),
            `#!/bin/sh\necho "${name} $*" >> '${calls}'\ncase "$*" in "show profile") echo minimal ;; "component list"*) printf 'cargo\\nrust-std\\nrustc\\n' ;; esac\n`,
            { mode: 0o755 },
          );
        }
        const install = (version: string) => {
          fs.writeFileSync(calls, "");
          fs.writeFileSync(
            config,
            `[tools]\nrust = ${formatTomlValue({ ...rust, version })}\n`,
          );
          const result = Bun.spawnSync([MISE, "--cd", home, "install"], {
            cwd: home,
            env: {
              HOME: home,
              PATH: "/usr/bin:/bin",
              CARGO_HOME: path.join(home, "cargo"),
              RUSTUP_HOME: path.join(home, "rustup"),
              MISE_CEILING_PATHS: home,
              MISE_OFFLINE: "1",
              MISE_SYSTEM_CONFIG_DIR: path.join(home, "system_config"),
              MISE_YES: "1",
            },
            stdout: "pipe",
            stderr: "pipe",
          });
          expect(result.exitCode, result.stderr.toString()).toBe(0);
          return fs
            .readFileSync(calls, "utf8")
            .split("\n")
            .filter((line) =>
              /^rustup (?:default|toolchain install)/u.test(line),
            )
            .map((line) => line.split(" ").slice(0, 4).join(" "));
        };
        for (const version of ["1.100.0", "1.100.1"]) {
          expect(install(version)).toEqual([
            `rustup toolchain install ${version}`,
            `rustup default ${version}`,
          ]);
        }
        expect(install("1.100.1")).toEqual(["rustup default 1.100.1"]);
      } finally {
        removeTempDir(folder);
      }
    },
  );

  test("the command that sets rustup's default gives cmd the installed version on Windows", () => {
    const [, command] =
      /^rust = .* run = "(.*?)"/mu.exec(
        fs.readFileSync(
          path.join(REPO_ROOT, "config", "mise", "config.toml"),
          "utf8",
        ),
      ) ?? [];
    const onWindows = command?.replace(
      /\{% if os\(\) == 'windows' %\}(.*)\{% else %\}.*\{% endif %\}/u,
      "$1",
    );
    const variables: Record<string, string> = { MISE_TOOL_VERSION: "1.100.1" };
    const result =
      process.platform === "win32"
        ? Bun.spawnSync(["cmd", "/c", `echo ${onWindows}`], {
            env: { ...process.env, ...variables },
          })
            .stdout.toString()
            .trim()
        : onWindows?.replace(
            /%(\w+)%/gu,
            (whole, name: string) => variables[name] ?? whole,
          );
    expect(result).toBe("rustup default 1.100.1");
  });

  test.skipIf(MISE === null)(
    "switches Bun to package.json packageManager and falls back to the global pin when absent or non-Bun",
    () => {
      if (MISE === null) {
        return;
      }
      const parsed = Bun.TOML.parse(
        fs.readFileSync(
          path.join(REPO_ROOT, "config", "mise", "config.toml"),
          "utf8",
        ),
      );
      if (
        !isPlainRecord(parsed) ||
        !isPlainRecord(parsed["settings"]) ||
        !isPlainRecord(parsed["tools"]) ||
        typeof parsed["tools"]["bun"] !== "string"
      ) {
        throw new Error(
          "config/mise/config.toml must define [tools].bun and [settings]",
        );
      }
      const globalBun = parsed["tools"]["bun"];
      const otherBun = globalBun === "1.4.5" ? "1.5.0" : "1.4.5";

      const folder = makeTempDir("dotfiles-mise-bun-switch-");
      try {
        const home = fs.realpathSync(folder);
        const configDir = path.join(home, ".config", "mise");
        const repoOther = path.join(home, "repo-other-bun");
        const repoPnpm = path.join(home, "repo-pnpm");
        const repoNone = path.join(home, "repo-none");
        for (const dir of [configDir, repoOther, repoPnpm, repoNone]) {
          fs.mkdirSync(dir, { recursive: true });
        }

        const lines: Array<string> = [];
        renderTomlSections(
          [],
          {
            tools: { bun: globalBun },
            settings: parsed["settings"],
          },
          lines,
        );
        fs.writeFileSync(
          path.join(configDir, "config.toml"),
          `${lines.join("\n")}\n`,
          "utf8",
        );
        fs.writeFileSync(
          path.join(repoOther, "package.json"),
          JSON.stringify({ packageManager: `bun@${otherBun}` }),
          "utf8",
        );
        fs.writeFileSync(
          path.join(repoPnpm, "package.json"),
          JSON.stringify({ packageManager: "pnpm@12.30.1" }),
          "utf8",
        );
        fs.writeFileSync(
          path.join(repoNone, "package.json"),
          JSON.stringify({ name: "no-pm" }),
          "utf8",
        );

        const environment: Record<string, string> = {};
        for (const [key, value] of Object.entries(process.env)) {
          if (!key.startsWith("MISE_") && value !== undefined) {
            environment[key] = value;
          }
        }
        Object.assign(environment, {
          HOME: home,
          USERPROFILE: home,
          MISE_CONFIG_DIR: configDir,
          MISE_CEILING_PATHS: home,
          MISE_OFFLINE: "1",
          MISE_GLOBAL_CONFIG_ROOT: home,
          MISE_DATA_DIR: path.join(home, "data"),
          MISE_STATE_DIR: path.join(home, "state"),
          MISE_CACHE_DIR: path.join(home, "cache"),
          MISE_SYSTEM_CONFIG_DIR: path.join(home, "system_config"),
        });

        const readSelectedBun = (cwd: string) => {
          const result = Bun.spawnSync(
            [MISE, "ls", "--current", "--json", "bun"],
            {
              cwd,
              env: environment,
              stdout: "pipe",
              stderr: "pipe",
            },
          );
          expect(result.exitCode, result.stderr.toString()).toBe(0);
          const raw: unknown = JSON.parse(result.stdout.toString());
          if (!Array.isArray(raw) || !isPlainRecord(raw[0])) {
            throw new Error(
              "mise ls --current --json bun returned unexpected output",
            );
          }
          const source = raw[0]["source"];
          return {
            requestedVersion: raw[0]["requested_version"],
            sourceType: isPlainRecord(source) ? source["type"] : undefined,
          };
        };

        expect(readSelectedBun(repoOther)).toEqual({
          requestedVersion: otherBun,
          sourceType: "idiomatic-version-file",
        });
        expect(readSelectedBun(repoPnpm)).toEqual({
          requestedVersion: globalBun,
          sourceType: "mise.toml",
        });
        expect(readSelectedBun(repoNone)).toEqual({
          requestedVersion: globalBun,
          sourceType: "mise.toml",
        });
      } finally {
        removeTempDir(folder);
      }
    },
    120_000,
  );
});
