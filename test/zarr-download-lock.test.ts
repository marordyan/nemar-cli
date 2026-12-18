/**
 * The per-dataset download lock (src/lib/zarr-download/lock.ts) with real processes: a second
 * downloader is refused at once and names the holder, a killed holder is recovered, and every
 * ambiguous lock is refused with the manual-recovery message and nothing written. The owner
 * fields a test cannot produce honestly (another host, another boot) are written into
 * `owner.json` directly, the one seam the plan names for the lock.
 *
 * CI TIER: process. It spawns child processes; offline.
 */

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import {
  type LockOwner,
  ZarrLockError,
  acquireDownloadLock,
  breakLock,
  currentOwner,
  inspectLock,
  lockPathFor,
  processStartTime,
  readBootId,
  shellQuote,
} from "../src/lib/zarr-download/lock";

// uv, zarr-python and subprocesses are slow under load.
setDefaultTimeout(30_000);

const RUNNER = join(import.meta.dir, "helpers/zarr-lock-runner.ts");
const ID = "nm000001";
let root = "";
const procs: Array<{ kill: (s?: number) => void }> = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "zarr-lock-"));
});
afterEach(() => {
  for (const p of procs.splice(0)) p.kill(9);
  rmSync(root, { recursive: true, force: true });
});

type Runner = {
  pid: number;
  first: Promise<{ ok: boolean; kind?: string; message?: string; pid?: number }>;
  exited: Promise<number>;
  stop: () => void;
};

function runner(mode: "hold" | "try", dir: string, id: string, holdMs = 500): Runner {
  const proc = Bun.spawn(["bun", RUNNER, mode, dir, id, String(holdMs)], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  procs.push(proc);
  const reader = proc.stdout.getReader();
  const first = (async () => {
    let text = "";
    while (!text.includes("\n")) {
      const { done, value } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    return JSON.parse(text.split("\n")[0] as string);
  })();
  return {
    pid: proc.pid,
    first,
    exited: proc.exited,
    stop: () => {
      proc.stdin.write("go\n");
      proc.stdin.flush();
    },
  };
}

const live = () => {
  const p = Bun.spawn(["sleep", "60"]);
  procs.push(p);
  return p;
};

/** A lock written by hand: `owner.json` as given on top of a real, live-looking owner. */
function plantLock(over: Partial<LockOwner> | string): void {
  const lock = lockPathFor(root, ID);
  mkdirSync(lock, { recursive: true });
  if (typeof over === "string") {
    writeFileSync(join(lock, "owner.json"), over);
    return;
  }
  writeFileSync(join(lock, "owner.json"), JSON.stringify(currentOwner("planted", over)));
}

const acquire = () => acquireDownloadLock({ root, datasetId: ID, command: "test" });
const treeBelow = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((e) => join(e.parentPath, e.name).slice(dir.length))
    .sort();

describe("one downloader per dataset per data root", () => {
  test("a second download of the same dataset is refused at once and names the holder", async () => {
    const holder = runner("hold", root, ID);
    expect((await holder.first).ok).toBe(true);
    const second = runner("try", root, ID);
    const started = Date.now();
    const answer = await second.first;
    expect(Date.now() - started).toBeLessThan(2000);
    expect(answer).toMatchObject({ ok: false, kind: "held" });
    expect(answer.message).toContain(`host ${hostname()}`);
    expect(answer.message).toContain(`pid ${holder.pid}`);
    expect(answer.message).toContain(`nemar zarr download ${ID} (hold)`);
    expect(answer.message).toContain("started 20");
    expect(await second.exited).toBe(1);
    holder.stop();
    expect(await holder.exited).toBe(0);
    // A released lock is gone.
    expect(inspectLock(root, ID)).toEqual({ exists: false });
  });

  test("a different dataset in the same root, and the same dataset in another root, run in parallel", async () => {
    const other = mkdtempSync(join(tmpdir(), "zarr-lock-other-"));
    try {
      const a = runner("hold", root, ID);
      expect((await a.first).ok).toBe(true);
      const b = runner("hold", root, "nm000002");
      const c = runner("hold", other, ID);
      expect((await b.first).ok).toBe(true);
      expect((await c.first).ok).toBe(true);
      for (const r of [a, b, c]) r.stop();
      expect(await Promise.all([a.exited, b.exited, c.exited])).toEqual([0, 0, 0]);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  test("after the holder is SIGKILLed the next run recovers the lock", async () => {
    const holder = runner("hold", root, ID);
    await holder.first;
    process.kill(holder.pid, "SIGKILL");
    await holder.exited;
    expect(inspectLock(root, ID)).toMatchObject({ exists: true });
    const lock = await acquire();
    expect(lock.owner.pid).toBe(process.pid);
    expect(inspectLock(root, ID)).toMatchObject({ exists: true, owner: { pid: process.pid } });
    lock.release();
    expect(inspectLock(root, ID)).toEqual({ exists: false });
  });

  test("this process taking it twice is refused: it is alive with the recorded start time", async () => {
    const lock = await acquire();
    await expect(acquire()).rejects.toMatchObject({ name: "ZarrLockError", kind: "held" });
    lock.release();
  });

  test("two runs racing to recover the same dead lock: exactly one proceeds", async () => {
    for (let round = 0; round < 3; round++) {
      const dead = Bun.spawn(["sleep", "0"]);
      await dead.exited;
      plantLock({ pid: dead.pid });
      const racers = Array.from({ length: 4 }, () => runner("try", root, ID, 800));
      const answers = await Promise.all(racers.map((r) => r.first));
      expect(answers.filter((a) => a.ok)).toHaveLength(1);
      for (const a of answers.filter((a) => !a.ok)) expect(a.kind).toBe("held");
      await Promise.all(racers.map((r) => r.exited));
      expect(inspectLock(root, ID)).toEqual({ exists: false });
    }
  });

  test("release does not delete a lock another run has taken since", async () => {
    const lock = await acquire();
    breakLock(root, ID);
    const next = await acquireDownloadLock({
      root,
      datasetId: ID,
      command: "next",
      owner: { pid: 1, start_time: "x" },
    }).catch((e) => e);
    expect(next).not.toBeInstanceOf(Error);
    lock.release();
    expect(inspectLock(root, ID)).toMatchObject({ exists: true, owner: { command: "next" } });
  });
});

describe("recovery only when the owner is provably dead on this machine", () => {
  test("a live pid with a different start time (pid reused) is recovered", async () => {
    const p = live();
    plantLock({ pid: p.pid, start_time: "linux-ticks:1" });
    const lock = await acquire();
    expect(lock.owner.pid).toBe(process.pid);
    lock.release();
  });

  test("a live pid with the matching start time is not recovered", async () => {
    const p = live();
    const start = processStartTime(p.pid);
    expect(start).not.toBeNull();
    plantLock({ pid: p.pid, start_time: start });
    await expect(acquire()).rejects.toMatchObject({ kind: "held" });
    expect(inspectLock(root, ID)).toMatchObject({ exists: true, owner: { pid: p.pid } });
  });

  test.skipIf(readBootId() === null)(
    "a same-machine lock from another boot is recovered",
    async () => {
      const p = live();
      plantLock({ pid: p.pid, start_time: processStartTime(p.pid), boot_id: "not-this-boot" });
      const lock = await acquire();
      expect(lock.owner.pid).toBe(process.pid);
      lock.release();
    },
  );

  describe.skipIf(process.platform !== "linux")("PID namespaces (Linux)", () => {
    test("the lock records this process's PID namespace", async () => {
      const lock = await acquire();
      const owner = JSON.parse(readFileSync(join(lock.path, "owner.json"), "utf8"));
      expect(owner.pid_namespace).toMatch(/^pid:\[\d+\]$/);
      lock.release();
    });

    for (const [name, namespace] of [
      ["another namespace", "pid:[1]"],
      ["none recorded (null)", null],
      ["none recorded (a lock written without the field)", undefined],
    ] as const) {
      test(`a dead owner in ${name} is NOT recovered by ESRCH: ambiguous, manual recovery`, async () => {
        const dead = Bun.spawn(["true"]);
        await dead.exited;
        plantLock({ pid: dead.pid, pid_namespace: namespace as string | null });
        await expect(acquire()).rejects.toMatchObject({ kind: "ambiguous" });
        expect(inspectLock(root, ID)).toMatchObject({ exists: true, owner: { pid: dead.pid } });
      });
    }

    test("a live pid with another start time in another namespace is not recovered either", async () => {
      const p = live();
      plantLock({ pid: p.pid, start_time: "linux-ticks:1", pid_namespace: "pid:[1]" });
      await expect(acquire()).rejects.toMatchObject({ kind: "ambiguous" });
    });

    test("the same namespace still recovers a dead owner", async () => {
      const dead = Bun.spawn(["true"]);
      await dead.exited;
      plantLock({ pid: dead.pid });
      const lock = await acquire();
      expect(lock.owner.pid).toBe(process.pid);
      lock.release();
    });

    test.skipIf(readBootId() === null)(
      "a reboot needs no namespace: another boot is recovered whatever the recorded namespace",
      async () => {
        const p = live();
        plantLock({
          pid: p.pid,
          start_time: processStartTime(p.pid),
          boot_id: "not-this-boot",
          pid_namespace: "pid:[1]",
        });
        const lock = await acquire();
        expect(lock.owner.pid).toBe(process.pid);
        lock.release();
      },
    );
  });

  const ambiguous: Array<[string, () => void]> = [
    ["another host name", () => plantLock({ host: "some-other-host" })],
    ["another machine id on this host name", () => plantLock({ machine_id: "some-other-machine" })],
    ["no machine id recorded", () => plantLock({ machine_id: null })],
    [
      "a running pid whose start time was not recorded",
      () => plantLock({ pid: live().pid, start_time: null }),
    ],
    ["a malformed owner.json", () => plantLock("{not json")],
    ["an owner.json of the wrong shape", () => plantLock('{"pid": "x"}')],
    ["no owner.json", () => mkdirSync(lockPathFor(root, ID), { recursive: true })],
  ];
  for (const [name, plant] of ambiguous) {
    test(`${name}: refused with the recovery message, and nothing is written`, async () => {
      plant();
      const before = treeBelow(root);
      const err = await acquire().catch((e) => e);
      expect(err).toBeInstanceOf(ZarrLockError);
      expect((err as ZarrLockError).kind).toBe("ambiguous");
      expect((err as Error).message).toContain(`nemar zarr unlock ${ID} --data-root ${root}`);
      expect(treeBelow(root)).toEqual(before);
    });
  }

  test.skipIf(process.getuid?.() === 0)(
    "a pid that cannot be checked (another user's process) is refused",
    async () => {
      plantLock({ pid: 1, start_time: processStartTime(1) });
      const err = await acquire().catch((e) => e);
      expect(err).toMatchObject({ kind: "ambiguous" });
      expect((err as Error).message).toContain("cannot be checked");
    },
  );
});

describe("breaking a lock on purpose", () => {
  test("rename-then-delete: the recorded owner is returned and the lock is gone", async () => {
    plantLock({ host: "far-away", pid: 4242 });
    const result = breakLock(root, ID);
    expect(result.existed).toBe(true);
    expect(result.owner).toMatchObject({ host: "far-away", pid: 4242 });
    expect(existsSync(lockPathFor(root, ID))).toBe(false);
    // No renamed remains beside it.
    expect(readdirSync(join(root, ID, ".nemar"))).toEqual([]);
    const lock = await acquire();
    lock.release();
  });

  test("a recovery that was killed half-way blocks automatic recovery until the lock is broken by hand", async () => {
    const dead = Bun.spawn(["sleep", "0"]);
    await dead.exited;
    plantLock({ pid: dead.pid });
    mkdirSync(`${lockPathFor(root, ID)}.recovery`);
    const err = await acquire().catch((e) => e);
    expect(err).toMatchObject({ kind: "ambiguous" });
    expect((err as Error).message).toContain("did not finish");
    breakLock(root, ID);
    const lock = await acquire();
    lock.release();
  }, 10_000);

  test("with no lock it says so", () => {
    expect(breakLock(root, ID)).toEqual({ existed: false, owner: null });
  });

  test("a malformed lock can be broken", () => {
    plantLock("garbage");
    expect(breakLock(root, ID)).toEqual({ existed: true, owner: null });
  });

  test("the lock holds owner.json with every field the plan names", async () => {
    const lock = await acquire();
    const owner = JSON.parse(readFileSync(join(lock.path, "owner.json"), "utf8"));
    expect(owner).toMatchObject({
      host: hostname(),
      pid: process.pid,
      command: "test",
    });
    expect(Object.keys(owner)).toEqual(
      expect.arrayContaining([
        "host",
        "machine_id",
        "boot_id",
        "pid",
        "start_time",
        "nemar_version",
        "command",
      ]),
    );
    lock.release();
  });
});

describe("shellQuote", () => {
  test("a plain path is left alone; anything else is one single-quoted word", () => {
    expect(shellQuote("/data/nm000104")).toBe("/data/nm000104");
    expect(shellQuote("/my data/nm 1")).toBe("'/my data/nm 1'");
    expect(shellQuote("/a;rm -rf $HOME")).toBe("'/a;rm -rf $HOME'");
    expect(shellQuote("/it's")).toBe("'/it'\\''s'");
    expect(shellQuote("")).toBe("''");
  });

  test("the shell reads the quoted word back as the same text", async () => {
    for (const text of ["/my data/x y", '/it\'s $HOME `x` "q" ;&|', "/plain"]) {
      const p = Bun.spawn(["sh", "-c", `printf %s ${shellQuote(text)}`], { stdout: "pipe" });
      expect(await new Response(p.stdout).text()).toBe(text);
    }
  });
});
