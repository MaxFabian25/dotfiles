import { describe, expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  OverlayError,
  addToolNotes,
  checkForbiddenText,
  checkSkillLinks,
  mergeAdaptation,
  planOverlays,
  relinkSkills,
  replaceOnce,
  transformPolicyText,
  transformSkillText,
} from "../src/index.ts";

describe("OverlayEngine", () => {
  test("transformSkillText and transformPolicyText toggle invocation policy cleanly", () => {
    const skill = [
      "---",
      "name: demo-skill",
      "# keep comment",
      "description: Short summary",
      "---",
      "",
      "Body text stays untouched.",
      "",
    ].join("\n");

    const explicit = transformSkillText(skill, "pkg:demo-skill", false, true);
    expect(explicit).toContain("disable-model-invocation: true");
    expect(explicit).toContain("# keep comment");
    expect(explicit.endsWith("Body text stays untouched.\n")).toBe(true);

    const implicitAgain = transformSkillText(
      explicit,
      "pkg:demo-skill",
      true,
      false,
    );
    expect(implicitAgain).toContain("disable-model-invocation: false");

    const createdPolicy = transformPolicyText(null, false);
    expect(createdPolicy).toBe("policy:\n  allow_implicit_invocation: false\n");

    const flippedPolicy = transformPolicyText(createdPolicy, true);
    expect(flippedPolicy).toBe("policy:\n  allow_implicit_invocation: true\n");
  });

  test("addToolNotes appends notes outside frontmatter idempotently without backtracking", () => {
    const doc = [
      "---",
      "name: demo",
      "description: mentions AskUserQuestion in frontmatter",
      "---",
      "Use AskUserQuestion when unsure, and AskUserQuestion again.",
      "",
    ].join("\n");
    const rules = [
      {
        match: "\\bAskUserQuestion\\b",
        note: " (request_user_input in Codex)",
      },
    ];
    const once = addToolNotes(doc, rules);
    expect(once).toContain(
      "description: mentions AskUserQuestion in frontmatter",
    );
    expect(once).toContain(
      "Use AskUserQuestion (request_user_input in Codex) when unsure, and AskUserQuestion (request_user_input in Codex) again.",
    );
    // Second pass is strictly idempotent
    expect(addToolNotes(once, rules)).toBe(once);
  });

  test("replaceOnce is CRLF-aware, idempotent, and rejects missing or ambiguous matches", () => {
    const crlf = "line one\r\nold value\r\nline three\r\n";
    const patched = replaceOnce(crlf, "old value", "new value", "demo:file");
    expect(patched).toBe("line one\r\nnew value\r\nline three\r\n");
    expect(replaceOnce(patched, "old value", "new value", "demo:file")).toBe(
      patched,
    );
    expect(() =>
      replaceOnce("no match here", "old value", "new value", "demo:file"),
    ).toThrow(OverlayError);
    expect(() =>
      replaceOnce("old value and old value", "old value", "new", "demo:file"),
    ).toThrow(OverlayError);
  });

  test("mergeAdaptation performs 3-way merge and refuses conflicting edits", () => {
    const base = "line 1\nline 2\nline 3\nline 4\nline 5\n";
    const adapted = "line 1\nline 2 adapted\nline 3\nline 4\nline 5\n";
    const upstream = "line 1\nline 2\nline 3\nline 4\nline 5 upstream\n";
    const merged = mergeAdaptation(upstream, base, adapted, "demo:file");
    expect(merged).toBe(
      "line 1\nline 2 adapted\nline 3\nline 4\nline 5 upstream\n",
    );

    const conflicting = "line 1\nline 2 conflict\nline 3\nline 4\nline 5\n";
    expect(() =>
      mergeAdaptation(conflicting, base, adapted, "demo:file"),
    ).toThrow(OverlayError);
  });

  test("planOverlays relinks sibling skills, checks broken links, and checkForbiddenText enforces forbid patterns", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-overlay-"));
    try {
      const catA = path.join(tmp, "skills", "cat-a", "alpha");
      const catB = path.join(tmp, "skills", "cat-b", "beta");
      fs.mkdirSync(catA, { recursive: true });
      fs.mkdirSync(catB, { recursive: true });
      fs.writeFileSync(
        path.join(catA, "SKILL.md"),
        "---\nname: alpha\ndescription: alpha skill\n---\nSee [beta](../beta/SKILL.md) and FORBIDDEN_TOKEN.\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(catB, "SKILL.md"),
        "---\nname: beta\ndescription: beta skill\n---\nBeta body.\n",
        "utf8",
      );

      const writes = planOverlays(
        {
          targets: { Codex: { "demo@local": ["alpha"] } },
          explicitTargets: { Codex: { "demo@local": ["beta"] } },
        },
        [{ host: "Codex", identity: "demo@local", root: tmp }],
      );
      const alphaWrite = writes.find((w) =>
        w.path.endsWith(path.join("alpha", "SKILL.md")),
      );
      expect(alphaWrite?.after).toContain("../../cat-b/beta/SKILL.md");

      expect(() =>
        checkForbiddenText(["FORBIDDEN_TOKEN"], "demo@local", tmp, writes),
      ).toThrow(OverlayError);

      // Broken sibling link raises OverlayError
      expect(() =>
        checkSkillLinks(
          "demo@local",
          tmp,
          path.join(catA, "SKILL.md"),
          "See ../missing/SKILL.md",
        ),
      ).toThrow(OverlayError);

      // relinkSkills leaves valid direct link unchanged
      expect(
        relinkSkills("See ../beta/SKILL.md", path.join(catA, "SKILL.md"), {
          beta: path.join(catB, "SKILL.md"),
        }),
      ).toContain("../../cat-b/beta/SKILL.md");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
