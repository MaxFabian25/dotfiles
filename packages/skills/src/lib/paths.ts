import * as fs from "node:fs";
import * as path from "node:path";

// The absolute path, with every part that exists resolved through its links.
export const resolvePath = (given: string): string => {
  const absolute = path.resolve(given);
  try {
    return fs.realpathSync(absolute);
  } catch {
    const parent = path.dirname(absolute);
    return parent === absolute
      ? absolute
      : path.join(resolvePath(parent), path.basename(absolute));
  }
};
