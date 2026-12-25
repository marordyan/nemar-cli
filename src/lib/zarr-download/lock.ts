/**
 * One downloader per dataset per data root (ADR 0196 decision 5).
 *
 * The lock is the directory `<root>/<id>/.nemar/download.lock`, taken with an atomic `mkdir`
 * (`flock` is unreliable on the network filesystems clusters use, and `mkdir` is atomic on
 * local disks and NFS alike) and holding `owner.json`: host name, machine id, boot id, pid,
 * process start time, nemar version and command. It is per dataset, not per version, because
 * `--update` and `--prune` touch several version folders. There is no heartbeat, and a lock is
 * never taken over because of its age.
 *
 * A second run is refused at once. A lock is recovered automatically ONLY when its owner is
 * provably dead on THIS machine (the host name and the machine id both match) because
 *  - the boot id differs (the machine has rebooted since), or
 *  - the pid is not running (`kill(pid, 0)` answers ESRCH), or
 *  - the pid is running with a different start time (the pid was reused).
 * The pid and start time rules also require the holder's PID namespace (Linux, recorded in
 * `owner.json`) to be this process's own, because a pid of another container means nothing
 * here; the boot rule needs no namespace (a reboot ends every namespace).
 * Everything else is ambiguous and needs `nemar zarr unlock`: a lock from another host, a
 * missing or unreadable machine id, a running pid whose start time cannot be read, a pid that
 * cannot be checked (EPERM) and an unreadable or malformed `owner.json`.
 *
 * Breaking a lock renames the directory to a unique name, then deletes it, so if two runs try
 * at once only one rename succeeds. Automatic recovery is also serialised by a second
 * directory, `download.lock.recovery`, taken with `mkdir` for the length of the recovery: the
 * run that holds it reads the owner AGAIN, decides again, and only then breaks the lock, so a
 * run that decided from an old reading can never rename a lock another run took since. A run
 * that finds the recovery directory taken waits a moment for it to go, then looks again (it
 * finds the winner's lock and is refused, or finds none and takes it).
 *
 * Readers take no lock: every object reaches its final path by an atomic rename.
 */

import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { version as nemarVersion } from "../version.js";
import { datasetDirOf } from "../zarr-copy/layout.js";

export const LOCK_DIR_NAME = "download.lock";

const ownerSchema = z
  .object({
    token: z.string().min(1),
    host: z.string(),
    machine_id: z.string().nullable(),
    boot_id: z.string().nullable(),
    /** Linux: the id of the holder's PID namespace (`readlink /proc/self/ns/pid`). A pid means
     *  something only inside its own namespace. Absent from a lock written elsewhere. */
    pid_namespace: z.string().nullable().optional(),
    pid: z.number().int().positive(),
    start_time: z.string().nullable(),
    nemar_version: z.string(),
    command: z.string(),
    started_utc: z.string(),
  })
  .passthrough();
export type LockOwner = z.infer<typeof ownerSchema>;

export type LockErrorKind = "held" | "ambiguous";

export class ZarrLockError extends Error {
  constructor(
    message: string,
    readonly kind: LockErrorKind,
    readonly owner: LockOwner | null,
  ) {
    super(message);
    this.name = "ZarrLockError";
  }
}

export const lockPathFor = (root: string, datasetId: string): string =>
  join(datasetDirOf(root, datasetId), ".nemar", LOCK_DIR_NAME);

// ---------------------------------------------------------------------------
// What this machine and process are
// ---------------------------------------------------------------------------

function run(cmd: string[]): string | null {
  try {
    const out = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "ignore", timeout: 5000 });
    return out.exitCode === 0 ? out.stdout.toString() : null;
  } catch {
    return null;
  }
}

let machineIdCache: { value: string | null } | undefined;

/** A stable id of this machine: `/etc/machine-id` (Linux), `IOPlatformUUID` (macOS) or the
 *  `MachineGuid` registry value (Windows); null where it cannot be read. */
export function readMachineId(platform: NodeJS.Platform = process.platform): string | null {
  if (platform === process.platform && machineIdCache) return machineIdCache.value;
  let value: string | null = null;
  try {
    if (platform === "linux") {
      value = readFileSync("/etc/machine-id", "utf8").trim() || null;
    } else if (platform === "darwin") {
      const out = run(["ioreg", "-rd1", "-c", "IOPlatformExpertDevice"]);
      value = out?.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/)?.[1] ?? null;
    } else if (platform === "win32") {
      const out = run([
        "reg",
        "query",
        "HKLM\\SOFTWARE\\Microsoft\\Cryptography",
        "/v",
        "MachineGuid",
      ]);
      value = out?.match(/MachineGuid\s+REG_SZ\s+(\S+)/)?.[1] ?? null;
    }
  } catch {
    value = null;
  }
  if (platform === process.platform) machineIdCache = { value };
  return value;
}

/** The kernel's id of this boot (Linux only), null elsewhere. */
export function readBootId(): string | null {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
  } catch {
    return null;
  }
}

/** Linux: the id of this process's PID namespace (`pid:[4026531836]`), null when unreadable and
 *  off Linux. */
export function readPidNamespace(): string | null {
  if (process.platform !== "linux") return null;
  try {
    return readlinkSync("/proc/self/ns/pid") || null;
  } catch {
    return null;
  }
}

/** When the process started, as a string that is the same every time it is read for the same
 *  process and differs for another process that has the pid later; null when unreadable. */
export function processStartTime(pid: number): string | null {
  try {
    if (process.platform === "linux") {
      // Field 22 of /proc/<pid>/stat, in clock ticks since boot. The command name (field 2)
      // may hold spaces and parentheses, so count from the last ")".
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const ticks = fields[19];
      return ticks && /^\d+$/.test(ticks) ? `linux-ticks:${ticks}` : null;
    }
    if (process.platform === "win32") {
      const out = run([
        "powershell",
        "-NoProfile",
        "-Command",
        `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString('o')`,
      ]);
      return out?.trim() || null;
    }
    const out = run(["ps", "-o", "lstart=", "-p", String(pid)]);
    return out?.trim().replace(/\s+/g, " ") || null;
  } catch {
    return null;
  }
}

export type PidState = "running" | "dead" | "unknown";

/** `kill(pid, 0)`: ESRCH is dead, no error is running, and EPERM (another user's process) cannot
 *  be told. */
export function pidState(pid: number): PidState {
  try {
    process.kill(pid, 0);
    return "running";
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ESRCH") return "dead";
    return "unknown";
  }
}

export interface LockContext {
  host: string;
  machineId: string | null;
  bootId: string | null;
  /** On Linux the pid namespace is part of the rule; elsewhere it is not consulted. */
  linux: boolean;
  pidNamespace: string | null;
}

export function currentContext(): LockContext {
  return {
    host: hostname(),
    machineId: readMachineId(),
    bootId: readBootId(),
    linux: process.platform === "linux",
    pidNamespace: readPidNamespace(),
  };
}

export function currentOwner(command: string, overrides: Partial<LockOwner> = {}): LockOwner {
  return {
    token: randomUUID(),
    host: hostname(),
    machine_id: readMachineId(),
    boot_id: readBootId(),
    pid_namespace: readPidNamespace(),
    pid: process.pid,
    start_time: processStartTime(process.pid),
    nemar_version: nemarVersion,
    command,
    started_utc: new Date().toISOString(),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// The recovery rule
// ---------------------------------------------------------------------------

export type RecoveryDecision =
  | { action: "recover"; reason: string }
  | { action: "refuse"; kind: LockErrorKind; reason: string };

/** Whether the lock of `owner` may be broken automatically, by the rule in the module doc. */
export function decideRecovery(
  owner: LockOwner | null,
  here: LockContext,
  probe: {
    pidState: (pid: number) => PidState;
    startTime: (pid: number) => string | null;
  } = { pidState, startTime: processStartTime },
): RecoveryDecision {
  const ambiguous = (reason: string): RecoveryDecision => ({
    action: "refuse",
    kind: "ambiguous",
    reason,
  });
  if (owner === null) return ambiguous("its owner.json is missing, unreadable or malformed");
  if (owner.host !== here.host) return ambiguous(`it was taken on another host (${owner.host})`);
  if (owner.machine_id === null || here.machineId === null) {
    return ambiguous("the machine id of the holder or of this machine cannot be read");
  }
  if (owner.machine_id !== here.machineId) {
    return ambiguous("it was taken on another machine with the same host name");
  }
  if (owner.boot_id !== null && here.bootId !== null && owner.boot_id !== here.bootId) {
    return { action: "recover", reason: "the machine has rebooted since it was taken" };
  }
  // A pid means something only inside its own PID namespace (containers on one machine share
  // the machine id and boot id): another one, or one that cannot be told, is ambiguous.
  if (here.linux) {
    if (here.pidNamespace === null || !owner.pid_namespace) {
      return ambiguous("the PID namespace of the holder or of this process cannot be read");
    }
    if (owner.pid_namespace !== here.pidNamespace) {
      return ambiguous(
        "it was taken in another PID namespace (a container?), so its pid is not ours",
      );
    }
  }
  const state = probe.pidState(owner.pid);
  if (state === "dead") {
    return { action: "recover", reason: `process ${owner.pid} is not running` };
  }
  if (state === "unknown") {
    return ambiguous(`process ${owner.pid} cannot be checked (it may belong to another user)`);
  }
  const start = probe.startTime(owner.pid);
  if (start === null || owner.start_time === null) {
    return ambiguous(`process ${owner.pid} is running and its start time cannot be compared`);
  }
  if (start !== owner.start_time) {
    return {
      action: "recover",
      reason: `process ${owner.pid} is running, but it started at another time (the pid was reused)`,
    };
  }
  return {
    action: "refuse",
    kind: "held",
    reason: `process ${owner.pid} is running`,
  };
}

// ---------------------------------------------------------------------------
// Taking, breaking and releasing
// ---------------------------------------------------------------------------

/** What is at the lock path: nothing, or the owner (null when it cannot be read). */
export function inspectLock(
  root: string,
  datasetId: string,
): { exists: false } | { exists: true; owner: LockOwner | null } {
  const lock = lockPathFor(root, datasetId);
  if (!existsSync(lock)) return { exists: false };
  return { exists: true, owner: readOwner(lock) };
}

function readOwner(lock: string): LockOwner | null {
  try {
    const parsed = ownerSchema.safeParse(
      JSON.parse(readFileSync(join(lock, "owner.json"), "utf8")),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** `readOwner`, trying again briefly: a holder writes `owner.json` just after the `mkdir`. */
async function readOwnerPatiently(lock: string): Promise<LockOwner | null> {
  for (let i = 0; i < 6; i++) {
    const owner = readOwner(lock);
    if (owner !== null) return owner;
    await Bun.sleep(40);
  }
  return readOwner(lock);
}

const codeOf = (err: unknown): string | undefined => (err as { code?: string } | null)?.code;

/** Break the lock at `lockPath`: rename it to a unique name, then delete it. Returns false
 *  when there was no lock to break (another run broke it first). */
function breakAt(lockPath: string): boolean {
  const broken = `${lockPath}.broken-${randomUUID()}`;
  try {
    renameSync(lockPath, broken);
  } catch (err) {
    if (codeOf(err) === "ENOENT") return false;
    throw err;
  }
  rmSync(broken, { recursive: true, force: true });
  return true;
}

/** Break the lock of a dataset on purpose (`nemar zarr unlock`, after the user confirmed).
 *  Returns the owner that was recorded, or null for no lock or one that cannot be read. */
export function breakLock(
  root: string,
  datasetId: string,
): { existed: boolean; owner: LockOwner | null } {
  const lock = lockPathFor(root, datasetId);
  const owner = existsSync(lock) ? readOwner(lock) : null;
  const existed = breakAt(lock);
  // A recovery that was killed half-way leaves its directory behind; breaking by hand clears it.
  rmSync(`${lock}.recovery`, { recursive: true, force: true });
  return { existed, owner };
}

export interface DownloadLock {
  readonly path: string;
  readonly owner: LockOwner;
  /** Remove the lock if it is still this run's. Safe to call twice. */
  release(): void;
}

export interface AcquireOptions {
  root: string;
  datasetId: string;
  /** What this run is, for the message another run shows. */
  command: string;
  /** Set for an `-o` download: the dataset folder, which the messages name instead of the root
   *  and whose recovery command is `nemar zarr unlock -o <folder>`. */
  folder?: string;
  /** Replaces fields of the owner this run records (a test's way to be another host). */
  owner?: Partial<LockOwner>;
}

/** `text` as one shell word: unchanged when it is plain, otherwise in single quotes with each
 *  `'` written as `'\\''`. */
export function shellQuote(text: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(text)) return text;
  return `'${text.replaceAll("'", "'\\''")}'`;
}

function refusal(
  decision: Extract<RecoveryDecision, { action: "refuse" }>,
  owner: LockOwner | null,
  options: AcquireOptions,
): ZarrLockError {
  const who = owner
    ? `host ${owner.host}, pid ${owner.pid}, started ${owner.started_utc}, running \`${owner.command}\``
    : "an owner that cannot be read";
  const how =
    decision.kind === "held"
      ? "Wait for it to finish."
      : `If that run is no longer alive, release the lock with: ${
          options.folder
            ? `nemar zarr unlock -o ${shellQuote(options.folder)}`
            : `nemar zarr unlock ${options.datasetId} --data-root ${shellQuote(options.root)}`
        }`;
  return new ZarrLockError(
    `${options.folder ? `Another download holds the lock of the -o folder ${options.folder}` : `Another download of ${options.datasetId} holds the lock in ${options.root}`}: ${who} (${decision.reason}). ${how}`,
    decision.kind,
    owner,
  );
}

/** How long a run waits for another run's recovery of the same lock to finish. */
const RECOVERY_WAIT_MS = 3000;

/** Recover the lock at `lock` if its owner is provably dead, serialised with other recoveries. */
async function recoverLock(lock: string, options: AcquireOptions): Promise<void> {
  const mutex = `${lock}.recovery`;
  try {
    mkdirSync(mutex);
  } catch (err) {
    if (codeOf(err) !== "EEXIST") throw err;
    for (let waited = 0; waited < RECOVERY_WAIT_MS; waited += 50) {
      if (!existsSync(mutex)) return;
      await Bun.sleep(50);
    }
    throw refusal(
      { action: "refuse", kind: "ambiguous", reason: "a recovery of this lock did not finish" },
      readOwner(lock),
      options,
    );
  }
  try {
    // Read again now that no other recovery can run: the lock may have changed hands.
    if (!existsSync(lock)) return;
    const owner = await readOwnerPatiently(lock);
    const decision = decideRecovery(owner, currentContext());
    if (decision.action === "refuse") throw refusal(decision, owner, options);
    breakAt(lock);
  } finally {
    rmSync(mutex, { recursive: true, force: true });
  }
}

/**
 * Take the dataset's download lock, or throw {@link ZarrLockError}: at once, never waiting for
 * the holder. A lock whose owner is provably dead on this machine is recovered and taken.
 */
export async function acquireDownloadLock(options: AcquireOptions): Promise<DownloadLock> {
  const lock = lockPathFor(options.root, options.datasetId);
  mkdirSync(join(datasetDirOf(options.root, options.datasetId), ".nemar"), { recursive: true });
  const mine = currentOwner(options.command, options.owner);
  for (let round = 0; round < 8; round++) {
    try {
      mkdirSync(lock);
    } catch (err) {
      if (codeOf(err) !== "EEXIST") throw err;
      await recoverLock(lock, options);
      continue;
    }
    const staged = join(lock, "owner.json.tmp");
    writeFileSync(staged, `${JSON.stringify(mine)}\n`);
    renameSync(staged, join(lock, "owner.json"));
    let released = false;
    return {
      path: lock,
      owner: mine,
      release() {
        if (released) return;
        released = true;
        if (readOwner(lock)?.token === mine.token) breakAt(lock);
      },
    };
  }
  throw new ZarrLockError(
    `Could not take the download lock for ${
      options.folder ? `the -o folder ${options.folder}` : `${options.datasetId} in ${options.root}`
    }: it kept changing hands. Try again.`,
    "held",
    null,
  );
}
