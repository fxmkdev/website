import type { Media } from "@fxmk/payload-types";
import {
  mediaObjectKey,
  publicMediaUrl,
  readImageManifest,
} from "@fxmk/payload-types/media";

type Relation = Media | string | null | undefined;
export type ImagePreset = "natural" | "square" | "column";

export function originalUrl(base: string, media: Relation) {
  if (typeof media !== "object" || !media?.filename) return;
  return publicMediaUrl(base, mediaObjectKey(media), media.updatedAt);
}

function variants(media: Media) {
  return readImageManifest(media.imageVariants)?.variants ?? [];
}

export function imageSources(
  base: string,
  media: Media,
  preset: ImagePreset = "natural",
  preferredWidth = 1400,
) {
  const candidates = variants(media)
    .filter((v) => v.preset === preset && v.mimeType === "image/webp")
    .sort((a, b) => a.width - b.width);
  const selected =
    candidates.find((v) => v.width >= preferredWidth) ?? candidates.at(-1);
  const src = selected
    ? publicMediaUrl(base, selected.key)
    : originalUrl(base, media);
  if (!src) return;
  const { width, height, focalX, focalY } = selected ?? media;
  return {
    src,
    srcSet:
      candidates
        .map((v) => `${publicMediaUrl(base, v.key)} ${v.width}w`)
        .join(", ") || undefined,
    width: width ?? undefined,
    height: height ?? undefined,
    objectPosition: `${focalX ?? 50}% ${focalY ?? 50}%`,
  };
}

export function socialImage(
  base: string,
  media: Relation,
  preset: "opengraph" | "twitter",
) {
  if (typeof media !== "object" || !media?.mimeType?.startsWith("image/"))
    return;
  const variant = variants(media).find(
    (v) => v.preset === preset && v.mimeType === "image/jpeg",
  );
  const src = variant
    ? publicMediaUrl(base, variant.key)
    : originalUrl(base, media);
  if (!src) return;
  const { width, height, mimeType } = variant ?? media;
  return { src, width, height, mimeType, alt: media.alt ?? "" };
}

export function iconUrl(
  base: string,
  media: Relation,
  size: 96 | 180 | 192 | 512,
) {
  if (!media || typeof media !== "object") return;
  const icon = variants(media).find(
    (v) =>
      v.preset === "icon" &&
      v.mimeType === "image/png" &&
      v.width === size &&
      v.height === size,
  );
  if (icon) return publicMediaUrl(base, icon.key);
  if (
    media.mimeType === "image/png" &&
    media.width === size &&
    media.height === size
  )
    return originalUrl(base, media);
}
