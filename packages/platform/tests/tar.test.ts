import { describe, expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { extractTar, TarExtractError } from "../src/index.ts";

function buildSimpleTarHeader(
  name: string,
  size: number,
  typeFlag: string,
  linkName = "",
): Uint8Array {
  const header = new Uint8Array(512);
  const enc = new TextEncoder();
  header.set(enc.encode(name).subarray(0, 100), 0);
  header.set(enc.encode("0000644\0"), 100);
  header.set(enc.encode("0000000\0"), 108);
  header.set(enc.encode("0000000\0"), 116);
  header.set(enc.encode(`${size.toString(8).padStart(11, "0")}\0`), 124);
  header.set(enc.encode("00000000000\0"), 136);
  for (let i = 148; i < 156; i += 1) {
    header[i] = 0x20;
  }
  header[156] = typeFlag.charCodeAt(0);
  header.set(enc.encode(linkName).subarray(0, 100), 157);
  header.set(enc.encode("ustar\0"), 257);
  header.set(enc.encode("00"), 263);
  let sum = 0;
  for (const b of header) {
    sum += b;
  }
  header.set(enc.encode(`${sum.toString(8).padStart(6, "0")}\0 `), 148);
  return header;
}

describe("extractTar", () => {
  test("extracts git archive with PAX long paths and materialises symlinks as copies", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-tar-"));
    try {
      const repo = path.join(tmp, "repo");
      const out = path.join(tmp, "out");
      fs.mkdirSync(repo, { recursive: true });
      const runGit = (args: ReadonlyArray<string>) => {
        const res = Bun.spawnSync(
          ["git", "-c", "core.autocrlf=false", "-C", repo, ...args],
          { stdout: "pipe", stderr: "pipe" },
        );
        if (res.exitCode !== 0) {
          throw new Error(new TextDecoder().decode(res.stderr));
        }
        return res.stdout;
      };
      runGit(["init", "-q"]);
      runGit(["config", "user.email", "test@example.com"]);
      runGit(["config", "user.name", "Test"]);
      const longRel =
        "very-long-directory-segment-one/very-long-directory-segment-two/very-long-directory-segment-three/deep-skill-file.md";
      fs.mkdirSync(path.dirname(path.join(repo, longRel)), { recursive: true });
      fs.writeFileSync(path.join(repo, longRel), "hello long path\n", "utf8");
      fs.writeFileSync(path.join(repo, "CLAUDE.md"), "rules body\n", "utf8");
      if (process.platform !== "win32") {
        fs.symlinkSync("CLAUDE.md", path.join(repo, "AGENTS.md"));
      }
      runGit(["add", "-A"]);
      runGit(["commit", "-q", "-m", "init"]);
      const archive = runGit(["archive", "HEAD"]);
      extractTar(archive, out);

      expect(fs.readFileSync(path.join(out, longRel), "utf8")).toBe(
        "hello long path\n",
      );
      if (process.platform !== "win32") {
        const agentsPath = path.join(out, "AGENTS.md");
        expect(fs.lstatSync(agentsPath).isSymbolicLink()).toBe(false);
        expect(fs.readFileSync(agentsPath, "utf8")).toBe("rules body\n");
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // git archive writes 0664 and 0775 under its default tar.umask; tarfile's data filter clears group write
  // whatever the umask, and shutil.copyfile gives a link's copy the umask's mode.
  test.skipIf(process.platform === "win32")(
    "gives files the modes Python's data filter gives, under any umask",
    () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-tar-mode-"));
      const umask = process.umask(0o002);
      try {
        const repo = path.join(tmp, "repo");
        const out = path.join(tmp, "out");
        fs.mkdirSync(repo, { recursive: true });
        const git = (args: ReadonlyArray<string>) => {
          const res = Bun.spawnSync(["git", "-C", repo, ...args], {
            stdout: "pipe",
            stderr: "pipe",
          });
          if (res.exitCode !== 0) {
            throw new Error(new TextDecoder().decode(res.stderr));
          }
          return res.stdout;
        };
        git(["init", "-q"]);
        git(["config", "user.email", "test@example.com"]);
        git(["config", "user.name", "Test"]);
        fs.writeFileSync(path.join(repo, "plain.md"), "plain\n");
        fs.writeFileSync(path.join(repo, "run.sh"), "#!/bin/sh\n", {
          mode: 0o755,
        });
        fs.symlinkSync("run.sh", path.join(repo, "linked.sh"));
        git(["add", "-A"]);
        git(["commit", "-q", "-m", "init"]);
        extractTar(git(["archive", "HEAD"]), out);
        const mode = (name: string) =>
          fs.statSync(path.join(out, name)).mode & 0o777;
        expect([mode("plain.md"), mode("run.sh"), mode("linked.sh")]).toEqual([
          0o644, 0o755, 0o664,
        ]);
      } finally {
        process.umask(umask);
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  test("rejects escaping symlink and traversal paths", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-tar-bad-"));
    try {
      const badTraversal = new Uint8Array(1536);
      badTraversal.set(buildSimpleTarHeader("../escape.txt", 0, "0"), 0);
      expect(() => extractTar(badTraversal, path.join(tmp, "out1"))).toThrow(
        TarExtractError,
      );

      const badLink = new Uint8Array(1536);
      badLink.set(
        buildSimpleTarHeader("link.txt", 0, "2", "../../etc/passwd"),
        0,
      );
      expect(() => extractTar(badLink, path.join(tmp, "out2"))).toThrow(
        TarExtractError,
      );

      // Unsupported type flag (hard link '1') must throw instead of silently skipping
      const badHardLink = new Uint8Array(1536);
      badHardLink.set(buildSimpleTarHeader("b.txt", 0, "1", "a.txt"), 0);
      expect(() => extractTar(badHardLink, path.join(tmp, "out3"))).toThrow(
        TarExtractError,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("honors PAX size record when header size is 0", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-tar-pax-"));
    try {
      const payload = new TextEncoder().encode("hello pax payload\n");
      const paxRecordBody = `size=${String(payload.byteLength)}\n`;
      // PAX length includes digits + space + body
      let recLen = paxRecordBody.length + 2;
      while (`${String(recLen)} ${paxRecordBody}`.length !== recLen) {
        recLen = `${String(recLen)} ${paxRecordBody}`.length;
      }
      const paxPayload = new TextEncoder().encode(
        `${String(recLen)} ${paxRecordBody}`,
      );
      const paxPadded = Math.ceil(paxPayload.byteLength / 512) * 512;
      const filePadded = Math.ceil(payload.byteLength / 512) * 512;
      const archive = new Uint8Array(512 + paxPadded + 512 + filePadded + 1024);
      let off = 0;
      archive.set(
        buildSimpleTarHeader("PaxHeader/big.bin", paxPayload.byteLength, "x"),
        off,
      );
      off += 512;
      archive.set(paxPayload, off);
      off += paxPadded;
      // Header size intentionally 0 so only PAX size tells us the true length
      archive.set(buildSimpleTarHeader("big.bin", 0, "0"), off);
      off += 512;
      archive.set(payload, off);

      const out = path.join(tmp, "out");
      extractTar(archive, out);
      expect(fs.readFileSync(path.join(out, "big.bin"), "utf8")).toBe(
        "hello pax payload\n",
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
