// Codex's trust in a plugin's hooks across updates. Codex 0.180 ties it to the whole content of the plugin, so every
// release that changes a byte of it leaves the hooks "modified" until something writes the new hash to config.toml.
import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect } from "effect";
import {
  applySync,
  computeIntent,
  isPlainRecord,
  planExitCode,
  planSync,
} from "../src/index.ts";
import type { Observation, Plan } from "../src/index.ts";
import type { Unknown } from "../src/host-state.ts";
import type { ImageCacheOptions } from "../src/installed-image.ts";
import {
  HOST_LAYERS,
  cleanUp,
  fixture,
  installed,
  noValidation,
  observe,
  read,
  reviseKit,
  reviseLoose,
  write,
} from "./apply-fixtures.ts";
import type { Fixture } from "./apply-fixtures.ts";

afterEach(cleanUp);

const HOOK = "kit@personal:hooks/hooks.json:stop:0:0";
const config = (f: Fixture) => path.join(f.roots.codexHome, "config.toml");

/** What Codex would call the content of the installed plugin now. */
function contentHash(f: Fixture): string {
  const root = installed(f);
  return root === null ? "none" : folderHash(root);
}

// The stand-in for Codex runs this function's text too, so it uses nothing but fs, path and Bun.
function folderHash(root: string): string {
  const hasher = new Bun.CryptoHasher("sha256");
  for (const name of fs
    .readdirSync(root, { recursive: true, encoding: "utf8" })
    .sort()) {
    const file = path.join(root, name);
    if (fs.statSync(file).isFile()) {
      hasher.update(`${name}\0`).update(fs.readFileSync(file));
    }
  }
  return `sha256:${hasher.digest("hex")}`;
}

function trustedHash(f: Fixture): unknown {
  let at: unknown = fs.existsSync(config(f))
    ? Bun.TOML.parse(read(config(f)))
    : {};
  for (const name of ["hooks", "state", HOOK, "trusted_hash"]) {
    at = isPlainRecord(at) ? at[name] : undefined;
  }
  return at;
}

function trust(f: Fixture, hash = contentHash(f)): void {
  write(
    config(f),
    `[hooks.state."${HOOK}"]\ntrusted_hash = ${JSON.stringify(hash)}\n`,
  );
}

/** Lock the kit's current source as a release that wants its one hook trusted. */
function release(f: Fixture, note: string): void {
  reviseKit(f, {
    "ordinary.txt": note,
    "hooks/hooks.json":
      '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"true"}]}]}}',
  });
  const { kit } = f.setup.packages;
  const locked = f.setup.lock["kit"];
  if (kit === undefined || kit.codex === null || locked === undefined) {
    throw new Error("fixture kit");
  }
  const trusting = {
    ...kit,
    codex: { ...kit.codex, hooks: "trusted" as const },
  };
  f.setup = {
    ...f.setup,
    packages: { ...f.setup.packages, kit: trusting },
    lock: {
      ...f.setup.lock,
      kit: { ...locked, intent: computeIntent(trusting, {}), hooks: 1 },
    },
  };
}

/** The observed device, with the hook approved only while Codex trusts exactly what is installed. */
function seen(f: Fixture): Observation {
  const observation = observe(f);
  const approved = trustedHash(f) === contentHash(f);
  return {
    ...observation,
    facts: new Map(
      [...observation.facts].filter(
        ([, { key }]) => key.surface !== "hook" || approved,
      ),
    ),
  };
}

/** While this file exists, the stand-in for Codex loses its settings right after it has listed the hooks a second time. */
const WITHDRAW_AFTER_LIST = "withdraw-after-list";

/** A device whose Codex answers about its hooks as the app server does. refuse makes it reject the write. */
function device(refuse = false): Fixture {
  const made = fixture();
  const hooksFile = path.join(made.bin, "hooks-now.json");
  const script = write(
    path.join(made.bin, "codex-hooks.ts"),
    `import * as fs from "node:fs";
import * as path from "node:path";
${folderHash.toString()}
const editFile = ${JSON.stringify(path.join(made.bin, "edit-at-list.json"))};
const configFile = ${JSON.stringify(config(made))};
const version = () => String(Bun.hash(fs.existsSync(configFile) ? fs.readFileSync(configFile) : ""));
let lists = 0;
if (process.argv[2] !== "app-server") {
  await import("./codex.js");
} else {
  for await (const line of console) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    if (method === "config/value/write" && ${String(refuse)}) {
      console.log(JSON.stringify({ id, error: { code: -32603, message: "the settings are read-only" } }));
      continue;
    }
    if (method === "config/read") {
      const layers = [
        { name: { type: "system" }, version: "of the system" },
        { name: { type: "user", profile: "work" }, version: "of a profile" },
        { name: { type: "user", profile: null }, version: version() },
      ];
      console.log(JSON.stringify({ id, result: { config: {}, origins: {}, layers } }));
      continue;
    }
    if (method === "config/value/write" && (params.expectedVersion ?? version()) !== version()) {
      console.log(JSON.stringify({ id, error: { code: -32600, message: "Configuration was modified since last read. Fetch latest version and retry." } }));
      continue;
    }
    if (method === "config/value/write") {
      const [[key, { trusted_hash }]] = Object.entries(params.value);
      fs.writeFileSync(params.filePath, "[" + params.keyPath + "." + JSON.stringify(key) + "]\\ntrusted_hash = " + JSON.stringify(trusted_hash) + "\\n");
    }
    const hooks = method === "hooks/list" ? JSON.parse(fs.readFileSync(${JSON.stringify(hooksFile)}, "utf8")) : [];
    if (method === "hooks/list") lists++;
    if (method === "hooks/list" && fs.existsSync(editFile)) {
      const { at, root, file, text } = JSON.parse(fs.readFileSync(editFile, "utf8"));
      if (lists === at) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), text);
        for (const hook of hooks) Object.assign(hook, { trustStatus: "modified", currentHash: folderHash(root) });
      }
    }
    console.log(JSON.stringify({ id, result: method === "hooks/list" ? { data: [{ cwd: params.cwds[0], hooks, warnings: [], errors: [] }] } : {} }));
    if (method === "hooks/list" && lists === 2 && fs.existsSync(${JSON.stringify(path.join(made.bin, WITHDRAW_AFTER_LIST))})) fs.rmSync(configFile);
  }
}
`,
  );
  return {
    ...made,
    device: {
      ...made.device,
      hosts: [{ host: "codex", cli: [process.execPath, script] }],
    },
  };
}

/** What hooks/list answers from now on, with a second hook of the plugin when beside is given. */
function listHooks(
  f: Fixture,
  beside?: { readonly enabled: boolean; readonly trustStatus: string },
): void {
  const now = contentHash(f);
  const held = trustedHash(f);
  write(
    path.join(f.bin, "hooks-now.json"),
    JSON.stringify([
      {
        key: HOOK,
        source: "plugin",
        pluginId: "kit@personal",
        enabled: true,
        trustStatus:
          held === undefined
            ? "untrusted"
            : held === now
              ? "trusted"
              : "modified",
        currentHash: now,
      },
      ...(beside === undefined
        ? []
        : [
            {
              key: "kit@personal:hooks/hooks.json:session_start:0:0",
              source: "plugin",
              pluginId: "kit@personal",
              currentHash: now,
              ...beside,
            },
          ]),
    ]),
  );
}

interface Meanwhile {
  /** Runs before each look at the device, and returns what Codex couldn't read then. */
  readonly looked?: () => ReadonlyArray<Unknown>;
  readonly beside?: { readonly enabled: boolean; readonly trustStatus: string };
  /** Gets each folder whose edit moved to the backup. */
  readonly moved?: Array<string>;
  readonly imageCache?: ImageCacheOptions;
}

/** One `sync --apply`, and the plan it ends with. */
async function update(
  f: Fixture,
  renewHooks: boolean,
  { looked, beside, moved, imageCache }: Meanwhile = {},
): Promise<Plan> {
  const look = () => {
    const unknown = looked?.() ?? [];
    listHooks(f, beside);
    return { codex: { ...seen(f), unknown } };
  };
  const options = {
    configurations: false,
    approvedHooks: null,
    validate: noValidation,
    validateProposed: noValidation,
    imageCache,
  };
  const { plan } = await Effect.runPromise(
    Effect.gen(function* () {
      const current = yield* planSync(f.setup, f.device, {
        ...options,
        observations: look(),
      });
      return yield* applySync(f.setup, f.device, current, {
        ...options,
        renewHooks,
        observe: look,
        backupEdits: (from) => {
          moved?.push(from);
        },
        codexProcesses: () => new Map(),
        warn: (line) => {
          f.warnings.push(line);
        },
      });
    }).pipe(Effect.provide(HOST_LAYERS)),
  );
  return plan;
}

/** A device in step with a release whose hook it trusts. */
async function settled(refuse = false): Promise<Fixture> {
  const f = device(refuse);
  release(f, "first release\n");
  await update(f, true);
  trust(f);
  return f;
}

const waiting = (plan: Plan) =>
  plan.blocked.map(({ kind, key }) => [kind, key?.subject]);
const WAITING = [["approval", "kit@personal"]];
const RENEWED =
  "Codex trusts the hooks of kit@personal again, as this release holds them";

test("a release that changes a trusted plugin renews Codex's trust in the same sync", async () => {
  const f = await settled();
  const before = trustedHash(f);
  release(f, "second release\n");
  const after = await update(f, true);
  expect(planExitCode(after)).toBe(0);
  expect(trustedHash(f)).toBe(contentHash(f));
  expect(trustedHash(f)).not.toBe(before);
  expect(f.warnings).toContain(RENEWED);
});

test("without --renew-hooks the trust stays a person's to give", async () => {
  const f = await settled();
  const before = trustedHash(f);
  release(f, "second release\n");
  expect(waiting(await update(f, false))).toEqual(WAITING);
  expect(trustedHash(f)).toBe(before);
  // The next update stops on it before it changes anything.
  release(f, "third release\n");
  await expect(update(f, false)).rejects.toThrow("Sync is blocked");
});

test("hooks that an earlier update left waiting don't stop the next release, which renews them", async () => {
  const f = await settled();
  release(f, "second release\n");
  await update(f, false);
  release(f, "third release\n");
  const after = await update(f, true);
  expect(planExitCode(after)).toBe(0);
  expect(read(path.join(installed(f) ?? "", "ordinary.txt"))).toBe(
    "third release\n",
  );
  expect(trustedHash(f)).toBe(contentHash(f));
});

test("beside waiting hooks, an edit still gets its backup and any other blocker still stops the update", async () => {
  const f = await settled();
  release(f, "second release\n");
  await update(f, false);
  const before = trustedHash(f);
  release(f, "third release\n");
  reviseLoose(f, "A newer loose skill.\n");
  write(path.join(f.loose, "SKILL.md"), "My loose skill.\n");
  const failed: Unknown = {
    source: "codex",
    reason: "a file did not open",
    surfaces: new Set(["agent"]),
    subjects: null,
    missingTree: null,
    online: false,
  };
  await expect(update(f, true, { looked: () => [failed] })).rejects.toThrow(
    "Sync is blocked",
  );
  expect(trustedHash(f)).toBe(before);
  expect(read(path.join(f.loose, "SKILL.md"))).toBe("My loose skill.\n");

  const moved: Array<string> = [];
  const after = await update(f, true, { moved });
  expect(planExitCode(after)).toBe(0);
  expect(moved).toEqual([f.loose]);
  expect(read(path.join(f.loose, "SKILL.md"))).toBe("A newer loose skill.\n");
  expect(trustedHash(f)).toBe(contentHash(f));
});

test("hooks that nobody trusted, or that lost their trust, stay so while the rest of the release installs", async () => {
  const f = await settled();
  fs.rmSync(config(f));
  release(f, "second release\n");
  reviseLoose(f, "A newer loose skill.\n");
  expect(waiting(await update(f, true))).toEqual(WAITING);
  expect(trustedHash(f)).toBeUndefined();
  expect(f.warnings).not.toContain(RENEWED);
  expect(read(path.join(f.loose, "SKILL.md"))).toBe("A newer loose skill.\n");
});

test("a plugin that differs from the release gets no trust", async () => {
  const f = await settled();
  const before = trustedHash(f);
  release(f, "second release\n");
  const after = await update(f, true, {
    looked: () => {
      const file = path.join(installed(f) ?? "", "ordinary.txt");
      if (read(file) === "second release\n") {
        fs.writeFileSync(file, "somebody else's text\n");
      }
      return [];
    },
  });
  expect(waiting(after)).toContainEqual(["local-edit", "kit@personal"]);
  expect(trustedHash(f)).toBe(before);
  expect(f.warnings).not.toContain(RENEWED);
});

/** Has the stand-in for Codex change a file below root while it answers hooks/list for the given time, and answer with
 * the hash of what it then finds. */
function editAtList(
  f: Fixture,
  edit: {
    readonly at: 1 | 2;
    readonly file: string;
    readonly root?: string;
  },
): void {
  write(
    path.join(f.bin, "edit-at-list.json"),
    JSON.stringify({ root: installed(f), text: "race edit\n", ...edit }),
  );
}

const holdsSecond = (f: Fixture) =>
  read(path.join(installed(f) ?? "", "ordinary.txt")) === "second release\n";

test.each([
  ["a file as Codex first reads it", 1, "ordinary.txt"],
  ["a file as Codex reads it again", 2, "ordinary.txt"],
  ["a Python cache, which no plan reports", 1, "__pycache__/kit.pyc"],
] as const)(
  "an edit during the renewal gets no trust: %s",
  async (_name, at, file) => {
    const f = await settled();
    const before = trustedHash(f);
    release(f, "second release\n");
    await update(f, true, {
      looked: () => {
        if (holdsSecond(f)) editAtList(f, { at, file });
        return [];
      },
    });
    expect(read(path.join(installed(f) ?? "", file))).toBe("race edit\n");
    expect(trustedHash(f)).toBe(before);
    expect(f.warnings).not.toContain(RENEWED);
  },
);

test("a version folder that appears during the renewal gets no trust", async () => {
  const f = await settled();
  const before = trustedHash(f);
  release(f, "second release\n");
  let other = "";
  await update(f, true, {
    looked: () => {
      if (other === "" && holdsSecond(f)) {
        other = `${installed(f) ?? ""}zzz`;
        editAtList(f, { at: 1, root: other, file: "ordinary.txt" });
      }
      return [];
    },
  });
  expect(installed(f)).toBe(other);
  expect(trustedHash(f)).toBe(before);
});

test("a trust that somebody withdraws during the renewal stays withdrawn", async () => {
  const f = await settled();
  release(f, "second release\n");
  let looks = 0;
  const after = await update(f, true, {
    looked: () => {
      if (holdsSecond(f) && ++looks === 2) fs.rmSync(config(f));
      return [];
    },
  });
  expect(looks).toBe(2);
  expect(waiting(after)).toEqual(WAITING);
  expect(trustedHash(f)).toBeUndefined();
});

test("a trust that somebody withdraws between Codex's last answer and the write stays withdrawn", async () => {
  const f = await settled();
  release(f, "second release\n");
  write(path.join(f.bin, WITHDRAW_AFTER_LIST), "");
  expect(waiting(await update(f, true))).toEqual(WAITING);
  expect(trustedHash(f)).toBeUndefined();
  expect(f.warnings).not.toContain(RENEWED);
  expect(f.warnings.join("\n")).toContain("Fetch latest version and retry");
});

test("an edit that the digest cache doesn't notice gets no trust", async () => {
  const f = await settled();
  const before = trustedHash(f);
  release(f, "second release\n");
  let cached = "";
  const after = await update(f, true, {
    looked: () => {
      if (holdsSecond(f)) {
        cached = path.join(installed(f) ?? "", "ordinary.txt");
        editAtList(f, { at: 1, file: "ordinary.txt" });
      }
      return [];
    },
    imageCache: {
      nowNs: 0n,
      cache: {
        lookupCachedSync: (file) =>
          file === cached
            ? new Bun.CryptoHasher("sha256")
                .update("second release\n")
                .digest("hex")
            : null,
        recordCachedSync: () => {},
      },
    },
  });
  expect(waiting(after)).toContainEqual(["local-edit", "kit@personal"]);
  expect(trustedHash(f)).toBe(before);
});

test.each([
  ["that Codex never trusted", { enabled: true, trustStatus: "untrusted" }],
  ["that somebody switched off", { enabled: false, trustStatus: "modified" }],
])("a plugin with a second hook %s gets no trust", async (_name, beside) => {
  const f = await settled();
  const before = trustedHash(f);
  release(f, "second release\n");
  expect(waiting(await update(f, true, { beside }))).toEqual(WAITING);
  expect(trustedHash(f)).toBe(before);
});

test.each([
  ["all of Codex", null, false],
  ["this plugin", ["kit@personal"], false],
  ["another plugin", ["other@personal"], true],
])("after a failed read of %s", async (_name, subjects, renews) => {
  const f = await settled();
  release(f, "second release\n");
  const failed: Unknown = {
    source: "codex",
    reason: "a file did not open",
    surfaces: new Set(["tree"]),
    subjects: subjects === null ? null : new Set(subjects),
    missingTree: null,
    online: false,
  };
  await update(f, true, {
    looked: () =>
      read(path.join(installed(f) ?? "", "ordinary.txt")) === "second release\n"
        ? [failed]
        : [],
  });
  expect(trustedHash(f) === contentHash(f)).toBe(renews);
});

test("a Codex that refuses the write leaves the row, and its words reach the log", async () => {
  const f = await settled(true);
  release(f, "second release\n");
  expect(waiting(await update(f, true))).toEqual(WAITING);
  expect(f.warnings.join("\n")).toContain(
    "Codex's trust in plugin hooks not renewed: ",
  );
  expect(f.warnings.join("\n")).toContain("the settings are read-only");
});
