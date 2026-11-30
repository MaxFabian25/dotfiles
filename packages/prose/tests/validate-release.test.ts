import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Predicate, Schema } from "effect";
import {
  compareCodePoints,
  parseJson,
  readCsv,
  validate,
} from "../scripts/validate-release.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const SCRIPT = path.join(ROOT, "scripts/validate-release.ts");
const REFERENCES = "skills/prose/references";
const TERMINOLOGY = `${REFERENCES}/terminology-records.csv`;
const AUTHORITIES = `${REFERENCES}/source-authorities.csv`;
const DECISIONS = `${REFERENCES}/google-developer-documentation-word-list-decisions.csv`;
const ENTRIES = `${REFERENCES}/google-developer-documentation-word-list-entries.csv`;
const GOOGLE_PAGES = `${REFERENCES}/google-developer-documentation-pages.csv`;

type Row = Record<string, string>;

let parent = "";
let cloneIndex = 0;

beforeEach(() => {
  parent = fs.mkdtempSync(path.join(os.tmpdir(), "prose-validate-"));
  cloneIndex = 0;
});

afterEach(() => {
  fs.rmSync(parent, { recursive: true, force: true });
});

const cloneSource = (name = "copy"): string => {
  cloneIndex += 1;
  const destination = path.join(parent, `${name}-${String(cloneIndex)}`);
  fs.cpSync(path.join(ROOT, "plugin"), destination, {
    recursive: true,
    verbatimSymlinks: true,
  });
  return destination;
};

const codes = (root: string, installed?: string) =>
  Effect.map(
    validate(root, installed),
    (findings) => new Set(findings.map((item) => item.code)),
  );

const unreachable = (root: string) =>
  Effect.map(
    validate(root),
    (findings) =>
      new Set(
        findings
          .filter((item) => item.code === "reference-unreachable")
          .map((item) => item.path),
      ),
  );

const readText = (file: string): string => fs.readFileSync(file, "utf8");
const writeText = (file: string, text: string) => {
  fs.writeFileSync(file, text, "utf8");
};
const appendText = (file: string, text: string) => {
  writeText(file, readText(file) + text);
};

const writeJson = (file: string, value: unknown) => {
  writeText(file, `${JSON.stringify(value, null, 2)}\n`);
};

interface Manifest {
  readonly [key: string]: unknown;
  readonly name: string;
  readonly version: string;
}

const isManifest = (value: unknown): value is Manifest =>
  Predicate.isObject(value) &&
  "name" in value &&
  "version" in value &&
  Predicate.isString(value.name) &&
  Predicate.isString(value.version);

const readManifest = (file: string): Manifest => {
  const value: unknown = JSON.parse(readText(file));
  if (!isManifest(value)) {
    throw new TypeError(`${file} is not a plugin manifest`);
  }
  return value;
};

/** Rows as Python's csv.DictReader reads them. */
const readRows = (file: string): Array<Row> => {
  const [header = [], ...records] = readCsv(readText(file)) ?? [];
  return records
    .filter((record) => record.length > 0)
    .map((record) =>
      Object.fromEntries(
        header.map((field, index) => [field, record[index] ?? ""]),
      ),
    );
};

const quoteCsv = (value: string): string =>
  /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;

/** Python's csv.DictWriter: minimal quoting, CRLF, extra keys ignored. */
const writeRows = (
  file: string,
  rows: ReadonlyArray<Row>,
  fields: ReadonlyArray<string> = Object.keys(rows[0] ?? {}),
) => {
  const lines = [fields, ...rows.map((row) => fields.map((f) => row[f] ?? ""))];
  writeText(
    file,
    lines.map((line) => `${line.map(quoteCsv).join(",")}\r\n`).join(""),
  );
};

const firstRow = (rows: ReadonlyArray<Row>): Row => {
  const [row] = rows;
  if (row === undefined) {
    throw new TypeError("register has no rows");
  }
  return row;
};

const run = (args: ReadonlyArray<string>) => {
  const completed = Bun.spawnSync([process.execPath, SCRIPT, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: completed.exitCode,
    stdout: completed.stdout.toString(),
    stderr: completed.stderr.toString(),
  };
};

const decodeReport = Schema.decodeUnknownSync(
  Schema.Struct({
    schema_version: Schema.Literal(1),
    checks_passed: Schema.Boolean,
    findings: Schema.Array(
      Schema.Struct({
        code: Schema.String,
        path: Schema.String,
        message: Schema.String,
        line: Schema.optionalKey(Schema.Int),
      }),
    ),
  }),
  { onExcessProperty: "error" },
);

const runTest = (name: string, body: () => Effect.Effect<void>) => {
  test(name, () => Effect.runPromise(body()), 60_000);
};

describe("validate-release", () => {
  runTest("missing terminology source join is rejected", () =>
    Effect.gen(function* () {
      const root = cloneSource();
      const file = path.join(root, TERMINOLOGY);
      const rows = readRows(file);
      firstRow(rows)["source_id"] = "AUTH-MISSING";
      writeRows(file, rows);
      expect(yield* codes(root)).toContain("terminology-source-missing");
    }),
  );

  runTest("duplicate terminology id is rejected", () =>
    Effect.gen(function* () {
      const root = cloneSource();
      const file = path.join(root, TERMINOLOGY);
      const rows = readRows(file);
      rows.push(firstRow(rows));
      writeRows(file, rows);
      expect(yield* codes(root)).toContain("terminology-register-invalid");
    }),
  );

  runTest("malformed register headers are rejected", () =>
    Effect.gen(function* () {
      for (const problem of ["missing", "duplicate", "extra"] as const) {
        const root = cloneSource();
        const file = path.join(root, TERMINOLOGY);
        const rows = readRows(file);
        const original = Object.keys(firstRow(rows));
        const fields =
          problem === "missing"
            ? original.slice(1)
            : [
                ...original,
                problem === "duplicate" ? (original[0] ?? "") : "unsupported",
              ];
        writeRows(file, rows, fields);
        expect(yield* codes(root)).toContain("terminology-register-invalid");
      }
    }),
  );

  runTest("csv column order and quoting do not change meaning", () =>
    Effect.gen(function* () {
      const root = cloneSource();
      const directory = path.join(root, REFERENCES);
      for (const name of fs.readdirSync(directory)) {
        if (name.endsWith(".csv")) {
          const file = path.join(directory, name);
          const rows = readRows(file);
          writeRows(file, rows, Object.keys(firstRow(rows)).reverse());
        }
      }
      expect(yield* codes(root)).toEqual(new Set());
    }),
  );

  runTest("missing google decision join is rejected", () =>
    Effect.gen(function* () {
      const root = cloneSource();
      const file = path.join(root, ENTRIES);
      const rows = readRows(file);
      firstRow(rows)["decision_ids"] = "GWL-99999999";
      writeRows(file, rows);
      expect(yield* codes(root)).toContain("google-register-invalid");
    }),
  );

  runTest(
    "google decision destinations accept files, headings and authorities",
    () =>
      Effect.gen(function* () {
        const root = cloneSource();
        const references = path.join(root, REFERENCES);
        writeText(
          path.join(references, "destination.md"),
          "# Destination heading\n\n## Ændringer\n",
        );
        const file = path.join(root, DECISIONS);
        const rows = readRows(file);
        firstRow(rows)["destinations"] = [
          "references/destination.md",
          "references/destination.md#destination-heading",
          "references/destination.md#ændringer",
          "host-or-project-authority",
        ].join(";");
        writeRows(file, rows);
        expect(yield* codes(root)).not.toContain("google-register-invalid");
      }),
  );

  runTest(
    "google decision destinations reject invalid paths and headings",
    () =>
      Effect.gen(function* () {
        const root = cloneSource();
        writeText(
          path.join(root, REFERENCES, "destination.md"),
          "# Destination heading\n",
        );
        const file = path.join(root, DECISIONS);
        const rows = readRows(file);
        for (const destination of [
          "references/destination.md#missing-heading",
          "references/destination.md#",
          "references/destination.md#destination-heading#extra",
          "references/missing.md",
          "references/missing.md#destination-heading",
          "references/../references/destination.md#destination-heading",
          "references//destination.md#destination-heading",
          "./references/destination.md#destination-heading",
          "/references/destination.md#destination-heading",
          "references\\destination.md#destination-heading",
          "references/destination.md?query#destination-heading",
          "references/%64estination.md#destination-heading",
          "references/destination.md#destination%2Dheading",
          "https://example.com/destination.md#destination-heading",
        ]) {
          firstRow(rows)["destinations"] = destination;
          writeRows(file, rows);
          expect(yield* codes(root)).toContain("google-register-invalid");
        }
      }),
  );

  runTest("research rationale references must resolve", () =>
    Effect.gen(function* () {
      const root = cloneSource();
      appendText(
        path.join(root, REFERENCES, "source-evidence/research-corpus.md"),
        "\nRationale cites `AUTH-AUDIT-MISSING`.\n",
      );
      expect(yield* codes(root)).toContain("research-source-missing");
    }),
  );

  runTest("generated cache is rejected", () =>
    Effect.gen(function* () {
      const root = cloneSource();
      const cache = path.join(root, "__pycache__");
      fs.mkdirSync(cache);
      fs.writeFileSync(path.join(cache, "generated.pyc"), "cache");
      expect(yield* codes(root)).toContain("generated-cache-present");
    }),
  );

  runTest("symlink is rejected", () =>
    Effect.gen(function* () {
      const root = cloneSource();
      const outside = path.join(parent, "outside.md");
      writeText(outside, "outside\n");
      fs.symlinkSync(outside, path.join(root, "skills/prose/outside.md"));
      expect(yield* codes(root)).toContain("symlink-forbidden");
    }),
  );

  runTest("default host hook configuration is rejected", () =>
    Effect.gen(function* () {
      for (const relative of ["hooks/hooks.json", "Hooks/Hooks.json"]) {
        const root = cloneSource();
        const hook = path.join(root, relative);
        fs.mkdirSync(path.dirname(hook));
        writeJson(hook, { hooks: { SessionStart: [] } });
        expect(yield* codes(root)).toContain("hook-artifact-present");
      }
    }),
  );

  runTest("manifest hook field is rejected", () =>
    Effect.gen(function* () {
      const root = cloneSource();
      const manifest = path.join(root, ".codex-plugin/plugin.json");
      writeJson(manifest, { ...readManifest(manifest), hooks: "./hooks.json" });
      expect(yield* codes(root)).toContain("manifest-hook-forbidden");
    }),
  );

  runTest("extra skill directory is rejected", () =>
    Effect.gen(function* () {
      const root = cloneSource();
      fs.mkdirSync(path.join(root, "skills/extra"));
      expect(yield* codes(root)).toContain("unexpected-skill-directory");
    }),
  );

  runTest("missing skill directory is rejected", () =>
    Effect.gen(function* () {
      const root = cloneSource();
      fs.rmSync(path.join(root, "skills/prose-maintainer"), {
        recursive: true,
      });
      expect(yield* codes(root)).toContain("required-skill-directory-missing");
    }),
  );

  runTest("installed payload drift is rejected", () =>
    Effect.gen(function* () {
      const source = cloneSource("source");
      const installed = cloneSource("installed");
      appendText(path.join(installed, "skills/prose/SKILL.md"), "\nDrift.\n");
      expect(yield* codes(source, installed)).toContain(
        "payload-digest-mismatch",
      );
    }),
  );

  runTest("installed payload drift of the same length is rejected", () =>
    Effect.gen(function* () {
      const source = cloneSource("source");
      const installed = cloneSource("installed");
      const skill = path.join(installed, "skills/prose/SKILL.md");
      const bytes = fs.readFileSync(skill);
      bytes[bytes.length - 1] = (bytes.at(-1) ?? 0) ^ 1;
      fs.writeFileSync(skill, bytes);
      expect(yield* codes(source, installed)).toContain(
        "payload-digest-mismatch",
      );
    }),
  );

  runTest("installed file set must match source", () =>
    Effect.gen(function* () {
      for (const change of ["missing", "extra"] as const) {
        const source = cloneSource("source");
        const installed = cloneSource("installed");
        if (change === "missing") {
          fs.unlinkSync(
            path.join(installed, "skills/prose/agents/openai.yaml"),
          );
        } else {
          writeText(path.join(installed, "extra.txt"), "Extra payload.\n");
        }
        expect(yield* codes(source, installed)).toContain(
          "payload-file-set-mismatch",
        );
      }
    }),
  );

  runTest("installed VCS metadata is rejected", () =>
    Effect.gen(function* () {
      const source = cloneSource("source");
      const installed = cloneSource("installed");
      const gitDirectory = path.join(installed, ".git");
      fs.mkdirSync(gitDirectory);
      writeText(path.join(gitDirectory, "HEAD"), "ref: refs/heads/main\n");
      expect(yield* codes(source, installed)).toContain("git-residue");
    }),
  );

  runTest("exact installed payload passes", () =>
    Effect.gen(function* () {
      const source = cloneSource("source");
      const installed = cloneSource("installed");
      expect(yield* validate(source, installed)).toEqual([]);
    }),
  );

  /** Claude's aligned copy: the source skills with a .claude-plugin manifest. */
  const claudeCopy = (source: string, manifest: Row = {}): string => {
    const installed = cloneSource("claude");
    fs.rmSync(path.join(installed, ".codex-plugin"), { recursive: true });
    const codex = readManifest(path.join(source, ".codex-plugin/plugin.json"));
    const version = `${codex.version.split("+")[0] ?? ""}+codex-aligned.81f941768923`;
    fs.mkdirSync(path.join(installed, ".claude-plugin"));
    writeJson(path.join(installed, ".claude-plugin/plugin.json"), {
      name: codex.name,
      version,
      ...manifest,
    });
    writeJson(path.join(installed, ".claude-plugin/codex-alignment.json"), {});
    return installed;
  };

  runTest("claude layout compares skills and manifest", () =>
    Effect.gen(function* () {
      const source = cloneSource("source");
      expect(yield* validate(source, claudeCopy(source))).toEqual([]);
      expect(
        yield* codes(source, claudeCopy(source, { version: "0.0.1+x" })),
      ).toContain("installed-manifest-mismatch");
      const drifted = claudeCopy(source);
      writeText(path.join(drifted, "skills/prose/SKILL.md"), "Drift.\n");
      expect(yield* codes(source, drifted)).toContain(
        "payload-digest-mismatch",
      );
    }),
  );

  const applyExplicitPolicy = (
    source: string,
    installed: string,
    claude: boolean,
  ) => {
    const manifest = readManifest(
      path.join(source, ".codex-plugin/plugin.json"),
    );
    writeJson(path.join(installed, ".dotfiles-policy.json"), {
      schema: 2,
      upstream_version: manifest.version,
      upstream_digest: "sha256:0000",
      explicit: ["prose-maintainer"],
    });
    const yamlPath = path.join(
      installed,
      "skills/prose-maintainer/agents/openai.yaml",
    );
    writeText(
      yamlPath,
      readText(yamlPath).replace(
        "allow_implicit_invocation: true",
        "allow_implicit_invocation: false",
      ),
    );
    if (claude) {
      const skillPath = path.join(
        installed,
        "skills/prose-maintainer/SKILL.md",
      );
      const lines = readText(skillPath).split(/(?<=\n)/);
      const close = lines.findIndex(
        (line, index) => index > 0 && line.trim() === "---",
      );
      lines.splice(close, 0, "disable-model-invocation: true\n");
      writeText(skillPath, lines.join(""));
    } else {
      writeJson(path.join(installed, ".codex-plugin/plugin.json"), {
        ...manifest,
        version: `${manifest.version}.explicit.20fd446f2f9db1ad`,
      });
    }
  };

  runTest("dotfiles explicit policy installs pass and fail closed", () =>
    Effect.gen(function* () {
      const source = cloneSource("source");
      const codexInstalled = cloneSource("codex-explicit");
      applyExplicitPolicy(source, codexInstalled, false);
      expect(yield* validate(source, codexInstalled)).toEqual([]);

      const claudeInstalled = claudeCopy(source);
      applyExplicitPolicy(source, claudeInstalled, true);
      expect(yield* validate(source, claudeInstalled)).toEqual([]);

      // Tampering with an explicit skill body still fails closed.
      const tampered = claudeCopy(source);
      applyExplicitPolicy(source, tampered, true);
      appendText(
        path.join(tampered, "skills/prose-maintainer/SKILL.md"),
        "\nDrift.\n",
      );
      expect(yield* codes(source, tampered)).toContain(
        "payload-digest-mismatch",
      );

      // Wrong upstream_version in .dotfiles-policy.json fails closed.
      const badPolicy = cloneSource("codex-bad-policy");
      applyExplicitPolicy(source, badPolicy, false);
      writeJson(path.join(badPolicy, ".dotfiles-policy.json"), {
        schema: 2,
        upstream_version: "0.0.1+stale",
        explicit: ["prose-maintainer"],
      });
      expect(yield* codes(source, badPolicy)).toContain(
        "installed-policy-invalid",
      );
    }),
  );

  runTest("missing source evidence file is rejected", () =>
    Effect.gen(function* () {
      const root = cloneSource();
      const register = path.join(root, AUTHORITIES);
      const rows = readRows(register);
      firstRow(rows)["evidence_record"] = "source-evidence/missing.md#missing";
      writeRows(register, rows);
      expect(yield* codes(root)).toContain("source-evidence-record-missing");
    }),
  );

  runTest("missing source evidence anchor is rejected", () =>
    Effect.gen(function* () {
      const root = cloneSource();
      const register = path.join(root, AUTHORITIES);
      const rows = readRows(register);
      const row = firstRow(rows);
      const evidence = (row["evidence_record"] ?? "").split("#")[0] ?? "";
      row["evidence_record"] = `${evidence}#missing-heading`;
      writeRows(register, rows);
      expect(yield* codes(root)).toContain("source-evidence-anchor-missing");
    }),
  );

  runTest("cli json is structured", () =>
    Effect.sync(() => {
      const completed = run(["--source", path.join(ROOT, "plugin"), "--json"]);
      expect(completed.exitCode).toBe(0);
      expect(JSON.parse(completed.stdout)).toEqual({
        schema_version: 1,
        checks_passed: true,
        findings: [],
      });
    }),
  );

  runTest("local links resolve targets and heading anchors", () =>
    Effect.gen(function* () {
      const root = cloneSource();
      const directory = path.join(root, REFERENCES);
      const target = path.join(directory, "linked target.md");
      writeText(
        target,
        "# A *styled* `heading`\n\n" +
          "Setext title\n============\n\n" +
          "# Repeated\n\n# Repeated\n\n# Straße og é\n",
      );
      writeText(
        path.join(directory, "link-example.md"),
        "[Inline](linked%20target.md#a-styled-heading)\n\n" +
          "[Reference][target]\n\n" +
          "[target]: linked%20target.md#setext-title\n\n" +
          "[Repeated](linked%20target.md#repeated-1)\n\n" +
          "[Unicode](linked%20target.md#straße-og-é)\n\n" +
          "`[Literal](absent.md)`\n\n" +
          "```markdown\n[Literal](absent.md)\n```\n",
      );
      appendText(
        path.join(root, "skills/prose/SKILL.md"),
        "\n[Link example](references/link-example.md)\n",
      );
      writeText(
        path.join(directory, "source-evidence/unicode.md"),
        "# Straße og é\n",
      );
      const register = path.join(root, AUTHORITIES);
      const rows = readRows(register);
      firstRow(rows)["evidence_record"] =
        "source-evidence/unicode.md#straße-og-é";
      writeRows(register, rows);
      expect(yield* codes(root)).toEqual(new Set());
      writeText(target, "# Different heading\n");
      expect(yield* codes(root)).toContain("markdown-anchor-missing");
      fs.unlinkSync(target);
      expect(yield* codes(root)).toContain("markdown-link-missing");
    }),
  );

  runTest("only rendered headings supply anchors", () =>
    Effect.gen(function* () {
      const root = cloneSource();
      writeText(
        path.join(root, REFERENCES, "link-example.md"),
        "[Heading](#example)\n\n```markdown\n# Example\n```\n",
      );
      expect(yield* codes(root)).toContain("markdown-anchor-missing");
    }),
  );

  runTest("images and unsafe local links are checked", () =>
    Effect.gen(function* () {
      for (const [markup, expected] of [
        ["![Missing image](absent.svg)\n", "markdown-link-missing"],
        ["[Outside](../../../../outside.md)\n", "markdown-link-invalid"],
      ] as const) {
        const root = cloneSource();
        writeText(path.join(root, REFERENCES, "link-example.md"), markup);
        expect(yield* codes(root)).toContain(expected);
      }
    }),
  );

  runTest("reference files must be reachable from their skill", () =>
    Effect.gen(function* () {
      const root = cloneSource();
      const references = path.join(root, "skills/charts/references");
      writeText(
        path.join(references, "first.md"),
        "# First\n\nSee the [second reference](second.md).\n",
      );
      writeText(path.join(references, "second.md"), "# Second\n");
      const both = new Set([
        "skills/charts/references/first.md",
        "skills/charts/references/second.md",
      ]);
      expect(yield* unreachable(root)).toEqual(both);
      appendText(
        path.join(root, "skills/decks/SKILL.md"),
        "\nSee [first](../charts/references/first.md).\n",
      );
      expect(yield* unreachable(root)).toEqual(both);
      appendText(
        path.join(root, "skills/charts/SKILL.md"),
        "\nSee [first](references/first.md).\n",
      );
      expect(yield* codes(root)).toEqual(new Set());
    }),
  );

  runTest(
    "evidence records named by the authority register are reachable",
    () =>
      Effect.gen(function* () {
        const root = cloneSource();
        writeText(
          path.join(root, REFERENCES, "source-evidence/new-family.md"),
          "# New family\n",
        );
        expect(yield* unreachable(root)).toEqual(
          new Set([`${REFERENCES}/source-evidence/new-family.md`]),
        );
        const register = path.join(root, AUTHORITIES);
        const rows = readRows(register);
        rows.push({
          ...firstRow(rows),
          authority_id: "AUTH-NEW-FAMILY",
          evidence_record: "source-evidence/new-family.md#new-family",
        });
        writeRows(register, rows);
        expect(yield* codes(root)).toEqual(new Set());
      }),
  );

  runTest("malformed manifest is rejected by public cli", () =>
    Effect.sync(() => {
      for (const contents of [
        '{"name":',
        "[]",
        '{"name":"prose","name":"other"}',
      ]) {
        const root = cloneSource();
        const relative = ".codex-plugin/plugin.json";
        writeText(path.join(root, relative), contents);
        const completed = run(["--source", root, "--json"]);
        const payload = decodeReport(JSON.parse(completed.stdout));
        expect(completed.exitCode).not.toBe(0);
        expect(payload.checks_passed).toBe(false);
        expect(
          payload.findings.some(
            (item) => item.path === relative && item.message !== "",
          ),
        ).toBe(true);
      }
    }),
  );

  // Built from parts, as the validator builds them, so this file holds no host path.
  for (const text of [
    ["/", "Users", "/someone/notes.md"].join(""),
    ["FILE", "://etc/hosts"].join(""),
  ]) {
    runTest(`host path ${text} is rejected`, () =>
      Effect.gen(function* () {
        const root = cloneSource();
        appendText(path.join(root, "skills/prose/SKILL.md"), `\n${text}\n`);
        expect(yield* codes(root)).toContain("absolute-path-forbidden");
      }),
    );
  }

  runTest("malformed google page id is rejected", () =>
    Effect.gen(function* () {
      const root = cloneSource();
      const file = path.join(root, GOOGLE_PAGES);
      const rows = readRows(file);
      firstRow(rows)["page_id"] = "NOT-A-PAGE-ID";
      writeRows(file, rows);
      expect(yield* codes(root)).toContain("google-register-invalid");
    }),
  );

  runTest("malformed terminology source id is rejected", () =>
    Effect.gen(function* () {
      const root = cloneSource();
      const file = path.join(root, TERMINOLOGY);
      const rows = readRows(file);
      firstRow(rows)["source_id"] = "LOCAL-lower case";
      writeRows(file, rows);
      expect(yield* codes(root)).toContain("terminology-register-invalid");
    }),
  );

  runTest("register row shorter than its header is rejected", () =>
    Effect.gen(function* () {
      const root = cloneSource();
      const file = path.join(root, TERMINOLOGY);
      const [header = [], first = [], ...rest] = readCsv(readText(file)) ?? [];
      writeText(
        file,
        [header, first.slice(0, -1), ...rest]
          .map((record) => `${record.map(quoteCsv).join(",")}\r\n`)
          .join(""),
      );
      expect(yield* codes(root)).toContain("terminology-register-invalid");
    }),
  );

  runTest("tree nested past the depth limit is rejected", () =>
    Effect.gen(function* () {
      const root = cloneSource();
      fs.mkdirSync(path.join(root, ...Array.from({ length: 70 }, () => "d")), {
        recursive: true,
      });
      expect(yield* codes(root)).toContain("tree-too-deep");
    }),
  );

  runTest("missing required file is rejected", () =>
    Effect.gen(function* () {
      const root = cloneSource();
      fs.unlinkSync(path.join(root, "skills/charts/agents/openai.yaml"));
      expect(yield* codes(root)).toContain("required-path-missing");
    }),
  );

  runTest("claude manifest with another name is rejected", () =>
    Effect.gen(function* () {
      const source = cloneSource("source");
      expect(
        yield* codes(source, claudeCopy(source, { name: "not-prose" })),
      ).toContain("installed-manifest-mismatch");
    }),
  );

  runTest("explicit policy flips only the skills it names", () =>
    Effect.gen(function* () {
      const source = cloneSource("source");
      const installed = cloneSource("codex-explicit");
      applyExplicitPolicy(source, installed, false);
      const yamlPath = path.join(installed, "skills/prose/agents/openai.yaml");
      writeText(
        yamlPath,
        readText(yamlPath).replace(
          "allow_implicit_invocation: true",
          "allow_implicit_invocation: false",
        ),
      );
      expect(yield* codes(source, installed)).toContain(
        "payload-digest-mismatch",
      );
    }),
  );
});

// The Python validator these tests came from set these semantics; the
// TypeScript port must keep them now that the Python oracle is gone.
describe("python semantics kept by the port", () => {
  test("paths sort by code point, not UTF-16 unit", () => {
    expect(
      ["\u{1f600}.md", "\u{ff5a}.md", "a.md"].sort(compareCodePoints),
    ).toEqual(["a.md", "\u{ff5a}.md", "\u{1f600}.md"]);
  });

  test("csv text after a closing quote joins the field", () => {
    expect(readCsv('a,"b"c,d\r\n\r\n"e\nf')).toEqual([
      ["a", "bc", "d"],
      [],
      ["e\nf"],
    ]);
    expect(readCsv(`"${"x".repeat(131_073)}"`)).toBeNull();
  });

  test("json keeps integers exact and refuses duplicates and NaN", () => {
    expect(
      parseJson(new TextEncoder().encode('{"a": 12345678901234567891}')),
    ).toEqual(new Map([["a", 12_345_678_901_234_567_891n]]));
    for (const text of [
      '{"a": 1, "a": 2}',
      '{"a": NaN}',
      "\u{feff}\u{feff}{}",
    ]) {
      expect(parseJson(new TextEncoder().encode(text))).toBeUndefined();
    }
  });
});
