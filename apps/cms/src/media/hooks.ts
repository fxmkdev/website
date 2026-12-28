import { trackMutation } from "./writers";
import { readFile } from "node:fs/promises";
import type { CollectionBeforeChangeHook, UploadConfig } from "payload";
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
    if (plan)
      data.imageVariants = await encodeImage(input, plan, (...args) =>
        trackMutation(req, () => store.write(...args)),
      );
    return data;
  };
}

// Payload refetches the source when the admin focal editor saves an edit.
// Forward authentication only to this CMS's file route, including on redirects.
export function mediaFileFetchOptions(
  serverUrl?: string,
): Pick<UploadConfig, "externalFileHeaderFilter" | "skipSafeFetch"> {
  if (!serverUrl) return {};
  const url = new URL(serverUrl);
  if (!["https:", "http:"].includes(url.protocol)) return {};
  return {
    // Payload treats an empty port as a wildcard. Keep default protection on public origins.
    skipSafeFetch:
      url.port && ["localhost", "127.0.0.1"].includes(url.hostname)
        ? [
            {
              protocol: url.protocol === "https:" ? "https" : "http",
              hostname: url.hostname,
              port: url.port,
              pathname: "/api/media/file/*",
            },
          ]
        : false,
    externalFileHeaderFilter: (headers, context): Record<string, string> => {
      if (!context) return {};
      const target = new URL(context.url);
      if (
        target.origin !== url.origin ||
        !/^\/api\/media\/file\/[^/]+$/.test(target.pathname)
      )
        return {};
      return {
        ...(headers.cookie
          ? { cookie: headers.cookie, origin: url.origin }
          : {}),
        ...(headers.authorization
          ? { authorization: headers.authorization }
          : {}),
      };
    },
  };
}
