/** What the runs of one prompt or skill came to. A cut-off run reached a limit before it used the skill. */
export interface TriggerCounts {
  readonly hits: number;
  /** The runs that ended as a hit or a miss. */
  readonly settled: number;
  readonly cutOff: number;
}

const isUnknown = ({ settled, cutOff }: TriggerCounts): boolean =>
  settled === 0 && cutOff > 0;

export function formatCounts(counts: TriggerCounts): string {
  return isUnknown(counts)
    ? `unknown, all ${String(counts.cutOff)} cut off`
    : `${String(counts.hits)}/${String(counts.settled)}, ${String(counts.cutOff)} cut off`;
}

/** The lines that explain the cut-off runs in a summary, or none when it has no such run. */
export function cutOffNotes(
  all: ReadonlyArray<TriggerCounts>,
): ReadonlyArray<string> {
  if (!all.some(({ cutOff }) => cutOff > 0)) {
    return [];
  }
  return [
    "A run is cut off when it reaches the tool or time limit before it uses the skill. It is neither a hit nor a miss, so no rate counts it.",
    ...(all.some(isUnknown)
      ? [
          "Unknown means that every run was cut off, so this measurement doesn't show whether the skill triggers. Don't read it as 0.",
        ]
      : []),
    "To repeat only the cut-off runs, run this tool with --rerun-cut-off OUT.json NEW.json. A higher --max-tools helps a run that reached the tool limit, but not one that reached the time limit.",
  ];
}
