import { expect, test } from "bun:test";
import { isWslSystem } from "@dotfiles/platform";

const WSL_KERNEL = "6.18.58.1-microsoft-standard-WSL2";

test.each([
  ["a WSL distribution", WSL_KERNEL, null, true],
  ["a Docker container on a WSL machine", WSL_KERNEL, "/.dockerenv", false],
  [
    "a Podman container on a WSL machine",
    WSL_KERNEL,
    "/run/.containerenv",
    false,
  ],
  ["another Linux", "7.0.0-14-generic", null, false],
])("%s", (_name, release, mark, wsl) => {
  expect(isWslSystem(release, (file) => file === mark)).toBe(wsl);
});
