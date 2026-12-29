import { mediaObjectKey, readImageManifest } from "@fxmk/payload-types/media";
import { ListObjectsV2Command, type S3Client } from "@aws-sdk/client-s3";
import type { Db } from "mongodb";
import { MediaError } from "./errors";
import type { MediaRecord } from "./maintenance";
import {
  isOptimizableImageMimeType,
  matchesPlan,
  normalizePoint,
  planImage,
} from "./optimize";
import { readObject } from "./copy";

export function generatedHash(key: string) {
  const match =
    /^optimized\/v1\/[a-f0-9]{64}\/(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)\/([a-z]+)-([1-9]\d{0,4})x([1-9]\d{0,4})-([a-f0-9]{64})\.(png|jpg|webp)$/.exec(
      key,
    );
  if (!match) return;
  const [, x, y, preset, width, height, hash, ext] = match;
  if ([x, y].some((v) => Number(v) > 100 || String(Number(v)) !== v)) return;
  const w = Number(width),
    h = Number(height);
  switch (preset) {
    case "icon":
      if (ext === "png" && w === h && [96, 180, 192, 512].includes(w))
        return hash;
      break;
    case "natural":
      if (ext === "webp" && w <= 3200 && h <= 16383) return hash;
      break;
    case "square":
      if (ext === "webp" && w === h && w <= 1024) return hash;
      break;
    case "column":
      if (ext === "webp" && w <= 576 && h <= 640) return hash;
      break;
    case "opengraph":
      if (ext === "jpg" && w <= 1200 && h <= 630) return hash;
      break;
    case "twitter":
      if (ext === "jpg" && w <= 2400 && h <= 1200) return hash;
  }
}

export async function references(
  db: Db,
  verify?: { client: S3Client; bucket: string },
) {
  const collection = db.collection<MediaRecord>("media", {
    readPreference: "primary",
  });
  const expected = await collection.countDocuments();
  if (!expected) throw new MediaError("No media records");
  const originals = new Set<string>(),
    variants = new Set<string>();
  let records = 0;
  for await (const doc of collection.find({})) {
    records++;
    const key = mediaObjectKey(doc);
    originals.add(key);
    if (
      doc.sizes != null &&
      (typeof doc.sizes !== "object" || Array.isArray(doc.sizes))
    )
      throw new MediaError("Invalid sizes");
    for (const size of Object.values(doc.sizes ?? {})) {
      if (size == null) continue;
      if (typeof size !== "object" || Array.isArray(size))
        throw new MediaError("Invalid size");
      if (size.filename != null)
        originals.add(mediaObjectKey(doc, size.filename));
    }
    const manifest = readImageManifest(doc.imageVariants);
    if (doc.imageVariants != null && !manifest)
      throw new MediaError("Invalid manifest");
    if (verify) {
      const plan = isOptimizableImageMimeType(doc.mimeType)
        ? await planImage(
            (await readObject(verify.client, verify.bucket, key)).bytes,
            normalizePoint(doc.focalX, doc.focalY),
          )
        : null;
      if (plan ? !matchesPlan(plan, manifest) : manifest)
        throw new MediaError("Unexpected or incomplete manifest");
    }
    for (const variant of manifest?.variants ?? []) variants.add(variant.key);
  }
  if (records !== expected || !variants.size)
    throw new MediaError("Incomplete media inventory");
  return { originals, variants, records };
}

export async function inventory(client: S3Client, Bucket: string) {
  const items = new Map<string, string>();
  const tokens = new Set<string>();
  let ContinuationToken: string | undefined;
  do {
    const page = await client.send(
      new ListObjectsV2Command({ Bucket, ContinuationToken }),
    );
    if (
      !page.Contents?.length ||
      page.KeyCount !== page.Contents.length ||
      page.CommonPrefixes?.length ||
      typeof page.IsTruncated !== "boolean" ||
      page.IsTruncated !== Boolean(page.NextContinuationToken)
    )
      throw new MediaError("Incomplete storage page");
    for (const { Key, ETag } of page.Contents) {
      if (!Key || !ETag || items.has(Key))
        throw new MediaError("Invalid storage listing");
      items.set(Key, ETag);
    }
    ContinuationToken = page.NextContinuationToken;
    if (ContinuationToken) {
      if (tokens.has(ContinuationToken)) throw new MediaError("Repeated page");
      tokens.add(ContinuationToken);
    }
  } while (ContinuationToken);
  return items;
}
