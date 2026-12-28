import { MediaError } from "./errors";
import {
  GetObjectCommand,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { checksum } from "./optimize";

export async function readObject(
  client: S3Client,
  bucket: string,
  key: string,
) {
  const object = await client.send(
    new GetObjectCommand({ Bucket: bucket, Key: key }),
  );
  if (!object.Body) throw new MediaError(`Missing object body: ${key}`);
  return {
    ...object,
    bytes: Buffer.from(await object.Body.transformToByteArray()),
  };
}
export function isMissingObject(error: unknown) {
  return (
    !!error &&
    typeof error === "object" &&
    "name" in error &&
    ["NoSuchKey", "NotFound"].includes(String(error.name))
  );
}
/** Every resumed run compares bytes again; only missing targets are written. */
export async function copyObject({
  source,
  target,
  sourceBucket,
  targetBucket,
  key,
  apply,
  verifyOnly = false,
}: {
  source: S3Client;
  target: S3Client;
  sourceBucket: string;
  targetBucket: string;
  key: string;
  apply: boolean;
  verifyOnly?: boolean;
}) {
  if (
    source === target ||
    key.startsWith("optimized/") ||
    key.split("/").some((segment) => segment === ".." || segment === ".")
  )
    throw new MediaError("Unsafe copy source");
  const original = await readObject(source, sourceBucket, key);
  const hash = checksum(original.bytes);
  try {
    const existing = await readObject(target, targetBucket, key);
    if (checksum(existing.bytes) === hash)
      return {
        key,
        sha256: hash,
        bytes: original.bytes.length,
        status: "verified",
      };
    throw new MediaError(`Checksum mismatch: ${key}`);
  } catch (error) {
    if (!isMissingObject(error)) throw error;
    if (verifyOnly)
      throw new MediaError(`Missing target object: ${key}`, { cause: error });
  }
  if (apply) {
    await target.send(
      new PutObjectCommand({
        Bucket: targetBucket,
        Key: key,
        Body: original.bytes,
        ContentType: original.ContentType,
        ContentDisposition: original.ContentDisposition,
        ContentEncoding: original.ContentEncoding,
        IfNoneMatch: "*",
        CacheControl: "public, max-age=300",
        Metadata: { ...original.Metadata, sha256: hash },
      }),
    );
    const stored = await readObject(target, targetBucket, key);
    if (checksum(stored.bytes) !== hash)
      throw new MediaError(`Copied object checksum mismatch: ${key}`);
  }
  return {
    key,
    sha256: hash,
    bytes: original.bytes.length,
    status: apply ? "copied" : "would-copy",
  };
}
