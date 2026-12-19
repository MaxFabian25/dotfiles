import { dlopen, FFIType, ptr } from "bun:ffi";
import * as fs from "node:fs";
import { Option } from "effect";

// Reads how many bytes of memory the processes of a group hold together. Compressed and swapped memory counts, because
// a loop that allocates fills those too while its resident memory stays small.
export type GroupMemory = (group: number) => number;

const RUSAGE_INFO_V0 = 0;
const RUSAGE_INFO_V0_BYTES = 96;
const PHYS_FOOTPRINT = 72; // the offset of ri_phys_footprint, the figure that Activity Monitor shows as Memory
const PROCESSES = 4096; // the most processes of one group that are counted

const darwin = (): GroupMemory => {
  const { symbols } = dlopen("/usr/lib/libproc.dylib", {
    proc_listpgrppids: {
      args: [FFIType.i32, FFIType.ptr, FFIType.i32],
      returns: FFIType.i32,
    },
    proc_pid_rusage: {
      args: [FFIType.i32, FFIType.i32, FFIType.ptr],
      returns: FFIType.i32,
    },
  });
  const pids = new Int32Array(PROCESSES);
  const usage = new DataView(new ArrayBuffer(RUSAGE_INFO_V0_BYTES));
  return (group) => {
    const found = symbols.proc_listpgrppids(group, ptr(pids), pids.byteLength);
    let bytes = 0;
    for (const pid of pids.subarray(0, Math.max(0, found))) {
      // A process that ended since the list was made gives an error and holds nothing.
      if (symbols.proc_pid_rusage(pid, RUSAGE_INFO_V0, ptr(usage)) === 0) {
        bytes += Number(usage.getBigUint64(PHYS_FOOTPRINT, true));
      }
    }
    return bytes;
  };
};

const read = (file: string) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return ""; // the process has ended
  }
};

const linux = (): GroupMemory => (group) => {
  let bytes = 0;
  for (const pid of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    // The program's name comes first, in brackets, and can hold spaces and brackets itself.
    const stat = read(`/proc/${pid}/stat`);
    const [, , processGroup] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (Number(processGroup) !== group) continue;
    for (const [, kilobytes] of read(`/proc/${pid}/status`).matchAll(
      /^Vm(?:RSS|Swap):\s+(\d+) kB$/gm,
    )) {
      bytes += Number(kilobytes) * 1024;
    }
  }
  return bytes;
};

// The reader for this system, or none where the tool knows no way to read it.
export const groupMemory = (): Option.Option<GroupMemory> => {
  try {
    if (process.platform === "darwin") return Option.some(darwin());
    if (process.platform === "linux") return Option.some(linux());
  } catch {
    // A system library that is missing or has changed leaves only the time limit.
  }
  return Option.none();
};
