import { describe, expect, test } from "bun:test";

// A model of the two repositories, their CI and one device, small enough to walk every order of merges, runs, reruns
// and pulls. Each main is a line of commits numbered from 0, so one commit holds another when its number is at least as
// high. The private repository also has a live branch, which can run ahead of tested and is what a device installs. A pull
// stops before changing the public checkout if it is ahead of the tested commit. The private one follows live back.

type Side = "public" | "private";
type Pair = Readonly<Record<Side, number>>;

/** What CI and the pull do. The tests plant each wrong choice and expect the walk to find what it breaks. */
interface Design {
  /** The public branch that private CI tests with. */
  readonly privateCiReads: "tested" | "main";
  readonly confirmPrivate: boolean;
  readonly lateRun: "refused" | "moves tested back";
  readonly failedRun: "leaves tested" | "moves tested";
  /** The private branch that must have stopped using what a public change removes before that change merges. */
  readonly removalWaitsFor: "tested" | "main";
  /** What a commit has to show before live moves to it ahead of its full run, or that live never does. */
  readonly earlyMove: "never" | "fits the public tested" | "nothing";
}

const DESIGN: Design = {
  privateCiReads: "tested",
  confirmPrivate: true,
  lateRun: "refused",
  failedRun: "leaves tested",
  removalWaitsFor: "tested",
  earlyMove: "never",
};
/** Reruns of a commit that passed are left out here. They would triple the walk, and the one without live has them. */
const LIVE: Design = { ...DESIGN, earlyMove: "fits the public tested" };

/** How the commits depend on each other: needs[i] is the first public commit that private commit i works with, and
 * removes[j] the first private commit that works without what public commit j took away. */
interface Plan {
  readonly needs: ReadonlyArray<number>;
  readonly removes: ReadonlyArray<number>;
}

/** A run's public commit while it runs, or null when none runs, and whether one ever passed. */
interface Commit {
  readonly running: number | null;
  readonly passed: boolean;
}

interface State {
  readonly main: Readonly<Record<Side, ReadonlyArray<Commit>>>;
  readonly tested: Pair;
  /** The private live branch. */
  readonly live: number;
  readonly device: Pair;
  readonly pull: {
    readonly private: number;
    readonly public: number | null;
  } | null;
}

const SIDES = ["public", "private"] as const;
const fits = (plan: Plan, pair: Pair) =>
  pair.public >= (plan.needs[pair.private] ?? 0) &&
  pair.private >= (plan.removes[pair.public] ?? 0);

function* steps(
  design: Design,
  plan: Plan,
  state: State,
): Generator<readonly [string, State]> {
  const { main, tested, live, device, pull } = state;
  for (let at = live + 1; at < main.private.length; at += 1) {
    if (design.earlyMove === "never") break;
    if (
      design.earlyMove === "nothing" ||
      fits(plan, { public: tested.public, private: at })
    ) {
      yield [`live to ${String(at)}`, { ...state, live: at }];
    }
  }
  if (live > tested.private) {
    yield ["take live back", { ...state, live: tested.private }];
  }
  for (const side of SIDES) {
    const next = main[side].length;
    const other = side === "public" ? plan.removes : plan.needs;
    // A removal waits for the private half. A private merge waits for nothing here, because CI has to catch it.
    const privateHas =
      design.removalWaitsFor === "main"
        ? main.private.length - 1
        : tested.private;
    if (
      next < other.length &&
      (side === "private" || privateHas >= (plan.removes[next] ?? 0))
    ) {
      yield [
        `merge ${side} ${String(next)}`,
        {
          ...state,
          main: {
            ...main,
            [side]: [...main[side], { running: null, passed: false }],
          },
        },
      ];
    }

    for (const [at, commit] of main[side].entries()) {
      // Commit 0 passed before the walk starts, and another run of it changes nothing.
      if (at === 0) continue;
      const become = (change: Partial<Commit>): State => ({
        ...state,
        main: {
          ...main,
          [side]: main[side].map((old, i) =>
            i === at ? { ...old, ...change } : old,
          ),
        },
      });
      const name = `${side} ${String(at)}`;
      if (commit.running === null) {
        if (design.earlyMove !== "never" && commit.passed) continue;
        const reads =
          design.privateCiReads === "tested"
            ? tested.public
            : main.public.length - 1;
        yield [
          `start ${name}`,
          become({ running: side === "public" ? at : reads }),
        ];
        continue;
      }
      const ended = (change: Partial<Commit>, marks: boolean): State => {
        const moves =
          marks && (at > tested[side] || design.lateRun !== "refused");
        return {
          ...become({ running: null, ...change }),
          tested: moves ? { ...tested, [side]: at } : tested,
          live: moves && side === "private" ? Math.max(live, at) : live,
        };
      };
      // A failure, a cancelled run and a time limit look the same from here.
      yield [`fail ${name}`, ended({}, design.failedRun === "moves tested")];
      if (
        side === "public" ||
        fits(plan, { public: commit.running, private: at })
      ) {
        yield [`pass ${name}`, ended({ passed: true }, true)];
      }
    }
  }

  if (pull === null) {
    yield ["read private", { ...state, pull: { private: live, public: null } }];
  } else if (pull.public === null) {
    yield [
      "read public",
      { ...state, pull: { ...pull, public: tested.public } },
    ];
  } else {
    const fetched = { public: pull.public, private: pull.private };
    const ahead = device.public > fetched.public;
    const changed = design.confirmPrivate && live !== pull.private;
    yield [
      ahead || changed ? "stop" : "install",
      {
        ...state,
        pull: null,
        device: ahead || changed ? device : fetched,
      },
    ];
  }
}

/** What a step broke, or null. */
function broken(plan: Plan, start: Pair, from: State, to: State) {
  for (const side of SIDES) {
    if (
      to.device[side] < from.device[side] &&
      (side === "public" || to.device.private !== to.live)
    )
      return "a device went back";
    if (to.tested[side] < from.tested[side]) return "tested went back";
    const newest = to.main[side].findLastIndex((commit) => commit.passed);
    if (to.tested[side] !== newest) return "tested is not the newest pass";
    const installed = to.device[side];
    if (
      side === "public" &&
      installed !== start[side] &&
      !to.main[side][installed]?.passed
    )
      return "a device installed a commit that never passed";
  }
  if (to.live < to.tested.private) return "live is behind tested";
  return fits(plan, to.device) ? null : "the installed pair does not fit";
}

/** Walk every state that the design can reach from start, and name the first break with the steps that led to it. */
function walk(design: Design, plan: Plan, start: Pair) {
  const passed = { running: null, passed: true };
  const merged = (count: number) =>
    Array.from({ length: count + 1 }, (_, i) =>
      i === 0 ? passed : { running: null, passed: false },
    );
  const initial: State = {
    main: { public: merged(start.public), private: merged(start.private) },
    tested: { public: 0, private: 0 },
    live: start.private,
    device: start,
    pull: null,
  };
  const seen = new Set([JSON.stringify(initial)]);
  let edge: ReadonlyArray<readonly [State, string]> = [[initial, ""]];
  while (edge.length > 0) {
    const reached: Array<readonly [State, string]> = [];
    for (const [from, path] of edge) {
      for (const [step, to] of steps(design, plan, from)) {
        const key = JSON.stringify(to);
        if (seen.has(key)) continue;
        seen.add(key);
        const problem = broken(plan, start, from, to);
        if (problem !== null)
          return { states: seen.size, problem, path: `${path}${step}` };
        reached.push([to, `${path}${step}, `]);
      }
    }
    edge = reached;
  }
  return { states: seen.size, problem: null, path: "" };
}

/** Every plan of two more commits on each main, and every commit a device can already have on the day this lands. */
function* cases(): Generator<readonly [Plan, Pair]> {
  const lines = [0, 1, 2].flatMap((a) =>
    [0, 1, 2].filter((b) => b >= a).map((b) => [0, a, b]),
  );
  for (const needs of lines) {
    for (const removes of lines) {
      const plan = { needs, removes };
      for (const start of [
        { public: 0, private: 0 },
        { public: 1, private: 0 },
        { public: 1, private: 1 },
      ]) {
        // Before that day a removal can't be under way, or the private tested commit would still use what it removed.
        const settled = removes
          .slice(0, start.public + 1)
          .every((b) => b === 0);
        if (settled && fits(plan, start)) yield [plan, start];
      }
    }
  }
}

describe("the installed pair", () => {
  test.each([
    ["a release finishes", DESIGN],
    ["live moves ahead or is taken back", LIVE],
  ] as const)("fits even when %s between any two reads", (_name, design) => {
    let states = 0;
    let walked = 0;
    for (const [plan, start] of cases()) {
      const result = walk(design, plan, start);
      expect({ plan, start, ...result }).toMatchObject({
        problem: null,
        path: "",
      });
      states += result.states;
      walked += 1;
    }
    expect(walked).toBeGreaterThan(50);
    expect(states).toBeGreaterThan(100_000);
  });

  test.each([
    [{ privateCiReads: "main" }, "the installed pair does not fit"],
    [{ confirmPrivate: false }, "the installed pair does not fit"],
    [{ removalWaitsFor: "main" }, "the installed pair does not fit"],
    [{ lateRun: "moves tested back" }, "tested went back"],
    [{ failedRun: "moves tested" }, "tested is not the newest pass"],
    [{ earlyMove: "nothing" }, "the installed pair does not fit"],
  ] as const)("breaks with %j", (wrong, problem) => {
    const found = cases().some(
      ([plan, start]) =>
        walk({ ...DESIGN, ...wrong }, plan, start).problem === problem,
    );
    expect(found).toBe(true);
  });
});
