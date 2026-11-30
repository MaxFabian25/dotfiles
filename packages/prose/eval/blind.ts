// Copy runs into shuffled, unlabelled folders for grading.
//
// Usage: blind.ts [--work DIR] ROUND SEED LABEL[,LABEL] TASK [TASK ...]
// Writes judge/ROUND/TASK/<letter>/ with reply.md, files/, renders/ and inputs.json, judge/ROUND/TASK/request.txt,
// and judge/ROUND/key.json, which maps each letter back to its run. Grade before opening the key.
import * as fs from "node:fs";
import { Effect } from "effect";
import {
  EvalError,
  TASKS,
  exists,
  io,
  listArg,
  parse,
  readJson,
  runCli,
  seatDirs,
  stringArg,
  workDir,
  write,
} from "./harness.ts";
import type { Env } from "./harness.ts";
import {
  copyFile,
  copyTree,
  dumps,
  ignorePatterns,
  isList,
  joinPath,
  lenPoints,
  pathName,
  pathParent,
  rmTree,
} from "./python-compat.ts";
import type { ParserSpec, Py, PyDict } from "./python-compat.ts";

const IGNORE = ignorePatterns(
  ".venv",
  "*venv*",
  "site-packages",
  "node_modules",
  "__pycache__",
  ".agents",
);

const SPEC: ParserSpec = {
  prog: "blind.ts",
  description: "Copy runs into shuffled, unlabelled folders for grading.",
  args: [
    { dest: "round" },
    { dest: "seed", int: true },
    { dest: "labels" },
    { dest: "tasks", nargs: "+" },
    { flag: "--work", dest: "work" },
  ],
};

const N = 624;

/**
 * CPython's random.Random: the Mersenne Twister seeded from an int, with the
 * shuffle that Python 3 uses, so that a seed blinds runs in the order Python did.
 */
export class PyRandom {
  private readonly mt = new Uint32Array(N);
  private index = N;

  constructor(seed: bigint) {
    let n = seed < 0n ? -seed : seed;
    const key: Array<number> = [];
    while (n > 0n) {
      key.push(Number(n & 0xffffffffn));
      n >>= 32n;
    }
    if (key.length === 0) key.push(0);
    this.initByArray(key);
  }

  private initGenrand(s: number): void {
    const mt = this.mt;
    mt[0] = s;
    for (let i = 1; i < N; i += 1) {
      const prev = mt[i - 1] ?? 0;
      mt[i] = Math.imul(1812433253, prev ^ (prev >>> 30)) + i;
    }
    this.index = N;
  }

  private initByArray(key: ReadonlyArray<number>): void {
    const mt = this.mt;
    this.initGenrand(19650218);
    let i = 1;
    let j = 0;
    for (let k = Math.max(N, key.length); k > 0; k -= 1) {
      const prev = mt[i - 1] ?? 0;
      mt[i] =
        ((mt[i] ?? 0) ^ Math.imul(prev ^ (prev >>> 30), 1664525)) +
        (key[j] ?? 0) +
        j;
      i += 1;
      j += 1;
      if (i >= N) {
        mt[0] = mt[N - 1] ?? 0;
        i = 1;
      }
      if (j >= key.length) j = 0;
    }
    for (let k = N - 1; k > 0; k -= 1) {
      const prev = mt[i - 1] ?? 0;
      mt[i] = ((mt[i] ?? 0) ^ Math.imul(prev ^ (prev >>> 30), 1566083941)) - i;
      i += 1;
      if (i >= N) {
        mt[0] = mt[N - 1] ?? 0;
        i = 1;
      }
    }
    mt[0] = 0x80000000;
  }

  private genrandUint32(): number {
    const mt = this.mt;
    if (this.index >= N) {
      for (let kk = 0; kk < N; kk += 1) {
        const y =
          ((mt[kk] ?? 0) & 0x80000000) | ((mt[(kk + 1) % N] ?? 0) & 0x7fffffff);
        mt[kk] =
          (mt[(kk + 397) % N] ?? 0) ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0);
      }
      this.index = 0;
    }
    let y = mt[this.index] ?? 0;
    this.index += 1;
    y ^= y >>> 11;
    y ^= (y << 7) & 0x9d2c5680;
    y ^= (y << 15) & 0xefc60000;
    y ^= y >>> 18;
    return y >>> 0;
  }

  /** getrandbits(k) for 0 < k <= 32. */
  getrandbits(k: number): number {
    return this.genrandUint32() >>> (32 - k);
  }

  /** _randbelow(n) for 0 < n < 2**32. */
  randbelow(n: number): number {
    const k = 32 - Math.clz32(n);
    let r = this.getrandbits(k);
    while (r >= n) r = this.getrandbits(k);
    return r;
  }

  /** random.shuffle: Fisher-Yates from the end. */
  shuffle(items: Array<string>): void {
    for (let i = items.length - 1; i > 0; i -= 1) {
      const j = this.randbelow(i + 1);
      const last = items[i];
      const picked = items[j];
      if (last !== undefined && picked !== undefined) {
        items[i] = picked;
        items[j] = last;
      }
    }
  }
}

const pyLen = (value: Py | undefined): number | undefined => {
  if (typeof value === "string") return lenPoints(value);
  if (value instanceof Map) return value.size;
  if (isList(value)) return value.length;
  return undefined;
};

export const main = Effect.fn("blind")(function* (
  argv: ReadonlyArray<string>,
  env: Env,
) {
  const a = yield* parse(SPEC, argv, env);
  const work = workDir(stringArg(a, "work"), env);
  const seed = a.get("seed");
  const rng = new PyRandom(typeof seed === "bigint" ? seed : 0n);
  const round = stringArg(a, "round") ?? "";
  const root = joinPath(work, "judge", round);
  const keyPath = joinPath(root, "key.json");
  const loaded: Py = exists(keyPath) ? yield* readJson(keyPath) : new Map();
  if (!(loaded instanceof Map)) {
    return yield* new EvalError({ message: `${keyPath} is not a JSON object` });
  }
  const key: PyDict = loaded;
  for (const task of listArg(a, "tasks")) {
    const runs = (stringArg(a, "labels") ?? "")
      .split(",")
      .flatMap((label) => seatDirs(work, label, task));
    rng.shuffle(runs);
    yield* io(() => {
      if (exists(joinPath(root, task))) rmTree(joinPath(root, task));
      const letters: PyDict = new Map();
      key.set(task, letters);
      runs.forEach((src, i) => {
        const letter = String.fromCharCode("A".charCodeAt(0) + i);
        const dst = joinPath(root, task, letter);
        const label = pathName(pathParent(pathParent(src)));
        fs.mkdirSync(dst, { recursive: true });
        copyFile(joinPath(src, "final.md"), joinPath(dst, "reply.md"));
        copyFile(joinPath(src, "inputs.json"), joinPath(dst, "inputs.json"));
        copyTree(joinPath(src, "workspace"), joinPath(dst, "files"), {
          ignore: IGNORE,
          symlinks: true,
        });
        const renders = joinPath(work, "renders", label, task, pathName(src));
        if (exists(renders)) copyTree(renders, joinPath(dst, "renders"));
        letters.set(letter, `${label}/${pathName(src)}`);
      });
      copyFile(
        joinPath(TASKS, task, "prompt.txt"),
        joinPath(root, task, "request.txt"),
      );
    });
  }
  yield* io(() => fs.writeFileSync(keyPath, `${dumps(key, { indent: 2 })}\n`));
  let count = 0;
  for (const value of key.values()) {
    const size = pyLen(value);
    if (size === undefined) {
      return yield* new EvalError({
        message: `${keyPath}: a task's entry has no length`,
      });
    }
    count += size;
  }
  yield* write(
    `${String(count)} runs blinded in ${root}; the key is in ${pathName(keyPath)}\n`,
  );
});

if (import.meta.main) await runCli(SPEC.prog, main);
