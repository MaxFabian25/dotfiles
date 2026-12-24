import { expect, test } from "bun:test";
import { damage, FAULTS, randomFrom } from "../records/scripts/damage.ts";
import { pdf, stream } from "./hidden-records-files.ts";
import { clean, fixture, refused } from "./hidden-records-module.ts";

const PLAIN_PDF = pdf(
  {
    1: "<</Type/Catalog/Pages 2 0 R/Metadata 5 0 R>>",
    2: "<</Type/Pages/Kids[3 0 R]/Count 1>>",
    3: "<</Type/Page/Parent 2 0 R/MediaBox[0 0 9 9]/Contents 4 0 R>>",
    4: stream("", "0 0 5 5 re f"),
    5: stream("/Subtype/XML", "<xmp:CreatorTool>Writer</xmp:CreatorTool>"),
    6: "<</Title(Report)/Author(Ann)>>",
  },
  "/Root 1 0 R/Info 6 0 R",
);

// The same damage in every run. `packages/prose/records/scripts/fuzz.ts` looks further, for as long as it is told to.
test.each([
  ["PNG", fixture("remote-manifest.png")],
  ["JPEG", fixture("credentials.jpg")],
  ["WebP", fixture("xmp.webp")],
  ["DOCX", fixture("word.docx")],
  ["PPTX", fixture("slides.pptx")],
  ["XLSX", fixture("workbook.xlsx")],
  ["PDF", PLAIN_PDF],
])(
  "a damaged %s is cleaned or left alone, and never stops the module",
  async (_name, whole) => {
    const random = randomFrom(1);
    let cleaned = 0;
    for (let trial = 0; trial < 100; trial += 1) {
      const file = damage(whole, random);
      const code = await clean(file).then(
        () => undefined,
        async () => (await refused(file)).split(":")[0] ?? "",
      );
      if (code === undefined) cleaned += 1;
      expect(
        FAULTS.has(code ?? ""),
        `trial ${String(trial)}: ${code ?? ""}`,
      ).toBe(false);
    }
    // When the first check refuses nearly every file, the damage never reaches the readers behind it.
    expect(cleaned).toBeGreaterThan(15);
    expect(cleaned).toBeLessThan(85);
  },
);
