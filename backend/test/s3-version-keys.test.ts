/**
 * The S3 key each version-keyed builder in `services/s3.ts` produces, pinned byte for byte. The
 * builders take a `VersionTag` (`shared/contract/version.ts`) and build the key from it; these
 * tests hold the keys to the formats the bucket already holds, from a bare and from a tagged
 * caller value, so retyping the parameter or changing the tag constructor cannot move a key.
 *
 * `fetchManifestObject` is driven against a real local `Bun.serve` stand-in for S3 and the
 * requested path is read from its log. `uploadManifest` signs against the bucket's real endpoint
 * (it has no endpoint override), so it is not driven here; its key is the same template as
 * `versionArtifactKey(..., "")`, pinned below.
 */

import { describe, expect, test } from "bun:test";
import { toVersionTag } from "../../shared/contract/version";
import { publicStorageRoot } from "../../shared/storage-location";
import {
  type PresignedUrlOptions,
  archiveKey,
  fetchManifestObject,
  legacyArchiveKey,
  versionArtifactKey,
} from "../src/services/s3";
import { startS3ManifestStandin } from "./helpers/s3-manifest-standin";

const ID = "nm000132";

describe("versionArtifactKey", () => {
  test("the canonical manifest and its two siblings", () => {
    for (const raw of ["1.0.0", "v1.0.0"]) {
      const tag = toVersionTag(raw);
      expect(versionArtifactKey(publicStorageRoot(ID), tag, "")).toBe(
        "nm000132/version/v1.0.0.json",
      );
      expect(versionArtifactKey(publicStorageRoot(ID), tag, "-summary")).toBe(
        "nm000132/version/v1.0.0-summary.json",
      );
      expect(versionArtifactKey(publicStorageRoot(ID), tag, "-records")).toBe(
        "nm000132/version/v1.0.0-records.json",
      );
    }
  });
});

describe("archiveKey and legacyArchiveKey", () => {
  test("the canonical archive names the dataset in the file name; the legacy one does not", () => {
    for (const raw of ["2.1.0", "v2.1.0"]) {
      const tag = toVersionTag(raw);
      expect(archiveKey(publicStorageRoot(ID), tag)).toBe("nm000132/archives/nm000132_v2.1.0.zip");
      expect(legacyArchiveKey(publicStorageRoot(ID), tag)).toBe("nm000132/archives/v2.1.0.zip");
    }
  });
});

describe("fetchManifestObject", () => {
  test("requests the canonical manifest key", async () => {
    const s3 = startS3ManifestStandin();
    try {
      s3.put("/nm000132/version/v1.0.0.json", "{}");
      const options: PresignedUrlOptions = {
        bucket: "nemar",
        region: "us-east-2",
        accessKeyId: "AKIATEST",
        secretAccessKey: "secret",
        endpointUrl: s3.url,
      };
      for (const raw of ["1.0.0", "v1.0.0"]) {
        const fetched = await fetchManifestObject(
          options,
          publicStorageRoot(ID),
          toVersionTag(raw),
        );
        expect(fetched.kind).toBe("found");
        expect(s3.log.at(-1)?.path).toBe("/nm000132/version/v1.0.0.json");
      }
    } finally {
      s3.stop();
    }
  });
});
