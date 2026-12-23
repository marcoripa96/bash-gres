/**
 * The commands that hand their calls to just-bash's built-ins
 * (`createReadCommands`, `createGrepCommand`'s fallback) on large files:
 * they cost about what the built-in costs, stop at the host's execution
 * limits, and keep output byte-exact. In 5.0.0 they
 * converted the captured output one byte at a time, which froze the
 * process for about a second per 32 MB. No database: an `InMemoryFs`.
 */
import { beforeAll, describe, expect, it } from "bun:test";

import { Bash, InMemoryFs } from "just-bash";
import type { BashOptions, Command } from "just-bash";

import {
  createGrepCommand,
  createReadCommands,
  runBuiltinGrep,
} from "../lib/adapters/just-bash/index.js";

const LINE = "hello world, a line of text 0123456789\n";
const BIG = LINE.repeat(Math.ceil((32 * 1024 * 1024) / LINE.length));

/** The built-in grep under another name: always through the nested shell. */
const NESTED: Command = {
  name: "nested-grep",
  execute: (args, ctx) => runBuiltinGrep(args, ctx),
};

describe("commands that run a built-in", () => {
  const fs = new InMemoryFs();

  beforeAll(async () => {
    await fs.writeFile("/big.txt", BIG);
    await fs.writeFile(
      "/bin.dat",
      Uint8Array.from({ length: 512 }, (_, i) => i % 256)
    );
  });

  const session = (limits?: BashOptions["executionLimits"]) =>
    new Bash({
      fs,
      customCommands: [
        ...createReadCommands({ fs }),
        createGrepCommand({ fs }),
        NESTED,
      ],
      ...(limits && { executionLimits: limits }),
    });

  /** The fastest of three runs, in ms. */
  const fastest = async (bash: Bash, command: string) => {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      const r = await bash.exec(command);
      best = Math.min(best, performance.now() - start);
      expect(r.exitCode).toBe(0);
      expect(r.stdout.length).toBe(BIG.length);
    }
    return best;
  };

  it.each(["cat /big.txt", "nested-grep hello /big.txt"])(
    "%s on a 32 MB file costs about what the built-in costs",
    async (command) => {
      const builtin = await fastest(
        new Bash({ fs }),
        command.replace("nested-", "")
      );
      const ours = await fastest(session(), command);
      // 5.0.0 added 700 ms or more here; the built-in cat takes 60.
      expect(ours - builtin).toBeLessThan(300);
    }
  );

  it("stops at the host's output limit where the built-in does", async () => {
    const limits = { maxOutputSize: 1024 * 1024 };
    const builtin = await new Bash({ fs, executionLimits: limits }).exec(
      "cat /big.txt"
    );
    const ours = await session(limits).exec("cat /big.txt");
    expect(builtin.exitCode).toBe(126);
    expect({ ...ours, env: null }).toEqual({ ...builtin, env: null });
  });

  it("the nested shell has the host's limits", async () => {
    const r = await session({ maxOutputSize: 1024 * 1024 }).exec(
      "nested-grep hello /big.txt"
    );
    expect(r.exitCode).toBe(126);
    expect(r.stdout).toBe("");
    // The nested script's redirect refused it, not the session after it.
    expect(r.stderr).toContain("redirection: total output size exceeded");
  });

  it.each([
    "cat /bin.dat | md5sum",
    "cat < /bin.dat | md5sum",
    "head -c 200 /bin.dat | od -An -tx1",
    "printf 'perch\\303\\251\\n' | cat - /bin.dat | od -An -tx1",
    "cat /bin.dat > /copy; md5sum /copy",
    "cat /none; echo $?",
    "grep -a -c '' /bin.dat",
  ])("%s prints what the built-in prints", async (command) => {
    const builtin = await new Bash({ fs }).exec(command);
    const ours = await session().exec(command);
    expect({ ...ours, env: null }).toEqual({ ...builtin, env: null });
  });
});
