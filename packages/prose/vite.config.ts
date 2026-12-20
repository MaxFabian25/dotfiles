import { defineConfig } from "vite-plus";
import root, { bunTests } from "../../vite.config.ts";

export default defineConfig({
  ...root,
  tsconfig: "../../tsconfig.json",
  test: {
    ...root.test,
    include: [bunTests],
    maxWorkers: 1,
    testTimeout: 5_000,
    hookTimeout: 5_000,
  },
});
