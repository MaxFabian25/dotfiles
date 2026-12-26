import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { makeTempDir, removeTempDir } from "@dotfiles/platform/testing";
import { Effect, Exit } from "effect";
import { bunScript, Stdio } from "../src/lib/cli.ts";

// On every system the tests run on, Windows included, where Bun refuses --config=/dev/null.
test("bunScript runs a script with no .env or bunfig.toml from the folder it starts in", () => {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), "bun-script-"));
  try {
    const project = path.join(box, "project");
    fs.mkdirSync(project);
    fs.writeFileSync(
      path.join(project, "preload.js"),
      "console.log('preload');\nprocess.exit(0);\n",
    );
    fs.writeFileSync(
      path.join(project, "bunfig.toml"),
      'preload = ["./preload.js"]\n',
    );
    fs.writeFileSync(path.join(project, ".env"), "FROM_DOTENV=yes\n");
    const script = path.join(box, "script.mjs");
    fs.writeFileSync(
      script,
      "console.log(`script ${process.env.FROM_DOTENV ?? 'no .env'}`);\nprocess.exit(3);\n",
    );
    const done = Bun.spawnSync(bunScript(script), {
      cwd: project,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(done.stderr.toString()).toBe("");
    expect([done.exitCode, done.stdout.toString()]).toEqual([
      3,
      "script no .env\n",
    ]);
  } finally {
    fs.rmSync(box, { recursive: true, force: true });
  }
});

test("layerOutlivingReader lets a script go on after its reader has gone", async () => {
  const box = makeTempDir("outliving-");
  try {
    const script = path.join(box, "script.ts");
    const cli = path.resolve(import.meta.dir, "../src/lib/cli.ts");
    fs.writeFileSync(
      script,
      `import * as fs from "node:fs";
import { Effect } from ${JSON.stringify(Bun.resolveSync("effect", import.meta.dir))};
import { Stdio } from ${JSON.stringify(cli)};
const program = Effect.gen(function* () {
  const stdio = yield* Stdio;
  yield* stdio.out("ready\\n");
  while (!fs.existsSync("gone")) yield* Effect.sleep(10);
  for (let i = 0; i < 3; i += 1) yield* stdio.out("x".repeat(300_000));
  fs.writeFileSync("done", "");
});
await Effect.runPromise(program.pipe(Effect.provide(Stdio.layerOutlivingReader)));
`,
    );
    const child = Bun.spawn(bunScript(script), {
      cwd: box,
      stdout: "pipe",
      stderr: "pipe",
    });
    const reader = child.stdout.getReader();
    await reader.read();
    await reader.cancel();
    fs.writeFileSync(path.join(box, "gone"), "");
    expect(await new Response(child.stderr).text()).toBe("");
    expect(await child.exited).toBe(0);
    expect(fs.existsSync(path.join(box, "done"))).toBe(true);
  } finally {
    removeTempDir(box);
  }
});

test.each([
  ["EPIPE", "drops"],
  ["ENOTCONN", "drops"],
  ["ENOSPC", "reports"],
] as const)(
  "an outliving script that gets %s for its output %s it",
  (code, does) => {
    const write = spyOn(fs, "writeSync").mockImplementation(() => {
      throw Object.assign(new Error(code), { code });
    });
    try {
      const wrote = Effect.gen(function* () {
        const stdio = yield* Stdio;
        yield* stdio.out("text");
      }).pipe(Effect.provide(Stdio.layerOutlivingReader), Effect.runSyncExit);
      expect(Exit.isSuccess(wrote)).toBe(does === "drops");
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      write.mockRestore();
    }
  },
);

function ustarHeader(name: string, size: number): Uint8Array {
  const block = new Uint8Array(512);
  const put = (text: string, offset: number, length: number) =>
    block.set(Buffer.from(text, "utf8").subarray(0, length), offset);
  const octal = (value: number, width: number) =>
    `${value.toString(8).padStart(width - 1, "0")}\0`;
  put(name, 0, 100);
  put(octal(0o644, 8), 100, 8);
  put(octal(0, 8), 108, 8);
  put(octal(0, 8), 116, 8);
  put(octal(size, 12), 124, 12);
  put(octal(0, 12), 136, 12);
  block.fill(0x20, 148, 156);
  put("0", 156, 1);
  put("ustar\0" + "00", 257, 8);
  const sum = block.reduce((total, byte) => total + byte, 0);
  put(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8);
  return block;
}

function packTarGz(
  entries: ReadonlyArray<readonly [string, string]>,
): Uint8Array {
  const parts: Array<Uint8Array> = [];
  for (const [name, content] of entries) {
    const data = Buffer.from(content, "utf8");
    const padded = new Uint8Array(Math.ceil(data.length / 512) * 512);
    padded.set(data);
    parts.push(ustarHeader(name, data.length), padded);
  }
  parts.push(new Uint8Array(1024));
  return Bun.gzipSync(Buffer.concat(parts));
}

test("bunScript fails by package name when a dependency exists only in the Bun cache, and passes when installed locally", async () => {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), "bun-script-cache-"));
  const pkgName = "dotfiles-cache-only-pkg";
  const tarball = packTarGz([
    [
      "package/package.json",
      JSON.stringify({ name: pkgName, version: "1.0.0", main: "index.js" }),
    ],
    ["package/index.js", 'export const marker = "from-cache";\n'],
  ]);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === `/${pkgName}`) {
        return Response.json({
          name: pkgName,
          "dist-tags": { latest: "1.0.0" },
          versions: {
            "1.0.0": {
              name: pkgName,
              version: "1.0.0",
              main: "index.js",
              dist: { tarball: `${url.origin}/${pkgName}-1.0.0.tgz` },
            },
          },
        });
      }
      if (url.pathname === `/${pkgName}-1.0.0.tgz`) {
        return new Response(new Uint8Array(tarball), {
          headers: { "content-type": "application/gzip" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  try {
    const cacheDir = path.join(box, "cache");
    const bunHome = path.join(box, "bun-home");
    const fakeHome = path.join(box, "home");
    const seedDir = path.join(box, "seed");
    fs.mkdirSync(seedDir, { recursive: true });
    fs.writeFileSync(
      path.join(seedDir, "package.json"),
      JSON.stringify({ name: "seed", dependencies: { [pkgName]: "1.0.0" } }),
    );
    const env: Record<string, string | undefined> = {
      ...process.env,
      BUN_INSTALL_CACHE_DIR: cacheDir,
      BUN_INSTALL: bunHome,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      NPM_CONFIG_REGISTRY: `http://127.0.0.1:${String(server.port)}`,
    };
    const seed = Bun.spawn(
      [process.execPath, "--no-env-file", `--config=${os.devNull}`, "install"],
      { cwd: seedDir, env, stdout: "pipe", stderr: "pipe" },
    );
    const seedExit = await seed.exited;
    const seedErr = await new Response(seed.stderr).text();
    expect(seedExit, seedErr).toBe(0);
    await server.stop(true);

    const project = path.join(box, "project");
    fs.mkdirSync(project, { recursive: true });
    const script = path.join(project, "run.mjs");
    fs.writeFileSync(
      script,
      `import { marker } from "${pkgName}";\nconsole.log(\`got \${marker}\`);\n`,
    );

    // Without --install=disable, Bun resolves the missing dependency from the prepared cache.
    const autoResolved = Bun.spawnSync(
      [process.execPath, "--no-env-file", `--config=${os.devNull}`, script],
      { cwd: project, env, stdout: "pipe", stderr: "pipe" },
    );
    expect([
      autoResolved.exitCode,
      autoResolved.stdout.toString(),
      autoResolved.stderr.toString(),
    ]).toEqual([0, "got from-cache\n", ""]);

    // With bunScript (--install=disable), the missing local dependency fails and names the package.
    const missingLocal = Bun.spawnSync(bunScript(script), {
      cwd: project,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(missingLocal.exitCode).not.toBe(0);
    expect(missingLocal.stderr.toString()).toContain(pkgName);

    // Once installed locally, bunScript resolves the local dependency and passes.
    const localPkg = path.join(project, "node_modules", pkgName);
    fs.mkdirSync(localPkg, { recursive: true });
    fs.writeFileSync(
      path.join(localPkg, "package.json"),
      JSON.stringify({ name: pkgName, version: "1.0.0", main: "index.js" }),
    );
    fs.writeFileSync(
      path.join(localPkg, "index.js"),
      'export const marker = "from-local";\n',
    );
    const localInstalled = Bun.spawnSync(bunScript(script), {
      cwd: project,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect([
      localInstalled.exitCode,
      localInstalled.stdout.toString(),
      localInstalled.stderr.toString(),
    ]).toEqual([0, "got from-local\n", ""]);
  } finally {
    await server.stop(true);
    fs.rmSync(box, { recursive: true, force: true });
  }
});
