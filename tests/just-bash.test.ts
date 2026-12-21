import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
} from "bun:test";

import { Bash } from "just-bash";

import { trustedIo } from "../lib/adapters/just-bash/index.js";
import { PgFileSystem } from "../lib/core/filesystem.js";
import type { TraceEvent } from "../lib/core/types.js";
import { ensureSetup } from "./global-setup.js";
import { TEST_ADAPTERS, resetWorkspace } from "./helpers.js";
import type { SqlClient } from "./helpers.js";

describe.each(TEST_ADAPTERS)("just-bash integration [%s]", (_name, factory) => {
  let client: SqlClient;
  let teardown: () => Promise<void>;
  let pgFs: PgFileSystem;
  let bash: Bash;
  const wsId = "just-bash-test";

  beforeAll(async () => {
    await ensureSetup();
    const test = factory();
    ({ client, teardown } = test);
  });

  afterAll(async () => {
    await teardown();
  });

  beforeEach(async () => {
    await resetWorkspace(client, wsId);
    pgFs = new PgFileSystem({
      runIo: trustedIo,
      db: client,
      workspaceId: wsId,
    });
    await pgFs.init();
    bash = new Bash({ fs: pgFs });
  });

  it("echo", async () => {
    const result = await bash.exec("echo hello world");
    expect(result.stdout).toBe("hello world\n");
    expect(result.exitCode).toBe(0);
  });

  it("mkdir + ls", async () => {
    await bash.exec("mkdir -p /workspace/sub");
    const result = await bash.exec("ls /workspace");
    expect(result.stdout.trim()).toBe("sub");
  });

  it("write and read a file", async () => {
    await bash.exec("echo 'file content' > /tmp/test.txt");
    const result = await bash.exec("cat /tmp/test.txt");
    expect(result.stdout).toBe("file content\n");
  });

  it("pipes", async () => {
    await bash.exec("echo -e 'banana\\napple\\ncherry' > /tmp/fruits.txt");
    const result = await bash.exec("cat /tmp/fruits.txt | sort");
    expect(result.stdout).toBe("apple\nbanana\ncherry\n");
  });

  it("cp and mv", async () => {
    await bash.exec("echo data > /tmp/a.txt");
    await bash.exec("cp /tmp/a.txt /tmp/b.txt");
    await bash.exec("mv /tmp/b.txt /tmp/c.txt");

    const a = await bash.exec("cat /tmp/a.txt");
    expect(a.stdout).toBe("data\n");

    const c = await bash.exec("cat /tmp/c.txt");
    expect(c.stdout).toBe("data\n");

    const b = await bash.exec("cat /tmp/b.txt");
    expect(b.exitCode).not.toBe(0);
  });

  it("cp and mv over an existing file, and refuse a file onto itself", async () => {
    // just-bash 3 overwrites only when stat's identity proves the two
    // paths are different files.
    await pgFs.writeFile("/a.txt", "alpha");
    await pgFs.writeFile("/b.txt", "beta");
    await pgFs.link("/a.txt", "/hard.txt");
    expect(
      await bash.exec("cp /a.txt /b.txt; cp /a.txt /hard.txt")
    ).toMatchObject({ exitCode: 0, stderr: "" });
    expect(await pgFs.readFile("/b.txt")).toBe("alpha");
    await pgFs.writeFile("/c.txt", "gamma");
    expect(await bash.exec("mv /c.txt /b.txt")).toMatchObject({
      exitCode: 0,
      stderr: "",
    });
    expect(await pgFs.readFile("/b.txt")).toBe("gamma");
    const same = await bash.exec("cp /a.txt /a.txt");
    expect(same.exitCode).toBe(1);
    expect(same.stderr).toContain("are the same file");
  });

  it("stat identity: one per file and version", async () => {
    await pgFs.writeFile("/f.txt", "x");
    await pgFs.symlink("/f.txt", "/l.txt");
    const id = (await pgFs.stat("/f.txt")).identity;
    expect(id).toBeString();
    expect((await pgFs.stat("/l.txt")).identity).toBe(id);
    expect((await pgFs.lstat("/l.txt")).identity).not.toBe(id);
    const other = new PgFileSystem({ db: client, workspaceId: wsId });
    expect((await other.stat("/f.txt")).identity).toBe(id);
    // The fork reads the same row, but a write there leaves this one.
    const fork = await pgFs.fork("identity-fork");
    expect((await fork.stat("/f.txt")).identity).not.toBe(id);
  });

  it("rm", async () => {
    await bash.exec("echo x > /tmp/del.txt");
    await bash.exec("rm /tmp/del.txt");
    const result = await bash.exec("cat /tmp/del.txt");
    expect(result.exitCode).not.toBe(0);
  });

  it("stat", async () => {
    await bash.exec("echo hello > /tmp/s.txt");
    const result = await bash.exec("stat /tmp/s.txt");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("s.txt");
  });

  it("symlink + readlink", async () => {
    await bash.exec("echo target > /tmp/real.txt");
    await bash.exec("ln -s /tmp/real.txt /tmp/link.txt");
    const cat = await bash.exec("cat /tmp/link.txt");
    expect(cat.stdout).toBe("target\n");
    const rl = await bash.exec("readlink /tmp/link.txt");
    expect(rl.stdout.trim()).toBe("/tmp/real.txt");
  });

  it("grep", async () => {
    await bash.exec("echo -e 'foo\\nbar\\nbaz' > /tmp/g.txt");
    const result = await bash.exec("grep ba /tmp/g.txt");
    expect(result.stdout).toBe("bar\nbaz\n");
  });

  it("wc", async () => {
    await bash.exec("echo -e 'one\\ntwo\\nthree' > /tmp/wc.txt");
    const result = await bash.exec("wc -l /tmp/wc.txt");
    expect(result.stdout.trim()).toContain("3");
  });

  it("head and tail", async () => {
    await bash.exec("echo -e 'a\\nb\\nc\\nd\\ne' > /tmp/ht.txt");
    const head = await bash.exec("head -n 2 /tmp/ht.txt");
    expect(head.stdout).toBe("a\nb\n");
    const tail = await bash.exec("tail -n 2 /tmp/ht.txt");
    expect(tail.stdout).toBe("d\ne\n");
  });

  it("append with >>", async () => {
    await bash.exec("echo first > /tmp/app.txt");
    await bash.exec("echo second >> /tmp/app.txt");
    const result = await bash.exec("cat /tmp/app.txt");
    expect(result.stdout).toBe("first\nsecond\n");
  });

  it("chmod", async () => {
    await bash.exec("echo x > /tmp/ch.txt");
    await bash.exec("chmod 755 /tmp/ch.txt");
    const result = await bash.exec("stat /tmp/ch.txt");
    expect(result.stdout).toContain("755");
  });

  // Regression: just-bash 2.14 enables Defense-in-Depth by default. DiD
  // patches process.env and setTimeout and throws if reads happen outside
  // a trusted scope. A bash command that triggers SQL round-trips (write
  // then read via pipe) must still work end-to-end when DiD is explicitly
  // enabled. This passes as long as consumers share a single just-bash
  // module instance with bash-gres (ESM throughout); a CJS+ESM mix would
  // produce duplicate DefenseInDepthBox singletons and fail.
  it("works with just-bash Defense-in-Depth enabled", async () => {
    const didBash = new Bash({ fs: pgFs, defenseInDepth: true });
    await didBash.exec("echo guarded > /tmp/did.txt");
    const result = await didBash.exec("cat /tmp/did.txt");
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("guarded\n");
  });

  describe("/dev/null", () => {
    // just-bash discards `2>/dev/null` itself but hands `>`, `>>` and `<`
    // to the filesystem.
    it("discards redirected output on a read-only instance", async () => {
      const ro = new PgFileSystem({
        runIo: trustedIo,
        db: client,
        workspaceId: wsId,
        permissions: { read: true, write: false },
      });
      const roBash = new Bash({ fs: ro });
      const result = await roBash.exec(
        "echo hi > /dev/null; echo more >> /dev/null; cat < /dev/null; echo ok"
      );
      expect(result).toMatchObject({ exitCode: 0, stdout: "ok\n", stderr: "" });
    });

    it("stores nothing on a writable instance", async () => {
      await bash.exec("echo hi > /dev/null; echo more >> /dev/null");
      expect(await pgFs.exists("/dev")).toBe(false);
    });

    it("is a character device that costs no queries", async () => {
      const events: TraceEvent[] = [];
      const ro = new PgFileSystem({
        runIo: trustedIo,
        db: client,
        workspaceId: wsId,
        permissions: { read: true, write: false },
        trace: (e) => events.push(e),
      });
      const roBash = new Bash({ fs: ro });
      await pgFs.writeFile("/a.txt", "alpha");
      const result = await roBash.exec(
        "[ -e /dev/null ] && echo exists; echo hi > /dev/null; cp /a.txt /dev/null; echo ok"
      );
      expect(result).toMatchObject({
        exitCode: 0,
        stdout: "exists\nok\n",
        stderr: "",
      });
      const devNullOps = events.filter(
        (e) => e.type === "op" && e.args.includes("/dev/null")
      );
      expect(devNullOps.length).toBeGreaterThan(0);
      expect(devNullOps.every((e) => e.type === "op" && e.queries === 0)).toBe(
        true
      );

      expect(await ro.exists("/dev/null")).toBe(true);
      for (const st of [
        await ro.stat("/dev/null"),
        await ro.lstat("/dev/null"),
      ]) {
        expect(st).toMatchObject({
          isFile: false,
          isDirectory: false,
          isSymbolicLink: false,
          size: 0,
        });
      }
    });

    it("cp to /dev/null still needs a source file", async () => {
      await pgFs.mkdir("/dir");
      await expect(pgFs.cp("/missing", "/dev/null")).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(
        pgFs.cp("/dir", "/dev/null", { recursive: true })
      ).rejects.toMatchObject({ code: "EISDIR" });
      expect(await pgFs.exists("/dev")).toBe(false);
    });

    it("is a sink for the fs API, under a rootDir and mounts too", async () => {
      const scoped = new PgFileSystem({
        runIo: trustedIo,
        db: client,
        workspaceId: wsId,
        rootDir: "/scoped",
      });
      const mounted = new PgFileSystem({
        runIo: trustedIo,
        db: client,
        workspaceId: wsId,
        mount: [{ path: "/general", readonly: true }],
      });
      for (const fs of [pgFs, scoped, mounted]) {
        await fs.writeFile("/dev/null", "x");
        await fs.appendFile("/dev//null", "y");
        expect(await fs.readFile("/dev/null")).toBe("");
        expect(await fs.readFileBuffer("/dev/../dev/null")).toEqual(
          new Uint8Array(0)
        );
      }
      expect(await pgFs.exists("/scoped/dev/null")).toBe(false);
    });
  });
});
