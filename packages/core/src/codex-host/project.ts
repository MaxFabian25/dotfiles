import {
  EntrySource,
  HOST_TOGGLES,
  Install,
  RULES_ENTRY,
  installVia,
  isInstallManaged,
  pluginId,
} from "../description.ts";
import type { Setup } from "../description.ts";
import { FactValue, PRIMARY_RUNTIME, Pin, factKeyId } from "../host-state.ts";
import type { Fact, FactKey, FactSet, Surface } from "../host-state.ts";
import {
  ACCOUNT_CATALOG,
  ENGINE_MP,
  EVERY_SKILL,
  HOST,
  keyOf,
} from "./model.ts";

export function projectCodex(setup: Setup): FactSet {
  const facts = new Map<string, Fact>();
  const add = (
    surface: Surface,
    subject: string,
    value: FactValue,
    entry: string | null,
    follows: FactKey | null = null,
  ): FactKey => {
    const key = keyOf(surface, subject);
    facts.set(factKeyId(key), { key, value, entry, follows });
    return key;
  };

  for (const repo of Object.values(setup.repos)) {
    if (repo.codex !== null) {
      add(
        "marketplace",
        repo.codex.name,
        FactValue.GitMarketplace({ url: repo.url, commit: repo.commit }),
        repo.name,
      );
    }
  }

  let catalog: Set<string> | null = null;
  for (const pkg of Object.values(setup.packages)) {
    const placement = pkg.codex;
    if (placement === null) {
      continue;
    }
    const lock = setup.lock[pkg.name];
    const tree = lock?.trees.codex;
    let owner: FactKey | null = null;

    for (const install of placement.installs) {
      const managed = isInstallManaged(install);
      if (Install.$is("EngineInstall")(install)) {
        catalog ??= new Set();
        if (managed) {
          catalog.add(pkg.name);
        }
      }
      const plugin = pluginId(pkg.name, install, HOST);
      const repo =
        pkg.source !== null && EntrySource.$is("RepoSource")(pkg.source)
          ? setup.repos[pkg.source.repo]
          : undefined;
      let pin: Pin;
      if (
        Install.$is("EngineInstall")(install) ||
        (pkg.source !== null &&
          (EntrySource.$is("BuildSource")(pkg.source) ||
            EntrySource.$is("LocalSource")(pkg.source)))
      ) {
        pin =
          managed && tree !== undefined
            ? Pin.Released({ version: tree.version })
            : Pin.Unpinned();
      } else if (repo !== undefined) {
        pin = Pin.Pinned({ commit: repo.commit });
      } else if (
        installVia(install, HOST) === PRIMARY_RUNTIME &&
        setup.runtime?.[0] !== undefined &&
        install.enabled
      ) {
        pin = Pin.Released({ version: setup.runtime[0].version });
      } else {
        pin = Pin.Unpinned();
      }

      const keptCurrent = managed && !install.enabled;
      const key = add(
        "plugin",
        plugin,
        FactValue.PluginValue({
          enabled: install.enabled,
          pin,
          fileOn: false,
          keptCurrent,
        }),
        pkg.name,
      );
      owner ??= key;
      if (!managed) {
        continue;
      }
      owner = key;
      if (tree !== undefined) {
        add(
          "tree",
          plugin,
          FactValue.TreeValue({ digest: tree.digest }),
          pkg.name,
          key,
        );
      }
      if (!install.enabled || lock === undefined) {
        continue;
      }
      if (placement.hooks === "trusted" && lock.hooks > 0) {
        add(
          "hook",
          plugin,
          FactValue.Approved({ hooks: lock.hooks }),
          pkg.name,
          key,
        );
      }
      for (const [role, digest] of Object.entries(lock.roles)) {
        add("agent", role, FactValue.FileValue({ digest }), pkg.name, key);
      }
    }

    const managedPolicies = placement.installs.some(isInstallManaged);
    for (const [skill, mode] of Object.entries(pkg.modes)) {
      if (!managedPolicies && mode !== "off") {
        continue;
      }
      add(
        "skill",
        `${pkg.name}:${skill}`,
        FactValue.SkillMode({ mode }),
        pkg.name,
        owner,
      );
    }

    if (!placement.installs.some((install) => install.enabled)) {
      const account = placement.installs.find(
        (install) => installVia(install, HOST) === ACCOUNT_CATALOG,
      );
      if (account !== undefined) {
        add(
          "skill",
          `${pkg.name}:${EVERY_SKILL}`,
          FactValue.SkillMode({ mode: "off" }),
          pkg.name,
          keyOf("plugin", pluginId(pkg.name, account, HOST)),
        );
      }
    }
  }

  if (catalog !== null) {
    add(
      "marketplace",
      ENGINE_MP,
      FactValue.EngineMarketplace({ plugins: catalog }),
      null,
    );
  }

  for (const skill of Object.values(setup.loose)) {
    const lock = setup.lock[skill.name];
    const pairs: ReadonlyArray<readonly ["codex" | "agents", string]> = [
      ["codex", "{codex_home}"],
      ["agents", "{agents_home}"],
    ];
    for (const [root, token] of pairs) {
      const placedOn = skill.place[root];
      if (placedOn === undefined) {
        continue;
      }
      const subject = `${token}/skills/${skill.name}`;
      let key: FactKey | null = null;
      const lockedDigest = lock?.placements[root];
      if (lockedDigest !== undefined) {
        key = add(
          "loose_skill",
          subject,
          FactValue.FileValue({ digest: lockedDigest }),
          skill.name,
        );
      }
      if (!placedOn) {
        add(
          "skill",
          `${subject}/SKILL.md`,
          FactValue.SkillMode({ mode: "off" }),
          skill.name,
          key,
        );
      } else if (skill.codexEnableRow) {
        add(
          "skill",
          `${subject}/SKILL.md`,
          FactValue.SkillMode({ mode: "on" }),
          skill.name,
          key,
        );
      }
    }
  }

  const hostToggles = setup.hostSkills.codex ?? {};
  for (const [subject, mode] of Object.entries(hostToggles)) {
    add("skill", subject, FactValue.SkillMode({ mode }), HOST_TOGGLES.codex);
  }
  if (setup.rules !== null) {
    add(
      "rules",
      "AGENTS.md",
      FactValue.FileValue({ digest: setup.rules.digest }),
      RULES_ENTRY,
    );
  }
  return facts;
}
