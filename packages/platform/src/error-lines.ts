/** Stands in for a line that may hold a credential. */
export const WITHHELD_LINE = "[withheld: the line may hold a credential]";
const KEPT_LINES = 10;
const LINE_WIDTH = 400;

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ST_C1 = String.fromCharCode(0x9c);

const SEQUENCE_RE = new RegExp(
  `${ESC}[\\]P_^X][^${BEL}${ESC}${ST_C1}]*(?:${BEL}|${ESC}\\\\)|${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}[ -/]+[0-~]`,
  "gu",
);
const CONTROL_RE = new RegExp(
  `[${String.fromCharCode(0x00)}-${String.fromCharCode(0x08)}${String.fromCharCode(0x0a)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}-${String.fromCharCode(0x9f)}]`,
  "gu",
);
const KEY_MARKER_RE = /-----(BEGIN|END) [A-Z ]*-----/gu;

const SECRET_NAME =
  "(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|authorization|cookie)";

const CREDENTIAL_PATTERNS: ReadonlyArray<RegExp> = [
  new RegExp(`${SECRET_NAME}[\\w.-]*["']?\\s*[:=]\\s*\\S`, "iu"),
  new RegExp(
    `(?<![\\w-])(?=[\\w-]*[_-])[\\w-]*${SECRET_NAME}[\\w-]*\\s+\\S`,
    "iu",
  ),
  new RegExp(
    `(?<![\\w-])[A-Z0-9_]*${SECRET_NAME.toUpperCase()}[A-Z0-9_]*\\s+\\S`,
    "u",
  ),
  /[a-z][\w+.-]*:\/\/[^\s/:@]*:[^\s/@]+@/iu,
  /bearer\s+\S/iu,
  /[bB][aA][sS][iI][cC]\s+(?=[A-Za-z0-9+/]*[A-Z0-9+/])[A-Za-z0-9+/]{8,}/u,
  /gh[pousr]_[A-Za-z0-9]{8,}|github_pat_\w{8,}/u,
  /(?:AKIA|ASIA)[0-9A-Z]{16}/u,
  /xox[abposr]-[A-Za-z0-9-]+/u,
  /sk-[\w-]{16,}/u,
  /eyJ[\w-]{8,}\.[\w-]{8,}/u,
];

/**
 * Clean ANSI escape sequences and control characters from raw stderr bytes,
 * keeping the last 10 non-empty lines, withholding credential-bearing lines
 * and PEM key blocks, and truncating lines longer than 400 characters.
 */
export function safeErrorLines(bytes: Uint8Array): ReadonlyArray<string> {
  const decoder = new TextDecoder("utf-8");
  const rawText = decoder.decode(bytes);
  const rawLines = rawText.split("\n");
  const kept: Array<{ readonly text: string; readonly inKey: boolean }> = [];
  let inKey = false;

  for (const rawLine of rawLines) {
    const cleaned = rawLine
      .replace(SEQUENCE_RE, "")
      .replace(CONTROL_RE, " ")
      .trim();
    if (cleaned.length === 0) {
      continue;
    }
    const markers: Array<string> = [];
    for (const match of cleaned.matchAll(KEY_MARKER_RE)) {
      if (match[1] !== undefined) {
        markers.push(match[1]);
      }
    }
    kept.push({ text: cleaned, inKey: inKey || markers.length > 0 });
    if (kept.length > KEPT_LINES) {
      kept.shift();
    }
    if (markers.length > 0) {
      inKey = markers[markers.length - 1] === "BEGIN";
    }
  }

  return kept.map(({ text, inKey: lineInKey }) => {
    if (
      lineInKey ||
      CREDENTIAL_PATTERNS.some((pattern) => pattern.test(text))
    ) {
      return WITHHELD_LINE;
    }
    return text.length > LINE_WIDTH ? `${text.slice(0, LINE_WIDTH)}...` : text;
  });
}
