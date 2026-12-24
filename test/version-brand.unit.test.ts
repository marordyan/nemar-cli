/**
 * The dataset version has two typed forms at the shared contract: the tag (`v1.2.3`) and the
 * bare version (`1.2.3`), each produced only by its constructor in `shared/contract/version.ts`.
 * These tests pin the constructors' runtime behavior and the brand itself: the
 * `@ts-expect-error` line below fails `bun run typecheck` if `VersionTag` stops being branded.
 */

import { describe, expect, test } from "bun:test";
import {
  type BareVersion,
  type VersionTag,
  toBareVersion,
  toBareVersionAnyCase,
  toVersionTag,
  versionTagSchema,
} from "../shared/contract/version";

describe("toVersionTag", () => {
  test("adds the v to a bare version", () => {
    expect(toVersionTag("1.0.0")).toBe("v1.0.0" as VersionTag);
  });

  test("is idempotent on a tag", () => {
    expect(toVersionTag("v1.0.0")).toBe("v1.0.0" as VersionTag);
  });
});

describe("toBareVersion", () => {
  test("strips a lowercase v", () => {
    expect(toBareVersion("v1.0.0")).toBe("1.0.0" as BareVersion);
  });

  test("leaves an uppercase V alone, so V1.0.0 never equals a stored 1.0.0", () => {
    expect(toBareVersion("V1.0.0")).toBe("V1.0.0" as BareVersion);
  });

  test("leaves a bare version alone", () => {
    expect(toBareVersion("1.0.0")).toBe("1.0.0" as BareVersion);
  });
});

describe("toBareVersionAnyCase (the archive-ready and version-doi callbacks only)", () => {
  test("strips an uppercase V, as an inbound callback version may carry one", () => {
    expect(toBareVersionAnyCase("V1.0.0")).toBe("1.0.0" as BareVersion);
  });

  test("strips a lowercase v and leaves a bare version alone", () => {
    expect(toBareVersionAnyCase("v1.0.0")).toBe("1.0.0" as BareVersion);
    expect(toBareVersionAnyCase("1.0.0")).toBe("1.0.0" as BareVersion);
  });

  test("strips one prefix only, as the deleted normalizeVersion did", () => {
    expect(toBareVersionAnyCase("Vv1.0.0")).toBe("v1.0.0" as BareVersion);
  });
});

// These outputs are S3 key and D1 column formats: a change to any of them moves a key silently.
describe("pinned edge outputs (the brand records the form asked for, not validity)", () => {
  test("toVersionTag of an empty string is a lone v", () => {
    expect(toVersionTag("")).toBe("v" as VersionTag);
  });

  test("toBareVersion strips one v only", () => {
    expect(toBareVersion("vv1.0.0")).toBe("v1.0.0" as BareVersion);
  });

  test("toVersionTag prefixes an uppercase V rather than replacing it", () => {
    expect(toVersionTag("V1.0.0")).toBe("vV1.0.0" as VersionTag);
  });
});

describe("the brand", () => {
  test("a plain string is not a VersionTag, and a VersionTag is a string", () => {
    const plain: string = "v1.0.0";
    // @ts-expect-error a plain string must go through toVersionTag to become a VersionTag
    const forged: VersionTag = plain;
    const asString: string = toVersionTag("1.0.0");
    expect(String(forged)).toBe(plain);
    expect(asString).toBe("v1.0.0");
  });

  test("the two brands do not cross", () => {
    // @ts-expect-error a BareVersion is not a VersionTag
    const tagFromBare: VersionTag = toBareVersion("v1.0.0");
    // @ts-expect-error a VersionTag is not a BareVersion
    const bareFromTag: BareVersion = toVersionTag("1.0.0");
    expect(String(tagFromBare)).toBe("1.0.0");
    expect(String(bareFromTag)).toBe("v1.0.0");
  });
});

describe("versionTagSchema", () => {
  test("parses a bare version to the tag", () => {
    expect(versionTagSchema.parse("1.0.0")).toBe("v1.0.0" as VersionTag);
  });
});
