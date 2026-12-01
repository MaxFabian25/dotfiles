// The part of Python 3.14's pathlib that the imagegen scripts printed and built paths with, so a port prints the
// same path text: str(Path(text)) drops empty and "." parts and a trailing separator, and Windows joins with "\".
const WINDOWS = process.platform === "win32";
const SEP = WINDOWS ? "\\" : "/";
const SPLIT = WINDOWS ? /[\\/]/ : /\//;

const parts = (text: string) => {
  const pieces = text.split(SPLIT);
  const root = WINDOWS
    ? /^[\\/]/.test(text)
      ? SEP
      : ""
    : text.startsWith("//") && !text.startsWith("///")
      ? "//"
      : text.startsWith("/")
        ? "/"
        : "";
  return {
    root,
    names: pieces.filter((piece) => piece !== "" && piece !== "."),
  };
};

// str(Path(text)).
export const normalize = (text: string) => {
  const { root, names } = parts(text);
  const joined = root + names.join(SEP);
  return joined === "" ? "." : joined;
};

// Path(text).name.
export const name = (text: string) => parts(text).names.at(-1) ?? "";

// str(Path(text).parent).
export const parent = (text: string) => {
  const { root, names } = parts(text);
  const joined = root + names.slice(0, -1).join(SEP);
  return joined === "" ? "." : joined;
};

// Path(text).suffix.
export const suffix = (text: string) => {
  const bare = name(text).replace(/^\.+/, "");
  const cut = bare.lastIndexOf(".");
  return cut === -1 ? "" : bare.slice(cut);
};

// Path(text).stem.
export const stem = (text: string) => {
  const whole = name(text);
  const cut = whole.lastIndexOf(".");
  if (cut !== -1) {
    const kept = whole.slice(0, cut);
    if (kept.replace(/^\.+/, "") !== "") {
      return kept;
    }
  }
  return whole;
};

// str(Path(text).with_name(newName)).
export const withName = (text: string, newName: string) => {
  const { root, names } = parts(text);
  return root + [...names.slice(0, -1), newName].join(SEP);
};

// str(Path(text).with_suffix(newSuffix)), for a path with a name.
export const withSuffix = (text: string, newSuffix: string) =>
  withName(text, stem(text) + newSuffix);

// str(Path(base) / child).
export const join = (base: string, child: string) =>
  normalize(`${base}${SEP}${child}`);
