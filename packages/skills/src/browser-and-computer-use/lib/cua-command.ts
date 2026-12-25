/**
 * The command that calls cua-driver. The wrapper, where it is installed, also starts the driver when none runs, which
 * `cua-driver call` doesn't.
 */
export const cuaCommand = (
  platform: string,
  which: (name: string) => string | null,
): string =>
  platform !== "win32" && which("cua-driver-defaults") !== null
    ? "cua-driver-defaults"
    : "cua-driver";
