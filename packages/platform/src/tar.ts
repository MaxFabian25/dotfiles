import * as fs from "node:fs";
import * as path from "node:path";
import { Schema } from "effect";
import { jsonText } from "./plain-json.ts";

export class TarExtractError extends Schema.TaggedError<
  TarExtractError,
  { readonly brand: unique symbol }
>()("TarExtractError", {
  message: Schema.String,
}) {}

const BLOCK_SIZE = 512;
const decoder = new TextDecoder("utf-8");

function readString(buf: Uint8Array, start: number, length: number): string {
  let end = start;
  const max = Math.min(buf.length, start + length);
  while (end < max && buf[end] !== 0) {
    end += 1;
  }
  return decoder.decode(buf.subarray(start, end));
}

function readOctal(buf: Uint8Array, start: number, length: number): number {
  if (length > 0 && ((buf[start] ?? 0) & 0x80) !== 0) {
    // GNU base-256 big-endian integer encoding for very large fields.
    let value = 0;
    for (let i = 1; i < length; i += 1) {
      value = value * 256 + (buf[start + i] ?? 0);
    }
    return value;
  }
  const raw = readString(buf, start, length).trim();
  if (raw.length === 0) {
    return 0;
  }
  const parsed = Number.parseInt(raw, 8);
  if (Number.isNaN(parsed) || parsed < 0) {
    throw new TarExtractError({
      message: `Invalid octal tar header field: ${raw}`,
    });
  }
  return parsed;
}

function isZeroBlock(buf: Uint8Array, offset: number): boolean {
  for (let i = 0; i < BLOCK_SIZE; i += 1) {
    if (buf[offset + i] !== 0) {
      return false;
    }
  }
  return true;
}

function parsePaxRecords(data: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space < 0) {
      break;
    }
    const lenStr = decoder.decode(data.subarray(offset, space));
    const recLen = Number.parseInt(lenStr, 10);
    if (Number.isNaN(recLen) || recLen <= 0 || offset + recLen > data.length) {
      break;
    }
    const record = decoder.decode(
      data.subarray(space + 1, offset + recLen - 1),
    );
    const eq = record.indexOf("=");
    if (eq > 0) {
      out[record.slice(0, eq)] = record.slice(eq + 1);
    }
    offset += recLen;
  }
  return out;
}

function normalizeArchivePath(raw: string): string {
  const replaced = raw.replaceAll("\\", "/");
  if (replaced.startsWith("/")) {
    throw new TarExtractError({
      message: `Archive entry uses absolute path: ${raw}`,
    });
  }
  const parts: Array<string> = [];
  for (const part of replaced.split("/")) {
    if (part === "" || part === ".") {
      continue;
    }
    if (part === "..") {
      throw new TarExtractError({
        message: `Archive entry escapes destination: ${raw}`,
      });
    }
    parts.push(part);
  }
  return parts.join("/");
}

function resolveSymlinkTarget(
  name: string,
  links: ReadonlyMap<string, string>,
  depth = 0,
): string {
  if (depth > 40) {
    throw new TarExtractError({ message: `Symlink loop in archive: ${name}` });
  }
  const linkTarget = links.get(name);
  if (linkTarget === undefined) {
    return name;
  }
  if (linkTarget.startsWith("/") || linkTarget.includes("\\")) {
    throw new TarExtractError({
      message: `Symlink leaves the archive: ${name}`,
    });
  }
  const parentParts = name.includes("/") ? name.split("/").slice(0, -1) : [];
  const combined = [...parentParts, ...linkTarget.split("/")];
  const resolvedParts: Array<string> = [];
  for (const part of combined) {
    if (part === "" || part === ".") {
      continue;
    }
    if (part === "..") {
      if (resolvedParts.length === 0) {
        throw new TarExtractError({
          message: `Symlink leaves the archive: ${name}`,
        });
      }
      resolvedParts.pop();
    } else {
      resolvedParts.push(part);
    }
  }
  const resolved = resolvedParts.join("/");
  return links.has(resolved)
    ? resolveSymlinkTarget(resolved, links, depth + 1)
    : resolved;
}

// tarfile.data_filter's mode for a regular file: no high bits and no group or other write, no execute bits
// unless the owner's, and owner read and write; extractall then sets it whatever the umask.
function dataFilterMode(mode: number): number {
  const kept = mode & 0o755;
  return ((kept & 0o100) === 0 ? kept & ~0o111 : kept) | 0o600;
}

/**
 * Extract a POSIX ustar/PAX/GNU tar archive into `destination`, materialising
 * in-archive symlinks as regular file or directory copies (matching Python
 * `portable.extract_tar`) and rejecting path traversal or escaping symlinks.
 */
export function extractTar(archive: Uint8Array, destination: string): void {
  const destRoot = path.resolve(destination);
  fs.mkdirSync(destRoot, { recursive: true });

  const links = new Map<string, string>();
  let globalPax: Record<string, string> = {};
  let nextPax: Record<string, string> | null = null;
  let nextLongName: string | null = null;
  let nextLongLink: string | null = null;

  let offset = 0;
  while (offset + BLOCK_SIZE <= archive.length) {
    if (isZeroBlock(archive, offset)) {
      offset += BLOCK_SIZE;
      continue;
    }
    const header = archive.subarray(offset, offset + BLOCK_SIZE);
    offset += BLOCK_SIZE;

    const rawName = readString(header, 0, 100);
    const mode = readOctal(header, 100, 8);
    const headerSize = readOctal(header, 124, 12);
    const typeFlag = String.fromCharCode(header[156] ?? 0);
    const rawLink = readString(header, 157, 100);
    const prefix = readString(header, 345, 155);

    const isMetaRecord =
      typeFlag === "g" ||
      typeFlag === "x" ||
      typeFlag === "L" ||
      typeFlag === "K";
    const activePax = isMetaRecord
      ? null
      : nextPax !== null
        ? { ...globalPax, ...nextPax }
        : globalPax;
    let size = headerSize;
    if (activePax !== null && activePax["size"] !== undefined) {
      const paxSize = Number.parseInt(activePax["size"], 10);
      if (Number.isNaN(paxSize) || paxSize < 0) {
        throw new TarExtractError({
          message: `Invalid PAX size header for ${rawName}: ${activePax["size"]}`,
        });
      }
      size = paxSize;
    }

    const dataStart = offset;
    const dataEnd = offset + size;
    if (dataEnd > archive.length) {
      throw new TarExtractError({
        message: `Truncated tar archive while reading ${rawName}`,
      });
    }
    const payload = archive.subarray(dataStart, dataEnd);
    const paddedSize = Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;
    offset += paddedSize;

    if (typeFlag === "g") {
      Object.assign(globalPax, parsePaxRecords(payload));
      continue;
    }
    if (typeFlag === "x") {
      nextPax = parsePaxRecords(payload);
      continue;
    }
    if (typeFlag === "L") {
      nextLongName = decoder.decode(payload).replace(/\0+$/u, "");
      continue;
    }
    if (typeFlag === "K") {
      nextLongLink = decoder.decode(payload).replace(/\0+$/u, "");
      continue;
    }

    const pax = activePax ?? globalPax;
    const combinedName =
      nextLongName ??
      pax["path"] ??
      (prefix.length > 0 ? `${prefix}/${rawName}` : rawName);
    const combinedLink = nextLongLink ?? pax["linkpath"] ?? rawLink;

    nextPax = null;
    nextLongName = null;
    nextLongLink = null;

    const normalized = normalizeArchivePath(combinedName);
    if (normalized.length === 0) {
      continue;
    }
    const targetPath = path.join(destRoot, ...normalized.split("/"));

    if (typeFlag === "5") {
      fs.mkdirSync(targetPath, { recursive: true });
    } else if (typeFlag === "2") {
      links.set(normalized, combinedLink);
    } else if (typeFlag === "0" || typeFlag === "\0") {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, payload);
      if (process.platform !== "win32") {
        fs.chmodSync(targetPath, dataFilterMode(mode));
      }
    } else {
      throw new TarExtractError({
        message: `Unsupported tar entry type ${jsonText(typeFlag)} for ${normalized}`,
      });
    }
  }

  const done = new Set<string>();
  const sortedLinks = [...links.keys()].sort();

  const materialise = (name: string): void => {
    if (done.has(name)) {
      return;
    }
    const resolved = resolveSymlinkTarget(name, links);
    for (const other of sortedLinks) {
      if (other !== name && other.startsWith(`${resolved}/`)) {
        materialise(other);
      }
    }
    const sourcePath = path.join(destRoot, ...resolved.split("/"));
    const targetPath = path.join(destRoot, ...name.split("/"));
    if (!fs.existsSync(sourcePath)) {
      throw new TarExtractError({
        message: `Unsupported symlink in archive: ${name} -> ${links.get(name) ?? ""}`,
      });
    }
    const stat = fs.lstatSync(sourcePath);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    if (stat.isFile()) {
      // shutil.copyfile: the bytes only, so a new copy takes the process umask's mode, not its target's.
      fs.writeFileSync(targetPath, fs.readFileSync(sourcePath));
    } else if (stat.isDirectory()) {
      fs.cpSync(sourcePath, targetPath, { recursive: true });
    } else {
      throw new TarExtractError({
        message: `Unsupported symlink in archive: ${name} -> ${links.get(name) ?? ""}`,
      });
    }
    done.add(name);
  };

  for (const name of sortedLinks) {
    materialise(name);
  }
}
