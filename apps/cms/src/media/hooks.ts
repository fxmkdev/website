import { readFile } from "node:fs/promises";
import type { CollectionBeforeChangeHook } from "payload";
import { mediaObjectKey } from "@fxmk/payload-types/media";
import {
  encodeImage,
  isOptimizableImageMimeType,
  normalizePoint,
  planImage,
} from "./optimize";
import type { MediaStore } from "./storage";

export function optimizeMedia(store?: MediaStore): CollectionBeforeChangeHook {
  return async ({ data, originalDoc, req }) => {
    // Ignore caller input even for Local API operations with overrideAccess.
    data.imageVariants = originalDoc?.imageVariants ?? null;
    const point = normalizePoint(
      "focalX" in data ? data.focalX : originalDoc?.focalX,
      "focalY" in data ? data.focalY : originalDoc?.focalY,
    );
    const old = normalizePoint(originalDoc?.focalX, originalDoc?.focalY);
    if (!req.file && point.x === old.x && point.y === old.y) return data;
    data.imageVariants = null;
    if (
      !store ||
      !isOptimizableImageMimeType(
        req.file?.mimetype ?? data.mimeType ?? originalDoc?.mimeType,
      )
    )
      return data;
    const input = req.file
      ? req.file.tempFilePath
        ? await readFile(req.file.tempFilePath)
        : req.file.data
      : await store.read(mediaObjectKey(originalDoc));
    const plan = await planImage(input, point);
    if (plan) data.imageVariants = await encodeImage(input, plan, store.write);
    return data;
  };
}
