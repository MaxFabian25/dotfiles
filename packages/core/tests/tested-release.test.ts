import { describe, expect, setDefaultTimeout, test } from "bun:test";

// The walk takes a few seconds on a busy machine.
setDefaultTimeout(60_000);

// A model of the two repositories, their CI and one device, small enough to walk every order of merges, runs, reruns
// and pulls. Each main is a line of commits numbered from 0, so one commit holds another when its number is at least as
// high. pull.test.ts checks with real repositories that a pull takes the higher of its own commit and the tested one.

type Side = "public" | "private";
type Pair = Readonly<Record<Side, number>>;

/** What CI and the pull do. The tests plant each wrong choice and expect the walk to find what it breaks. */
interface Design {
  /** The public branch that private CI tests with. */
  readonly privateCiReads: "tested" | "main";
  readonly fetchedFirst: Side;
  readonly lateRun: "refused" | "moves tested back";
  readonly failedRun: "leaves tested" | "moves tested";
  /** The private branch that must have stopped using what a public change removes before that change merges. */
  readonly removalWaitsFor: "tested" | "main";
}

const DESIGN: Design = {
  privateCiReads: "tested",
  fetchedFirst: "private",
  lateRun: "refused",
  failedRun: "leaves tested",
  removalWaitsFor: "tested",
};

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
  readonly device: Pair;
  /** Between a pull's two fetches: what the first one saw, and how many public commits were merged by then. */
  readonly pull: { readonly seen: number; readonly merged: number } | null;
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
  const { main, tested, device, pull } = state;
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
      const ended = (change: Partial<Commit>, marks: boolean): State => ({
        ...become({ running: null, ...change }),
        tested:
          marks && (at > tested[side] || design.lateRun !== "refused")
            ? { ...tested, [side]: at }
            : tested,
      });
      // A failure, a cancelled run and a time limit look the same from here.
      yield [`fail ${name}`, ended({}, design.failedRun === "moves tested")];
      // A private run passes only with a public commit that fits. A public run takes minutes and the second fetch
      // seconds, so a public commit merged after the first fetch can't pass before the second.
      if (
        side === "private"
          ? fits(plan, { public: commit.running, private: at })
          : pull === null || at < pull.merged
      ) {
        yield [`pass ${name}`, ended({ passed: true }, true)];
      }
    }
  }

  const first = design.fetchedFirst;
  if (pull === null) {
    yield [
      `fetch ${first}`,
      { ...state, pull: { seen: tested[first], merged: main.public.length } },
    ];
  } else {
    const second = first === "public" ? "private" : "public";
    const fetched = { [first]: pull.seen, [second]: tested[second] };
    yield [
      `fetch ${second} and install`,
      {
        ...state,
        pull: null,
        device: {
          public: Math.max(device.public, fetched["public"] ?? 0),
          private: Math.max(device.private, fetched["private"] ?? 0),
        },
      },
    ];
  }
}

/** What a step broke, or null. */
function broken(plan: Plan, start: Pair, from: State, to: State) {
  for (const side of SIDES) {
    if (to.device[side] < from.device[side]) return "a device went back";
    if (to.tested[side] < from.tested[side]) return "tested went back";
    const newest = to.main[side].findLastIndex((commit) => commit.passed);
    if (to.tested[side] !== newest) return "tested is not the newest pass";
    const installed = to.device[side];
    if (installed !== start[side] && !to.main[side][installed]?.passed)
      return "a device installed a commit that never passed";
  }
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
  test("is the newest tested one and fits, in every order of merges, runs and pulls", () => {
    let states = 0;
    let walked = 0;
    for (const [plan, start] of cases()) {
      const result = walk(DESIGN, plan, start);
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
    [{ fetchedFirst: "public" }, "the installed pair does not fit"],
    [{ removalWaitsFor: "main" }, "the installed pair does not fit"],
    [{ lateRun: "moves tested back" }, "tested went back"],
    [{ failedRun: "moves tested" }, "tested is not the newest pass"],
  ] as const)("breaks with %j", (wrong, problem) => {
    const found = cases().some(
      ([plan, start]) =>
        walk({ ...DESIGN, ...wrong }, plan, start).problem === problem,
    );
    expect(found).toBe(true);
  });
});
