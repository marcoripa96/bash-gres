/**
 * The content `writeFile` / `appendFile` store for what they were given:
 * the encoding argument decides, as in Node's `fs`, whether a string is
 * text or bytes.
 */
import { Buffer } from "node:buffer";

/** Encodings under which a string stands for bytes, not text. */
const BYTE_ENCODINGS: ReadonlySet<string> = new Set<BufferEncoding>([
  "binary",
  "latin1",
  "base64",
  "hex",
]);

function isByteEncoding(encoding: string): encoding is BufferEncoding {
  return BYTE_ENCODINGS.has(encoding);
}

/** The encoding a `writeFile` options argument names, if any. */
export function encodingOf(options: unknown): string | undefined {
  if (typeof options === "string") {
    return options;
  }
  if (
    typeof options === "object" &&
    options !== null &&
    "encoding" in options &&
    typeof options.encoding === "string"
  ) {
    return options.encoding;
  }
  return undefined;
}

/**
 * A string with a byte encoding (`"binary"`: just-bash's redirects write a
 * command's byte output so, one char per byte) becomes those bytes; any
 * other string stays text, stored as UTF-8; bytes stay bytes.
 */
export function writtenContent(
  content: string | Uint8Array,
  options?: unknown
): string | Uint8Array {
  if (typeof content !== "string") {
    return content;
  }
  const encoding = encodingOf(options);
  return encoding !== undefined && isByteEncoding(encoding)
    ? new Uint8Array(Buffer.from(content, encoding))
    : content;
}

/** `writtenContent` as bytes: text encoded as UTF-8. */
export function writtenBytes(
  content: string | Uint8Array,
  options?: unknown
): Uint8Array {
  const stored = writtenContent(content, options);
  return typeof stored === "string" ? new TextEncoder().encode(stored) : stored;
}
