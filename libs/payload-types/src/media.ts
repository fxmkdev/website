/** Public metadata for immutable, pre-generated image files. */
export type ImageVariant = {
  preset: string;
  key: string;
  width: number;
  height: number;
  mimeType: "image/webp" | "image/jpeg" | "image/png";
  focalX: number;
  focalY: number;
  sha256: string;
};
export type ImageManifest = {
  recipeVersion: number;
  sourceHash: string;
  focalX: number;
  focalY: number;
  variants: ImageVariant[];
};

export function variantKey(
  header: Omit<ImageManifest, "variants">,
  variant: Omit<ImageVariant, "key">,
) {
  const ext = { "image/jpeg": "jpg", "image/webp": "webp", "image/png": "png" }[
    variant.mimeType
  ];
  const identity = `${variant.preset}-${variant.width}x${variant.height}`;
  return `optimized/v${header.recipeVersion}/${header.sourceHash}/${header.focalX}-${header.focalY}/${identity}-${variant.sha256}.${ext}`;
}

export function readImageManifest(value: unknown): ImageManifest | undefined {
  if (!value || typeof value !== "object") return;
  const manifest = value as ImageManifest;
  const validPoint = (n: unknown) =>
    typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 100;
  if (
    !Number.isSafeInteger(manifest.recipeVersion) ||
    manifest.recipeVersion < 1 ||
    typeof manifest.sourceHash !== "string" ||
    !/^[a-f0-9]{64}$/.test(manifest.sourceHash ?? "") ||
    !validPoint(manifest.focalX) ||
    !validPoint(manifest.focalY) ||
    !Array.isArray(manifest.variants) ||
    !manifest.variants.length
  )
    return;
  if (
    !manifest.variants.every(
      (v) =>
        v &&
        typeof v.preset === "string" &&
        /^[a-z]+$/.test(v.preset) &&
        typeof v.sha256 === "string" &&
        Number.isInteger(v.width) &&
        v.width > 0 &&
        Number.isInteger(v.height) &&
        v.height > 0 &&
        ["image/webp", "image/jpeg", "image/png"].includes(v.mimeType) &&
        validPoint(v.focalX) &&
        validPoint(v.focalY) &&
        /^[a-f0-9]{64}$/.test(v.sha256) &&
        v.key === variantKey(manifest, v),
    )
  )
    return;
  return manifest;
}

export function publicMediaUrl(base: string, key: string, version?: string) {
  const url = `${base.replace(/\/$/, "")}/${key.split("/").map(encodeURIComponent).join("/")}`;
  return version ? `${url}?v=${encodeURIComponent(version)}` : url;
}

export type MediaFile = {
  filename?: string | null;
  prefix?: string | null;
  _objectKey?: string | null;
};

/** Payload stores sizes next to their original, including legacy unprefixed keys. */
export function mediaObjectKey(file: MediaFile, filename = file.filename) {
  if (!filename || typeof filename !== "string")
    throw new Error("Missing media filename");
  const key = [
    file.prefix?.replace(/^\/+|\/+$/g, ""),
    file._objectKey?.replace(/^\/+|\/+$/g, ""),
    filename,
  ]
    .filter(Boolean)
    .join("/");
  if (
    key
      .split("/")
      .some(
        (part) => !part || part === "." || part === ".." || part.includes("\\"),
      )
  )
    throw new Error("Invalid media key");
  return key;
}
