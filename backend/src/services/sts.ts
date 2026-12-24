/**
 * AWS STS Service using aws4fetch
 *
 * Generates temporary, scoped credentials for direct S3 uploads via AWS CLI.
 * Uses GetFederationToken to create short-lived credentials with policies
 * restricted to a specific dataset prefix.
 */

import { AwsClient } from "aws4fetch";
import {
  type StorageRoot,
  isPrepublishRoot,
  objectsPrefix,
} from "../../../shared/storage-location.js";

interface StsConfig {
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
}

export interface FederationTokenResult {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration: string;
}

/**
 * Call STS GetFederationToken to create temporary credentials.
 *
 * The returned credentials are scoped to the intersection of the calling
 * IAM user's permissions and the inline policy provided here.
 */
export async function getFederationToken(
  config: StsConfig,
  options: {
    name: string;
    policy: string;
    durationSeconds?: number;
  },
): Promise<FederationTokenResult> {
  const aws = new AwsClient({
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    region: config.region,
    service: "sts",
  });

  const params = new URLSearchParams({
    Action: "GetFederationToken",
    Version: "2011-06-15",
    Name: options.name,
    Policy: options.policy,
    DurationSeconds: String(options.durationSeconds ?? 7200),
  });

  const response = await aws.fetch(
    `https://sts.${config.region}.amazonaws.com/?${params.toString()}`,
    { method: "POST" },
  );

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`STS GetFederationToken failed: ${text}`);
  }

  const text = await response.text();

  const accessKeyId = text.match(/<AccessKeyId>([^<]+)<\/AccessKeyId>/)?.[1];
  const secretAccessKey = text.match(/<SecretAccessKey>([^<]+)<\/SecretAccessKey>/)?.[1];
  const sessionToken = text.match(/<SessionToken>([^<]+)<\/SessionToken>/)?.[1];
  const expiration = text.match(/<Expiration>([^<]+)<\/Expiration>/)?.[1];

  if (!accessKeyId || !secretAccessKey || !sessionToken || !expiration) {
    const missing = [
      !accessKeyId && "AccessKeyId",
      !secretAccessKey && "SecretAccessKey",
      !sessionToken && "SessionToken",
      !expiration && "Expiration",
    ].filter(Boolean);
    throw new Error(
      `Failed to parse STS response: missing ${missing.join(", ")}. Response: ${text.slice(0, 200)}`,
    );
  }

  return { accessKeyId, secretAccessKey, sessionToken, expiration };
}

/**
 * `s3:ListBucket` on the objects of one root and nothing else (#941). A request that carries no prefix
 * does not match: that is the enumeration of the bucket, and also the one bucket-level request
 * git-annex ever sends, `initremote` on a prefix that has no marker. A staged root therefore gets its
 * marker before a session exists (`ensureAnnexMarker`), and git-annex then reads the marker and lists
 * nothing. `StringLike`, not `StringLikeIfExists`, which lets a request with no prefix through.
 */
function ownPrefixList(bucket: string, root: StorageRoot) {
  return {
    Sid: "AllowOwnPrefixList",
    Effect: "Allow",
    Action: "s3:ListBucket",
    Resource: `arn:aws:s3:::${bucket}`,
    Condition: { StringLike: { "s3:prefix": `${objectsPrefix(root)}*` } },
  };
}

/**
 * The session policy of an upload: write and read the dataset's objects, and list.
 *
 * `s3:GetObject` also authorizes HEAD; there is no `s3:HeadObject` action. A session for a staged root
 * lists only its own prefix ({@link ownPrefixList}). One for a public root still lists the bucket,
 * because `initremote` on a new public prefix sends the list that carries no prefix, and may create
 * the bucket, which it asks for when that list is refused; narrowing it waits for the test on Amazon
 * (ADR 0165).
 */
export function generateUploadPolicy(bucket: string, root: StorageRoot): string {
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Sid: "AllowDatasetObjects",
        Effect: "Allow",
        Action: ["s3:PutObject", "s3:GetObject"],
        Resource: `arn:aws:s3:::${bucket}/${objectsPrefix(root)}*`,
      },
      isPrepublishRoot(root)
        ? ownPrefixList(bucket, root)
        : {
            Sid: "AllowBucketAccess",
            Effect: "Allow",
            Action: ["s3:ListBucket", "s3:CreateBucket", "s3:GetBucketLocation"],
            Resource: `arn:aws:s3:::${bucket}`,
          },
    ],
  });
}

/**
 * The session policy of a download: read the dataset's objects, and list as {@link generateUploadPolicy}
 * says. `enableremote` and `get` send no bucket-level request at all; the list is for the CLI's read of
 * the marker.
 */
export function generateDownloadPolicy(bucket: string, root: StorageRoot): string {
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Sid: "AllowDatasetRead",
        Effect: "Allow",
        Action: ["s3:GetObject"],
        Resource: `arn:aws:s3:::${bucket}/${objectsPrefix(root)}*`,
      },
      isPrepublishRoot(root)
        ? ownPrefixList(bucket, root)
        : {
            Sid: "AllowBucketAccess",
            Effect: "Allow",
            Action: "s3:ListBucket",
            Resource: `arn:aws:s3:::${bucket}`,
          },
    ],
  });
}
