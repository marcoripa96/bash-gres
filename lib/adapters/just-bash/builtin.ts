/**
 * just-bash's built-in commands, run from a command that replaces one
 * (grep's fallback, the read commands), with their stdout kept byte-exact.
 */
import { Buffer } from "node:buffer";

import type { CommandContext, ExecResult, IFileSystem } from "just-bash";

import { writtenBytes } from "../../core/filesystem/internals/written-content.js";

/** Where the nested script redirects the built-in's stdout. */
const CAPTURE_PATH = "/dev/.bash-gres-builtin-stdout";

/** A command name safe to put in the nested script as is. */
const COMMAND_NAME = /^[\w.+-]+$/u;

/**
 * `bytes` as a latin1 string, one char per byte (just-bash's byte view).
 * Buffer's native conversion: a `String.fromCodePoint(...chunk)` loop
 * blocks the process about 20 ms per MB while a script runs.
 */
function latin1(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
    "latin1"
  );
}

/** What a redirect writes, as latin1 bytes. */
function redirected(data: unknown, options: unknown): string {
  return latin1(
    writtenBytes(data instanceof Uint8Array ? data : String(data), options)
  );
}

/**
 * `fs` with one more file, at CAPTURE_PATH, kept in memory: every call on
 * another path goes to `fs` unchanged, and no listing shows it.
 */
function capturingFs(fs: IFileSystem): {
  fs: IFileSystem;
  stdout: () => string;
} {
  let stdout: string | null = null;
  const stat = () =>
    Promise.resolve({
      isFile: true,
      isDirectory: false,
      isSymbolicLink: false,
      mode: 0o644,
      size: stdout?.length ?? 0,
      mtime: new Date(),
    });
  const own = new Map<PropertyKey, (args: unknown[]) => Promise<unknown>>([
    ["exists", () => Promise.resolve(stdout !== null)],
    ["stat", stat],
    ["lstat", stat],
    [
      "writeFile",
      ([, data, options]) => {
        stdout = redirected(data, options);
        return Promise.resolve();
      },
    ],
    [
      "appendFile",
      ([, data, options]) => {
        stdout = (stdout ?? "") + redirected(data, options);
        return Promise.resolve();
      },
    ],
  ]);
  const proxy = new Proxy(fs, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      if (typeof value !== "function") {
        return value;
      }
      const mine = own.get(key);
      return (...args: unknown[]) =>
        mine && args[0] === CAPTURE_PATH
          ? mine(args)
          : Reflect.apply(value, target, args);
    },
  });
  return { fs: proxy, stdout: () => stdout ?? "" };
}

/**
 * just-bash's built-in `name`, run through a nested `Bash` on the session's
 * fs: what a command that replaces a built-in hands its calls to.
 *
 * `Bash.exec` returns stdout as text and drops whether it was bytes: a
 * binary file's output (`cat x.bin | od`) would come back re-encoded. So the
 * nested script redirects the command to CAPTURE_PATH, a file only the
 * nested shell sees (`capturingFs`), which a redirect writes as exact
 * bytes; `args` go to the script's first command, `name`. The nested
 * shell gets the session's execution limits and abort signal, so it stops
 * where the built-in would.
 */
export async function runBuiltin(
  name: string,
  args: string[],
  ctx: CommandContext
): Promise<ExecResult> {
  if (!COMMAND_NAME.test(name)) {
    throw new TypeError(`not a command name: ${JSON.stringify(name)}`);
  }
  // A value import here only: the rest of the adapter needs just-bash's
  // types alone. Given a cwd, Bash creates no default layout on the fs.
  const { Bash } = await import("just-bash");
  const capture = capturingFs(ctx.fs);
  const nested = new Bash({
    fs: capture.fs,
    cwd: ctx.cwd,
    env: Object.fromEntries(ctx.env),
    executionLimits: ctx.limits,
  });
  // just-bash 3 carries stdin as a ByteString, a latin1 byte view: String()
  // reveals it unchanged (and is the string itself on 2.x, which ignores
  // stdinKind), and "bytes" keeps exec from encoding it again.
  const r = await nested.exec(`${name} > ${CAPTURE_PATH}`, {
    args,
    stdin: String(ctx.stdin),
    stdinKind: "bytes",
    cwd: ctx.cwd,
    ...(ctx.signal && { signal: ctx.signal }),
  });
  return {
    stdout: capture.stdout(),
    stderr: r.stderr,
    exitCode: r.exitCode,
    stdoutKind: "bytes",
  };
}
