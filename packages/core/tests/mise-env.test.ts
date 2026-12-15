import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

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

      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-mise-"));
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
        fs.rmSync(folder, { recursive: true, force: true });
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

      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-mise-"));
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
        fs.rmSync(folder, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
