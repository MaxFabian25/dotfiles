// Bad release trees and the findings validate_release.py gave for each before
// the port (commit 4bd9a96e). Each group covers one class of input rather than
// one example. A case edits a fresh copy of the plugin and may return a second
// copy edited as an installed payload.
import * as fs from "node:fs";
import * as path from "node:path";
import { Predicate } from "effect";
import { readCsv } from "../scripts/validate-release.ts";

export const readText = (file: string): string => fs.readFileSync(file, "utf8");
export const writeText = (file: string, text: string) => {
  fs.writeFileSync(file, text, "utf8");
};
export const writeJson = (file: string, value: unknown) => {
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

export const readManifest = (file: string): Manifest => {
  const value: unknown = JSON.parse(readText(file));
  if (!isManifest(value)) {
    throw new TypeError(`${file} is not a plugin manifest`);
  }
  return value;
};

export const quoteCsv = (value: string): string =>
  /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;

const writeCsv = (
  file: string,
  records: ReadonlyArray<ReadonlyArray<string>>,
) => {
  writeText(
    file,
    records.map((record) => `${record.map(quoteCsv).join(",")}\r\n`).join(""),
  );
};

/** Replace the first record after the header with EDIT's result. */
const editFirstRecord = (
  file: string,
  edit: (record: Array<string>, header: ReadonlyArray<string>) => Array<string>,
) => {
  const [header = [], first = [], ...rest] = readCsv(readText(file)) ?? [];
  writeCsv(file, [header, edit([...first], header), ...rest]);
};

const setCell = (file: string, field: string, value: string) => {
  editFirstRecord(file, (record, header) => {
    record[header.indexOf(field)] = value;
    return record;
  });
};

/** The Codex manifest's name and version under Claude's manifest path. */
export const toClaudeLayout = (
  source: string,
  installed: string,
  manifest: Record<string, string> = {},
): string => {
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

const flipOpenaiYaml = (installed: string, skill: string) => {
  const file = path.join(installed, `skills/${skill}/agents/openai.yaml`);
  writeText(
    file,
    readText(file).replace(
      "allow_implicit_invocation: true",
      "allow_implicit_invocation: false",
    ),
  );
};

const flipSkillMd = (installed: string, skill: string) => {
  const file = path.join(installed, `skills/${skill}/SKILL.md`);
  const lines = readText(file).split(/(?<=\n)/);
  const close = lines.findIndex(
    (line, index) => index > 0 && line.trim() === "---",
  );
  lines.splice(close, 0, "disable-model-invocation: true\n");
  writeText(file, lines.join(""));
};

/** Make INSTALLED the payload of a dotfiles policy that names prose-maintainer. */
export const applyExplicitPolicy = (
  source: string,
  installed: string,
  claude: boolean,
) => {
  const manifest = readManifest(path.join(source, ".codex-plugin/plugin.json"));
  writeJson(path.join(installed, ".dotfiles-policy.json"), {
    schema: 2,
    upstream_version: manifest.version,
    upstream_digest: "sha256:0000",
    explicit: ["prose-maintainer"],
  });
  flipOpenaiYaml(installed, "prose-maintainer");
  if (claude) {
    flipSkillMd(installed, "prose-maintainer");
  } else {
    writeJson(path.join(installed, ".codex-plugin/plugin.json"), {
      ...manifest,
      version: `${manifest.version}.explicit.20fd446f2f9db1ad`,
    });
  }
};

export interface TreeCase {
  readonly name: string;
  /** Edit SOURCE; return an installed copy made with CLONE, if the case has one. */
  readonly build: (source: string, clone: () => string) => string | undefined;
  /** Compare only the findings on this path, where one fault cascades into many. */
  readonly about?: string;
  /** Findings as "code path" or "code path:line", sorted. */
  readonly expected: ReadonlyArray<string>;
}

// Built from parts, as the validator builds them, so this file holds no host path.
const USERS = ["/", "Users", "/"].join("");
const PRIVATE_USERS = ["/", "private", USERS].join("");
const SCHEME = ["file", "://"].join("");
const NOTES = "skills/prose/scripts/notes.txt";
const OTHER = "skills/charts/scripts/notes.txt";

const notes =
  (files: Record<string, string>) =>
  (source: string): undefined => {
    for (const [relative, text] of Object.entries(files)) {
      writeText(path.join(source, relative), text);
    }
    return undefined;
  };

export const REFERENCES = "skills/prose/references";
export const TERMINOLOGY = `${REFERENCES}/terminology-records.csv`;
export const AUTHORITIES = `${REFERENCES}/source-authorities.csv`;
export const DECISIONS = `${REFERENCES}/google-developer-documentation-word-list-decisions.csv`;
export const ENTRIES = `${REFERENCES}/google-developer-documentation-word-list-entries.csv`;
const GOOGLE_PAGES = `${REFERENCES}/google-developer-documentation-pages.csv`;

const cell =
  (file: string, field: string, value: string) =>
  (source: string): undefined => {
    setCell(path.join(source, file), field, value);
    return undefined;
  };

const reshape =
  (file: string, edit: (record: Array<string>) => Array<string>) =>
  (source: string): undefined => {
    editFirstRecord(path.join(source, file), edit);
    return undefined;
  };

const remove =
  (relative: string) =>
  (source: string): undefined => {
    fs.unlinkSync(path.join(source, relative));
    return undefined;
  };

export const TREE_CASES: Record<string, ReadonlyArray<TreeCase>> = {
  // Anywhere in a line, once per file, at the first line that has one.
  "host paths": [
    {
      name: "user folder at line start",
      build: notes({ [NOTES]: `${USERS}someone/notes.md\n` }),
      expected: [`absolute-path-forbidden ${NOTES}:1`],
    },
    {
      name: "user folder mid-line",
      build: notes({ [NOTES]: `See ${USERS}someone/notes.md for notes.\n` }),
      expected: [`absolute-path-forbidden ${NOTES}:1`],
    },
    {
      name: "private user folder in code on line two",
      build: notes({ [NOTES]: `Intro.\nSee \`${PRIVATE_USERS}me/x\`.\n` }),
      expected: [`absolute-path-forbidden ${NOTES}:2`],
    },
    ...["file", "FILE", "File", "ﬁle"].map((word) => ({
      name: `${word} scheme mid-line`,
      build: notes({ [NOTES]: `Open ${word}://etc/hosts now.\n` }),
      expected: [`absolute-path-forbidden ${NOTES}:1`],
    })),
    {
      name: "only the first of two lines",
      build: notes({
        [NOTES]: `Fine.\nSee ${USERS}a.\nOpen ${SCHEME}b.\n`,
      }),
      expected: [`absolute-path-forbidden ${NOTES}:2`],
    },
    {
      name: "each file",
      build: notes({
        [NOTES]: `See ${USERS}a.\n`,
        [OTHER]: `Fine.\nOpen ${SCHEME}b.\n`,
      }),
      expected: [
        `absolute-path-forbidden ${OTHER}:2`,
        `absolute-path-forbidden ${NOTES}:1`,
      ],
    },
    {
      name: "near misses",
      build: notes({
        [NOTES]: `See ${USERS.slice(0, -1)} alone.\nOpen file:/x and files://y.\n`,
      }),
      expected: [],
    },
  ],

  // The whole value must match: anchored at both ends, ASCII capitals and digits.
  "register ids": [
    ...[
      "LOCAL-ABC def",
      "LOCAL-abc",
      "AUTH-",
      "XAUTH-ABC",
      "AUTH-ABC\n",
      "AUTH-ÄBC",
    ].map((value) => ({
      name: `terminology source_id ${JSON.stringify(value)}`,
      build: cell(TERMINOLOGY, "source_id", value),
      expected: [`terminology-register-invalid ${TERMINOLOGY}:2`],
    })),
    ...[
      "GOOGLE-STYLE-12x",
      "GOOGLE-STYLE-",
      "google-style-12",
      "XGOOGLE-STYLE-12",
      "GOOGLE-STYLE-12\n",
      "GOOGLE-STYLE-١٢",
    ].map((value) => ({
      name: `google page_id ${JSON.stringify(value)}`,
      build: cell(GOOGLE_PAGES, "page_id", value),
      expected: [`google-register-invalid ${GOOGLE_PAGES}:2`],
    })),
  ],

  // A row with a cell fewer or a cell more than the header, in every register.
  "register row shape": (
    [
      [TERMINOLOGY, "terminology-register-invalid"],
      [AUTHORITIES, "source-authorities-invalid"],
      [DECISIONS, "google-register-invalid"],
      [ENTRIES, "google-register-invalid"],
      [GOOGLE_PAGES, "google-register-invalid"],
    ] as const
  ).flatMap(([file, code]) =>
    (
      [
        ["short", (record: Array<string>) => record.slice(0, -1)],
        ["long", (record: Array<string>) => [...record, "extra"]],
      ] as const
    ).map(([length, edit]) => ({
      name: `${path.basename(file)} row one cell ${length}`,
      build: reshape(file, edit),
      about: file,
      expected: [`${code} ${file}:2`],
    })),
  ),

  // Every required file, one at a time.
  "required files": [
    ".codex-plugin/plugin.json",
    ...["charts", "decks", "prose", "prose-maintainer"].flatMap((skill) => [
      `skills/${skill}/SKILL.md`,
      `skills/${skill}/agents/openai.yaml`,
    ]),
  ].map((relative) => ({
    name: `without ${relative}`,
    build: remove(relative),
    about: relative,
    expected: [
      ...(relative.endsWith(".json") ? [`manifest-invalid ${relative}`] : []),
      `required-path-missing ${relative}`,
    ],
  })),

  // An explicit policy may flip openai.yaml for the skills it names, and
  // SKILL.md too in Claude's layout only; any other difference is drift.
  "explicit policy": [
    {
      name: "codex install flips SKILL.md of a named skill",
      build: (source, clone) => {
        const installed = clone();
        applyExplicitPolicy(source, installed, false);
        flipSkillMd(installed, "prose-maintainer");
        return installed;
      },
      expected: ["payload-digest-mismatch skills/prose-maintainer/SKILL.md"],
    },
    {
      name: "claude install flips SKILL.md of a named skill",
      build: (source, clone) => {
        const installed = toClaudeLayout(source, clone());
        applyExplicitPolicy(source, installed, true);
        return installed;
      },
      expected: [],
    },
    ...[false, true].flatMap((claude) => {
      const layout = claude ? "claude" : "codex";
      const install = (source: string, clone: () => string) => {
        const installed = claude ? toClaudeLayout(source, clone()) : clone();
        applyExplicitPolicy(source, installed, claude);
        return installed;
      };
      return [
        {
          name: `${layout} install flips openai.yaml of another skill`,
          build: (source: string, clone: () => string) => {
            const installed = install(source, clone);
            flipOpenaiYaml(installed, "prose");
            return installed;
          },
          expected: ["payload-digest-mismatch skills/prose/agents/openai.yaml"],
        },
        {
          name: `${layout} install flips SKILL.md of another skill`,
          build: (source: string, clone: () => string) => {
            const installed = install(source, clone);
            flipSkillMd(installed, "prose");
            return installed;
          },
          expected: ["payload-digest-mismatch skills/prose/SKILL.md"],
        },
      ];
    }),
  ],
};
