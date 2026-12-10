import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

export function sha256(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(bytes).digest());
}

/** Encodings a string written with them names bytes, not text. */
const BYTE_ENCODINGS = new Set(["binary", "latin1", "base64", "hex"]);

/**
 * What `writeFile` / `appendFile` were given, as the content to store: a
 * string with a byte encoding (`"binary"`: just-bash's redirects write a
 * command's byte output so, one char per byte) becomes those bytes; any
 * other string is text, stored as UTF-8.
 */
export function writtenContent(
  content: string | Uint8Array,
  options?: { encoding?: string | null } | string | null
): string | Uint8Array {
  if (typeof content !== "string") {
    return content;
  }
  const encoding = typeof options === "string" ? options : options?.encoding;
  return encoding && BYTE_ENCODINGS.has(encoding)
    ? new Uint8Array(Buffer.from(content, encoding as BufferEncoding))
    : content;
}

/** File content encoded and hashed once, ready to store as an `fs_blobs` row. */
export interface PreparedBlob {
  hash: Uint8Array;
  sizeBytes: number;
  /** The `content` column: the text, or `null` for binary content. */
  text: string | null;
  /** The `binary_data` column: the bytes, or `null` for text content. */
  binary: Uint8Array | null;
}

/** Strict UTF-8, BOM kept: decoding must give back the very bytes. */
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** A string is stored as text unless it holds a NUL (Postgres text cannot). */
export function isTextString(content: string): boolean {
  return !content.includes("\0");
}

/**
 * Content as a blob row. Text or binary follows from the bytes, never from
 * the type given, as GNU grep tells a text file: valid UTF-8 without a NUL
 * byte is text (the `content` column: grep, search and chunks read it),
 * anything else binary (Postgres text cannot hold NUL). Blobs are keyed by
 * the hash of the bytes, so the same bytes must always make the same row.
 */
export function prepareBlob(content: string | Uint8Array): PreparedBlob {
  const bytes =
    typeof content === "string" ? new TextEncoder().encode(content) : content;
  let text: string | null = null;
  if (typeof content === "string") {
    text = isTextString(content) ? content : null;
  } else if (!bytes.includes(0)) {
    try {
      text = UTF8.decode(bytes);
    } catch {
      text = null;
    }
  }
  return {
    hash: sha256(bytes),
    sizeBytes: bytes.byteLength,
    text,
    binary: text === null ? bytes : null,
  };
}

export function bytesKey(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

/** The inverse of `bytesKey`: hex digits to bytes. */
export function hexToBytes(hex: string): Uint8Array {
  return new Uint8Array(Buffer.from(hex, "hex"));
}

export function blobHashEqual(
  a: Uint8Array | null,
  b: Uint8Array | null
): boolean {
  if (a === null && b === null) {
    return true;
  }
  if (a === null || b === null) {
    return false;
  }
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Hex sha256 of `content` as bash-gres stores it: a string's UTF-8 bytes, or
 * the bytes as given. Equal to `EntryShape.blobHash` for that content, so a
 * caller holding a file's text can name it as a `writeFileWithBase` base
 * without reading the file.
 */
export function contentHash(content: string | Uint8Array): string {
  const bytes =
    typeof content === "string" ? new TextEncoder().encode(content) : content;
  return bytesKey(sha256(bytes));
}

/** sha256 of no bytes: what a file stored without a blob hashes as. */
export const EMPTY_CONTENT_HASH: Uint8Array = sha256(new Uint8Array(0));
