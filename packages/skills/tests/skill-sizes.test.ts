import { describe, expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const ROOTS = ["skills", "packages"] as const;
const DESCRIPTION_LIMIT = 1024;
const EXPLICIT_DESCRIPTION_LIMIT = 200;
const LINE_LIMIT = 600;
const BYTE_LIMIT = 30_000;
const EXPLICIT_TRIGGER =
  /\b[Uu]se\s+(?:when|for|only\s+when|to|also|before|after)\b|\b[Tt]rigger(?:s|ed)?\s+(?:on|when)\b/u;
const EXPLICIT_FIX =
  "An explicit-only skill (`disable-model-invocation: true`) takes a short human-facing summary without model trigger lists.";
const CEILINGS: Readonly<Record<string, number>> = {};
const BUDGETS: Readonly<Record<string, number>> = {
  "skills/browser-and-computer-use/SKILL.md": 15_500,
  "skills/excel-com-wsl/SKILL.md": 10_200,
  "skills/powerpoint-com-wsl/SKILL.md": 3_000,
  "skills/planted-error-checks/SKILL.md": 7_200,
};
const FIX =
  "Move a part that only some tasks reach into its own file behind a one-line pointer, or split the file by branch.";
const DATED =
  /\b20\d\d\b|\b[Oo]n \d{1,2}(?:(?: and | to |-|–)\d{1,2})?\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\b/u;
const UNDATED =
  "A session reads every description on every turn. Move the dated test or story into the skill's body or its references/incidents.md and keep the rule.";
const INSTALLED = new Set([
  "node_modules",
  ".venv",
  ".pytest_cache",
  "dist",
  "build",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toPosixRelative(base: string, target: string): string {
  return path.relative(base, target).split(path.sep).join("/");
}

function walkFiles(
  repo: string,
  startDir: string,
  predicate: (filePath: string) => boolean,
): Array<string> {
  if (!fs.existsSync(startDir) || !fs.statSync(startDir).isDirectory()) {
    return [];
  }
  const results: Array<string> = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const relParts = path.relative(repo, full).split(path.sep);
      if (relParts.some((part) => INSTALLED.has(part))) {
        continue;
      }
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && predicate(full)) {
        results.push(full);
      }
    }
  };
  walk(startDir);
  return results.sort((a, b) =>
    toPosixRelative(repo, a).localeCompare(toPosixRelative(repo, b)),
  );
}

function owned(repo: string, kind: "SKILL.md" | "*.md"): Array<string> {
  const predicate =
    kind === "SKILL.md"
      ? (p: string) => path.basename(p) === "SKILL.md"
      : (p: string) => p.endsWith(".md");
  const all: Array<string> = [];
  for (const root of ROOTS) {
    all.push(...walkFiles(repo, path.join(repo, root), predicate));
  }
  return all.sort((a, b) =>
    toPosixRelative(repo, a).localeCompare(toPosixRelative(repo, b)),
  );
}

function parseFrontmatterRaw(filePath: string): {
  readonly hasFrontmatter: boolean;
  readonly value: unknown;
} {
  const text = fs.readFileSync(filePath, "utf8");
  const lines = text.split(/\r?\n/u);
  if (lines[0] !== "---") {
    return { hasFrontmatter: false, value: {} };
  }
  const closingIndex = lines.indexOf("---", 1);
  if (closingIndex === -1) {
    return { hasFrontmatter: false, value: {} };
  }
  const body = lines.slice(1, closingIndex).join("\n");
  if (body.trim().length === 0) {
    return { hasFrontmatter: true, value: {} };
  }
  const parsed = Bun.YAML.parse(body);
  return { hasFrontmatter: true, value: parsed ?? {} };
}

function checkDescriptions(repo: string): Array<string> {
  const failures: Array<string> = [];
  const skills = owned(repo, "SKILL.md");
  if (skills.length === 0) {
    failures.push(
      `no SKILL.md under ${ROOTS.join(", ")}; has the layout changed?`,
    );
    return failures;
  }
  for (const filePath of skills) {
    const name = toPosixRelative(repo, filePath);
    const { hasFrontmatter, value } = parseFrontmatterRaw(filePath);
    if (!hasFrontmatter) {
      failures.push(`${name} needs frontmatter`);
      continue;
    }
    if (!isPlainRecord(value)) {
      failures.push(`${name} needs frontmatter that is a YAML mapping`);
      continue;
    }
    const description = value["description"];
    if (typeof description !== "string") {
      failures.push(`${name} needs a \`description:\` in its frontmatter`);
      continue;
    }
    if (description.length > DESCRIPTION_LIMIT) {
      failures.push(
        `${name} has a description of ${String(description.length)} characters and the limit is ${String(DESCRIPTION_LIMIT)}. Keep what the skill is and one trigger per branch, and move the rest into the body.`,
      );
    }
  }
  return failures;
}

function checkNoDatedDescriptions(repo: string): Array<string> {
  const failures: Array<string> = [];
  for (const filePath of owned(repo, "SKILL.md")) {
    const name = toPosixRelative(repo, filePath);
    const { value } = parseFrontmatterRaw(filePath);
    const description =
      isPlainRecord(value) && typeof value["description"] === "string"
        ? value["description"]
        : "";
    const found = DATED.exec(description);
    if (found !== null) {
      failures.push(
        `${name} has a date in its description ("${found[0]}"). ${UNDATED}`,
      );
    }
  }
  return failures;
}

function checkExplicitDescriptions(repo: string): Array<string> {
  const failures: Array<string> = [];
  for (const filePath of owned(repo, "SKILL.md")) {
    const name = toPosixRelative(repo, filePath);
    const { value } = parseFrontmatterRaw(filePath);
    if (!isPlainRecord(value) || value["disable-model-invocation"] !== true) {
      continue;
    }
    const description =
      typeof value["description"] === "string" ? value["description"] : "";
    if (description.length > EXPLICIT_DESCRIPTION_LIMIT) {
      failures.push(
        `${name} is explicit-only with a ${String(description.length)}-character description (limit ${String(EXPLICIT_DESCRIPTION_LIMIT)}). ${EXPLICIT_FIX}`,
      );
    }
    const found = EXPLICIT_TRIGGER.exec(description);
    if (found !== null) {
      failures.push(
        `${name} is explicit-only and keeps a trigger phrase ("${found[0]}"). ${EXPLICIT_FIX}`,
      );
    }
  }
  return failures;
}

function unreachableMarkdown(skillMd: string): Array<string> {
  const folder = fs.realpathSync(path.dirname(skillMd));
  const resolvedSkillMd = fs.realpathSync(skillMd);
  const docs = new Set(
    walkFiles(folder, folder, (p) => p.endsWith(".md")).map((p) =>
      fs.realpathSync(p),
    ),
  );
  const csvs = walkFiles(folder, folder, (p) => p.endsWith(".csv"));
  const indexText = csvs.map((p) => fs.readFileSync(p, "utf8")).join("\n");

  const visited = new Set<string>([resolvedSkillMd]);
  const queue: Array<string> = [resolvedSkillMd];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) {
      break;
    }
    const text = `${fs.readFileSync(current, "utf8")}\n${indexText}`;
    for (const candidate of docs) {
      if (visited.has(candidate)) {
        continue;
      }
      const relRoot = toPosixRelative(folder, candidate);
      const relCurrentRaw = path.relative(path.dirname(current), candidate);
      const relCurrent =
        !relCurrentRaw.startsWith("..") && !path.isAbsolute(relCurrentRaw)
          ? relCurrentRaw.split(path.sep).join("/")
          : null;
      if (
        text.includes(relRoot) ||
        (relCurrent !== null && text.includes(relCurrent)) ||
        text.includes(path.basename(candidate))
      ) {
        visited.add(candidate);
        queue.push(candidate);
      }
    }
  }
  return [...docs]
    .filter((d) => !visited.has(d))
    .map((d) => toPosixRelative(folder, d))
    .sort();
}

function checkReachability(repo: string): Array<string> {
  const failures: Array<string> = [];
  for (const filePath of owned(repo, "SKILL.md")) {
    const name = toPosixRelative(repo, filePath);
    const missing = unreachableMarkdown(filePath);
    if (missing.length > 0) {
      failures.push(
        `${name} leaves Markdown files unreachable from SKILL.md: ${missing.join(", ")}. Add a pointer with its trigger condition or delete the unused file.`,
      );
    }
  }
  return failures;
}

function withTempFiles<A>(
  files: Readonly<Record<string, string>>,
  body: (root: string) => A,
  subpath?: ReadonlyArray<string>,
): A {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-skill-sizes-"));
  try {
    const root = subpath !== undefined ? path.join(base, ...subpath) : base;
    for (const [rel, text] of Object.entries(files)) {
      const target = path.join(root, ...rel.split("/"));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text, "utf8");
    }
    return body(root);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

describe("SkillSizes", () => {
  test("every skill has a description within the limit", () => {
    expect(checkDescriptions(REPO_ROOT)).toEqual([]);
  });

  test("no description holds a date", () => {
    expect(checkNoDatedDescriptions(REPO_ROOT)).toEqual([]);
  });

  test("every markdown file fits one whole read", () => {
    const files = owned(REPO_ROOT, "*.md");
    expect(files.length).toBeGreaterThan(0);
    const failures: Array<string> = [];
    for (const filePath of files) {
      const name = toPosixRelative(REPO_ROOT, filePath);
      const data = fs.readFileSync(filePath);
      const text = data.toString("utf8");
      const lines =
        text.length === 0
          ? 0
          : text.replace(/\r?\n$/u, "").split(/\r?\n/u).length;
      const size = data.byteLength;
      if (lines >= LINE_LIMIT) {
        failures.push(
          `${name} has ${String(lines)} lines and a whole read takes under ${String(LINE_LIMIT)}. ${FIX}`,
        );
      }
      const budget = BUDGETS[name];
      if (budget !== undefined && size > budget) {
        failures.push(
          `${name} is ${String(size)} bytes and its budget is ${String(budget)}. ${FIX}`,
        );
      }
      const ceiling = CEILINGS[name];
      if (ceiling !== undefined) {
        if (size > ceiling) {
          failures.push(
            `${name} is ${String(size)} bytes, over its cap of ${String(ceiling)}. ${FIX}`,
          );
        }
      } else if (size >= BYTE_LIMIT) {
        failures.push(
          `${name} is ${String(size)} bytes and a whole read takes under ${String(BYTE_LIMIT)}. ${FIX}`,
        );
      }
    }
    expect(failures).toEqual([]);
  });

  test("every capped file still exists and is still over the limit", () => {
    for (const name of Object.keys(CEILINGS)) {
      const target = path.join(REPO_ROOT, ...name.split("/"));
      expect(fs.statSync(target).size).toBeGreaterThanOrEqual(BYTE_LIMIT);
    }
  });

  test("a package's installed dependencies are not counted", () => {
    withTempFiles(
      {
        "skills/one/SKILL.md": "text\n",
        "packages/kit/node_modules/dep/README.md": "text\n",
        "packages/kit/.venv/lib/dep/README.md": "text\n",
        "packages/kit/.pytest_cache/README.md": "text\n",
        "packages/kit/dist/guide.md": "text\n",
        "packages/kit/build/guide.md": "text\n",
        "packages/kit/eval/node_modules/dep/README.md": "text\n",
        "packages/kit/skills/two/SKILL.md": "text\n",
      },
      (root) => {
        expect(
          owned(root, "*.md").map((p) => toPosixRelative(root, p)),
        ).toEqual(["packages/kit/skills/two/SKILL.md", "skills/one/SKILL.md"]);
      },
      ["node_modules", "checkout"],
    );
  });

  test("a skill whose frontmatter is no mapping is told so", () => {
    for (const text of [
      "---\njust a line\n---\nbody\n",
      "---\n- one\n- two\n---\nbody\n",
    ]) {
      withTempFiles({ "skills/one/SKILL.md": text }, (root) => {
        const failures = checkDescriptions(root);
        expect(failures).toHaveLength(1);
        expect(failures[0]).toContain(
          "skills/one/SKILL.md needs frontmatter that is a YAML mapping",
        );
      });
    }
  });

  test("a skill with empty frontmatter is told what it lacks", () => {
    withTempFiles({ "skills/one/SKILL.md": "---\n---\nbody\n" }, (root) => {
      const failures = checkDescriptions(root);
      expect(failures).toHaveLength(1);
      expect(failures[0]).toContain(
        "skills/one/SKILL.md needs a `description:` in its frontmatter",
      );
    });
  });

  test("a dated description is named and others pass", () => {
    const datedCases: ReadonlyArray<readonly [string, string]> = [
      ["Use it. On 4 November its check refused a browser.", "On 4 November"],
      [
        "Use it, as on 4 November its check refused a browser.",
        "on 4 November",
      ],
      [
        "Use it. On 12 and 13 November its check refused a browser.",
        "On 12 and 13 November",
      ],
      [">-\n  Use it.\n  On 4 November its check refused.", "On 4 November"],
      ["|\n  Use it. On 4\n  November its check refused.", "On 4\nNovember"],
      ["Use it, because its login changed in 2026.", "2026"],
    ];
    for (const [dated, found] of datedCases) {
      withTempFiles(
        { "skills/one/SKILL.md": `---\ndescription: ${dated}\n---\nbody\n` },
        (root) => {
          const failures = checkNoDatedDescriptions(root);
          expect(failures).toHaveLength(1);
          expect(failures[0]).toContain(
            `skills/one/SKILL.md has a date in its description ("${found}")`,
          );
        },
      );
    }
    for (const text of [
      "---\ndescription: Use it for 4 accounts on Monday, before 20 sign-ins.\n---\nbody\n",
      "---\ndescription: Use it for ES2020 modules and 12026 rows.\n---\nbody\n",
      "On 4 November 2026, a body with no frontmatter.\n",
      "---\n- On 4 November 2026\n---\nbody\n",
    ]) {
      withTempFiles({ "skills/one/SKILL.md": text }, (root) => {
        expect(checkNoDatedDescriptions(root)).toEqual([]);
      });
    }
  });

  test("explicit-only skills have concise human descriptions", () => {
    expect(checkExplicitDescriptions(REPO_ROOT)).toEqual([]);
  });

  test("every skill markdown file is reachable from SKILL.md", () => {
    expect(checkReachability(REPO_ROOT)).toEqual([]);
  });

  test("explicit description and reachability checks catch regressions", () => {
    withTempFiles(
      {
        "skills/one/SKILL.md":
          "---\ndisable-model-invocation: true\ndescription: Summarize weekly notes.\n---\n",
      },
      (root) => expect(checkExplicitDescriptions(root)).toEqual([]),
    );
    withTempFiles(
      {
        "skills/one/SKILL.md":
          "---\ndescription: Use when the user asks for summaries.\n---\n",
      },
      (root) => expect(checkExplicitDescriptions(root)).toEqual([]),
    );
    withTempFiles(
      {
        "skills/one/SKILL.md":
          "---\ndisable-model-invocation: true\ndescription: Summarize notes. Use when asked.\n---\n",
      },
      (root) => {
        const failures = checkExplicitDescriptions(root);
        expect(failures).toHaveLength(1);
        expect(failures[0]).toContain("Use when");
      },
    );
    withTempFiles(
      {
        "skills/one/SKILL.md": `---\ndisable-model-invocation: true\ndescription: ${"a".repeat(EXPLICIT_DESCRIPTION_LIMIT + 1)}\n---\n`,
      },
      (root) => {
        const failures = checkExplicitDescriptions(root);
        expect(failures).toHaveLength(1);
        expect(failures[0]).toContain(
          `limit ${String(EXPLICIT_DESCRIPTION_LIMIT)}`,
        );
      },
    );

    withTempFiles(
      {
        "skills/one/SKILL.md":
          "---\ndescription: One.\n---\nRead [a](references/a.md).\n",
        "skills/one/references/a.md": "See [b](b.md).\n",
        "skills/one/references/b.md": "Details.\n",
      },
      (root) => expect(checkReachability(root)).toEqual([]),
    );
    withTempFiles(
      {
        "skills/one/SKILL.md": "---\ndescription: One.\n---\nBody.\n",
        "skills/one/references/incidents.md": "Unlinked.\n",
      },
      (root) => {
        const failures = checkReachability(root);
        expect(failures).toHaveLength(1);
        expect(failures[0]).toContain("references/incidents.md");
      },
    );
  });
});
