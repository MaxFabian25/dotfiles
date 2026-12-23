// Tells the problems that a change brought to a page from those that its baseline had, for page_check --baseline.

export interface Finding {
  readonly kind: string;
  readonly key: string; // what makes two problems the same one: the kind, and the element's tag and text
  readonly name: string; // the element's tag with its id or first two classes
  readonly measure: number; // how far it reaches or how large its text is, in px, and 0 for a kind without either
  readonly line: string;
  readonly detail: string; // the line without the words that name the kind
}

export interface Judged {
  readonly status: "new" | "worse" | "old";
  readonly line: string;
  readonly kind: string;
  readonly differs: boolean; // whether the line also gives the baseline's version
}

// An id or classes with each part that holds a digit blanked, since builds and frameworks number those anew.
export const stableName = (name: string) =>
  name.replace(/[a-z0-9]*\d[a-z0-9]*/gi, "0");

// An id that someone wrote, unlike item-3 or :ra:, which can pass from one element to another.
const WRITTEN_ID = /^[^#.]+#[a-z][a-z_-]*$/i;

// What two problems have to share to be paired, strongest first.
const STAGES: ReadonlyArray<(finding: Finding) => string | undefined> = [
  ({ key, name, detail }) => JSON.stringify([key, name, detail]),
  ({ key, name }) => JSON.stringify([key, name]),
  ({ kind, name }) =>
    WRITTEN_ID.test(name) ? JSON.stringify([kind, name]) : undefined,
  ({ key }) => key,
];

interface Candidate {
  readonly finding: Finding;
  readonly before: boolean;
}

// Pairs the problems of the two pages whose measures are closest, until one page has none left.
const pairClosest = (candidates: ReadonlyArray<Candidate>) => {
  const row = candidates.toSorted(
    (a, b) => a.finding.measure - b.finding.measure,
  );
  const pairs: Array<readonly [Candidate, Candidate]> = [];
  for (;;) {
    // The closest two of different pages always stand side by side in the sorted row.
    let closest = -1;
    let gap = Infinity;
    for (let index = 0; index + 1 < row.length && gap > 0; index += 1) {
      const [a, b] = [row[index], row[index + 1]];
      if (a === undefined || b === undefined || a.before === b.before) {
        continue;
      }
      const apart = b.finding.measure - a.finding.measure;
      if (apart < gap) {
        closest = index;
        gap = apart;
      }
    }
    const [a, b] = closest === -1 ? [] : row.splice(closest, 2);
    if (a === undefined || b === undefined) {
      return pairs;
    }
    pairs.push(a.before ? [b, a] : [a, b]);
  }
};

// Each stage runs over all elements before the next, weaker one, so that a guess never takes a certain match's partner.
const pairFindings = (
  baseline: ReadonlyArray<Finding>,
  current: ReadonlyArray<Finding>,
): ReadonlyMap<Finding, Finding> => {
  const partners = new Map<Finding, Finding>();
  let open: ReadonlyArray<Candidate> = [
    ...current.map((finding) => ({ finding, before: false })),
    ...baseline.map((finding) => ({ finding, before: true })),
  ];
  for (const stage of STAGES) {
    const paired = new Set<Candidate>();
    for (const [shared, group] of Map.groupBy(open, ({ finding }) =>
      stage(finding),
    )) {
      if (shared === undefined) {
        continue;
      }
      for (const [now, before] of pairClosest(group)) {
        partners.set(now.finding, before.finding);
        paired.add(now).add(before);
      }
    }
    open = open.filter((candidate) => !paired.has(candidate));
  }
  return partners;
};

// The px by which rounding can move a measure. The small extra covers the error of subtracting decimals.
const ROUNDING: ReadonlyMap<string, number> = new Map([
  ["small", 0.1 + 1e-6],
  ["wide", 1],
  ["scroll", 1],
]);

const isWorse = (now: Finding, before: Finding, width: number) => {
  const growth = now.measure - before.measure;
  if (now.kind === "wide") {
    return growth > width / 10;
  }
  return (
    (now.kind === "small" ? -growth : growth) > (ROUNDING.get(now.kind) ?? 0)
  );
};

const isDifferent = (now: Finding, before: Finding) => {
  const rounding = ROUNDING.get(now.kind);
  return (
    now.key !== before.key ||
    now.name !== before.name ||
    (rounding === undefined
      ? now.detail !== before.detail
      : Math.abs(now.measure - before.measure) > rounding)
  );
};

export const judgeFindings = (
  baseline: ReadonlyArray<Finding>,
  current: ReadonlyArray<Finding>,
  width: number,
): ReadonlyArray<Judged> => {
  const partners = pairFindings(baseline, current);
  return current.map((now) => {
    const { kind, line } = now;
    const before = partners.get(now);
    if (before === undefined) {
      return { status: "new", line, kind, differs: false };
    }
    const differs = isDifferent(now, before);
    return {
      status: isWorse(now, before, width) ? "worse" : "old",
      line: differs ? `${line} (baseline: ${before.detail})` : line,
      kind,
      differs,
    };
  });
};
