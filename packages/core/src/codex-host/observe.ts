import * as path from "node:path";
import { Effect } from "effect";
import {
  Observer,
  observeLoose,
  observeTrees,
  runCliOutput,
} from "../host-observation.ts";
import type { TreeHashOptions } from "../host-observation.ts";
import {
  Detail,
  FactValue,
  bytesDigest,
  compareCodeUnits,
  factKeyId,
  getStringProp,
  isPlainRecord,
  isRelativeTo,
} from "../host-state.ts";
import type {
  DeviceRoots,
  FactKey,
  ObserveRequest,
  SkillMode,
} from "../host-state.ts";
import { readApprovedHooks } from "./app-server.ts";
import {
  isLooseDir,
  listLooseChildren,
  listTomlFileNames,
  readConfigToml,
  readExplicitAndImplicitSafe,
  readFileBytesIfExists,
  readSkillNamesSafe,
} from "./filesystem.ts";
import { findStrayApprovals } from "./hooks.ts";
import { CODEX_CATALOGS, EVERY_SKILL, HOST, cachePathOf } from "./model.ts";
import {
  observeMarketplacesAndPlugins,
  observePluginInventory,
} from "./observe-inventory.ts";

export interface ObserveCodexOptions {
  readonly remoteRpcTimeoutMs?: number | undefined;
}

export const observeCodex = Effect.fn("observeCodex")(function* (
  roots: DeviceRoots,
  cli: ReadonlyArray<string>,
  request: ObserveRequest,
  treeOptions?: TreeHashOptions,
  options?: ObserveCodexOptions,
) {
  const seen = new Observer(HOST, roots);
  const homeEnv: Record<string, string | undefined> = {
    ...process.env,
    CODEX_HOME: roots.codexHome,
  };

  const version = yield* runCliOutput([...cli, "--version"], {
    env: homeEnv,
  }).pipe(
    Effect.map((out) => out.trim()),
    Effect.orElseSucceed(() => "unknown"),
  );

  const configPath = path.join(roots.codexHome, "config.toml");
  const config = readConfigToml(configPath, seen);

  const configPlugins = isPlainRecord(config["plugins"])
    ? config["plugins"]
    : {};
  seen.names("plugin", Object.keys(configPlugins));
  const configMarketplaces = isPlainRecord(config["marketplaces"])
    ? config["marketplaces"]
    : {};
  const configFeatures = isPlainRecord(config["features"])
    ? config["features"]
    : {};
  const remotePluginDisabled = configFeatures["remote_plugin"] === false;

  const inventoryState = yield* observePluginInventory({
    roots,
    cli,
    request,
    homeEnv,
    configPlugins,
    remotePluginDisabled,
    remoteRpcTimeoutMs: options?.remoteRpcTimeoutMs,
    seen,
  });
  const {
    listed,
    remoteListed,
    inventory,
    listingSkills,
    installed,
    named,
    offered,
  } = inventoryState;

  const hooksByPlugin = yield* observeMarketplacesAndPlugins({
    roots,
    configPlugins,
    configMarketplaces,
    state: inventoryState,
    treeOptions,
    seen,
  });

  const ownerOf = (name: string): FactKey | null => {
    const list = named.get(name) ?? [];
    const chosen = list.find((p) => p.enabled) ?? list[0];
    return chosen !== undefined ? seen.key("plugin", chosen.pluginId) : null;
  };

  const toggleSkill = (
    subject: string,
    mode: SkillMode,
    follows: FactKey | null = null,
  ) => {
    const existing = seen.facts.get(factKeyId(seen.key("skill", subject)));
    const finalMode: SkillMode =
      existing !== undefined &&
      FactValue.$is("SkillMode")(existing.value) &&
      existing.value.mode === "off"
        ? "off"
        : mode;
    seen.add(
      "skill",
      subject,
      FactValue.SkillMode({ mode: finalMode }),
      follows,
    );
  };

  const looseHomes = new Map<string, Array<string>>();
  for (const folder of [
    path.join(roots.codexHome, "skills"),
    path.join(roots.agentsHome, "skills"),
  ]) {
    for (const child of listLooseChildren(folder)) {
      const name = path.basename(child);
      const list = looseHomes.get(name) ?? [];
      list.push(roots.tokens(path.join(child, "SKILL.md")));
      looseHomes.set(name, list);
    }
  }

  const staleToggles = new Map<string, number>();
  let redundant = 0;
  let localToggles = 0;
  const every = new Set<string>();
  for (const subject of request.disables) {
    if (subject.endsWith(`:${EVERY_SKILL}`)) {
      every.add(subject.slice(0, -(EVERY_SKILL.length + 1)));
    }
  }
  const modesBySkill = new Map<string, Set<SkillMode>>();

  const skillsSection = isPlainRecord(config["skills"]) ? config["skills"] : {};
  const skillsConfig = Array.isArray(skillsSection["config"])
    ? skillsSection["config"]
    : [];
  for (const rawEntry of skillsConfig) {
    if (!isPlainRecord(rawEntry)) {
      continue;
    }
    const mode: SkillMode = rawEntry["enabled"] === true ? "on" : "off";
    if (typeof rawEntry["path"] === "string") {
      const entryPathVal = rawEntry["path"];
      if (
        isRelativeTo(entryPathVal, roots.codexHome) ||
        isRelativeTo(entryPathVal, roots.agentsHome)
      ) {
        toggleSkill(roots.tokens(entryPathVal), mode);
      } else {
        localToggles += 1;
      }
      continue;
    }
    const name = getStringProp(rawEntry, "name") ?? "";
    const colonIdx = name.indexOf(":");
    const pluginName = colonIdx === -1 ? name : name.slice(0, colonIdx);
    const skillName = colonIdx === -1 ? "" : name.slice(colonIdx + 1);
    if (skillName === "") {
      for (const subject of looseHomes.get(name) ?? [name]) {
        toggleSkill(subject, mode);
      }
    } else if (!listed) {
      continue;
    } else if (!named.has(pluginName)) {
      if (remoteListed) {
        staleToggles.set(pluginName, (staleToggles.get(pluginName) ?? 0) + 1);
      }
    } else if (every.has(pluginName) && !request.skills.has(name)) {
      const set = modesBySkill.get(name) ?? new Set<SkillMode>();
      set.add(mode);
      modesBySkill.set(name, set);
    } else if (
      !remoteListed &&
      !request.skills.has(name) &&
      !request.disables.has(name)
    ) {
      // It may belong to an online plugin of the same name, which couldn't be read.
      continue;
    } else if (mode === "off") {
      seen.add(
        "skill",
        name,
        FactValue.SkillMode({ mode }),
        ownerOf(pluginName),
      );
    } else if (
      (named.get(pluginName) ?? []).some((p) =>
        CODEX_CATALOGS.has(p.marketplaceName),
      )
    ) {
      seen.add(
        "skill",
        name,
        FactValue.SkillMode({ mode }),
        ownerOf(pluginName),
      );
    } else {
      redundant += 1;
    }
  }

  for (const pluginName of [...every].sort(compareCodeUnits)) {
    const subject = `${pluginName}:${EVERY_SKILL}`;
    const needed = new Set<string>();
    let failed = false;
    for (const copy of listingSkills.filter((p) => p.name === pluginName)) {
      const cacheDir = cachePathOf(roots, copy);
      const res = readSkillNamesSafe(
        roots.codexHome,
        cacheDir,
        copy.source["source"] === "remote",
      );
      if (!res.ok) {
        seen.unread(cacheDir, res.error, ["skill"], [subject]);
        failed = true;
        break;
      }
      for (const skill of res.names) {
        needed.add(skill);
      }
    }
    if (!failed) {
      const names = new Set<string>();
      for (const s of needed) {
        const full = `${pluginName}:${s}`;
        if (!request.skills.has(full)) {
          names.add(full);
        }
      }
      seen.details.set(
        factKeyId(seen.key("skill", subject)),
        Detail.OffRows({ names }),
      );
      const allOff = [...names].every((n) => {
        const set = modesBySkill.get(n);
        return set !== undefined && set.size === 1 && set.has("off");
      });
      if (allOff) {
        seen.add(
          "skill",
          subject,
          FactValue.SkillMode({ mode: "off" }),
          ownerOf(pluginName),
        );
      }
    }
  }

  if (staleToggles.size > 0) {
    let total = 0;
    for (const count of staleToggles.values()) {
      total += count;
    }
    const sortedNames = [...staleToggles.keys()].sort(compareCodeUnits);
    seen.note(
      "residue",
      "skills.config",
      `${String(total)} toggles for ${String(staleToggles.size)} plugins Codex no longer has: ${sortedNames.join(", ")}`,
    );
  }
  if (redundant > 0) {
    seen.note(
      "residue",
      "skills.config",
      `${String(redundant)} enables on skills of pinned plugins, which are on by default`,
    );
  }

  const namedSkills = new Map<string, Set<string>>();
  for (const subject of request.skills) {
    const idx = subject.indexOf(":");
    if (idx !== -1 && idx + 1 < subject.length) {
      const pName = subject.slice(0, idx);
      const sName = subject.slice(idx + 1);
      const set = namedSkills.get(pName) ?? new Set<string>();
      set.add(sName);
      namedSkills.set(pName, set);
    }
  }

  const enabledNames = new Set(
    inventory.filter((p) => p.enabled).map((p) => p.name),
  );
  for (const plugin of inventory) {
    if (!plugin.enabled && enabledNames.has(plugin.name)) {
      continue;
    }
    const cacheDir = cachePathOf(roots, plugin);
    const partial =
      CODEX_CATALOGS.has(plugin.marketplaceName) ||
      !(plugin.enabled || request.everything);
    const pSkills = namedSkills.get(plugin.name) ?? new Set<string>();
    const wanted = partial
      ? new Set(
          [...pSkills].filter(
            (s) => !request.disables.has(`${plugin.name}:${s}`),
          ),
        )
      : null;
    if (partial && wanted !== null && wanted.size === 0) {
      continue;
    }
    const skillRes = readExplicitAndImplicitSafe(
      roots,
      cacheDir,
      wanted,
      pSkills,
    );
    if (!skillRes.ok) {
      const subjects =
        wanted !== null
          ? [...wanted].map((s) => `${plugin.name}:${s}`)
          : [plugin.pluginId];
      seen.unread(cacheDir, skillRes.error, ["skill"], subjects);
      continue;
    }
    const follows = seen.key("plugin", plugin.pluginId);
    for (const skill of skillRes.explicit) {
      const key = seen.key("skill", `${plugin.name}:${skill}`);
      if (!seen.facts.has(factKeyId(key))) {
        seen.add(
          "skill",
          key.subject,
          FactValue.SkillMode({ mode: "explicit" }),
          follows,
        );
      }
    }
    if (!CODEX_CATALOGS.has(plugin.marketplaceName)) {
      for (const skill of skillRes.implicit) {
        const key = seen.key("skill", `${plugin.name}:${skill}`);
        if (!seen.facts.has(factKeyId(key))) {
          seen.add(
            "skill",
            key.subject,
            FactValue.SkillMode({ mode: "on" }),
            follows,
          );
        }
      }
    }
  }

  const agentsDir = path.join(roots.codexHome, "agents");
  const agentsListing = listTomlFileNames(agentsDir);
  if (!agentsListing.ok) {
    seen.unread(agentsDir, agentsListing.error, ["agent"]);
  } else {
    for (const name of agentsListing.files) {
      const digestRes = yield* roots
        .fileDigest(path.join(agentsDir, name))
        .pipe(
          Effect.match({
            onSuccess: (digest) => ({ ok: true as const, digest }),
            onFailure: (error) => ({ ok: false as const, error }),
          }),
        );
      if (!digestRes.ok) {
        seen.unread(agentsDir, digestRes.error, ["agent"]);
        break;
      }
      seen.add(
        "agent",
        name,
        FactValue.FileValue({ digest: digestRes.digest }),
      );
    }
  }

  const hooksSection = isPlainRecord(config["hooks"]) ? config["hooks"] : {};
  const hookState = isPlainRecord(hooksSection["state"])
    ? hooksSection["state"]
    : {};
  const pluginsWithHooks = [...hooksByPlugin.entries()]
    .filter(([, keys]) => keys.size > 0)
    .map(([id]) => id);
  if (pluginsWithHooks.length > 0) {
    const approvedResult = yield* readApprovedHooks(
      cli,
      roots.home,
      roots.codexHome,
    ).pipe(
      Effect.match({
        onSuccess: (approved) => ({ ok: true as const, approved }),
        onFailure: (error) => ({ ok: false as const, error }),
      }),
    );
    if (!approvedResult.ok) {
      const { error } = approvedResult;
      if (error.online === true) {
        seen.unreadOnline("codex hooks/list", error, pluginsWithHooks, [
          "hook",
        ]);
      } else {
        seen.unread("codex hooks/list", error, ["hook"], pluginsWithHooks);
      }
    } else {
      for (const [id, defined] of hooksByPlugin.entries()) {
        let count = 0;
        for (const k of defined) {
          if (approvedResult.approved.has(k)) {
            count += 1;
          }
        }
        if (count > 0 && installed.get(id)?.enabled === true) {
          seen.add(
            "hook",
            id,
            FactValue.Approved({ hooks: count }),
            seen.key("plugin", id),
          );
        }
      }
    }
  }

  const allDefinedHooks = new Set<string>();
  for (const keys of hooksByPlugin.values()) {
    for (const k of keys) {
      allDefinedHooks.add(k);
    }
  }
  const activeStateNames: Array<string> = [];
  for (const [name, rawVal] of Object.entries(hookState)) {
    if (
      isPlainRecord(rawVal) &&
      (rawVal["enabled"] ?? true) === true &&
      Boolean(rawVal["trusted_hash"])
    ) {
      activeStateNames.push(name);
    }
  }
  const { stray, unreadable } = findStrayApprovals(
    activeStateNames,
    allDefinedHooks,
  );
  if (stray > 0) {
    seen.note(
      "residue",
      "hooks.state",
      `${String(stray)} approvals of hooks no installed plugin or hooks file defines`,
    );
  }
  for (const source of Object.keys(unreadable).sort(compareCodeUnits)) {
    const reason = unreadable[source] ?? "";
    seen.note(
      "residue",
      "hooks.state",
      `approvals name ${roots.tokens(source)}, which cannot be read: ${reason}`,
    );
  }

  for (const folder of [
    path.join(roots.codexHome, "skills"),
    path.join(roots.agentsHome, "skills"),
  ]) {
    yield* observeLoose(seen, folder, isLooseDir, treeOptions);
  }

  const rulesPath = path.join(roots.codexHome, "AGENTS.md");
  const rulesRes = readFileBytesIfExists(rulesPath);
  if (!rulesRes.ok) {
    seen.unread(rulesPath, rulesRes.error, ["rules"]);
  } else if (rulesRes.bytes !== null) {
    seen.add(
      "rules",
      "AGENTS.md",
      FactValue.FileValue({ digest: bytesDigest(rulesRes.bytes) }),
    );
  }

  const deviceLocalCounts: ReadonlyArray<readonly [number, string]> = [
    [
      isPlainRecord(config["projects"])
        ? Object.keys(config["projects"]).length
        : 0,
      "project trusts",
    ],
    [localToggles, "project skill toggles"],
    [Object.keys(hookState).length, "hook trust hashes"],
    [
      isPlainRecord(config["mcp_servers"])
        ? Object.keys(config["mcp_servers"]).length
        : 0,
      "MCP servers",
    ],
    [
      isPlainRecord(config["apps"]) ? Object.keys(config["apps"]).length : 0,
      "app connectors",
    ],
  ];
  for (const [count, what] of deviceLocalCounts) {
    if (count > 0) {
      seen.note("device-local", what, `${String(count)} ${what}`);
    }
  }

  const trees = new Map<string, string>();
  for (const id of request.trees) {
    const p = installed.get(id);
    if (p !== undefined) {
      trees.set(id, cachePathOf(roots, p));
    }
  }
  if (request.everything) {
    for (const [id, p] of installed.entries()) {
      if (p.enabled && !CODEX_CATALOGS.has(p.marketplaceName)) {
        trees.set(id, cachePathOf(roots, p));
      }
    }
  }
  yield* observeTrees(seen, trees, treeOptions);
  return seen.finish(version, offered);
});
