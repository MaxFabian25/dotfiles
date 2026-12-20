import { describe, expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Result } from "effect";
import type { CliIo } from "../src/index.ts";
import {
  defaultDraftCopies,
  draftDifference,
  extractSkillName,
  parseSkillDraftArgs,
  resolveDraftCopies,
  runSkillDraftCli,
} from "../src/index.ts";

function skillText(description: string, name = "foo"): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;
}

const INSTALLED = skillText("Installed wording.");
const DRAFT = skillText("Draft wording.");
const DRAFT_CLI = path.resolve(
  import.meta.dirname,
  "..",
  "src",
  "skill-draft.ts",
);

function canUseLinuxUserMountNamespace(): boolean {
  if (process.platform !== "linux") {
    return false;
  }
  const probe = Bun.spawnSync(
    [
      "unshare",
      "--user",
      "--map-current-user",
      "--keep-caps",
      "--mount",
      "--",
      "true",
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  return probe.exitCode === 0;
}

const HAS_USERNS = canUseLinuxUserMountNamespace();

describe("skill-draft pure helpers", () => {
  test("extractSkillName parses top-level name and rejects invalid frontmatter", () => {
    expect(extractSkillName(DRAFT)).toBe("foo");
    expect(
      extractSkillName(
        '---\nmetadata:\n  name: other\nname: "foo"\ndescription: Draft.\n---\n',
      ),
    ).toBe("foo");
    expect(extractSkillName("# foo\n")).toBe("");
    expect(extractSkillName("---\ndescription: x\n---\n")).toBe("");
    expect(extractSkillName("---\ndescription: x\n---\nname: foo\n")).toBe("");
    expect(extractSkillName("---\nname: other\nname: foo\n---\n")).toBe("");
  });

  test("defaultDraftCopies respects CLAUDE_CONFIG_DIR and CODEX_HOME", () => {
    const home = path.resolve("/tmp/fake-home");
    expect(defaultDraftCopies("foo", {}, home)).toEqual([
      path.join(home, ".claude", "skills", "foo", "SKILL.md"),
      path.join(home, ".agents", "skills", "foo", "SKILL.md"),
      path.join(home, ".codex", "skills", "foo", "SKILL.md"),
    ]);
    expect(
      defaultDraftCopies(
        "foo",
        { CLAUDE_CONFIG_DIR: "/c", CODEX_HOME: "/x" },
        home,
      ),
    ).toEqual([
      path.join("/c", "skills", "foo", "SKILL.md"),
      path.join(home, ".agents", "skills", "foo", "SKILL.md"),
      path.join("/x", "skills", "foo", "SKILL.md"),
    ]);
  });

  test("parseSkillDraftArgs validates flags, mutual exclusion, and -- separator", () => {
    const ok = parseSkillDraftArgs(["draft.md", "--", "echo", "hi"]);
    expect("error" in ok).toBe(false);
    if (!("error" in ok)) {
      expect(ok.draft).toBe("draft.md");
      expect(ok.command).toEqual(["echo", "hi"]);
      expect(ok.isNew).toBe(false);
    }

    const noCmd = parseSkillDraftArgs(["draft.md"]);
    expect("error" in noCmd).toBe(true);

    const emptyCmd = parseSkillDraftArgs(["draft.md", "--"]);
    expect("error" in emptyCmd).toBe(true);

    const conflict = parseSkillDraftArgs([
      "draft.md",
      "--new",
      "--installed",
      "/x/SKILL.md",
      "--",
      "true",
    ]);
    expect("error" in conflict).toBe(true);
  });

  test("resolveDraftCopies enforces installed, missing, and --new rules", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const tempDir = fs.mkdtempSync(
          path.join(os.tmpdir(), "skill-draft-resolve-"),
        );
        try {
          const home = path.join(tempDir, "home");
          const agentsSkill = path.join(
            home,
            ".agents",
            "skills",
            "foo",
            "SKILL.md",
          );
          const draftBytes = new TextEncoder().encode(DRAFT);

          // Missing everywhere -> fails with guidance
          const noneRes = yield* Effect.result(
            resolveDraftCopies(
              { draft: "draft.md", installed: [], isNew: false },
              draftBytes,
              {},
              home,
            ),
          );
          expect(Result.isFailure(noneRes)).toBe(true);
          if (Result.isFailure(noneRes)) {
            expect(noneRes.failure.message).toContain("--installed");
            expect(noneRes.failure.message).toContain("--new");
          }

          // --new with no skills folder -> fails
          const noDirRes = yield* Effect.result(
            resolveDraftCopies(
              { draft: "draft.md", installed: [], isNew: true },
              draftBytes,
              {},
              home,
            ),
          );
          expect(Result.isFailure(noDirRes)).toBe(true);

          // --new with ~/.agents/skills existing -> succeeds
          fs.mkdirSync(path.join(home, ".agents", "skills"), {
            recursive: true,
          });
          const newOk = yield* resolveDraftCopies(
            { draft: "draft.md", installed: [], isNew: true },
            draftBytes,
            {},
            home,
          );
          expect(newOk.copies).toEqual([agentsSkill]);

          // --new when folder foo already exists without SKILL.md -> fails
          fs.mkdirSync(path.dirname(agentsSkill));
          const takenRes = yield* Effect.result(
            resolveDraftCopies(
              { draft: "draft.md", installed: [], isNew: true },
              draftBytes,
              {},
              home,
            ),
          );
          expect(Result.isFailure(takenRes)).toBe(true);
          if (Result.isFailure(takenRes)) {
            expect(takenRes.failure.message).toContain(
              "exists without a SKILL.md",
            );
          }

          // Installed skill -> normal mode finds it, --new refuses it
          fs.writeFileSync(agentsSkill, INSTALLED, "utf-8");
          const found = yield* resolveDraftCopies(
            { draft: "draft.md", installed: [], isNew: false },
            draftBytes,
            {},
            home,
          );
          expect(found.copies).toEqual([agentsSkill]);

          const newWhenInstalled = yield* Effect.result(
            resolveDraftCopies(
              { draft: "draft.md", installed: [], isNew: true },
              draftBytes,
              {},
              home,
            ),
          );
          expect(Result.isFailure(newWhenInstalled)).toBe(true);
        } finally {
          fs.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
    ));

  test("draftDifference detects unchanged, modified, and missing files", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "skill-draft-diff-"));
    try {
      const target = path.join(tempDir, "SKILL.md");
      const bytes = new TextEncoder().encode(DRAFT);
      fs.writeFileSync(target, bytes);
      expect(draftDifference(target, bytes)).toBe("");
      fs.writeFileSync(target, INSTALLED, "utf-8");
      expect(draftDifference(target, bytes)).toBe("held other text");
      fs.unlinkSync(target);
      expect(draftDifference(target, bytes)).toContain("could not be read");
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("refuses a draft that is the installed copy itself", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const tempDir = fs.mkdtempSync(
          path.join(os.tmpdir(), "skill-draft-same-"),
        );
        try {
          const home = path.join(tempDir, "home");
          const copy = path.join(home, ".agents", "skills", "foo", "SKILL.md");
          fs.mkdirSync(path.dirname(copy), { recursive: true });
          fs.writeFileSync(copy, DRAFT, "utf-8");
          let stderr = "";
          const io: CliIo = {
            stdout: () => {},
            stderr: (s) => {
              stderr += s;
            },
          };
          const code = yield* runSkillDraftCli(
            [copy, "--", "true"],
            io,
            {},
            home,
          );
          expect(code).toBe(1);
          expect(stderr).toContain("installed copy itself");
        } finally {
          fs.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
    ));
});

describe("skill-draft Linux namespace integration", () => {
  test.skipIf(!HAS_USERNS)(
    "binds the draft read-only over installed copies while disk keeps installed text",
    () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "skill-draft-ns-"));
      try {
        const home = path.join(tempDir, "home");
        const draft = path.join(tempDir, "draft", "SKILL.md");
        fs.mkdirSync(path.dirname(draft), { recursive: true });
        fs.writeFileSync(draft, DRAFT, "utf-8");

        const copies = [".claude", ".agents", ".codex"].map((root) => {
          const p = path.join(home, root, "skills", "foo", "SKILL.md");
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, INSTALLED, "utf-8");
          return p;
        });

        const reader =
          'const fs = require("node:fs"); console.log(JSON.stringify(process.argv.slice(1).map((p) => fs.readFileSync(p, "utf-8"))));';
        const env: Record<string, string> = {};
        for (const [k, v] of Object.entries(process.env)) {
          if (
            v !== undefined &&
            k !== "CLAUDE_CONFIG_DIR" &&
            k !== "CODEX_HOME"
          ) {
            env[k] = v;
          }
        }
        env["HOME"] = home;

        const run = Bun.spawnSync(
          [
            process.execPath,
            DRAFT_CLI,
            draft,
            "--",
            process.execPath,
            "-e",
            reader,
            ...copies,
          ],
          { env, stdout: "pipe", stderr: "pipe" },
        );
        const stderr = new TextDecoder("utf-8").decode(run.stderr);
        const stdout = new TextDecoder("utf-8").decode(run.stdout);
        expect(run.exitCode).toBe(0);
        expect(JSON.parse(stdout)).toEqual([DRAFT, DRAFT, DRAFT]);
        for (const copy of copies) {
          expect(stderr).toContain(`in place of ${copy}`);
          expect(fs.readFileSync(copy, "utf-8")).toBe(INSTALLED);
        }
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(!HAS_USERNS)(
    "--new adds an uninstalled skill via in-memory overlay without touching disk",
    () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "skill-draft-new-"),
      );
      try {
        const home = path.join(tempDir, "home");
        const draft = path.join(tempDir, "draft", "SKILL.md");
        fs.mkdirSync(path.dirname(draft), { recursive: true });
        fs.writeFileSync(draft, DRAFT, "utf-8");

        const agentsSkills = path.join(home, ".agents", "skills");
        const existingOther = path.join(agentsSkills, "bar", "SKILL.md");
        fs.mkdirSync(path.dirname(existingOther), { recursive: true });
        fs.writeFileSync(existingOther, skillText("Other.", "bar"), "utf-8");

        const addedPath = path.join(agentsSkills, "foo", "SKILL.md");
        const reader =
          'const fs = require("node:fs"); console.log(JSON.stringify({ text: fs.readFileSync(process.argv[1], "utf-8"), entries: fs.readdirSync(process.argv[2]).sort() }));';
        const env: Record<string, string> = {};
        for (const [k, v] of Object.entries(process.env)) {
          if (
            v !== undefined &&
            k !== "CLAUDE_CONFIG_DIR" &&
            k !== "CODEX_HOME"
          ) {
            env[k] = v;
          }
        }
        env["HOME"] = home;

        const run = Bun.spawnSync(
          [
            process.execPath,
            DRAFT_CLI,
            draft,
            "--new",
            "--",
            process.execPath,
            "-e",
            reader,
            addedPath,
            agentsSkills,
          ],
          { env, stdout: "pipe", stderr: "pipe" },
        );
        const stderr = new TextDecoder("utf-8").decode(run.stderr);
        const stdout = new TextDecoder("utf-8").decode(run.stdout);
        expect(run.exitCode).toBe(0);
        expect(JSON.parse(stdout)).toEqual({
          text: DRAFT,
          entries: ["bar", "foo"],
        });
        expect(stderr).toContain("a skill added for the command only");
        expect(fs.readdirSync(agentsSkills)).toEqual(["bar"]);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );
});
