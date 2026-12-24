// Tells the problems that a change brought to a page from those that its baseline had, for page_check --baseline.

import { jsonText } from "@dotfiles/platform/json";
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
  readonly doubt: 0 | 1 | 2; // 2 where the two versions differ, 1 where only a generated id speaks for the match
}

const NUMBERED = /[a-z0-9]*\d[a-z0-9]*/gi;

// React's useId counts in base 32, so half of its ids hold no digit. It writes :ra: up to 19.0, «ra» in 19.1 and
// _r_a_ since, with R for ids from the server and the app's prefix after the first sign. Apps also strip the colons.
const NUMBERED_ID = new RegExp(
  [
    /[:«][^:»]*?r[a-z0-9]+[:»]/,
    /(?<![a-z0-9])_.*?r_[a-z0-9]+_/,
    /(?<![a-z0-9])r[a-v]{1,2}(?![a-z0-9])/,
    NUMBERED,
  ]
    .map(({ source }) => source)
    .join("|"),
  "gi",
);

// An id or classes, as in #chart-1 or .card.wide, with the parts blanked that builds and frameworks number anew.
export const stableName = (name: string) =>
  name.replace(name.startsWith("#") ? NUMBERED_ID : NUMBERED, "0");

// A generated id can pass from one element to another, so any id that isn't made of plain words counts as generated.
const WRITTEN_ID = /^#[a-z]{3,}(?:[-_][a-z]{3,})*$/i;

const idKind = (name: string): "none" | "written" | "generated" => {
  const id = /^[^#.]+(#.*)$/s.exec(name)?.[1];
  if (id === undefined) {
    return "none";
  }
  return WRITTEN_ID.test(stableName(id)) ? "written" : "generated";
};

// What two problems have to share to be paired, strongest first. `onBoth` holds the keys that are still open on both
// pages. An id alone doesn't pair those, since some generated ids look like a word, such as menurb from Fluent UI.
const STAGES: ReadonlyArray<
  (finding: Finding, onBoth: ReadonlySet<string>) => string | undefined
> = [
  ({ key, name, detail }) => jsonText([key, name, detail]),
  ({ key, name }) =>
    idKind(name) === "generated" ? undefined : jsonText([key, name]),
  // A counter, whose new number another counter may have had before.
  ({ key, name }) =>
    idKind(name) === "written"
      ? jsonText([key.replace(/\d(?:[\d.,]*\d)?/g, "0"), name])
      : undefined,
  ({ key, kind, name }, onBoth) =>
    idKind(name) === "written" && !onBoth.has(key)
      ? jsonText([kind, name])
      : undefined,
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
    const openKeys = (before: boolean) =>
      new Set(
        open.flatMap((side) =>
          side.before === before ? [side.finding.key] : [],
        ),
      );
    const onBoth = openKeys(true).intersection(openKeys(false));
    for (const [shared, group] of Map.groupBy(open, ({ finding }) =>
      stage(finding, onBoth),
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
    return growth > Math.min(width / 10, 40);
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
  const alike = Map.groupBy(baseline, ({ key }) => key);
  return current.map((now) => {
    const { kind, line } = now;
    const before = partners.get(now);
    const generated = idKind(now.name) === "generated";
    if (before === undefined) {
      const others = generated ? (alike.get(now.key)?.length ?? 0) : 0;
      return others === 0
        ? { status: "new", line, kind, doubt: 0 }
        : {
            status: "new",
            line: `${line} (the baseline has ${String(others)} alike, and the id looks generated)`,
            kind,
            doubt: 1,
          };
    }
    const status = isWorse(now, before, width) ? "worse" : "old";
    if (isDifferent(now, before)) {
      return {
        status,
        line: `${line} (baseline: ${before.detail})`,
        kind,
        doubt: 2,
      };
    }
    return generated
      ? {
          status,
          line: `${line} (baseline: the same, but the id looks generated)`,
          kind,
          doubt: 1,
        }
      : { status, line, kind, doubt: 0 };
  });
};
