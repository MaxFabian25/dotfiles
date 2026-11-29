export {
  CLAIM_NAME_PATTERN,
  ClaimConflictError,
  type ClaimError,
  type ClaimRecord,
  ClaimRecordSchema,
  ClaimValidationError,
  listActiveClaims,
  releaseClaim,
  takeClaim,
  type TakeClaimInput,
} from "./claims.ts";
export { LeakScanError, type LeakScanOptions, scanLeaks } from "./leaks.ts";

import { encodeCanonicalJson } from "@dotfiles/platform";
import { Effect, Schema } from "effect";

export const TargetOs = Schema.Literals(["linux", "windows", "macos"]);
export type TargetOs = typeof TargetOs.Type;

export const DeviceDescriptor = Schema.Struct({
  id: Schema.NonEmptyString,
  os: TargetOs,
  wsl: Schema.Boolean,
});
export type DeviceDescriptor = typeof DeviceDescriptor.Type;

export const decodeDeviceDescriptor = Schema.decodeUnknownEffect(
  DeviceDescriptor,
  { onExcessProperty: "error" },
);

export const hashDeviceDescriptor = Effect.fn("hashDeviceDescriptor")(
  function* (input: unknown) {
    const device = yield* decodeDeviceDescriptor(input);
    const canonical = yield* encodeCanonicalJson(device);
    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update(canonical);
    return {
      device,
      canonical,
      sha256: hasher.digest("hex"),
    };
  },
);
