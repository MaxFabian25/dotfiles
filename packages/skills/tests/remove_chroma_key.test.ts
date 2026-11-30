import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import { recordingStdio } from "../src/lib/cli.ts";
import { decode } from "../src/imagegen/lib/image.ts";
import { HELP, main } from "../src/imagegen/scripts/remove_chroma_key.ts";
import { CHROMA_FIXTURES, png } from "./imagegen-fixtures.ts";

const REPO = path.resolve(import.meta.dir, "../../..");
const BUNDLE = path.join(REPO, "skills/imagegen/scripts/remove_chroma_key.mjs");

// sha256 of the help text that remove_chroma_key.py printed, run as remove_chroma_key.mjs.
const PYTHON_HELP_SHA256 =
  "a2e2b1e2773720f761b3806c9acd057140eeb0b602193929df6d9fc7a136f47f";

// [name, fixture, arguments, output name, exit status, stdout, stderr, sha256 of the output's RGBA pixels]: what
// remove_chroma_key.py did with Pillow 13 on these fixtures. {out} is the case's folder, {dir} the fixtures',
// {usage} argparse's usage block and {help} its whole help.
type Case = readonly [
  string,
  string | null,
  ReadonlyArray<string>,
  string,
  number,
  string,
  string,
  string | null,
];

const CASES: ReadonlyArray<Case> = [
  [
    "hard key, defaults",
    "hard_green.png",
    [],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #00ff00\nTransparent pixels: 436/600\nPartially transparent pixels: 0/600\n",
    "",
    "a86f3539cf4dd08885a3037f227afde24f04053832918fa7199d98a78d7bffd0",
  ],
  [
    "soft edges, defaults",
    "soft_green.png",
    [],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #00ff00\nTransparent pixels: 1111/1728\nPartially transparent pixels: 0/1728\n",
    "",
    "98c6725cf2d3b88e1a916f7eeaf2c705b140ad1766ecaee8afe8762d7a250a90",
  ],
  [
    "tolerance 0",
    "soft_green.png",
    ["--tolerance", "0"],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #00ff00\nTransparent pixels: 209/1728\nPartially transparent pixels: 0/1728\n",
    "",
    "b08379e1174f101a1c1692011c70e7b4209c280e3ccfd1a4bfd442c77099e1a9",
  ],
  [
    "tolerance 60 with spill cleanup",
    "soft_green.png",
    ["--tolerance", "60", "--spill-cleanup"],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #00ff00\nTransparent pixels: 1167/1728\nPartially transparent pixels: 0/1728\n",
    "",
    "8192dc29dc40d13d00ff525eacf6049016eb317309a7775ec7d357074d71137f",
  ],
  [
    "corner key",
    "soft_green.png",
    ["--auto-key", "corners"],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #00ff00\nTransparent pixels: 1111/1728\nPartially transparent pixels: 0/1728\n",
    "",
    "98c6725cf2d3b88e1a916f7eeaf2c705b140ad1766ecaee8afe8762d7a250a90",
  ],
  [
    "border key, soft matte, despill",
    "soft_green.png",
    [
      "--auto-key",
      "border",
      "--soft-matte",
      "--transparent-threshold",
      "12",
      "--opaque-threshold",
      "220",
      "--despill",
    ],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #00ff00\nTransparent pixels: 1154/1728\nPartially transparent pixels: 116/1728\n",
    "",
    "8fa37339cc6f1d9561f10c6acbb79a274f359e7b586d64f36e072c85bbdc94da",
  ],
  [
    "soft matte defaults",
    "soft_green.png",
    ["--soft-matte"],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #00ff00\nTransparent pixels: 1154/1728\nPartially transparent pixels: 116/1728\n",
    "",
    "31efcadbb952c4004f4c91dcea65a727589fab5932b18805327d7044e4843acd",
  ],
  [
    "edge contract 1",
    "soft_green.png",
    ["--edge-contract", "1"],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #00ff00\nTransparent pixels: 1227/1728\nPartially transparent pixels: 0/1728\n",
    "",
    "e303869a7f7f4afe2954c744e8ef18743fe706967c2d88c49a9f8c4a4fd5f1e3",
  ],
  [
    "edge contract 3, feather 2",
    "soft_green.png",
    ["--edge-contract", "3", "--edge-feather", "2"],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #00ff00\nTransparent pixels: 1016/1728\nPartially transparent pixels: 660/1728\n",
    "",
    "2874ab53a7f19dde1002f6a97f92150fac62aea83caa8f1e77881df2097573f8",
  ],
  [
    "feather 0.5",
    "soft_green.png",
    ["--edge-feather", "0.5"],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #00ff00\nTransparent pixels: 935/1728\nPartially transparent pixels: 336/1728\n",
    "",
    "2bdf6a01310236136ba8160bc51f3d095d1d7e32b0e24f04695eff59bf05cddc",
  ],
  [
    "feather 8",
    "soft_green.png",
    ["--edge-feather", "8"],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #00ff00\nTransparent pixels: 0/1728\nPartially transparent pixels: 1728/1728\n",
    "",
    "21a04937f22b3c92561139cf5ed72874aceb259e6f8949667101551b4fc594a9",
  ],
  [
    "feather 64",
    "soft_green.png",
    ["--edge-feather", "64"],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #00ff00\nTransparent pixels: 0/1728\nPartially transparent pixels: 1728/1728\n",
    "",
    "b9c6bf8ca6aa24f5c0d1de2ee11447d1548bd2c57e90a1fa8325f78e65016a7b",
  ],
  [
    "everything",
    "soft_green.png",
    [
      "--auto-key",
      "border",
      "--soft-matte",
      "--despill",
      "--edge-contract",
      "2",
      "--edge-feather",
      "1.5",
    ],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #00ff00\nTransparent pixels: 1100/1728\nPartially transparent pixels: 538/1728\n",
    "",
    "7366a8c88b6d903e12865ccbc5f0a0790c40fd9b52107a124257f2a343f42829",
  ],
  [
    "webp output",
    "soft_green.png",
    ["--soft-matte", "--despill"],
    "result.webp",
    0,
    "Wrote {out}/result.webp\nKey color: #00ff00\nTransparent pixels: 1154/1728\nPartially transparent pixels: 116/1728\n",
    "",
    "4453dd35f1596c92bde33b7c96df9a16630597acaf615e724b4dbb6b4e794f7a",
  ],
  [
    "magenta key, two spill channels",
    "magenta.png",
    ["--key-color", "FF00FF", "--soft-matte", "--despill"],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #ff00ff\nTransparent pixels: 796/1200\nPartially transparent pixels: 78/1200\n",
    "",
    "ad71e7ac91924aa32d0ee1ee449c12d262001eaae6a8225f0cebe3b945b67e09",
  ],
  [
    "magenta by border",
    "magenta.png",
    [
      "--auto-key",
      "border",
      "--soft-matte",
      "--despill",
      "--edge-feather",
      "1",
    ],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #ff00ff\nTransparent pixels: 624/1200\nPartially transparent pixels: 410/1200\n",
    "",
    "de47bc081d037d2bdf9217487c921c4585b36881e4e82b85228ec1fd5238a5d2",
  ],
  // Half the samples are green 250 and half 255, so the median is 252.5 and rounds to the even 252.
  [
    "border median between two keys",
    "split_green.png",
    ["--auto-key", "border"],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #00fc00\nTransparent pixels: 768/864\nPartially transparent pixels: 0/864\n",
    "",
    "b856065d766984940d2740a0eb6db57cc2cf6eed924cc56301a77d76329c1810",
  ],
  [
    "corner median between two keys",
    "split_green.png",
    ["--auto-key", "corners"],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #00fc00\nTransparent pixels: 768/864\nPartially transparent pixels: 0/864\n",
    "",
    "b856065d766984940d2740a0eb6db57cc2cf6eed924cc56301a77d76329c1810",
  ],
  [
    "dark key has no spill channels",
    "dark.png",
    ["--key-color", "#202020", "--soft-matte", "--despill"],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #202020\nTransparent pixels: 284/432\nPartially transparent pixels: 30/432\n",
    "",
    "49faad659c2464b2c3c6fd1a037e15ffa1910f1a97988b83863ff2267dc6b310",
  ],
  [
    "input alpha scales the matte",
    "partial.png",
    ["--soft-matte", "--despill"],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #00ff00\nTransparent pixels: 504/768\nPartially transparent pixels: 264/768\n",
    "",
    "4069d81a77accaad51c075186e9fe2b218f246cc694224cc2428342e7e1937d2",
  ],
  [
    "thin image, contract and feather",
    "thin.png",
    ["--edge-contract", "2", "--edge-feather", "3"],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #00ff00\nTransparent pixels: 120/120\nPartially transparent pixels: 0/120\n",
    "",
    "4411b3fbfdec7b229655e8ad03e85cfdaf123e23ee9a51d8d882dd96642303ff",
  ],
  [
    "one pixel",
    "one.png",
    ["--auto-key", "corners", "--edge-feather", "2"],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #c83c28\nTransparent pixels: 1/1\nPartially transparent pixels: 0/1\n",
    "",
    "df3f619804a92fdb4057192dc43dd748ea778adc52bc498ce80524c014b81119",
  ],
  [
    "no key match warns",
    "dark.png",
    [],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #00ff00\nTransparent pixels: 0/432\nPartially transparent pixels: 0/432\n",
    "Warning: no pixels matched the key color before feathering.\n",
    "db0e8deddc764c0dc0325a72cc50a889366ff7a01e3c09d89201007921124596",
  ],
  [
    "jpeg input",
    "photo.jpg",
    ["--soft-matte", "--despill"],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #00ff00\nTransparent pixels: 1076/1728\nPartially transparent pixels: 221/1728\n",
    "",
    "8a159a6d064cc68d264837e02252dc582e5c121e45051e3171681e408a8e6930",
  ],
  [
    "key color with spaces",
    "hard_green.png",
    ["--key-color", "  #00FF00 "],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #00ff00\nTransparent pixels: 436/600\nPartially transparent pixels: 0/600\n",
    "",
    "a86f3539cf4dd08885a3037f227afde24f04053832918fa7199d98a78d7bffd0",
  ],
  [
    "error: bad key color",
    "hard_green.png",
    ["--key-color", "green"],
    "result.png",
    1,
    "",
    "Error: key color must be a hex RGB value like #00ff00.\n",
    null,
  ],
  [
    "error: output exists",
    "hard_green.png",
    [],
    "result.png",
    1,
    "",
    "Error: Output already exists: {out}/result.png (use --force to overwrite)\n",
    null,
  ],
  [
    "output exists with force",
    "hard_green.png",
    ["--force"],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #00ff00\nTransparent pixels: 436/600\nPartially transparent pixels: 0/600\n",
    "",
    "a86f3539cf4dd08885a3037f227afde24f04053832918fa7199d98a78d7bffd0",
  ],
  [
    "error: suffix",
    "hard_green.png",
    [],
    "result.jpg",
    1,
    "",
    "Error: --out must end in .png or .webp so the alpha channel is preserved.\n",
    null,
  ],
  [
    "error: missing input",
    "missing.png",
    [],
    "result.png",
    1,
    "",
    "Error: Input image not found: {dir}/missing.png\n",
    null,
  ],
  [
    "error: tolerance",
    "hard_green.png",
    ["--tolerance", "300"],
    "result.png",
    1,
    "",
    "Error: --tolerance must be between 0 and 255.\n",
    null,
  ],
  [
    "error: threshold order",
    "hard_green.png",
    [
      "--soft-matte",
      "--transparent-threshold",
      "100",
      "--opaque-threshold",
      "50",
    ],
    "result.png",
    1,
    "",
    "Error: --transparent-threshold must be lower than --opaque-threshold.\n",
    null,
  ],
  [
    "threshold order without soft matte",
    "hard_green.png",
    ["--transparent-threshold", "100", "--opaque-threshold", "50"],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #00ff00\nTransparent pixels: 436/600\nPartially transparent pixels: 0/600\n",
    "",
    "a86f3539cf4dd08885a3037f227afde24f04053832918fa7199d98a78d7bffd0",
  ],
  [
    "error: feather",
    "hard_green.png",
    ["--edge-feather", "65"],
    "result.png",
    1,
    "",
    "Error: --edge-feather must be between 0 and 64.\n",
    null,
  ],
  [
    "error: contract",
    "hard_green.png",
    ["--edge-contract", "17"],
    "result.png",
    1,
    "",
    "Error: --edge-contract must be between 0 and 16.\n",
    null,
  ],
  // argparse takes -.5 and -1 as values, not options, so the script's own range checks answer.
  [
    "argparse: negative value with a dot",
    "hard_green.png",
    ["--edge-feather", "-.5"],
    "result.png",
    1,
    "",
    "Error: --edge-feather must be between 0 and 64.\n",
    null,
  ],
  [
    "argparse: negative whole value",
    "hard_green.png",
    ["--edge-contract", "-1"],
    "result.png",
    1,
    "",
    "Error: --edge-contract must be between 0 and 16.\n",
    null,
  ],
  [
    "argparse: no arguments",
    null,
    [],
    "result.png",
    2,
    "",
    "{usage}remove_chroma_key.mjs: error: the following arguments are required: --input, --out\n",
    null,
  ],
  ["argparse: help", null, ["--help"], "result.png", 0, "{help}", "", null],
  [
    "argparse: int",
    "hard_green.png",
    ["--tolerance", "1.5"],
    "result.png",
    2,
    "",
    "{usage}remove_chroma_key.mjs: error: argument --tolerance: invalid int value: '1.5'\n",
    null,
  ],
  [
    "argparse: float",
    "hard_green.png",
    ["--edge-feather", "x"],
    "result.png",
    2,
    "",
    "{usage}remove_chroma_key.mjs: error: argument --edge-feather: invalid float value: 'x'\n",
    null,
  ],
  [
    "argparse: choice",
    "hard_green.png",
    ["--auto-key", "edges"],
    "result.png",
    2,
    "",
    "{usage}remove_chroma_key.mjs: error: argument --auto-key: invalid choice: 'edges' (choose from 'none', 'corners', 'border')\n",
    null,
  ],
  [
    "argparse: abbreviations",
    null,
    ["__ABBREV__"],
    "result.png",
    0,
    "Wrote {out}/result.png\nKey color: #00ff00\nTransparent pixels: 436/600\nPartially transparent pixels: 0/600\n",
    "",
    "a86f3539cf4dd08885a3037f227afde24f04053832918fa7199d98a78d7bffd0",
  ],
  [
    "argparse: ambiguous",
    "hard_green.png",
    ["--t", "3"],
    "result.png",
    2,
    "",
    "{usage}remove_chroma_key.mjs: error: ambiguous option: --t could match --tolerance, --transparent-threshold\n",
    null,
  ],
  [
    "argparse: unknown",
    "hard_green.png",
    ["--frobnicate", "extra"],
    "result.png",
    2,
    "",
    "{usage}remove_chroma_key.mjs: error: unrecognized arguments: --frobnicate extra\n",
    null,
  ],
  [
    "argparse: after --",
    "hard_green.png",
    ["--", "--force"],
    "result.png",
    2,
    "",
    "{usage}remove_chroma_key.mjs: error: unrecognized arguments: -- --force\n",
    null,
  ],
  [
    "argparse: missing value",
    "hard_green.png",
    ["--tolerance"],
    "result.png",
    2,
    "",
    "{usage}remove_chroma_key.mjs: error: argument --tolerance: expected one argument\n",
    null,
  ],
  [
    "argparse: flag with value",
    "hard_green.png",
    ["--force=yes"],
    "result.png",
    2,
    "",
    "{usage}remove_chroma_key.mjs: error: argument --force: ignored explicit argument 'yes'\n",
    null,
  ],
];

let dir = "";

beforeAll(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chroma-test-")));
  for (const [name, make] of Object.entries(CHROMA_FIXTURES)) {
    fs.writeFileSync(path.join(dir, name), png(make()));
  }
  Bun.Image.backend = "bun";
  fs.writeFileSync(
    path.join(dir, "photo.jpg"),
    await new Bun.Image(fs.readFileSync(path.join(dir, "soft_green.png")))
      .jpeg({ quality: 90 })
      .bytes(),
  );
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const sha256 = (bytes: Uint8Array) =>
  new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

const usageOf = (help: string) => help.slice(0, help.indexOf("\n\n") + 1);

test("the help is the text remove_chroma_key.py printed", () => {
  expect(sha256(new TextEncoder().encode(HELP))).toBe(PYTHON_HELP_SHA256);
});

for (const [
  index,
  [name, fixture, args, out, status, stdout, stderr, pixels],
] of CASES.entries()) {
  test(`as remove_chroma_key.py did: ${name}`, async () => {
    const folder = path.join(dir, `case${String(index)}`);
    fs.mkdirSync(folder);
    if (name.includes("exists")) {
      fs.writeFileSync(path.join(folder, out), "old");
    }
    const target = path.join(folder, out);
    const argv =
      args[0] === "__ABBREV__"
        ? [
            "--inp",
            path.join(dir, "hard_green.png"),
            "--ou",
            target,
            "--soft",
            "--desp",
          ]
        : fixture === null
          ? args
          : ["--input", path.join(dir, fixture), "--out", target, ...args];
    const recording = recordingStdio();
    const code = await Effect.runPromise(
      main(argv).pipe(Effect.provide(recording.layer)),
    );
    const fill = (text: string) =>
      text
        .replaceAll("{help}", HELP)
        .replaceAll("{usage}", usageOf(HELP))
        .replaceAll("{out}/", folder + path.sep)
        .replaceAll("{dir}/", dir + path.sep);
    expect(code).toBe(status);
    expect(recording.text("out")).toBe(fill(stdout));
    expect(recording.text("err")).toBe(fill(stderr));
    if (pixels === null) {
      expect(
        fs.existsSync(target) && fs.readFileSync(target, "utf8") !== "old",
      ).toBe(false);
    } else {
      const written = await Effect.runPromise(
        decode(new Uint8Array(fs.readFileSync(target)), target),
      );
      expect(sha256(written.data)).toBe(pixels);
    }
  });
}

test("an input Pillow could not open fails with exit status 1", async () => {
  const garbage = path.join(dir, "garbage.png");
  fs.writeFileSync(garbage, "hello");
  const recording = recordingStdio();
  const code = await Effect.runPromise(
    main(["--input", garbage, "--out", path.join(dir, "garbage-out.png")]).pipe(
      Effect.provide(recording.layer),
    ),
  );
  expect(code).toBe(1);
  expect(recording.text("err")).toStartWith(
    // Python's repr doubles each backslash, so a Windows path prints with doubled backslashes.
    `Error: cannot identify image file '${garbage.replaceAll("\\", "\\\\")}'`,
  );
  expect(fs.existsSync(path.join(dir, "garbage-out.png"))).toBe(false);
});

test("the shipped bundle runs a case end to end", async () => {
  const target = path.join(dir, "bundle-out.png");
  const run = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      BUNDLE,
      "--input",
      path.join(dir, "soft_green.png"),
      "--out",
      target,
      "--soft-matte",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(await run.exited).toBe(0);
  expect(await new Response(run.stdout).text()).toBe(
    `Wrote ${target}\nKey color: #00ff00\nTransparent pixels: 1154/1728\nPartially transparent pixels: 116/1728\n`,
  );
  const written = await Effect.runPromise(
    decode(new Uint8Array(fs.readFileSync(target)), target),
  );
  expect(sha256(written.data)).toBe(
    "31efcadbb952c4004f4c91dcea65a727589fab5932b18805327d7044e4843acd",
  );
}, 30_000);
