// Reads the setup description, and works out the digests and locks of the skills and packages that these repositories
// own. docs/adr/0003-own-entries-store-no-checksum.md says why no file stores them.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Result } from "effect";
import { readSetup } from "./description-toml.ts";
import {
  ALL_SKILL_ROOTS,
  DescriptionError,
  EntrySource,
  computeIntent,
  isFolder,
  ownSource,
  rootOf,
} from "./description.ts";
import type {
  LocalSource,
  Lock,
  LooseSkill,
  Package,
  Roots,
  Setup,
  SkillRoot,
} from "./description.ts";
import { DeviceRoots, errorMessage } from "./host-state.ts";
import type { Digest } from "./host-state.ts";
import {
  BuildError,
  PackageBuilder,
  checkSkillDescriptions,
  lockPackage,
  resolveChildPath,
} from "./recipe-builder.ts";

/** Reads the digests of an own source: of all of it, or of the folder in it that one host gets instead. */
function sourceReader(
  repository: string,
  source: LocalSource,
  device: DeviceRoots,
) {
  const folder = resolveChildPath(repository, source.path);
  const digest = (variant?: string): Digest => {
    const tree =
      variant === undefined ? folder : resolveChildPath(folder, variant);
    if (!isFolder(tree)) {
      throw new BuildError({
        message: `${path.posix.join(source.path, variant ?? "")} is not a folder in this repository`,
      });
    }
    return device.treeDigestSync(tree);
  };
  return { folder, digest };
}

function lockSkill(
  setup: Setup,
  skill: LooseSkill,
  source: LocalSource,
  digest: (variant: string) => Digest,
): Lock {
  const placements: Partial<Record<SkillRoot, Digest>> = {};
  for (const root of ALL_SKILL_ROOTS) {
    if (skill.place[root] !== undefined) {
      const variant = source.variants[root];
      placements[root] =
        variant === undefined ? source.digest : digest(variant);
    }
  }
  return {
    intent: computeIntent(skill, setup.repos),
    trees: {},
    roles: {},
    placements,
    hooks: 0,
  };
}

/** A temporary folder to build the own packages in. */
const buildFolder = Effect.acquireRelease(
  Effect.try({
    try: () => fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-own-")),
    catch: (error) =>
      new DescriptionError({
        problems: [
          `the own packages need a temporary folder to build in: ${errorMessage(error)}`,
        ],
      }),
  }),
  (folder) =>
    Effect.ignore(
      Effect.try({
        try: () => fs.rmSync(folder, { recursive: true, force: true }),
        catch: errorMessage,
      }),
    ),
);

/** The setup with the digest and the lock of each own entry. What is wrong with one goes into `ownProblems` and doesn't
 * fail the load, because some checks read a `setup` folder that stands without the sources. */
const lockOwnEntries = Effect.fn("lockOwnEntries")(function* (setup: Setup) {
  const engine = yield* buildFolder;
  const device = DeviceRoots.current({ engine });
  const packages: Record<string, Package> = { ...setup.packages };
  const loose: Record<string, LooseSkill> = { ...setup.loose };
  const lock: Record<string, Lock> = { ...setup.lock };
  const ownProblems: Record<string, string> = {};

  const lockEntry = (entry: Package | LooseSkill, declared: LocalSource) => {
    const root = rootOf(setup.roots, entry.visibility);
    if (root === null) return;
    const files = sourceReader(path.dirname(root), declared, device);
    const source = EntrySource.LocalSource({
      ...declared,
      digest: files.digest(),
    });
    if (entry.entryKind === "loose") {
      const skill = { ...entry, source };
      loose[entry.name] = skill;
      lock[entry.name] = lockSkill(setup, skill, source, files.digest);
    } else {
      const pkg = { ...entry, source };
      packages[entry.name] = pkg;
      lock[entry.name] = lockPackage({
        pkg,
        builder: new PackageBuilder(setup, device, engine),
      });
    }
    checkSkillDescriptions(files.folder);
  };

  for (const entry of [
    ...Object.values(setup.packages),
    ...Object.values(setup.loose),
  ]) {
    const declared = ownSource(entry);
    if (declared === null) continue;
    const locked = yield* Effect.result(
      Effect.try({
        try: () => lockEntry(entry, declared),
        catch: errorMessage,
      }),
    );
    if (Result.isFailure(locked)) ownProblems[entry.name] = locked.failure;
  }
  return { ...setup, packages, loose, lock, ownProblems } satisfies Setup;
}, Effect.scoped);

export const loadSetup = Effect.fn("loadSetup")(function* (roots: Roots) {
  return yield* lockOwnEntries(yield* readSetup(roots));
});
