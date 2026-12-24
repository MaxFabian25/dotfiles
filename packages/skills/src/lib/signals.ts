import * as os from "node:os";
import { Effect } from "effect";

export const signalNumber = (signal: NodeJS.Signals | number) =>
  typeof signal === "number" ? signal : (os.constants.signals[signal] ?? 1);

// Hands these signals to a function, instead of letting them end this process, until the scope closes.
export const onSignals = (
  names: ReadonlyArray<NodeJS.Signals>,
  handle: (signal: NodeJS.Signals) => void,
) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      for (const name of names) {
        process.on(name, handle);
      }
    }),
    () =>
      Effect.sync(() => {
        for (const name of names) {
          process.removeListener(name, handle);
        }
      }),
  );
