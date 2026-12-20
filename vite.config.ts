import { defineConfig } from "vite-plus";

delete process.env["VP_VERSION"];

export const bunTests =
  "**/*[._]{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}".replace(
    /[a-z]/g,
    (letter) => "[" + letter + letter.toUpperCase() + "]",
  );

export default defineConfig({
  envDir: false,
  envPrefix: [],
  // Resolve Bun's aliases in imported sources without changing the shipped scripts.
  tsconfig: "./tsconfig.json",
  resolve: { tsconfigPaths: true },
  oxc: {
    include: /\.([cm]?ts|[jt]sx)$/,
    define: {
      "import.meta.dir": "import.meta.dirname",
      "import.meta.path": "import.meta.filename",
    },
  },
  test: {
    env: {
      BUN_OPTIONS:
        process.env["TEST_BUN_OPTIONS"] ?? process.env["BUN_OPTIONS"] ?? "",
      TZ: process.env["TZ"] ?? "UTC",
    },
    execArgv: ["--no-env-file"],
    include: [
      "packages/platform/" + bunTests,
      "packages/core/" + bunTests,
      "packages/cli/" + bunTests,
      "packages/devtools/" + bunTests,
      "packages/skills/" + bunTests,
      "packages/visual/tests/" + bunTests,
    ],
    exclude: ["**/node_modules/**", "**/.*/**"],
    maxWorkers: 2,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
