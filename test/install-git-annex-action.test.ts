/**
 * The install-git-annex composite action restores .deb packages from the Actions cache and
 * installs them as root, in jobs that later hold credentials (#2632). These tests run the
 * action's own install shell in real bash, against a scratch HOME holding the "restored"
 * packages, with stub `sudo`, `dpkg`, `apt-cache`, `apt-get`, `timeout` and `git` first on a
 * PATH built from nothing. The stub `apt-cache` answers from a reference index the test writes,
 * standing in for apt's signed package lists; the stub `dpkg` says the machine is amd64;
 * `sha256sum`, `cp` and `mktemp` are the real ones.
 *
 * CI TIER: unit-pure. It reads the action from disk and runs bash on scratch files.
 */

import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

const ACTION = join(import.meta.dir, "..", ".github/actions/install-git-annex/action.yml");

type Step = { name?: string; run?: string; uses?: string };
const steps = (parse(readFileSync(ACTION, "utf8")) as { runs: { steps: Step[] } }).runs.steps;
const install = steps.find((s) => s.name === "Install git-annex")?.run;
if (!install) throw new Error("the action has no 'Install git-annex' run step");
const INSTALL_SCRIPT: string = install;

const GIT_ANNEX = "git-annex_10.20240129-1build1_amd64.deb";
const GCRYPT = "git-remote-gcrypt_1.4-2_all.deb";
// An epoch is written as %3a in the file name apt downloads.
const NOCACHE = "nocache_1%3a1.2-1_amd64.deb";

/** An apt record: name=version, architecture and SHA256, as `apt-cache show` reports it. */
type Ref = { key: string; arch: string; sha: string };

/** Package name, version and architecture as apt knows them, from a downloaded file name. */
function ref(file: string, content: string): Ref {
  const [name, version, arch] = file.replace(/\.deb$/, "").split("_");
  return {
    key: `${name}=${(version ?? "").replace(/%3a/g, ":")}`,
    arch: arch ?? "",
    sha: sha256(content),
  };
}

const created: string[] = [];
afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

const APT_HAS_UBUNTU = `
has_ubuntu() {
  [ -f "$STUB_LOG/tee.out" ] || {
    [ "$APT_NO_UBUNTU" != 1 ] && { [ "$APT_LISTS_MISSING" != 1 ] || [ -f "$STUB_LOG/updated" ]; }
  }
}
`;

const STUBS: Record<string, string> = {
  sudo: `#!/bin/bash
if [ "$1" = tee ]; then
  printf '%s\\n' "$2" > "$STUB_LOG/tee.path"
  exec cat > "$STUB_LOG/tee.out"
fi
exec "$@"
`,
  timeout: `#!/bin/bash\nshift\nexec "$@"\n`,
  git: "#!/bin/bash\nexit 0\n",
  lsb_release: `#!/bin/bash\n[ "$1" = -cs ] && echo resolute\n`,
  // Answers the architecture query; logs every other call one argument per line, so the test
  // sees exactly which files reached dpkg.
  dpkg: `#!/bin/bash
[ "$1" = --print-architecture ] && { echo amd64; exit 0; }
printf '%s\\n' 'dpkg -i' >> "$STUB_LOG/operations.log"
for a in "$@"; do printf '%s\\n' "$a"; done >> "$STUB_LOG/dpkg.log"
`,
  // The real cp; with RACE_CP it then rewrites the source, as an attacker swapping a cached file
  // after it was copied would.
  cp: `#!/bin/bash
/bin/cp "$@" || exit
[ -n "$RACE_CP" ] && printf 'swapped after the copy\\n' > "\${@: -2:1}"
exit 0
`,
  "apt-get": `#!/bin/bash
${APT_HAS_UBUNTU}
printf '%s\\n' "$*" >> "$STUB_LOG/apt-get.log"
case "$3" in
  update)
    printf '%s\\n' 'update' >> "$STUB_LOG/operations.log"
    if [ "$APT_UPDATE_FAIL" = 1 ]; then
      echo 'E: The repository http://archive.ubuntu.com/ubuntu resolute Release is not signed' >&2
      exit 100
    fi
    touch "$STUB_LOG/updated"
    ;;
  install)
    has_ubuntu || { echo 'E: Unable to locate package git-annex' >&2; exit 100; }
    ;;
esac
`,
  // Prints one record per index line "name=version arch sha256", as apt-cache show does, and
  // fails with apt's exit code when the version is unknown; with APT_CACHE_BROKEN it fails outright.
  "apt-cache": `#!/bin/bash
${APT_HAS_UBUNTU}
if [ "$1" = policy ]; then
  if has_ubuntu; then
    echo ' release v=26.04,o=Ubuntu,a=resolute,n=resolute,l=Ubuntu,c=universe,b=amd64'
  else
    echo '500 https://packages.microsoft.com/ubuntu/26.04/prod resolute/main amd64 Packages'
  fi
  exit 0
fi
[ -n "$APT_CACHE_BROKEN" ] && exit 1
[ "$1" = show ] || exit 2
has_ubuntu || exit 100
found=0
while read -r key arch sha; do
  if [ "$key" = "$2" ]; then
    printf 'Package: %s\\nArchitecture: %s\\nVersion: %s\\nSHA256: %s\\n\\n' "\${key%%=*}" "$arch" "\${key#*=}" "$sha"
    found=1
  fi
done < "$STUB_LOG/apt-index"
[ "$found" = 1 ] || { echo "E: Version not found for $2" >&2; exit 100; }
`,
};

type Run = {
  exitCode: number;
  output: string;
  dpkg: string[];
  aptGet: string[];
  operations: string[];
  log: string;
  cacheDir: string;
  tmp: string;
};

/** A restored entry: file content, a symlink to a file outside the cache with that content, or a directory. */
type Entry = string | { symlinkTo: string } | { directory: true };

/**
 * Restore `files` into a fresh HOME/annex-debs, give apt-cache the `index` records, and run the
 * install shell as GitHub runs a bash step (`bash --noprofile --norc -eo pipefail`).
 */
function runInstall(files: Record<string, Entry>, index: Ref[], extraEnv = {}): Run {
  const dir = mkdtempSync(join(tmpdir(), "install-git-annex-"));
  created.push(dir);
  const home = join(dir, "home");
  const cacheDir = join(home, "annex-debs");
  const bin = join(dir, "bin");
  const log = join(dir, "log");
  const tmp = join(dir, "tmp");
  for (const d of [cacheDir, bin, log, tmp]) mkdirSync(d, { recursive: true });
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  for (const [file, entry] of Object.entries(files)) {
    if (typeof entry === "string") {
      writeFileSync(join(cacheDir, file), entry);
    } else if ("directory" in entry) {
      mkdirSync(join(cacheDir, file));
    } else {
      const target = join(dir, `outside-${Object.keys(files).indexOf(file)}`);
      writeFileSync(target, entry.symlinkTo);
      symlinkSync(target, join(cacheDir, file));
    }
  }
  writeFileSync(join(log, "apt-index"), index.map((r) => `${r.key} ${r.arch} ${r.sha}\n`).join(""));
  writeFileSync(join(log, "dpkg.log"), "");
  writeFileSync(join(log, "apt-get.log"), "");
  writeFileSync(join(log, "operations.log"), "");
  const script = join(dir, "install.sh");
  writeFileSync(script, INSTALL_SCRIPT);
  const proc = Bun.spawnSync(["bash", "--noprofile", "--norc", "-eo", "pipefail", script], {
    cwd: dir,
    env: {
      PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
      HOME: home,
      RUNNER_TEMP: tmp,
      STUB_LOG: log,
      ...extraEnv,
    },
  });
  const logLines = (f: string) =>
    readFileSync(join(log, f), "utf8")
      .split("\n")
      .filter((l) => l !== "");
  return {
    exitCode: proc.exitCode ?? -1,
    output: proc.stdout.toString() + proc.stderr.toString(),
    dpkg: logLines("dpkg.log"),
    aptGet: logLines("apt-get.log"),
    operations: logLines("operations.log"),
    log,
    cacheDir,
    tmp,
  };
}

function sha256(content: string): string {
  return new Bun.CryptoHasher("sha256").update(content).digest("hex");
}

const GENUINE: Record<string, string> = {
  [GIT_ANNEX]: "git-annex package bytes\n",
  [GCRYPT]: "git-remote-gcrypt package bytes\n",
  [NOCACHE]: "nocache package bytes\n",
};
const ARM64_BUILD = "the arm64 build of git-annex\n";

/** apt's records for every genuine package, plus git-annex's arm64 record. */
function genuineIndex(): Ref[] {
  return [
    ref(GIT_ANNEX.replace("_amd64", "_arm64"), ARM64_BUILD),
    ...Object.entries(GENUINE).map(([file, content]) => ref(file, content)),
  ];
}

/** One byte changed. */
function tamper(content: string): string {
  return `X${content.slice(1)}`;
}

/**
 * dpkg got `-i` and exactly `expected`, each a copy in a fresh directory under RUNNER_TEMP (never a
 * file in the cache directory) holding the genuine bytes.
 */
function expectInstalledCopies(r: Run, expected: string[], contents = GENUINE) {
  expect(r.dpkg[0]).toBe("-i");
  const paths = r.dpkg.slice(1);
  expect(paths.map((p) => p.split("/").pop()).sort()).toEqual([...expected].sort());
  for (const p of paths) {
    expect(p.startsWith(`${r.tmp}/`)).toBe(true);
    expect(p.startsWith(r.cacheDir)).toBe(false);
    expect(readFileSync(p, "utf8")).toBe(contents[p.split("/").pop() ?? ""] ?? "missing");
  }
}

function expectMirrorInstall(r: Run) {
  expect(r.exitCode).toBe(0);
  expect(r.dpkg).toEqual([]);
  expect(r.aptGet.some((l) => l.endsWith("install -y git-annex"))).toBe(true);
}

function expectRefused(r: Run, named: string) {
  expect(r.exitCode).not.toBe(0);
  expect(r.output).toContain("::error::");
  expect(r.output).toContain(named);
  expect(r.dpkg).toEqual([]);
  expect(r.aptGet).toEqual([]);
}

describe("install-git-annex verifies cached packages before dpkg -i", () => {
  test("an image with no Ubuntu archive gets the signed archive source and installs from the verified cache", () => {
    const r = runInstall(GENUINE, genuineIndex(), { APT_NO_UBUNTU: "1" });
    expect(r.exitCode).toBe(0);
    expect(readFileSync(join(r.log, "tee.path"), "utf8")).toBe(
      "/etc/apt/sources.list.d/nemar-ubuntu-archive.sources\n",
    );
    const source = readFileSync(join(r.log, "tee.out"), "utf8");
    expect(source).toBe(
      "Types: deb\n" +
        "URIs: http://archive.ubuntu.com/ubuntu\n" +
        "Suites: resolute resolute-updates resolute-security\n" +
        "Components: main universe\n" +
        "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\n",
    );
    expect(source).not.toContain("Trusted");
    expect(source).not.toContain("trusted=");
    expect(r.output.match(/^::warning::.*$/gm)).toEqual([
      "::warning::the runner image lists no Ubuntu archive in apt's sources; added archive.ubuntu.com for resolute, signed by the Ubuntu archive keyring",
    ]);
    expect(r.aptGet).toEqual([
      "-o DPkg::Lock::Timeout=60 update",
      "-o DPkg::Lock::Timeout=60 update",
    ]);
    expect(r.operations).toEqual(["update", "update", "dpkg -i"]);
    expectInstalledCopies(r, [GCRYPT, GIT_ANNEX, NOCACHE]);
  });

  test("a signature failure after writing the archive source fails the install step", () => {
    const r = runInstall(GENUINE, genuineIndex(), { APT_NO_UBUNTU: "1", APT_UPDATE_FAIL: "1" });
    expect(r.exitCode).not.toBe(0);
    expect(r.dpkg).toEqual([]);
    expect(existsSync(join(r.log, "tee.path"))).toBe(true);
  });

  test("lists that are only missing come back with one update, and no source is written", () => {
    const r = runInstall(GENUINE, genuineIndex(), { APT_LISTS_MISSING: "1" });
    expect(r.exitCode).toBe(0);
    expect(existsSync(join(r.log, "tee.path"))).toBe(false);
    expect(r.aptGet).toEqual(["-o DPkg::Lock::Timeout=60 update"]);
    expect(r.operations).toEqual(["update", "dpkg -i"]);
    expectInstalledCopies(r, [GCRYPT, GIT_ANNEX, NOCACHE]);
  });

  test("a healthy image changes nothing", () => {
    const r = runInstall(GENUINE, genuineIndex());
    expect(r.exitCode).toBe(0);
    expect(r.aptGet).toEqual([]);
    expect(existsSync(join(r.log, "tee.path"))).toBe(false);
    expectInstalledCopies(r, [GCRYPT, GIT_ANNEX, NOCACHE]);
  });

  test("packages matching apt's SHA256 are copied and installed, without the mirror", () => {
    const r = runInstall(GENUINE, genuineIndex());
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("installed git-annex from the cached packages");
    expectInstalledCopies(r, [GCRYPT, GIT_ANNEX, NOCACHE]);
    expect(r.aptGet).toEqual([]);
  });

  test("a tampered package fails the step, names the package, and never reaches dpkg", () => {
    expectRefused(
      runInstall({ ...GENUINE, [GIT_ANNEX]: tamper(GENUINE[GIT_ANNEX] ?? "") }, genuineIndex()),
      GIT_ANNEX,
    );
  });

  test("a cached file swapped after its copy changes neither what is hashed nor what is installed", () => {
    const r = runInstall(GENUINE, genuineIndex(), { RACE_CP: "1" });
    expect(r.exitCode).toBe(0);
    expectInstalledCopies(r, [GCRYPT, GIT_ANNEX, NOCACHE]);
    expect(readFileSync(join(r.cacheDir, GIT_ANNEX), "utf8")).toBe("swapped after the copy\n");
  });

  test("a tampered dependency fails the step too, not only git-annex itself", () => {
    expectRefused(
      runInstall({ ...GENUINE, [NOCACHE]: tamper(GENUINE[NOCACHE] ?? "") }, genuineIndex()),
      NOCACHE,
    );
  });

  test("a package with no reference checksum is never installed; apt installs from the mirror", () => {
    const index = genuineIndex().filter((r) => !r.key.startsWith("git-remote-gcrypt="));
    const r = runInstall(GENUINE, index);
    expectMirrorInstall(r);
    expect(r.output).toContain(GCRYPT);
    // The unverified cache is discarded, not kept for the next step to find.
    expect(existsSync(join(r.cacheDir, GIT_ANNEX))).toBe(false);
  });

  test("an apt-cache that fails outright verifies nothing; apt installs from the mirror", () => {
    expectMirrorInstall(runInstall(GENUINE, genuineIndex(), { APT_CACHE_BROKEN: "1" }));
  });

  test("a package the action does not install fails the step, even with a valid checksum", () => {
    const extra = "openssh-server_1%3a9.6p1-3ubuntu13_amd64.deb";
    const content = "a genuine but unexpected package\n";
    expectRefused(
      runInstall({ ...GENUINE, [extra]: content }, [...genuineIndex(), ref(extra, content)]),
      extra,
    );
  });

  test("a symlink in the cache fails the step, even to genuine bytes", () => {
    const files: Record<string, Entry> = {
      ...GENUINE,
      [GIT_ANNEX]: { symlinkTo: GENUINE[GIT_ANNEX] ?? "" },
    };
    expectRefused(runInstall(files, genuineIndex()), GIT_ANNEX);
  });

  test("a directory named like a package fails the step", () => {
    expectRefused(
      runInstall({ ...GENUINE, [GCRYPT]: { directory: true } }, genuineIndex()),
      GCRYPT,
    );
  });

  test("two files for one package fail the step", () => {
    const second = "git-annex_10.20240129-1build2_amd64.deb";
    const files = { ...GENUINE, [second]: GENUINE[GIT_ANNEX] ?? "" };
    expectRefused(
      runInstall(files, [...genuineIndex(), ref(second, GENUINE[GIT_ANNEX] ?? "")]),
      "more than one git-annex package",
    );
  });

  test("a foreign-architecture package is never installed, even with its own valid checksum", () => {
    const arm = GIT_ANNEX.replace("_amd64", "_arm64");
    const files = {
      [arm]: ARM64_BUILD,
      [GCRYPT]: GENUINE[GCRYPT] ?? "",
      [NOCACHE]: GENUINE[NOCACHE] ?? "",
    };
    const r = runInstall(files, genuineIndex());
    expectMirrorInstall(r);
    expect(r.output).toContain(arm);
  });

  // The shape CI restored on Ubuntu 26.04 (run 46997525368): an amd64v3 variant build, while
  // dpkg --print-architecture says amd64. apt may list it under either architecture name.
  const VARIANT = "git-annex_10.20251029-1ubuntu1_amd64v3.deb";
  const VARIANT_FILES = {
    [VARIANT]: "git-annex amd64v3 package bytes\n",
    [GCRYPT]: GENUINE[GCRYPT] ?? "",
    [NOCACHE]: GENUINE[NOCACHE] ?? "",
  };
  const variantIndex = (listedAs: string): Ref[] => [
    ...genuineIndex(),
    { ...ref(VARIANT, VARIANT_FILES[VARIANT]), arch: listedAs },
  ];

  for (const listedAs of ["amd64", "amd64v3"]) {
    test(`an amd64v3 variant build listed as ${listedAs} is verified and installed`, () => {
      const r = runInstall(VARIANT_FILES, variantIndex(listedAs));
      expect(r.exitCode).toBe(0);
      expectInstalledCopies(r, [GCRYPT, VARIANT, NOCACHE], VARIANT_FILES);
      expect(r.aptGet).toEqual([]);
    });
  }

  test("a tampered amd64v3 variant build fails the step", () => {
    const files = { ...VARIANT_FILES, [VARIANT]: tamper(VARIANT_FILES[VARIANT]) };
    expectRefused(runInstall(files, variantIndex("amd64")), VARIANT);
  });

  test("a variant build matches only records for this machine's architecture", () => {
    const r = runInstall(VARIANT_FILES, [
      ...genuineIndex(),
      { ...ref(VARIANT, VARIANT_FILES[VARIANT]), arch: "arm64" },
    ]);
    expectMirrorInstall(r);
  });

  test("another architecture's build renamed to this one does not match", () => {
    expectRefused(runInstall({ ...GENUINE, [GIT_ANNEX]: ARM64_BUILD }, genuineIndex()), GIT_ANNEX);
  });

  test("files that are not .deb packages are never installed", () => {
    const files = {
      ...GENUINE,
      "git-annex_1.0_amd64.deb.evil": "not a package\n",
      README: "notes\n",
    };
    const r = runInstall(files, genuineIndex());
    expect(r.exitCode).toBe(0);
    expectInstalledCopies(r, [GCRYPT, GIT_ANNEX, NOCACHE]);
  });

  test("a file name with a space is never installed", () => {
    const spaced = "git-annex_10.20240129 1build1_amd64.deb";
    const files = { [spaced]: GENUINE[GIT_ANNEX] ?? "", [GCRYPT]: GENUINE[GCRYPT] ?? "" };
    const r = runInstall(files, genuineIndex());
    expect(r.dpkg).toEqual([]);
    expect(r.output).toContain(spaced);
  });

  test("an empty cache takes the mirror path", () => {
    expectMirrorInstall(runInstall({}, []));
  });
});
