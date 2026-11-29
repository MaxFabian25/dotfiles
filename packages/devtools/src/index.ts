import { encodeCanonicalJson } from "@dotfiles/platform";
import { Effect } from "effect";

export const formatDevtoolsStatus = Effect.fn("formatDevtoolsStatus")(
  function* (tools: ReadonlyArray<string>) {
    return yield* encodeCanonicalJson({
      tools: [...tools].sort(),
    });
  },
);
