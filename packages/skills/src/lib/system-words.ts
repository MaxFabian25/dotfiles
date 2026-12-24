import { PlatformError } from "effect";

// What went wrong, in the system's own words, such as "ENOSPC: no space left on device, write (/tmp/out.json)". The
// message of a PlatformError leaves them out: it calls a full disk "Unknown", and names only the source of a copy.
export const systemWords = (error: Error) => {
  if (!PlatformError.isPlatformError(error)) {
    return error.message;
  }
  const { reason } = error;
  if (!(reason.cause instanceof Error)) {
    return error.message;
  }
  const { message } = reason.cause;
  // The system names no file when a read or a write fails after the file was opened.
  const file = "pathOrDescriptor" in reason ? reason.pathOrDescriptor : "";
  return typeof file === "string" && !message.includes(file)
    ? `${message} (${file})`
    : message;
};
