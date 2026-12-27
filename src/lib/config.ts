/**
 * Configuration management for NEMAR CLI
 *
 * Supports multiple accounts with switching, similar to `gh auth switch`.
 * Credentials are stored per-account and the active account is tracked.
 *
 * Storage layout:
 * - All platforms: ~/.config/nemar/config.json
 *
 * Config structure:
 * {
 *   "activeAccount": "username",
 *   "accounts": {
 *     "username": { apiKey, apiUrl, username, email, githubUsername, ... }
 *   }
 * }
 */

import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import Conf from "conf";
import { z } from "zod";
import type { GapFieldsStayOptional } from "../../shared/contract/profile-gaps.js";
import { accountKindSchema } from "../../shared/contract/user.js";
import { dlog } from "./debug-log.js";
import { publicUrlOr } from "./public-url.js";

export const DEFAULT_API_URL = "https://api.nemar.org";

/**
 * The config file's permission bits (epic #1272 phase 3): the config holds
 * a live API key, so it is owner-read-write only, never group/world
 * readable. Used both for WRITES conf itself makes (`configFileMode` in
 * `getStore()`) and for migrating a file an older build already wrote under
 * conf's default file mode (`secureConfigFile`).
 */
const CONFIG_FILE_MODE = 0o600;

/**
 * Hosts that pointed at NEMAR backends before the SCCN cutover and are now
 * either retired or stuck in MAINTENANCE_MODE. migrateApiUrl() rewrites any
 * stored apiUrl matching one of these (after trailing-slash and host-case
 * normalization, see normalizeApiUrl) to DEFAULT_API_URL.
 *
 * Live hosts (api.nemar.org, *.sccn-org.workers.dev) are deliberately absent
 * so dev builds and self-hosted URLs are untouched.
 */
const LEGACY_API_URLS: ReadonlySet<string> = new Set([
  // Pre-Phase-9 default; redirected to api.nemar.org but slated for sunset
  "https://api.osc.earth/nemar",
  // Legacy personal-account workers (dead / read-only after Phase 10)
  "https://nemar-api.neuromechanist.workers.dev",
  "https://nemar-api-dev.shirazi-10f.workers.dev",
]);

/**
 * Strip trailing slashes and lowercase scheme+host so equivalent URL spellings
 * compare equal. Path is intentionally left untouched: legacy entries above
 * use lowercase paths and we don't want a hand-edited "/Nemar" to collide
 * with a hypothetical future legacy that differs only in path case.
 *
 * On parse failure (malformed stored URL), logs once and returns the trimmed
 * raw input so the LEGACY_API_URLS lookup falls through to a no-op rather
 * than crashing CLI startup.
 */
function normalizeApiUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  try {
    const parsed = new URL(trimmed);
    parsed.protocol = parsed.protocol.toLowerCase();
    parsed.host = parsed.host.toLowerCase();
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    console.error("[nemar] the saved API URL could not be parsed; leaving as-is");
    return trimmed;
  }
}

/**
 * Resolve the config directory on each call. Read from NEMAR_CONFIG_DIR
 * lazily (not captured at module load) so test files that set the env var
 * in beforeAll always win, regardless of which test file imported this
 * module first. See issue #489 for the test-ordering hazard the eager
 * capture used to cause.
 *
 * Standardized default: ~/.config/nemar/ on all platforms.
 */
export function getConfigDir(): string {
  return process.env.NEMAR_CONFIG_DIR || join(homedir(), ".config", "nemar");
}

/**
 * One cached `profile_gaps` entry, as it comes back off disk.
 *
 * Separate from the wire's `profileGapSchema` (shared/contract/user.ts) because
 * it validates a different source -- a JSON file this or an older build wrote,
 * not an HTTP response -- but it must stay loose in exactly the same way, so
 * both are pinned to the one declaration of that shape below.
 */
const cachedProfileGapSchema = z
  .object({
    field: z.string(),
    blocks: z.array(z.string()).optional(),
    set_on: z.array(z.string()).optional(),
  })
  .passthrough();

/** A cache entry must stay something the gap renderer can take: neither
 *  `blocks` nor `set_on` may become required, or a cache file missing either
 *  key (an older build's, or one that never wrote it) would stop parsing
 *  instead of falling back to the matrix. Fails to compile, not throw at a
 *  user's terminal -- the runtime half of the same rule is
 *  test/contract-schemas.test.ts "a profile_gaps entry may carry only its
 *  field name". */
export const _cachedProfileGapIsRenderable: GapFieldsStayOptional<
  z.infer<typeof cachedProfileGapSchema>
> = true;

// Per-account configuration schema. Key-tagging fields (keyId/keyName/
// keyCreatedAt/keySource) are declared separately, below, as a hand-written
// discriminated union rather than zod fields here: zod 3's
// discriminatedUnion requires a ZodLiteral on every branch, and a
// password-era account's discriminant VALUE is "absent entirely", which
// ZodLiteral cannot express. Nothing calls `.parse()`/`.safeParse()` on this
// schema at runtime (searched -- it exists only for `z.infer`), so the split
// costs nothing there; TypeScript enforces the invariant on `Config`
// instead, below.
const accountSchema = z.object({
  apiKey: z.string().optional(),
  apiUrl: z.string().url().default(DEFAULT_API_URL),
  username: z.string().optional(),
  email: z.string().email().optional(),
  githubUsername: z.string().optional(),
  sandboxCompleted: z.boolean().optional(),
  sandboxDatasetId: z.string().optional(),
  dismissedNoticeIds: z.array(z.number()).optional(),
  /**
   * Upload access as of the last `auth status --refresh` (ADR 0040). Cached
   * rather than fetched on every `auth status` so the command stays usable
   * offline; absent means "never refreshed", which the status output reports
   * as unknown rather than guessing "not granted".
   */
  serviceAccess: z.boolean().optional(),
  /**
   * What the account was still missing as of the last `auth status --refresh`
   * (#1268, ADR 0045) — the backend's `profile_gaps`, cached beside
   * `serviceAccess` and for the same reason: `auth status` stays usable
   * offline, and absent means "never refreshed", which the Profile block
   * reports as not-checked rather than as "nothing missing".
   *
   * Stored as the WIRE entries rather than as rendered sentences, so a CLI
   * upgrade re-renders an old cache through its new copy table instead of
   * replaying yesterday's wording. `blocks`/`set_on` are loose string arrays
   * for the same reason they are on the wire: a vocabulary this build has not
   * heard of must round-trip rather than fail to parse.
   */
  profileGaps: z.array(cachedProfileGapSchema).optional(),
  /**
   * Whether a VERIFIED ORCID iD is linked, as of the last refresh (#1268).
   *
   * Cached for one reason: it decides where a missing NAME is set. With an iD
   * linked the record owns the name and `PATCH /auth/profile` refuses the edit,
   * so telling that person to run `nemar auth profile set-name` is advice that
   * cannot work. A refused upload-access request names the field and not the
   * account state, so the renderer has nowhere else to learn it. Absent
   * defaults to false, which is the pre-#1268 wording.
   */
  orcidVerified: z.boolean().optional(),
  /**
   * Cached from `/auth/login` and `auth status --refresh` (#1256). Not
   * authoritative -- always re-check with the backend for anything
   * access-control-sensitive -- but lets the `--debug` diagnostic bundle
   * report a role without an extra network call.
   */
  role: z.string().optional(),
  /**
   * Cached from `/auth/login` and `auth status --refresh` (epic #1272 phase
   * 4, #1284; ADR 0048), the same way `role` is -- written on every refresh
   * but, UNLIKE `role`, never read back from here: `nemar auth status`'s
   * `Kind:` line is driven by the freshly-fetched value inside its own
   * `--refresh` branch (`userKind` in src/commands/auth.ts), not by this
   * cached field, so a plain `nemar auth status` prints no `Kind:` line
   * regardless of what is cached here (#1284 review; T7).
   */
  accountKind: accountKindSchema.optional(),
  /**
   * The address `nemar auth profile set-email` last sent a code to (#1266).
   * Remembered so `verify-email <code>` needs only the code, the way the
   * website's Settings form remembers it across the two steps. Cleared on a
   * successful verification; harmless if stale, since the code is bound to
   * both the address and the account and simply will not verify.
   */
  pendingEmailChange: z.string().email().optional(),
});
type AccountBaseFields = z.infer<typeof accountSchema>;

/**
 * How this account's CURRENT key was obtained (epic #1272 phase 3; ADR
 * 0047), tagged as a discriminated union so the fields a `"device"` key
 * needs are a COMPILE-TIME requirement rather than a convention each reader
 * has to remember on its own:
 *
 * - `"device"` -- minted by the device flow's browser confirm. Always
 *   carries the row id, its `name` at mint time (itself nullable -- a key
 *   minted with no name), and when it was minted. `nemar auth status`'s
 *   `Key:` line (`describeStoredKey`) and the same-machine-replace check in
 *   `writeSignedInAccount` both read all three together.
 * - `"paste"` -- pasted with `--key` / `NEMAR_API_KEY` and validated by
 *   `POST /auth/login` rather than minted here, so there is no row this
 *   machine named: carries none of the three.
 * - absent entirely -- a password-era account predating both paths.
 *
 * `logoutAction`'s revoke-on-logout default reads `keySource` alone to tell
 * the three apart (only a `"device"` key is revoked automatically, since a
 * pasted or password-era key may be shared with other machines).
 */
export type KeyFields =
  | { keySource?: undefined; keyId?: undefined; keyName?: undefined; keyCreatedAt?: undefined }
  | { keySource: "paste"; keyId?: undefined; keyName?: undefined; keyCreatedAt?: undefined }
  | { keySource: "device"; keyId: number; keyName: string | null; keyCreatedAt: string };

export type Config = AccountBaseFields & KeyFields;

/**
 * Summary of a stored account for listing.
 *
 * `key` is the accounts-map key this entry actually lives under (epic
 * #1272 phase 3) -- the same string {@link accountKeyFor} would produce
 * (a username, or an email when there is no username yet). `username` is
 * now honestly optional: an entry keyed by email has none, and reporting
 * the map key AS a username (the pre-phase-3 behavior) mislabeled an email
 * address as one. Every consumer that looks an account up or switches to
 * it must use `key`, not `username` -- that is the field `switchAccount`
 * and `renameActiveAccount` actually index by.
 */
export interface AccountInfo {
  key: string;
  username?: string;
  email?: string;
  githubUsername?: string;
  active: boolean;
  /** How this account's CURRENT key was obtained (epic #1272 phase 3, ADR
   *  0047) -- `logoutAction --all` reads this per account to decide whether
   *  each one's key is safe to revoke automatically. */
  keySource?: "device" | "paste";
}

// Full store schema. Legacy flat fields are kept so migrateConfig() can read
// pre-multi-account configs and convert them to the accounts structure.
interface StoreSchema {
  activeAccount?: string;
  accounts?: Record<string, Config>;
  /** Machine-wide root for downloaded Zarr copies (ADR 0198). Top level on purpose: switching
   *  accounts never changes where the data lives. */
  zarrDataRoot?: string;
  // Legacy flat fields (read by migrateConfig, not used at runtime)
  apiKey?: string;
  apiUrl?: string;
  username?: string;
  email?: string;
  githubUsername?: string;
  sandboxCompleted?: boolean;
  sandboxDatasetId?: string;
}

/**
 * Migrate config from the old OS-native path to the new standardized path.
 * Old paths (set by `conf` with projectName "nemar"):
 *   macOS:  ~/Library/Preferences/nemar-nodejs/config.json
 *   Linux:  ~/.config/nemar-nodejs/config.json
 *
 * Only runs once: if old config exists and new config does not.
 */
function migrateConfigPath(targetDir: string): void {
  const newConfigFile = join(targetDir, "config.json");
  for (const oldPath of oldLocationConfigFiles(targetDir)) {
    // A file the store cannot use is not copied: it would only become a broken file at the new
    // path. It is reported under its own path, and both locations stay as they are.
    assertOldLocationFileUsable(oldPath);
    try {
      mkdirSync(targetDir, { recursive: true });
      copyFileSync(oldPath, newConfigFile);
      console.error(
        `[nemar] Config migrated from ${oldPath} to ${newConfigFile}\n[nemar] You can safely remove the old file.`,
      );
      return;
    } catch (err) {
      console.error(
        `[nemar] Failed to migrate config from ${oldPath}:`,
        err,
        `\n[nemar] You can manually copy ${oldPath} to ${newConfigFile}`,
      );
    }
  }
}

/**
 * The old-location config files {@link migrateConfigPath} would copy from, in its order: none
 * under a custom config dir (tests) or once the new file exists.
 */
function oldLocationConfigFiles(targetDir: string): string[] {
  if (process.env.NEMAR_CONFIG_DIR) return [];
  if (existsSync(join(targetDir, "config.json"))) return [];

  const oldPaths: string[] = [];
  if (process.platform === "darwin") {
    oldPaths.push(join(homedir(), "Library", "Preferences", "nemar-nodejs", "config.json"));
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
    oldPaths.push(join(appData, "nemar-nodejs", "config.json"));
  }
  // Linux default (also check on macOS in case XDG was used)
  oldPaths.push(join(homedir(), ".config", "nemar-nodejs", "config.json"));
  return oldPaths.filter((oldPath) => existsSync(oldPath));
}

/**
 * Throw {@link ConfigCorruptError}, naming `oldPath`, when that file cannot be used, by the
 * store's full rule ({@link openStore}): a file that is valid JSON and still unusable (`[]`, a
 * field of the wrong type) would otherwise be copied, be refused at the new path, and be copied
 * again once the user moved the new file aside as told. Every old location is named
 * config.json, so opening its directory opens that file; `oldPath` exists (the caller's list
 * holds existing files only), and opening an existing file writes nothing.
 */
function assertOldLocationFileUsable(oldPath: string): void {
  openStore(dirname(oldPath));
}

/** Why a config file cannot be used; each has its own first sentence in {@link ConfigCorruptError}. */
export type ConfigCorruptReason = "not-json" | "not-object" | "schema" | "unreadable";

/**
 * The account config file exists and cannot be used: it is not valid JSON (a truncated write, a
 * hand edit), it holds JSON that is not an object, a field in it has the wrong type, or the file
 * cannot be read at all (its permissions, a directory at its path). The message names the file,
 * the reason and the recovery; the file itself is never touched, because it may hold the only
 * copy of the user's account entries (#2143).
 *
 * This is a user-state problem with its own instructions, not a defect to file, so the
 * top-level handler (src/index.ts) marks the exit as reported when it escapes. The library
 * does not: callers that swallow the error (the --debug environment report) must not hide
 * the bug-report hint of an unrelated failure.
 */
export class ConfigCorruptError extends Error {
  readonly path: string;
  readonly reason: ConfigCorruptReason;

  /** `detail` is the store's own account of a wrong field, or the system's error code. */
  constructor(path: string, cause: unknown, reason: ConfigCorruptReason = "not-json", detail = "") {
    const note = detail ? ` (${detail})` : "";
    const first = {
      "not-json": `The NEMAR config file is not valid JSON: ${path}`,
      "not-object": `The NEMAR config file does not hold a JSON object: ${path}`,
      schema: `The NEMAR config file holds a field of the wrong type${note}: ${path}`,
      unreadable: `The NEMAR config file cannot be read${note}: ${path}`,
    }[reason];
    const moveAside = `Move it aside (for example mv "${path}" "${path}.bak") and run "nemar auth login" again`;
    const second =
      reason === "unreadable"
        ? `It was left as it is. Make it a file your user can read, or ${moveAside.replace("Move", "move")}.`
        : `The file was left as it is. ${moveAside}; the moved file keeps your old account entries.`;
    super([first, second].join("\n"), { cause });
    this.name = "ConfigCorruptError";
    this.path = path;
    this.reason = reason;
  }
}

/**
 * Throw {@link ConfigCorruptError} when the config file the store would open cannot be used;
 * return otherwise, a missing file and a missing directory included.
 *
 * The CLI calls it once, before any command's action (the root `preAction` hook in src/index.ts),
 * so a command that catches broadly cannot relabel a broken file as a network failure (#2607).
 *
 * What it catches, all through {@link openStore}, which is also how {@link getStore} opens the
 * file, so the two cannot disagree:
 * - text that is not JSON (empty, whitespace, a byte-order mark, a cut-off or over-long file);
 * - JSON that is not an object (`[]`, `null`, a string, a number);
 * - a field whose type the store's schema refuses;
 * - a file that exists and cannot be read (no permission, a directory at the path).
 * And, where the store would first copy a file from the old location: the same four cases in
 * that old-location file, named under its own path, which {@link migrateConfigPath} refuses to copy.
 *
 * What it leaves to the store: nothing about the file's content. What it does not do is what the
 * store does AFTER opening: it creates no directory (it returns before opening when the file is
 * absent), changes no file mode, copies nothing from the old location and runs no migration.
 */
export function assertConfigFileUsable(): void {
  const dir = getConfigDir();
  if (!existsSync(join(dir, "config.json"))) {
    const oldPath = oldLocationConfigFiles(dir)[0];
    if (oldPath) assertOldLocationFileUsable(oldPath);
    return;
  }
  openStore(dir);
}

/**
 * Conf instance cache, keyed by the config dir that produced it. When the
 * env var changes between calls (test isolation flips NEMAR_CONFIG_DIR), we
 * detect the mismatch and rebuild against the new dir, then re-run schema
 * migrations once for that dir.
 */
let cachedStore: Conf<StoreSchema> | null = null;
let cachedStoreDir: string | null = null;
const migrationsRunForDirs = new Set<string>();

/**
 * Open the config file in `dir` as a store, or throw {@link ConfigCorruptError} when the file is
 * there and cannot be used. This is the ONE place a broken file is told from any other failure;
 * {@link getStore} and {@link assertConfigFileUsable} both go through it. Opening writes nothing
 * when the file exists; when it does not, conf creates the directory.
 */
function openStore(dir: string): Conf<StoreSchema> {
  const path = join(dir, "config.json");
  try {
    return new Conf<StoreSchema>({
      projectName: "nemar",
      // The config holds a live API key (epic #1272 phase 3): conf 13 honors
      // this regardless of umask, writing through `atomically` (secureConfigFile
      // below migrates a file an OLDER build already wrote with conf's 0o666
      // default).
      configFileMode: CONFIG_FILE_MODE,
      schema: {
        activeAccount: { type: "string" },
        accounts: { type: "object" },
        zarrDataRoot: { type: "string" },
        apiKey: { type: "string" },
        // Top-level apiUrl is a legacy flat field consumed only by migrateConfig()
        // when converting pre-multi-account configs. No schema default: with one,
        // every Conf construction (i.e. every CLI start) merges the default into
        // the on-disk store when the key is absent, fighting migrateApiUrl()'s
        // cleanup. Without the default, once cleanup runs the field stays gone.
        apiUrl: { type: "string" },
        username: { type: "string" },
        email: { type: "string" },
        githubUsername: { type: "string" },
        sandboxCompleted: { type: "boolean" },
        sandboxDatasetId: { type: "string" },
      },
      cwd: dir,
    });
  } catch (err) {
    if (err instanceof SyntaxError) throw new ConfigCorruptError(path, err);
    if (err instanceof Error && err.message.startsWith(SCHEMA_VIOLATION)) {
      // conf lists each refused field as "`name` must be string"; the whole value has no name.
      const detail = err.message.slice(SCHEMA_VIOLATION.length);
      if (detail.startsWith("`` ")) throw new ConfigCorruptError(path, err, "not-object");
      throw new ConfigCorruptError(path, err, "schema", detail.replaceAll("`", ""));
    }
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "EACCES" || code === "EPERM" || code === "EISDIR") {
      throw new ConfigCorruptError(path, err, "unreadable", code);
    }
    throw err;
  }
}

/** How conf 13 starts the message of a file that fails the schema (its `_validate`). */
const SCHEMA_VIOLATION = "Config schema violation: ";

function getStore(): Conf<StoreSchema> {
  const dir = getConfigDir();
  if (cachedStore && cachedStoreDir === dir) return cachedStore;

  migrateConfigPath(dir);

  cachedStore = openStore(dir);
  cachedStoreDir = dir;

  // Run structural migrations once per dir. Re-entrancy is gated by the
  // cache-hit short-circuit at the top of this function (cachedStore is set
  // a few lines above): the recursive getStore() call inside
  // migrateConfig()/migrateApiUrl() hits that early return before this
  // block can re-fire. migrationsRunForDirs additionally guards against
  // the dir-flip-and-revisit case (e.g. tests that toggle NEMAR_CONFIG_DIR
  // between two known paths) — migrations stay idempotent and don't
  // re-execute when a previously-seen dir comes back into view.
  if (!migrationsRunForDirs.has(dir)) {
    migrationsRunForDirs.add(dir);
    secureConfigFile(cachedStore.path);
    migrateConfig();
    migrateApiUrl();
  }

  return cachedStore;
}

/**
 * chmod an on-disk config.json to CONFIG_FILE_MODE if its mode differs, on
 * non-Windows platforms only (epic #1272 phase 3): `configFileMode` above
 * only governs WRITES conf itself makes, so a password-era file an older
 * build wrote under conf's default file mode (0o666, unrelated to the conf
 * version) stays world-readable until something rewrites it -- this
 * migrates it in place on first use instead of waiting for the next
 * `setConfig` call, which might be a long way off for a dormant account.
 * The key inside keeps working either way; only the file's permission bits
 * change. Best-effort: a chmod failure (read-only mount, permissions) is
 * logged and never blocks CLI startup.
 */
function secureConfigFile(path: string): void {
  if (process.platform === "win32") return;
  if (!existsSync(path)) return;
  try {
    const mode = statSync(path).mode & 0o777;
    if (mode !== CONFIG_FILE_MODE) chmodSync(path, CONFIG_FILE_MODE);
  } catch (err) {
    console.error(`[nemar] could not secure config file permissions for ${path}:`, err);
  }
}

/**
 * Drop the in-memory store cache. Tests that rely on bun's `--rerun-each` or
 * that need a guaranteed-fresh Conf instance for a previously-seen dir can
 * call this to force the next getStore() to rebuild and re-run migrations.
 * Not exported for production use.
 */
export function __resetStoreCacheForTesting(): void {
  cachedStore = null;
  cachedStoreDir = null;
  migrationsRunForDirs.clear();
}

const ACCOUNT_FIELDS: (keyof Config)[] = [
  "apiKey",
  "apiUrl",
  "username",
  "email",
  "githubUsername",
  "sandboxCompleted",
  "sandboxDatasetId",
  "dismissedNoticeIds",
];

/**
 * Migrate legacy flat config to multi-account structure.
 * Safe to call multiple times; auto-invoked from getStore() on first init
 * for a given config dir.
 */
export function migrateConfig(): void {
  const config = getStore();
  // Already migrated if accounts exists and has entries
  const existing = config.get("accounts") as Record<string, Config> | undefined;
  if (existing && Object.keys(existing).length > 0) return;

  const legacyKey = config.get("apiKey") as string | undefined;
  const legacyUsername = config.get("username") as string | undefined;

  // Nothing to migrate if no credentials stored
  if (!legacyKey && !legacyUsername) return;

  try {
    const accountName = legacyUsername || "default";
    const account = {} as Config;

    for (const field of ACCOUNT_FIELDS) {
      const val = config.get(field as keyof StoreSchema);
      if (val !== undefined) {
        (account as Record<string, unknown>)[field] = val;
      }
    }

    // Atomic write: replace entire store at once
    config.store = { activeAccount: accountName, accounts: { [accountName]: account } };
  } catch (error) {
    console.error("Config migration failed (legacy config preserved):", error);
  }
}

/**
 * Rewrite stored apiUrl entries that still point at a retired NEMAR backend
 * to DEFAULT_API_URL, and drop the leftover top-level apiUrl field that
 * pre-multi-account configs left behind.
 *
 * Match is by normalized URL (trailing slash stripped, scheme/host lowercased)
 * against LEGACY_API_URLS. Live URLs and arbitrary self-hosted/dev workers.dev
 * URLs are untouched.
 *
 * Idempotent and safe under concurrent CLI launches: a second run is a no-op,
 * and Conf writes via atomic file replace.
 *
 * If the underlying config write fails (EACCES, ENOSPC, FS race), we log and
 * continue rather than abort CLI startup.
 */
export function migrateApiUrl(): void {
  const config = getStore();
  const store = config.store as StoreSchema;
  const accounts = store.accounts;
  let changed = false;

  if (accounts) {
    for (const [name, account] of Object.entries(accounts)) {
      const url = account?.apiUrl;
      if (!url) continue;
      if (LEGACY_API_URLS.has(normalizeApiUrl(url))) {
        accounts[name] = { ...account, apiUrl: DEFAULT_API_URL };
        console.error(
          `[nemar] migrated stored apiUrl for account "${name}": ${url} -> ${DEFAULT_API_URL}`,
        );
        changed = true;
      }
    }
  }

  // Drop the stale top-level apiUrl. migrateConfig() consumes it on first run;
  // after accounts is populated the field is unused and only confuses users
  // inspecting config.json (two apiUrl values, one top-level and one per
  // account, with no obvious indication that only the per-account one wins).
  const topLevel = store.apiUrl;
  if (accounts && Object.keys(accounts).length > 0 && topLevel !== undefined) {
    // Destructure to drop the key entirely. Assigning `undefined` would still
    // satisfy `JSON.stringify` (undefined fields are dropped) but trips the
    // AJV schema validation Conf runs before write.
    const { apiUrl: _legacy, ...next } = store;
    try {
      config.store = next as StoreSchema;
      const was = publicUrlOr(topLevel, topLevel, "the saved API URL");
      console.error(`[nemar] removed stale top-level apiUrl from config (was: ${was})`);
      changed = false; // single-write path: account rewrites are already in `next`
    } catch (error) {
      // In-memory `accounts` was mutated above; the file write failed so the
      // next CLI invocation re-reads the legacy URLs from disk and retries.
      console.error("API URL cleanup failed (config file unchanged):", error);
    }
  }

  if (changed) {
    try {
      config.store = { ...config.store, accounts };
    } catch (error) {
      // Same as above: in-memory mutation lost on next read; migration retries.
      console.error("API URL migration failed (config file unchanged):", error);
    }
  }
}

/** The saved Zarr data root (top-level `zarrDataRoot`, not per account), if any. */
export function getZarrDataRoot(): string | undefined {
  return getStore().get("zarrDataRoot") as string | undefined;
}

/** Save the Zarr data root. The caller has already validated and normalized it. */
export function setZarrDataRoot(dir: string): void {
  getStore().set("zarrDataRoot", dir);
}

/**
 * Empty the store but keep the settings that describe this machine rather than an account
 * (today only `zarrDataRoot`, ADR 0198): logging out must not change where downloaded Zarr
 * copies are read from.
 */
function clearAccountState(): void {
  const config = getStore();
  const dataRoot = config.get("zarrDataRoot") as string | undefined;
  config.clear();
  if (dataRoot !== undefined) config.set("zarrDataRoot", dataRoot);
}

/**
 * Get the active account name
 */
function getActiveAccountName(): string | undefined {
  return getStore().get("activeAccount") as string | undefined;
}

/**
 * Get the accounts map
 */
function getAccountsMap(): Record<string, Config> {
  return (getStore().get("accounts") as Record<string, Config>) || {};
}

/**
 * Get the current (active account) configuration
 */
export function getConfig(): Config {
  const defaultConfig: Config = { apiUrl: DEFAULT_API_URL };
  const active = getActiveAccountName();
  if (!active) return defaultConfig;
  return getAccountsMap()[active] || defaultConfig;
}

/**
 * Set a configuration value on the active account
 */
export function setConfig<K extends keyof Config>(key: K, value: Config[K]): void {
  const config = getStore();
  const name = (config.get("activeAccount") as string | undefined) || "default";
  const accounts = (config.get("accounts") as Record<string, Config>) || {};

  if (!accounts[name]) {
    accounts[name] = { apiUrl: DEFAULT_API_URL };
  }
  (accounts[name] as Record<string, unknown>)[key] = value;

  config.store = { ...config.store, accounts, activeAccount: name };
}

/**
 * Delete a configuration value from the active account
 */
export function deleteConfig<K extends keyof Config>(key: K): void {
  const active = getActiveAccountName();
  if (!active) return;
  const accounts = getAccountsMap();
  if (accounts[active]) {
    delete (accounts[active] as Record<string, unknown>)[key];
    getStore().set("accounts", accounts);
  }
}

/**
 * Clear the active account (remove it from accounts).
 * If other accounts remain, switches to the first available.
 */
export function clearConfig(): void {
  const config = getStore();
  const active = getActiveAccountName();
  if (!active) {
    clearAccountState();
    return;
  }

  const accounts = getAccountsMap();
  delete accounts[active];

  const remaining = Object.keys(accounts);
  if (remaining.length > 0) {
    config.store = { ...config.store, accounts, activeAccount: remaining[0] };
  } else {
    clearAccountState();
  }
}

/**
 * Clear all accounts and reset config, keeping machine settings (`clearAccountState`).
 */
export function clearAllConfig(): void {
  clearAccountState();
}

/**
 * Check if user is authenticated (active account has an API key)
 */
export function isAuthenticated(): boolean {
  return !!getConfig().apiKey;
}

/**
 * Get the configuration file path
 */
export function getConfigPath(): string {
  return getStore().path;
}

/**
 * List all stored accounts with basic info
 */
export function getAccounts(): AccountInfo[] {
  const accounts = getAccountsMap();
  const active = getActiveAccountName();
  return Object.entries(accounts).map(([name, acct]) => ({
    key: name,
    username: acct.username,
    email: acct.email,
    githubUsername: acct.githubUsername,
    active: name === active,
    keySource: acct.keySource,
  }));
}

/**
 * The accounts-map key for a signed-in server user (epic #1272 phase 3; ADR
 * 0047): the username when there is one, the email otherwise.
 *
 * A brand-new ORCID account has `username: null` until
 * `refreshNameThenAssignUsername` runs behind the response (ADR 0047), and
 * `POST /auth/login`'s user shape shares that nullability -- so this is what
 * the device-flow login AND a `--key` paste both key their entry by, rather
 * than each inventing its own fallback. `.trim()` guards a username that is
 * present but blank (a shape no route sends today, but `accountSchema`
 * itself allows an empty string through `z.string().optional()`).
 */
export function accountKeyFor(user: { username?: string | null; email: string }): string {
  const trimmed = user.username?.trim();
  return trimmed || user.email;
}

/**
 * Find the accounts-map key of the entry whose `email` matches, case
 * insensitively -- how {@link upsertAccount} locates an account that was
 * keyed by email (no username yet) before a rename, so a re-login does not
 * orphan the entry `dismissedNoticeIds`/`profileGaps`/`orcidVerified`/
 * `serviceAccess` live on. `undefined` when no stored account holds it.
 */
export function findAccountKeyByEmail(email: string): string | undefined {
  const target = email.trim().toLowerCase();
  if (!target) return undefined;
  const matches = Object.entries(getAccountsMap())
    .filter(([, account]) => account.email && account.email.toLowerCase() === target)
    .map(([key]) => key);
  if (matches.length > 1) {
    // Two stored entries claiming the same email is a state this build never
    // writes on its own -- hand-edited config.json, or a merge bug -- and
    // guessing which one a re-login means would risk merging the WRONG
    // account's key/cached fields into it. Report no match at all: the
    // caller (upsertAccount) then lands the login as a fresh entry keyed by
    // the login's own key, exactly like the "no match" case, rather than
    // silently picking one of the ambiguous rows.
    dlog(
      `findAccountKeyByEmail: ${matches.length} accounts share email ${target}: ${matches.join(", ")}`,
    );
    return undefined;
  }
  return matches[0];
}

/** What {@link upsertAccount} merged into, if anything -- how a caller (e.g.
 *  `writeSignedInAccount`'s same-machine-key-replacement, ADR 0047: a
 *  re-login on the same machine revokes and replaces its previous device
 *  key) learns the PRE-merge state to compare a freshly minted key against.
 *  `undefined` means the entry did not exist before this call. */
export interface UpsertAccountResult {
  /** The map key the account now lives under (always `key`, echoed for
   *  convenience at call sites that destructure the result). */
  key: string;
  /** The account's previous contents, before `patch` was merged in. */
  previous?: Config;
}

/**
 * Create or update one account entry, keyed by `key`, and set it active.
 *
 * Unlike a wholesale replace of the entry at `key`, this MERGES `patch` onto
 * whatever entry it finds -- at `key` itself, or by `patch.email` -- so
 * fields the patch does not mention
 * (`dismissedNoticeIds`, `profileGaps`, `orcidVerified`, `serviceAccess`, and
 * critically `apiUrl`) survive a re-login rather than reverting to their
 * schema defaults. The email search is what makes a re-login find an entry
 * that was keyed by email (no username yet, ADR 0047) once the server
 * reports one: `accountKeyFor`'s result changes, but the row it should land
 * on is found by the one field that did not. When the entry is found under
 * a DIFFERENT map key than `key`, the old key is deleted so the account
 * never ends up stored twice -- deliberately NOT tried against a caller-
 * supplied "previous account" hint: an account this machine was signed into
 * before is not evidence that the NEW login is the same one (a person may
 * deliberately switch accounts), and only `key`/`email` actually identify
 * the row an incoming server user belongs to.
 *
 * `apiUrl` is deliberately never read from `getApiUrl()`/`TEST_API_URL` by
 * any caller of this function: a brand-new entry gets `DEFAULT_API_URL`
 * (the `existing ?? { apiUrl: DEFAULT_API_URL }` fallback below), and an
 * existing one keeps whatever it already had, because `patch` never
 * includes the field. Baking a live run's `TEST_API_URL` into the account
 * a real `nemar auth login` on a developer's own machine would otherwise
 * write is exactly the failure this avoids.
 */
export function upsertAccount(
  key: string,
  patch: Partial<AccountBaseFields> & KeyFields,
): UpsertAccountResult {
  const config = getStore();
  const accounts = getAccountsMap();

  let sourceKey: string | undefined;
  if (accounts[key]) {
    sourceKey = key;
  } else if (patch.email) {
    sourceKey = findAccountKeyByEmail(patch.email);
  }

  const existing = sourceKey ? accounts[sourceKey] : undefined;
  // Spreading `patch` over `existing` (or a fresh default) is runtime-correct
  // for the tagged key fields even though TypeScript cannot verify it through
  // two combined union operands: `patch` is always a single matched KeyFields
  // branch (enforced by its own parameter type at every call site), and JS's
  // presence-vs-absence spread semantics already give the right answer -- a
  // field `patch` never mentions preserves `existing`'s value (the MERGE this
  // function's own doc comment above describes), while one `patch` sets, even
  // to `undefined` (how a "paste" login clears a stale device key), overwrites
  // it.
  const merged = { ...(existing ?? { apiUrl: DEFAULT_API_URL }), ...patch } as Config;

  if (sourceKey && sourceKey !== key) {
    delete accounts[sourceKey];
  }
  accounts[key] = merged;
  config.store = { ...config.store, accounts, activeAccount: key };

  return { key, previous: existing };
}

/**
 * What {@link renameActiveAccount} did.
 *
 * Three outcomes rather than a boolean, because the caller has to tell the two
 * "did nothing" cases apart: `unchanged` is the ordinary path (the key was
 * already right, or there is nothing to rename) and says nothing to the user,
 * while `key_taken` leaves this machine holding two accounts whose stored name
 * and map key disagree — which is worth one line of warning, since
 * `nemar auth switch <name>` will then select the OTHER one.
 */
export type RenameAccountResult = "renamed" | "unchanged" | "key_taken";

/**
 * Re-key the ACTIVE account after its username changed on the server (#1266).
 *
 * The accounts map is keyed by username and `switchAccount` looks an account
 * up by that key, so writing the new username into the account's fields and
 * leaving the key alone produces an account that `nemar auth switch <new>`
 * cannot find and `nemar auth switch <old>` finds under a name that no longer
 * exists. `nemar auth profile set-username` is the first thing that can change
 * a username from the CLI, so it is the first thing that has to move the key.
 *
 * Never clobbers a DIFFERENT stored account to do it. Two accounts on one
 * machine can legitimately end up here — sign in as `harlow`, sign in as
 * `alovelace`, then rename `harlow` to `alovelace` on the server — and
 * overwriting the second entry would delete a working API key to fix a name.
 * The account keeps its old key and still works; only the lookup name is
 * stale, and the caller says so.
 */
export function renameActiveAccount(newUsername: string): RenameAccountResult {
  const name = newUsername.trim();
  if (!name) return "unchanged";
  const config = getStore();
  const active = getActiveAccountName();
  if (!active || active === name) return "unchanged";
  const accounts = getAccountsMap();
  const current = accounts[active];
  if (!current) return "unchanged";
  if (accounts[name]) return "key_taken";

  delete accounts[active];
  accounts[name] = { ...current, username: name };
  config.store = { ...config.store, accounts, activeAccount: name };
  return "renamed";
}

/**
 * Switch to a different stored account by NEMAR username or GitHub username.
 * Returns the account that was switched to, or null if not found.
 */
export function switchAccount(identifier: string): Config | null {
  const config = getStore();
  const accounts = getAccountsMap();

  // Try direct key match first (NEMAR username)
  if (accounts[identifier]) {
    config.store = { ...config.store, activeAccount: identifier };
    return accounts[identifier];
  }

  // Try matching by GitHub username
  for (const [key, acct] of Object.entries(accounts)) {
    if (acct.githubUsername === identifier) {
      config.store = { ...config.store, activeAccount: key };
      return acct;
    }
  }

  return null;
}
