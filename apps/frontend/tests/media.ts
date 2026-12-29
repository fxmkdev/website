import type { Media } from "@fxmk/payload-types";
import { variantKey, type ImageVariant } from "@fxmk/payload-types/media";

export const base = "https://media.example.com";
const header = {
  recipeVersion: 1,
  sourceHash: "a".repeat(64),
  focalX: 0,
  focalY: 80,
};

export function variant(
  preset: string,
  width: number,
  height: number,
  mimeType: ImageVariant["mimeType"] = "image/webp",
) {
  const data = {
    preset,
    width,
    height,
    mimeType,
    focalX: 0,
    focalY: 60,
    sha256: "b".repeat(64),
  };
  return { ...data, key: variantKey(header, data) };
}

export function media(...variants: ImageVariant[]): Media {
  return {
    id: "asset",
    filename: "cover #1.png",
    mimeType: "image/png",
    _objectKey: "nested/path",
    createdAt: "2026-01-01",
    updatedAt: "2026-02-01",
    width: 800,
    height: 600,
    focalX: header.focalX,
    focalY: header.focalY,
    imageVariants: variants.length ? { ...header, variants } : null,
  };
}
