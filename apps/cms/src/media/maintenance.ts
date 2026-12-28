import { MediaError } from "./errors";
import type { Collection, ObjectId } from "mongodb";
import {
  mediaObjectKey,
  readImageManifest,
  type MediaFile,
} from "@fxmk/payload-types/media";
import {
  checksum,
  encodeImage,
  isOptimizableImageMimeType,
  matchesPlan,
  normalizePoint,
  planImage,
} from "./optimize";
import type { MediaStore } from "./storage";

export type MediaRecord = MediaFile & {
  _id: ObjectId;
  updatedAt: Date;
  mimeType?: string | null;
  focalX?: number | null;
  focalY?: number | null;
  imageVariants?: unknown;
  sizes?: Record<string, { filename?: string | null } | null>;
};

export async function backfill(
  doc: MediaRecord,
  store: MediaStore,
  collection: Collection<MediaRecord>,
  apply: boolean,
  force = false,
) {
  const input = isOptimizableImageMimeType(doc.mimeType)
    ? await store.read(mediaObjectKey(doc))
    : null;
  const plan = input
    ? await planImage(input, normalizePoint(doc.focalX, doc.focalY))
    : null;
  if (
    plan
      ? !force && matchesPlan(plan, readImageManifest(doc.imageVariants))
      : doc.imageVariants == null
  )
    return "skipped";
  if (!apply) return plan ? "would-generate" : "would-clear";
  const imageVariants =
    plan && input ? await encodeImage(input, plan, store.write) : null;
  // Never invoke upload hooks or replace a document. Preserve editorial timestamps.
  const result = await collection.updateOne(
    {
      _id: doc._id,
      updatedAt: doc.updatedAt,
      filename: doc.filename,
      imageVariants: doc.imageVariants ?? null,
    },
    { $set: { imageVariants } },
  );
  if (result.matchedCount !== 1)
    throw new MediaError("Media changed during backfill");
  return plan ? "generated" : "cleared";
}

export async function verify(doc: MediaRecord, store: MediaStore) {
  const original = await store.read(mediaObjectKey(doc));
  const plan = isOptimizableImageMimeType(doc.mimeType)
    ? await planImage(original, normalizePoint(doc.focalX, doc.focalY))
    : null;
  const manifest = readImageManifest(doc.imageVariants);
  if (plan) {
    if (!manifest || !matchesPlan(plan, manifest))
      throw new MediaError("Missing, incomplete or stale image manifest");
    for (const variant of manifest.variants) {
      if (checksum(await store.read(variant.key)) !== variant.sha256)
        throw new MediaError("Derivative checksum mismatch");
    }
  } else if (doc.imageVariants != null)
    throw new MediaError("Unexpected image manifest");
  for (const size of Object.values(doc.sizes ?? {})) {
    if (size?.filename) await store.read(mediaObjectKey(doc, size.filename));
  }
  return "verified";
}

export async function referencedKeys(
  records: AsyncIterable<MediaRecord> | Iterable<MediaRecord>,
) {
  const keys = new Set<string>();
  for await (const doc of records) {
    keys.add(mediaObjectKey(doc));
    for (const size of Object.values(doc.sizes ?? {})) {
      if (size?.filename) keys.add(mediaObjectKey(doc, size.filename));
    }
  }
  if (!keys.size) throw new MediaError("No media records");
  return keys;
}
