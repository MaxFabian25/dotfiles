// The plan side of tests/test_accepted_installations.py and tests/test_sync.py: what a check reports
// for each artifact the engine owns, judged against the receipt of what this device accepted.
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CommandRunner } from "@dotfiles/platform";
import { Effect } from "effect";
import {
  AcceptedInstallations,
  DeviceRoots,
  EntrySource,
  FactValue,
  Install,
  RuntimeValidationError,
  STEPS,
  bindings,
  bytesDigest,
  computeIntent,
  factKeyId,
  isPlainRecord,
  planExitCode,
  planSummary,
  planSync,
  projectCodex,
} from "../src/index.ts";
import type {
  Artifact,
  DeviceInfo,
  Difference,
  Fact,
  LooseSkill,
  Observation,
  Package,
  Setup,
} from "../src/index.ts";

const UNACCOUNTED =
  "which holds something that neither a receipt nor the release accounts for";

const made: Array<string> = [];

afterEach(() => {
  for (const dir of made.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

interface Fixture {
  readonly dir: string;
  readonly roots: DeviceRoots;
  readonly plugin: string;
  readonly loose: string;
  readonly snapshot: string;
  readonly rules: string;
  readonly receipts: string;
  setup: Setup;
  readonly device: DeviceInfo;
}

// A device with one Codex plugin (kit@personal), one loose skill and the shared rules, each installed
// exactly as its release, and no receipts yet.
function fixture(options?: { readonly npmrc?: string }): Fixture {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-accepted-")),
  );
  made.push(dir);
  const home = path.join(dir, "home");
  const roots = new DeviceRoots({
    home,
    codexHome: path.join(home, ".codex"),
    claudeHome: path.join(home, ".claude"),
    agentsHome: path.join(home, ".agents"),
    engine: path.join(dir, "public"),
  });
  const owned = path.join(dir, "public", "owned", "kit");
  write(path.join(owned, ".codex-plugin", "plugin.json"), '{"name":"kit"}\n');
  write(path.join(owned, "skills", "one", "SKILL.md"), "Use a tool.\n");
  const plugin = path.join(
    roots.codexHome,
    "plugins",
    "cache",
    "personal",
    "kit",
    "1.0.0",
  );
  fs.cpSync(owned, plugin, { recursive: true });
  const snapshotSource = path.join(dir, "snapshot-source");
  write(path.join(snapshotSource, "SKILL.md"), "A loose skill.\n");
  const looseDigest = roots.treeDigestSync(snapshotSource);
  const snapshot = path.join(
    dir,
    "private",
    "setup",
    "snapshots",
    looseDigest.slice(7),
  );
  fs.cpSync(snapshotSource, snapshot, { recursive: true });
  const loose = path.join(roots.codexHome, "skills", "loose");
  fs.cpSync(snapshotSource, loose, { recursive: true });
  const rulesText = "Shared rules.\n";
  const rules = path.join(roots.codexHome, "AGENTS.md");
  write(rules, rulesText);
  if (options?.npmrc !== undefined) {
    write(
      path.join(dir, "public", "config", "npm", "npmrc.toml"),
      options.npmrc,
    );
  }

  const pkg: Package = {
    entryKind: "package",
    name: "kit",
    visibility: "public",
    note: "",
    source: EntrySource.LocalSource({
      path: "owned/kit",
      digest: roots.treeDigestSync(owned),
      variants: {},
    }),
    modes: {},
    toolNotes: "audit",
    codex: {
      installs: [Install.EngineInstall({ enabled: true, keepCurrent: false })],
      hooks: "off",
      roles: null,
      adaptation: null,
      windowsReplace: [],
      replace: [],
    },
    claude: null,
    platforms: new Set(),
    forbid: [],
  };
  const looseSkill: LooseSkill = {
    entryKind: "loose",
    name: "loose",
    visibility: "private",
    note: "",
    source: EntrySource.SnapshotSource({ snapshots: { codex: looseDigest } }),
    place: { codex: true },
    codexEnableRow: false,
  };
  const setup: Setup = {
    roots: {
      publicRoot: path.join(dir, "public", "setup"),
      privateRoot: path.join(dir, "private", "setup"),
    },
    packages: { kit: pkg },
    repos: {},
    loose: { loose: looseSkill },
    hostSkills: {},
    rules: {
      text: new TextEncoder().encode(rulesText),
      digest: bytesDigest(rulesText),
    },
    noteRules: [],
    publicRepositories: new Set(),
    lock: {
      kit: {
        intent: computeIntent(pkg, {}),
        trees: {
          codex: { version: "1.0.0", digest: roots.treeDigestSync(plugin) },
        },
        roles: {},
        placements: {},
        hooks: 0,
      },
      loose: {
        intent: computeIntent(looseSkill, {}),
        trees: {},
        roles: {},
        placements: { codex: looseDigest },
        hooks: 0,
      },
    },
    expectedUnmanaged: {},
    runtime: null,
    accountHomes: {},
  };
  const device: DeviceInfo = {
    platform: "linux",
    deviceList: "linux",
    roots,
    hosts: [{ host: "codex", cli: ["codex"] }],
    absent: [],
    wsl: false,
  };
  return {
    dir,
    roots,
    plugin,
    loose,
    snapshot,
    rules,
    receipts: path.join(roots.codexHome, "dotfiles", "accepted"),
    setup,
    device,
  };
}

// What Codex reports when every projected fact is on the device as described.
function inStep(f: Fixture, extra: ReadonlyArray<Fact> = []): Observation {
  const facts = new Map<string, Fact>(projectCodex(f.setup));
  for (const fact of extra) {
    facts.set(factKeyId(fact.key), fact);
  }
  return {
    host: "codex",
    version: "codex-cli 1.0.0",
    facts,
    offered: new Set(),
    notes: [],
    unknown: [],
    details: new Map(),
  };
}

const noValidation = () => Effect.void;

function owner(f: Fixture, configurations = false): AcceptedInstallations {
  return new AcceptedInstallations(f.setup, f.device, { configurations });
}

function artifact(
  o: AcceptedInstallations,
  f: Fixture,
  identity: string,
): Artifact {
  const found = o
    .artifacts({ codex: inStep(f) })
    .find((a) => a.identity === identity);
  if (found === undefined) {
    throw new Error(`no artifact ${identity}`);
  }
  return found;
}

// The receipt an apply writes once it has verified what it installed.
function accept(
  f: Fixture,
  identity: string,
  configurations = false,
): Record<string, unknown> {
  const o = owner(f, configurations);
  const a = artifact(o, f, identity);
  const accepted = {
    path: a.current,
    image: o.read(a),
    intent: a.intent,
    bindings: bindings(a.aliases),
    provenance: a.provenance,
  };
  writeReceipt(o, identity, { schema: 1, identity, accepted, pending: null });
  return accepted;
}

function writeReceipt(
  o: AcceptedInstallations,
  identity: string,
  value: unknown,
): void {
  write(o.receiptPath(identity), JSON.stringify(value));
}

// The receipt an earlier accept() wrote, with its accepted record open for a test to rewrite.
function storedReceipt(
  o: AcceptedInstallations,
  identity: string,
): { readonly accepted: Record<string, unknown> } {
  const value: unknown = JSON.parse(
    fs.readFileSync(o.receiptPath(identity), "utf8"),
  );
  const accepted = isPlainRecord(value) ? value["accepted"] : undefined;
  if (!isPlainRecord(value) || !isPlainRecord(accepted)) {
    throw new Error(`no accepted record for ${identity}`);
  }
  return { ...value, accepted };
}

function acceptAll(f: Fixture): void {
  for (const identity of [
    "plugin:codex:kit@personal",
    "codex:LOOSE_SKILL:{codex_home}/skills/loose",
    `rules:${f.rules}`,
  ]) {
    accept(f, identity);
  }
}

const inspect = (f: Fixture, configurations = false) =>
  Effect.runPromise(
    owner(f, configurations).inspect({ codex: inStep(f) }, noValidation),
  ).then((result) => result.differences.map((d) => `${d.kind} ${d.detail}`));

describe("AcceptedInstallations.inspect", () => {
  test("receipts that name what is installed leave nothing to do (test_noop_apply_does_not_create_any_files)", async () => {
    const f = fixture();
    acceptAll(f);
    expect(await inspect(f)).toEqual([]);
  });

  test("an edit to an installed plugin blocks as a local edit (test_preplan_ordinary_edit_is_blocked)", async () => {
    const f = fixture();
    acceptAll(f);
    write(path.join(f.plugin, "skills", "one", "SKILL.md"), "Edited.\n");
    expect(await inspect(f)).toEqual([
      `local-edit plugin:codex:kit@personal: Installed bytes differ from the accepted image: ${f.plugin} · ${STEPS.backedUp()}`,
    ]);
  });

  test("an edited loose skill blocks, and the edited rules file is a change that backs up the edit", async () => {
    const f = fixture();
    acceptAll(f);
    write(f.rules, "Edited rules.\n");
    write(path.join(f.loose, "notes.md"), "mine\n");
    expect(await inspect(f)).toEqual([
      `local-edit codex:LOOSE_SKILL:{codex_home}/skills/loose: Installed bytes differ from the accepted image: ${f.loose} · ${STEPS.backedUp()}`,
      `changed rules:${f.rules}: Back up the hand edit, then install the release over it`,
    ]);
  });

  test("an edited rules file whose release changed is a change that backs up the edit", async () => {
    const f = fixture();
    acceptAll(f);
    const o = owner(f);
    const identity = `rules:${f.rules}`;
    const receipt = storedReceipt(o, identity);
    receipt.accepted["intent"] = `sha256:${"0".repeat(64)}`;
    writeReceipt(o, identity, receipt);
    write(f.rules, "Edited rules.\n");
    expect(await inspect(f)).toEqual([
      `changed ${identity}: Back up the hand edit, then install the release over it`,
    ]);
  });

  test("a plugin cache that went missing is recreated (test_a_destination_that_went_missing_is_created_again_without_the_backup_of_the_tree_before)", async () => {
    const f = fixture();
    acceptAll(f);
    fs.rmSync(f.plugin, { recursive: true });
    expect(await inspect(f)).toEqual([
      "missing plugin:codex:kit@personal: Recreate an absent managed artifact",
    ]);
  });

  test("without receipts, absent artifacts are created and exact ones adopted (test_receiptless_exact_content_is_independently_adopted_without_content_writes)", async () => {
    const f = fixture();
    fs.rmSync(f.plugin, { recursive: true });
    expect(await inspect(f)).toEqual([
      "missing plugin:codex:kit@personal: Create an absent managed artifact",
      "changed codex:LOOSE_SKILL:{codex_home}/skills/loose: Verify pinned desired bytes before receipt-only adoption; mismatches are refused",
      `changed rules:${f.rules}: Verify pinned desired bytes before receipt-only adoption; mismatches are refused`,
    ]);
  });

  test("without a receipt, content that differs from the release is refused (test_receiptless_mismatch_refuses_all_live_changes)", async () => {
    const f = fixture();
    accept(f, "plugin:codex:kit@personal");
    write(path.join(f.loose, "SKILL.md"), "Someone else's skill.\n");
    write(f.rules, "Someone else's rules.\n");
    expect(await inspect(f)).toEqual([
      `local-edit codex:LOOSE_SKILL:{codex_home}/skills/loose: Unverified existing content preserved: codex:LOOSE_SKILL:{codex_home}/skills/loose at ${f.loose}, ${UNACCOUNTED} · ${STEPS.moveAside(f.loose)}`,
      `local-edit rules:${f.rules}: Unverified existing content preserved: rules:${f.rules}, ${UNACCOUNTED} · ${STEPS.moveAside(f.rules)}`,
    ]);
  });

  test("planning leaves unrecorded paths out of the automatic backup list", () => {
    const f = fixture();
    accept(f, "plugin:codex:kit@personal");
    write(path.join(f.loose, "SKILL.md"), "Someone else's skill.\n");
    write(f.rules, "Someone else's rules.\n");
    expect(owner(f).editedFolders({ codex: inStep(f) })).toEqual([]);
    expect(fs.readFileSync(path.join(f.loose, "SKILL.md"), "utf8")).toBe(
      "Someone else's skill.\n",
    );
    expect(fs.readFileSync(f.rules, "utf8")).toBe("Someone else's rules.\n");
  });

  test("a linked working copy stays in place even with an installation receipt", () => {
    const f = fixture();
    acceptAll(f);
    const elsewhere = path.join(f.dir, "working-copy");
    fs.cpSync(f.loose, elsewhere, { recursive: true });
    write(path.join(elsewhere, "SKILL.md"), "Mine.\n");
    fs.rmSync(f.loose, { recursive: true });
    // A junction on Windows, which needs no developer mode; other platforms ignore the type.
    fs.symlinkSync(elsewhere, f.loose, "junction");
    expect(owner(f).editedFolders({ codex: inStep(f) })).toEqual([]);
    expect(fs.readFileSync(path.join(f.loose, "SKILL.md"), "utf8")).toBe(
      "Mine.\n",
    );
  });

  test("an edited loose skill whose release changed blocks as the pull does (test_the_check_blocks_an_edited_loose_skill_whose_release_changed_as_the_pull_does)", async () => {
    const f = fixture();
    acceptAll(f);
    const o = owner(f);
    const identity = "codex:LOOSE_SKILL:{codex_home}/skills/loose";
    const receipt = storedReceipt(o, identity);
    receipt.accepted["intent"] = `sha256:${"0".repeat(64)}`;
    writeReceipt(o, identity, receipt);
    expect(await inspect(f)).toEqual([
      `changed ${identity}: Prepare the reviewed desired image`,
    ]);
    write(path.join(f.loose, "SKILL.md"), "Edited.\n");
    expect(await inspect(f)).toEqual([
      `local-edit ${identity}: Unverified existing content preserved: ${identity} at ${f.loose}, ${UNACCOUNTED} · ${STEPS.moveAside(f.loose)}`,
    ]);
  });

  test("a receipt whose intent is older asks to prepare the release (test_repository_receipt_preserves_the_resolved_pin_and_replayable_selection)", async () => {
    const f = fixture();
    acceptAll(f);
    const o = owner(f);
    const identity = "plugin:codex:kit@personal";
    const receipt = storedReceipt(o, identity);
    receipt.accepted["intent"] = `sha256:${"0".repeat(64)}`;
    writeReceipt(o, identity, receipt);
    expect(await inspect(f)).toEqual([
      "changed plugin:codex:kit@personal: Prepare the reviewed desired image",
    ]);
    receipt.accepted["path"] = path.join(f.dir, "elsewhere");
    writeReceipt(o, identity, receipt);
    expect(await inspect(f)).toEqual([
      "changed plugin:codex:kit@personal: Verify the installation at its new location",
    ]);
  });

  test("a move Windows held leaves a pending replacement the next check finishes (assert_move_waits)", async () => {
    const f = fixture();
    acceptAll(f);
    const o = owner(f);
    const identity = "codex:LOOSE_SKILL:{codex_home}/skills/loose";
    const a = artifact(o, f, identity);
    const before = o.read(a);
    const receipt = storedReceipt(o, identity);
    const work = path.join(
      path.dirname(f.loose),
      `.sync-loose-${"a".repeat(32)}`,
    );
    const target = {
      ...receipt.accepted,
      image: {
        kind: "tree",
        entries: {
          "SKILL.md": {
            kind: "file",
            sha256: bytesDigest("A second loose skill.\n"),
          },
        },
      },
    };
    const pending = {
      before,
      before_path: f.loose,
      bindings: bindings([f.loose]),
      destination_before: before,
      target,
      staged: path.join(work, "staged"),
      displaced: path.join(work, "displaced"),
      swap_before: before,
    };
    writeReceipt(o, identity, {
      schema: 1,
      identity,
      accepted: receipt.accepted,
      pending,
    });
    expect(await inspect(f)).toEqual([
      `changed ${identity}: Finish a verified pending replacement`,
    ]);
    write(path.join(f.loose, "SKILL.md"), "Neither.\n");
    expect(await inspect(f)).toEqual([
      `local-edit ${identity}: Unknown partial installation preserved: ${identity} at ${f.loose}, which no longer fits the unfinished replacement in ${o.receiptPath(identity)} · ${STEPS.moveAside(o.receiptPath(identity), f.loose)}`,
    ]);
  });

  test("a pending in-place plugin replacement from an earlier engine is not recovered", async () => {
    const f = fixture();
    acceptAll(f);
    const o = owner(f);
    const identity = "plugin:codex:kit@personal";
    const receipt = storedReceipt(o, identity);
    const image = receipt.accepted["image"];
    const work = path.join(
      path.dirname(f.plugin),
      `.sync-1.0.0-${"b".repeat(32)}`,
    );
    writeReceipt(o, identity, {
      ...receipt,
      pending: {
        before: image,
        before_path: f.plugin,
        bindings: receipt.accepted["bindings"],
        destination_before: image,
        target: receipt.accepted,
        staged: path.join(work, "staged"),
        displaced: path.join(work, "displaced"),
        swap_before: image,
      },
    });
    const [row] = await inspect(f);
    expect(row).toStartWith(
      `incomplete ${identity}: its receipt records an in-place plugin replacement`,
    );
  });

  test("unreadable receipts make the check incomplete", async () => {
    const f = fixture();
    acceptAll(f);
    const o = owner(f);
    const pluginReceipt = o.receiptPath("plugin:codex:kit@personal");
    const looseId = "codex:LOOSE_SKILL:{codex_home}/skills/loose";
    writeReceipt(o, "plugin:codex:kit@personal", {
      schema: 2,
      identity: "plugin:codex:kit@personal",
      accepted: {},
    });
    writeReceipt(o, looseId, {
      schema: 1,
      identity: looseId,
      accepted: null,
      pending: null,
    });
    writeReceipt(o, `rules:${f.rules}`, {
      schema: 1,
      identity: `rules:${f.rules}`,
      accepted: { path: f.rules },
    });
    expect(await inspect(f)).toEqual([
      `incomplete plugin:codex:kit@personal: Unsupported accepted installation receipt: ${pluginReceipt} · ${STEPS.moveAside(pluginReceipt, path.dirname(f.plugin))}`,
      `incomplete ${looseId}: Empty accepted installation receipt: ${o.receiptPath(looseId)} · ${STEPS.moveAside(o.receiptPath(looseId), f.loose)}`,
      `incomplete rules:${f.rules}: Malformed accepted image: ${o.receiptPath(`rules:${f.rules}`)} · ${STEPS.moveAside(o.receiptPath(`rules:${f.rules}`), f.rules)}`,
    ]);
  });

  test("a linked plugin folder is refused and a retargeted rules link blocks (test_unowned_extra_content_and_linked_working_copy_are_blocked)", async () => {
    const f = fixture();
    acceptAll(f);
    const real = path.join(f.dir, "real-kit");
    fs.renameSync(f.plugin, real);
    fs.symlinkSync(real, f.plugin);
    const o = owner(f);
    // The receipt binds the plugin's path, so the link shows first as a changed binding, and
    // without a receipt as a linked working copy.
    expect(await inspect(f)).toEqual([
      `local-edit plugin:codex:kit@personal: Accepted path binding changed: plugin:codex:kit@personal: ${f.plugin} no longer resolves as ${o.receiptPath("plugin:codex:kit@personal")} records it · ${STEPS.moveAside(o.receiptPath("plugin:codex:kit@personal"), f.plugin)}`,
    ]);
    fs.rmSync(o.receiptPath("plugin:codex:kit@personal"));
    const other = path.join(f.dir, "other-rules.md");
    write(other, "Shared rules.\n");
    const identity = `rules:${f.rules}`;
    const receipt = storedReceipt(o, identity);
    receipt.accepted["bindings"] = [
      {
        path: f.rules,
        physical: other,
        links: [{ path: f.rules, target: other }],
      },
    ];
    writeReceipt(o, identity, receipt);
    expect(await inspect(f)).toEqual([
      `local-edit plugin:codex:kit@personal: Refusing a linked working copy: ${f.plugin} · ${STEPS.moveAside(f.plugin)}`,
      `local-edit ${identity}: Accepted path binding changed: ${identity}: ${f.rules} no longer resolves as ${o.receiptPath(identity)} records it · ${STEPS.moveAside(o.receiptPath(identity), f.rules)}`,
    ]);
  });

  test("rules reached through a link share one artifact and receipt", () => {
    const f = fixture();
    const claudeRules = path.join(f.roots.claudeHome, "CLAUDE.md");
    fs.mkdirSync(path.dirname(claudeRules), { recursive: true });
    fs.symlinkSync(path.join("..", ".codex", "AGENTS.md"), claudeRules);
    const o = new AcceptedInstallations(
      f.setup,
      {
        ...f.device,
        hosts: [...f.device.hosts, { host: "claude", cli: ["claude"] }],
      },
      { configurations: false },
    );
    const rules = o
      .artifacts({ codex: inStep(f) })
      .filter((a) => a.kind === "file");
    expect(rules.map((a) => [a.identity, a.aliases])).toEqual([
      [`rules:${f.rules}`, [f.rules, claudeRules]],
    ]);
    expect(bindings([claudeRules])[0]).toEqual({
      path: claudeRules,
      physical: f.rules,
      links: [
        { path: claudeRules, target: path.join("..", ".codex", "AGENTS.md") },
      ],
    });
  });

  test("a release that manages one more key accepts it only while it is absent (test_toml_fields_accept_a_newly_managed_key_only_while_it_is_absent)", async () => {
    const f = fixture({ npmrc: "min-release-age = 3\n" });
    acceptAll(f);
    const npmrc = path.join(f.roots.home, ".npmrc");
    write(npmrc, "min-release-age=3\n");
    accept(f, "configuration:npm-user", true);
    expect(await inspect(f, true)).toEqual([]);
    write(
      path.join(f.dir, "public", "config", "npm", "npmrc.toml"),
      "min-release-age = 3\nfund = false\n",
    );
    expect(await inspect(f, true)).toEqual([
      "changed configuration:npm-user: Prepare the reviewed desired image",
    ]);
    write(npmrc, "min-release-age=3\nfund=true\n");
    expect(await inspect(f, true)).toEqual([
      `local-edit configuration:npm-user: Unverified existing content preserved: configuration:npm-user at ${npmrc}, ${UNACCOUNTED} · ${STEPS.takeOut(npmrc, ["fund", "min-release-age"])}`,
    ]);
    write(npmrc, "min-release-age=5\n");
    expect(await inspect(f, true)).toEqual([
      `local-edit configuration:npm-user: Unverified existing content preserved: configuration:npm-user at ${npmrc}, ${UNACCOUNTED} · ${STEPS.takeOut(npmrc, ["min-release-age"])}`,
    ]);
  });

  test("runtime validation runs only when no configuration row is open", async () => {
    const f = fixture({ npmrc: "min-release-age = 3\n" });
    acceptAll(f);
    const validate = () =>
      Effect.fail(
        new RuntimeValidationError({
          message: "Codex did not resolve the requested spawn override setting",
        }),
      );
    const rows = (
      await Effect.runPromise(
        owner(f, true).inspect({ codex: inStep(f) }, validate),
      )
    ).differences;
    expect(rows.map((d) => `${d.kind} ${d.detail}`)).toEqual([
      "missing configuration:npm-user: Create an absent managed artifact",
    ]);
    write(path.join(f.roots.home, ".npmrc"), "min-release-age=3\n");
    accept(f, "configuration:npm-user", true);
    const after = (
      await Effect.runPromise(
        owner(f, true).inspect({ codex: inStep(f) }, validate),
      )
    ).differences;
    expect(after.map((d) => `${d.kind} ${d.detail}`)).toEqual([
      "incomplete Runtime configuration validation failed: Codex did not resolve the requested spawn override setting",
    ]);
  });
});

const plan = (f: Fixture, observation?: Observation) =>
  Effect.runPromise(
    planSync(f.setup, f.device, {
      configurations: false,
      observations: { codex: observation ?? inStep(f) },
      validate: noValidation,
      approvedHooks: null,
    }).pipe(Effect.provide(CommandRunner.layer)),
  );

const rows = (differences: ReadonlyArray<Difference>) =>
  differences.map((d) => `${d.kind} ${d.entry?.name ?? "-"} ${d.detail}`);

describe("planSync", () => {
  test("a device in step exits 0 with an empty summary", async () => {
    const f = fixture();
    acceptAll(f);
    const p = await plan(f);
    expect(planExitCode(p)).toBe(0);
    expect(rows(p.result.differences)).toEqual([]);
    expect(planSummary(p)).toBe(
      "Managed changes: 0; blocking issues: 0; unmanaged differences left untouched: 0.",
    );
  });

  test("an owned change exits 1, a local edit 2, and an unreadable receipt 3", async () => {
    const f = fixture();
    acceptAll(f);
    fs.rmSync(f.plugin, { recursive: true });
    const missing = await plan(f);
    expect(planExitCode(missing)).toBe(1);
    expect(rows(missing.changes)).toEqual([
      "missing kit plugin:codex:kit@personal: Recreate an absent managed artifact",
    ]);
    write(path.join(f.loose, "notes.md"), "mine\n");
    const edited = await plan(f);
    expect(planExitCode(edited)).toBe(2);
    expect(rows(edited.blocked)).toEqual([
      `local-edit loose codex:LOOSE_SKILL:{codex_home}/skills/loose: Installed bytes differ from the accepted image: ${f.loose} · ${STEPS.backedUp()}`,
    ]);
    write(owner(f).receiptPath(`rules:${f.rules}`), "{");
    expect(planExitCode(await plan(f))).toBe(3);
  });

  test("a stale lock blocks and hides the rows of its entry", async () => {
    const f = fixture();
    acceptAll(f);
    write(path.join(f.loose, "notes.md"), "mine\n");
    const lock = f.setup.lock["loose"];
    if (lock === undefined) {
      throw new Error("fixture lock");
    }
    f.setup = {
      ...f.setup,
      lock: {
        ...f.setup.lock,
        loose: { ...lock, intent: `sha256:${"9".repeat(64)}` },
      },
    };
    const p = await plan(f);
    expect(planExitCode(p)).toBe(2);
    expect(rows(p.blocked)).toEqual([
      "stale-lock loose its lock is missing or no longer matches the entry · run bun packages/cli/src/index.ts lock --entry loose --write in the checkout that you edit and release it, or pull again once a newer release has the lock",
    ]);
  });

  test("a listed unmanaged item becomes a note and a stale listing shows (test_a_listed_unmanaged_item_becomes_a_note_and_a_stale_listing_shows)", async () => {
    const f = fixture();
    acceptAll(f);
    const key = {
      host: "codex" as const,
      surface: "loose_skill" as const,
      subject: "{codex_home}/skills/mine",
    };
    const gone = {
      host: "codex" as const,
      surface: "loose_skill" as const,
      subject: "{codex_home}/skills/gone",
    };
    f.setup = { ...f.setup, expectedUnmanaged: { linux: [key, gone] } };
    const extra: Fact = {
      key,
      value: FactValue.FileValue({ digest: `sha256:${"7".repeat(64)}` }),
      entry: null,
      follows: null,
    };
    const p = await plan(f, inStep(f, [extra]));
    expect(planExitCode(p)).toBe(0);
    expect(p.expected.map((d) => d.key?.subject)).toEqual([
      "{codex_home}/skills/mine",
    ]);
    expect(
      p.result.notes.map((n) => `${n.kind} ${n.subject}: ${n.detail}`),
    ).toEqual([
      "device-local expected unmanaged items: 1 named in devices/linux.toml; sync leaves them alone",
      "residue {codex_home}/skills/gone: listed in devices/linux.toml but no longer an unmanaged difference here",
    ]);
    expect(planSummary(p)).toBe(
      "Managed changes: 0; blocking issues: 0; unmanaged differences left untouched: 0, plus 1 this device is expected to have.",
    );
  });
});
