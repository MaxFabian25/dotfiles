/** Stands in for everything in Codex's own words that is not on the list below. */
export const HIDDEN = "***";
const KEPT_LINES = 10;
const LINE_WIDTH = 400;
const READ_BYTES = 64 * 1024;

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ST_C1 = String.fromCharCode(0x9c);

const SEQUENCE_RE = new RegExp(
  `${ESC}[\\]P_^X][^${BEL}${ESC}${ST_C1}]*(?:${BEL}|${ESC}\\\\)|${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}[ -/]+[0-~]`,
  "gu",
);
const CONTROL_RE = new RegExp(
  `[${String.fromCharCode(0x00)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}-${String.fromCharCode(0x9f)}]+`,
  "gu",
);
const TIMESTAMP_RE = /^\d{4}-\d\d-\d\dT[\d:.]+Z\s+/u;

// The words that Codex, its parsers and its launcher use to say what went wrong. A key, a password or a name from a
// configuration file is not among them. A word that is missing here only makes an error less clear, so add it freely,
// unless people use it as a password.
const WORDS = new Set(
  `
  a after again all already also an and any are as at be because been before but by can cannot could did do does each
  even for from had has have how if in instead into is it its many more must no none not nothing of on one only or
  our out please should since so such than that the their then there these this those though to too two under until up
  use used using was we were what when where which while who why will with without would you your

  account accounts agent agents alias aliases api app approval approvals auth authentication authorization aws bearer
  catalog catalogs chatgpt cli client codex command commands config configs configuration configurations cookie core
  credential credentials curated default defaults developer device editor env environment event events exec experimental
  extension feature features frontmatter git handler handlers header headers home hook hooks http https id instructions
  js json layer layers login logout managed marketplace marketplaces matcher mcp md memories mode model models name
  names native node npm notice notify openai option optional options override overrides path paths permission
  permissions plan platform plugin plugins policy precedence profile profiles project projects prompt provider providers
  proxy reasoning remote request requests response rpc sandbox server servers session sessions setting settings shell
  skill skills source sqlite state stdin stdio stdout stderr system thread threads timeout token tokens toml tool tools
  transport trust trusted ts tui turn untrusted update updates url user variable variables version web workspace yaml

  array basic bool boolean byte bytes character characters column comma data date delimited delimiter digit document
  duplicate empty end enum eof escape expected extra field fields float found integer invalid key keys line list literal
  malformed map missing multiline newline null number object parse parsed parser parsing position quote quoted
  sequence string strings struct syntax table trailing type types typo typos unexpected unit unknown unrecognized
  unsupported unterminated value values variant variants whitespace

  aborted accept accepted access active address allowed available bad binary blocked broken build busy cancelled change changed
  check closed code connect connected connection corrupt crashed create created creating database delete deleted denied
  dependencies dependency deprecated deserialize detected directories directory disabled disk dns enabled error errors
  description details entry exceeded executable exist existing exists exit exited expired fail failed failing failure fatal fetch file files find
  first folder forbidden full gateway get hide host ignored ignoring incompatible inside install installed interrupted internal
  io kill killed large latest length limit load loaded loading local lock locked log memory message method migrate
  migration module network open opening os outside package panic panicked pipe points port proceeding process quota
  rate read reading refresh refreshed refused reinstall reload remove removed rename required reset resolve resolved
  resource restart retry run running send sending serialize service set shape sign signal signed size space spawn start
  started starting startup status stop stopped support supported temporarily terminated timed times tls unable
  unauthorized unavailable unreachable upstream valid version wait waiting warning warnings write writes writing written

  arm64 darwin gnu linux macos musl win32 windows x64
  `
    .trim()
    .split(/\s+/u),
);

const WORD_RE = /[^\s/\\.:,;=()[\]{}<>"'`|]+/gu;
const HIDDEN_RUN_RE = /\*{3}(?:[\s/\\.:,;=]+\*{3})+/gu;

/** A number says where or which: a place in a file, a line, a code or an HTTP status. Any other number stays hidden. */
const isPlace = (number: string, before: string): boolean =>
  /^\d{1,5}$/u.test(number) &&
  (/\.(?:js|json|md|toml|ts|yaml):(?:\d{1,5}:)?$/u.test(before) ||
    /(?:^|\s)(?:code|column|error|line|signal|status) $/iu.test(before) ||
    (/^[1-5]\d\d$/u.test(number) && /(?:^|[\s(])$/u.test(before)));

// Codex repeats a wrong value from its configuration in two forms. Its text can consist of words from the list above, so
// it is hidden as a whole. After `string`, Rust escapes quotes and line breaks in the value. After `unknown variant` it
// escapes nothing, so the value ends at the last backtick of its line that Codex's own words follow. A value without an
// end was cut off, and everything after its start is hidden.
const STRING_VALUE_RE = /\b(string )"(?:[^"\\\n]|\\.?)*"?/giu;
const VARIANT_END = "`(?=, (?:expected|there are no variants))";
const VARIANT_VALUE_RE = new RegExp(
  `\\b(unknown variant )\`(?:[^]*?${VARIANT_END}(?:.*${VARIANT_END})?|[^]*)`,
  "giu",
);
const hideValues = (text: string): string =>
  text
    .replace(VARIANT_VALUE_RE, `$1\`${HIDDEN}\``)
    .replace(STRING_VALUE_RE, `$1"${HIDDEN}"`);

/** The names of plugins, marketplaces and MCP servers in a configuration, and each plugin's `name@marketplace`. */
export type ConfiguredNames = ReadonlySet<string>;
const NO_NAMES: ConfiguredNames = new Set();

// The two places in which Codex names a plugin or a server: a setting, such as `mcp_servers.NAME.url`, and the folder of
// an installed plugin, `plugins/cache/MARKETPLACE/NAME`. The same word anywhere else can be a value.
const NAME_PLACE_RE =
  /(?:(?:^|[^\w-])(?:marketplaces|mcp_servers|plugins)\.["']?|[/\\]plugins[/\\]cache[/\\](?:[^/\\\s]+[/\\])?)$/u;
const PLACE_WIDTH = 200;

/** Codex's words with everything hidden that is not known to be harmless. Codex repeats values from its configuration,
 * such as a key in the wrong place, so what is safe is listed here and not what is secret. */
export function safeText(
  text: string,
  names: ConfiguredNames = NO_NAMES,
  width: number = LINE_WIDTH,
): string {
  // Escape sequences take room too, so more than the width is read.
  const read = text.slice(0, 4 * width);
  const line = hideValues(
    read.replace(SEQUENCE_RE, "").replace(CONTROL_RE, " "),
  )
    .trim()
    .replace(TIMESTAMP_RE, "");
  const shown = line
    .slice(0, width)
    .replace(WORD_RE, (word, at: number, whole: string) =>
      word
        .toLowerCase()
        .split(/[_-]/u)
        .every((part) => part === "" || WORDS.has(part)) ||
      isPlace(word, whole.slice(Math.max(0, at - 24), at)) ||
      (names.has(word) &&
        NAME_PLACE_RE.test(whole.slice(Math.max(0, at - PLACE_WIDTH), at)))
        ? word
        : HIDDEN,
    )
    .replace(HIDDEN_RUN_RE, HIDDEN);
  return line.length > width || read.length < text.length
    ? `${shown}...`
    : shown;
}

/** The last lines of a program's error output, each as safe text. */
export const safeErrorLines = (
  bytes: Uint8Array,
  names: ConfiguredNames = NO_NAMES,
): ReadonlyArray<string> =>
  // A value can hold line breaks, so it is hidden before the lines are split.
  hideValues(
    new TextDecoder()
      .decode(bytes.subarray(-READ_BYTES))
      .replace(SEQUENCE_RE, ""),
  )
    .split("\n")
    .map((line) => safeText(line, names))
    .filter((line) => line !== "")
    .slice(-KEPT_LINES);
