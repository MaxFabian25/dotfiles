import type { Difference } from "./drift.ts";
import type { Host, Observation } from "./host-state.ts";
import type { Mirror } from "./profile-plugins.ts";

export type DeviceObservations = Readonly<Partial<Record<Host, Observation>>>;

/** The plan host steps act on: its changes, observations, configuration flag and account homes. */
export interface HostPlan {
  readonly changes: ReadonlyArray<Difference>;
  readonly observations: DeviceObservations;
  readonly configurations: boolean;
  /** The host profile's globs and the device file's, which the apply plans its mirrors from again. */
  readonly accountHomes: ReadonlyArray<string>;
  readonly profileMirrors: ReadonlyArray<Mirror>;
}
