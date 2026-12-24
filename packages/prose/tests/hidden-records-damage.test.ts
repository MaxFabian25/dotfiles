import { expect, test } from "bun:test";
import { damage, FAULTS, randomFrom } from "../records/scripts/damage.ts";
import { fixture, refused, clean } from "./hidden-records-module.ts";

// The same damage in every run. `packages/prose/records/scripts/fuzz.ts` looks further, for as long as it is told to.
test.each([
  "remote-manifest.png",
  "credentials.jpg",
  "xmp.webp",
  "word.docx",
  "slides.pptx",
  "workbook.xlsx",
  "basic.pdf",
])(
  "a damaged %s is cleaned or left alone, and never stops the module",
  async (name) => {
    const whole = fixture(name);
    const random = randomFrom(1);
    const seen = { cleaned: 0, leftAlone: 0 };
    for (let trial = 0; trial < 100; trial += 1) {
      const file = damage(whole, random);
      const code = await clean(file).then(
        () => undefined,
        async () => (await refused(file)).split(":")[0] ?? "",
      );
      if (code === undefined) seen.cleaned += 1;
      else seen.leftAlone += 1;
      expect(
        FAULTS.has(code ?? ""),
        `trial ${String(trial)}: ${code ?? ""}`,
      ).toBe(false);
    }
    // Damage that is always refused, or never, would test too little.
    expect(seen.cleaned).toBeGreaterThan(0);
    expect(seen.leftAlone).toBeGreaterThan(0);
  },
);
